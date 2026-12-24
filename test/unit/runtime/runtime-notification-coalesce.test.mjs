import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "bun:test";
import { createAgentStateStore } from "../../../dist/agent/agent-state-store.mjs";
import { StreamReplyCoordinator } from "../../../dist/feishu/stream-reply.mjs";
import {
  ContextPromptBuilder,
  LARKIN_CARD_STANDING_PROMPT_VERSION,
  LARKIN_STANDING_PROMPT_VERSION,
} from "../../../dist/agent/context-prompt.mjs";
import {
  DEFAULT_NOTIFICATION_COALESCE_DELAY_MS,
  DEFAULT_NOTIFICATION_COALESCE_MAX_WAIT_MS,
  loadConfig,
  mutateConfig,
  normalizeConfig,
  resolveNotificationCoalescePolicy,
  toStored,
} from "../../../dist/platform/config.mjs";
import { createNativeRuntimeAdapter } from "../../../dist/runtime/runtime-adapters.mjs";
import { createRuntimeHost } from "../../../dist/runtime/runtime-host.mjs";

class FakeSession {
  sessionId = "coalesce-session-1";
  listeners = new Set();
  prompts = [];
  steers = [];
  cancels = [];
  closes = [];
  nextPrompt = null;
  nextBusy = null;
  subscribe(fn) {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }
  emit(event) {
    for (const fn of this.listeners) fn(event);
  }
  async prompt(input) {
    this.prompts.push(structuredClone(input));
    if (typeof this.nextPrompt === "function") return this.nextPrompt(input);
    return this.nextPrompt ?? { status: "accepted", inputId: input.inputId };
  }
  async busyInput(input) {
    this.steers.push(structuredClone(input));
    if (typeof this.nextBusy === "function") return this.nextBusy(input);
    return this.nextBusy ?? { status: "accepted", inputId: input.inputId };
  }
  async cancel(reason) {
    this.cancels.push(reason);
  }
  async close(reason) {
    this.closes.push(reason);
  }
}

class FakeScheduler {
  nowMs = Date.parse("2026-01-01T00:00:00.000Z");
  nextId = 1;
  timers = new Map();
  cleared = [];

  now = () => this.nowMs;
  setTimeout = (callback, delayMs) => {
    const id = this.nextId++;
    this.timers.set(id, { callback, dueAt: this.nowMs + delayMs });
    return id;
  };
  clearTimeout = (id) => {
    if (this.timers.delete(id)) this.cleared.push(id);
  };
  pendingCount() {
    return this.timers.size;
  }
  async advance(delayMs) {
    this.nowMs += delayMs;
    for (;;) {
      const due = [...this.timers.entries()]
        .filter(([, timer]) => timer.dueAt <= this.nowMs)
        .sort((left, right) => left[1].dueAt - right[1].dueAt);
      if (!due.length) break;
      const [id, timer] = due[0];
      this.timers.delete(id);
      timer.callback();
      await new Promise((resolve) => setImmediate(resolve));
    }
    await new Promise((resolve) => setImmediate(resolve));
  }
}

function makeStore(prefix, agentId) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  const store = createAgentStateStore(root, agentId, {
    inspectProcess: (pid) => ({ ok: true, dead: false, startToken: `test-${pid}` }),
  });
  return { root, store };
}

async function waitForCondition(predicate, timeoutMs = 2_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  assert.ok(predicate(), `condition was not satisfied within ${timeoutMs}ms`);
}

test("idle same-topic burst coalesces into one wake with live count and one poll drains all rows", async () => {
  const agentId = "cli_coalesceIdleA1";
  const { root, store } = makeStore("larkin-coalesce-idle-", agentId);
  const session = new FakeSession();
  const scheduler = new FakeScheduler();
  const host = createRuntimeHost({
    adapterFor: () => ({ id: "codex", capabilities: {}, async createSession() { return session; } }),
    promptBuilder: new ContextPromptBuilder(),
    stateStoreFor: () => store,
    coalescePolicy: { delayMs: 3_000, maxWaitMs: 15_000 },
    coalesceScheduler: scheduler,
  });
  const target = "thread:oc_group_1:omt_topic_1";
  try {
    await host.start([{ agentId, name: agentId, runtime: "codex", model: "default", workspaceDir: root, stateDir: store.paths.root }]);

    const burst = [
      { message_id: "om_burst_1", target, chat_id: "oc_group_1", thread_id: "omt_topic_1", sender_id: "ou_u1", content: "caption", wake: true },
      { message_id: "om_burst_2", target, chat_id: "oc_group_1", thread_id: "omt_topic_1", sender_id: "ou_u1", content: "[image 1]", wake: true },
      { message_id: "om_burst_3", target, chat_id: "oc_group_1", thread_id: "omt_topic_1", sender_id: "ou_u2", content: "[image 2]", wake: true },
    ];
    store.appendNdjson("inbox", burst[0]);
    const r1 = await host.deliver(agentId, burst[0]);
    assert.equal(r1.status, "deferred");
    assert.equal(session.prompts.length, 0);

    await scheduler.advance(1_000);
    store.appendNdjson("inbox", burst[1]);
    const r2 = await host.deliver(agentId, burst[1]);
    assert.equal(r2.status, "deferred");

    await scheduler.advance(1_000);
    store.appendNdjson("inbox", burst[2]);
    const r3 = await host.deliver(agentId, burst[2]);
    assert.equal(r3.status, "deferred");

    // 2s after last message: still inside the 3s sliding window.
    await scheduler.advance(2_999);
    assert.equal(session.prompts.length, 0);

    // 3s after last message: exactly one wake fires with count = 3.
    await scheduler.advance(1);
    assert.equal(session.prompts.length, 1);
    assert.equal(session.steers.length, 0);
    assert.equal(session.prompts[0].kind, "wake");
    assert.match(session.prompts[0].text, /for thread:oc_group_1:omt_topic_1 \(3 pending messages\)/);

    // All three messages stay independent in the Inbox and one poll drains and consumes all three.
    const polled = store.pollInbox({ target });
    assert.deepEqual(polled.envelopes.map((row) => row.message_id), ["om_burst_1", "om_burst_2", "om_burst_3"]);
    assert.deepEqual(polled.envelopes.map((row) => row.sender_id), ["ou_u1", "ou_u1", "ou_u2"]);
    assert.equal(polled.pendingCount, 0);
    const ledger = store.readJson("runtimeDeliveries", { records: [] }).records;
    assert.deepEqual(Object.fromEntries(ledger.map((r) => [r.messageId, r.status])), {
      om_burst_1: "consumed",
      om_burst_2: "consumed",
      om_burst_3: "consumed",
    });
  } finally {
    await host.shutdown("idle burst test complete");
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("continuous arrivals flush at the hard maxWaitMs ceiling instead of delaying forever", async () => {
  const agentId = "cli_coalesceCapA1";
  const { root, store } = makeStore("larkin-coalesce-cap-", agentId);
  const session = new FakeSession();
  const scheduler = new FakeScheduler();
  const host = createRuntimeHost({
    adapterFor: () => ({ id: "codex", capabilities: {}, async createSession() { return session; } }),
    promptBuilder: new ContextPromptBuilder(),
    stateStoreFor: () => store,
    coalescePolicy: { delayMs: 3_000, maxWaitMs: 10_000 },
    coalesceScheduler: scheduler,
  });
  const target = "chat:oc_dm_stream";
  try {
    await host.start([{ agentId, name: agentId, runtime: "codex", model: "default", workspaceDir: root, stateDir: store.paths.root }]);

    // Deliver a message every 2s from t=0 to t=8s (5 messages total).
    for (let i = 0; i < 5; i += 1) {
      if (i > 0) await scheduler.advance(2_000);
      const envelope = { message_id: `om_cap_${i + 1}`, chat_id: "oc_dm_stream", content: `msg ${i + 1}`, wake: true };
      store.appendNdjson("inbox", envelope);
      const receipt = await host.deliver(agentId, envelope);
      assert.equal(receipt.status, "deferred");
      assert.equal(session.prompts.length, 0);
    }

    // At t=9s another arrival cannot push the deadline past t=10s.
    await scheduler.advance(1_000);
    const sixth = { message_id: "om_cap_6", chat_id: "oc_dm_stream", content: "msg 6", wake: true };
    store.appendNdjson("inbox", sixth);
    await host.deliver(agentId, sixth);
    assert.equal(session.prompts.length, 0);

    // At t=10s (hard cap) the single wake fires with count = 6.
    await scheduler.advance(1_000);
    assert.equal(session.prompts.length, 1);
    assert.match(session.prompts[0].text, /for chat:oc_dm_stream \(6 pending messages\)/);
  } finally {
    await host.shutdown("hard ceiling test complete");
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("busy coalescing suppresses duplicate steers, batches post-poll bursts into one inbox_update, and respects unexpired windows at turn-end", async () => {
  const agentId = "cli_coalesceBusyA1";
  const { root, store } = makeStore("larkin-coalesce-busy-", agentId);
  const session = new FakeSession();
  const scheduler = new FakeScheduler();
  const host = createRuntimeHost({
    adapterFor: () => ({ id: "codex", capabilities: {}, async createSession() { return session; } }),
    promptBuilder: new ContextPromptBuilder(),
    stateStoreFor: () => store,
    coalescePolicy: { delayMs: 2_000, maxWaitMs: 10_000 },
    coalesceScheduler: scheduler,
    turnEndRetryPolicy: { baseDelayMs: 500, maxDelayMs: 500, maxAttempts: 3 },
    turnEndRetryScheduler: scheduler,
  });
  const targetA = "chat:oc_busy_a";
  const targetB = "chat:oc_busy_b";
  try {
    await host.start([{ agentId, name: agentId, runtime: "codex", model: "default", workspaceDir: root, stateDir: store.paths.root }]);

    // 1. Target A wakes and enters an active turn.
    const a1 = { message_id: "om_busy_a1", chat_id: "oc_busy_a", content: "a1", wake: true };
    store.appendNdjson("inbox", a1);
    await host.deliver(agentId, a1);
    await scheduler.advance(2_000);
    assert.equal(session.prompts.length, 1);
    session.emit({ type: "turn-start", turnId: "t1" });

    // 2. While a1 is still unconsumed, a2 and a3 arrive on target A -> suppressed (no busyInput).
    for (const id of ["om_busy_a2", "om_busy_a3"]) {
      const env = { message_id: id, chat_id: "oc_busy_a", content: id, wake: true };
      store.appendNdjson("inbox", env);
      const r = await host.deliver(agentId, env);
      assert.equal(r.status, "deferred");
      assert.match(r.reason, /coalesced with in-flight notification/);
    }
    await scheduler.advance(5_000);
    assert.equal(session.steers.length, 0);

    // 3. Agent polls all 3 messages from target A while still in turn t1.
    assert.deepEqual(store.pollInbox({ target: targetA }).envelopes.map((e) => e.message_id), ["om_busy_a1", "om_busy_a2", "om_busy_a3"]);

    // 4. Now a fresh burst (a4, a5) arrives on target A while still busy -> debounced, then ONE inbox_update with count = 2.
    const a4 = { message_id: "om_busy_a4", chat_id: "oc_busy_a", content: "a4", wake: true };
    const a5 = { message_id: "om_busy_a5", chat_id: "oc_busy_a", content: "a5", wake: true };
    store.appendNdjson("inbox", a4);
    await host.deliver(agentId, a4);
    await scheduler.advance(1_000);
    store.appendNdjson("inbox", a5);
    await host.deliver(agentId, a5);
    assert.equal(session.steers.length, 0);
    await scheduler.advance(2_000);
    assert.equal(session.steers.length, 1);
    assert.equal(session.steers[0].kind, "inbox_update");
    assert.match(session.steers[0].text, /for chat:oc_busy_a \(2 pending messages\)/);

    // 5. Meanwhile target B receives b1 while busy, entering its 2s window, and turn t1 ends before b1's window expires.
    store.pollInbox({ target: targetA }); // consume a4/a5 before turn-end
    const b1 = { message_id: "om_busy_b1", chat_id: "oc_busy_b", content: "b1", wake: true };
    store.appendNdjson("inbox", b1);
    await host.deliver(agentId, b1);
    await scheduler.advance(500);
    session.emit({ type: "turn-end", turnId: "t1" });
    await new Promise((resolve) => setImmediate(resolve));
    // Unexpired debounce window for target B must NOT be preempted by turn-end retryPending.
    assert.equal(session.prompts.length, 1);

    // b2 arrives during the remaining debounce window -> merged into a single wake for target B with count = 2.
    const b2 = { message_id: "om_busy_b2", chat_id: "oc_busy_b", content: "b2", wake: true };
    store.appendNdjson("inbox", b2);
    await host.deliver(agentId, b2);
    await scheduler.advance(2_000);
    assert.equal(session.prompts.length, 2);
    assert.equal(session.prompts[1].kind, "wake");
    assert.match(session.prompts[1].text, /for chat:oc_busy_b \(2 pending messages\)/);
  } finally {
    await host.shutdown("busy coalesce test complete");
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("distinct chats and distinct threads keep independent debounce timers and notifications", async () => {
  const agentId = "cli_coalesceDistinctA1";
  const { root, store } = makeStore("larkin-coalesce-distinct-", agentId);
  const session = new FakeSession();
  const scheduler = new FakeScheduler();
  const host = createRuntimeHost({
    adapterFor: () => ({ id: "codex", capabilities: {}, async createSession() { return session; } }),
    promptBuilder: new ContextPromptBuilder(),
    stateStoreFor: () => store,
    coalescePolicy: { delayMs: 2_000, maxWaitMs: 10_000 },
    coalesceScheduler: scheduler,
  });
  try {
    await host.start([{ agentId, name: agentId, runtime: "codex", model: "default", workspaceDir: root, stateDir: store.paths.root }]);

    const mChatA = { message_id: "om_da", chat_id: "oc_a", content: "chat A", wake: true };
    const mChatB = { message_id: "om_db", chat_id: "oc_b", content: "chat B", wake: true };
    const mThread1 = { message_id: "om_t1", chat_id: "oc_a", thread_id: "omt_1", content: "thread 1", wake: true };
    const mThread2 = { message_id: "om_t2", chat_id: "oc_a", thread_id: "omt_2", content: "thread 2", wake: true };

    store.appendNdjson("inbox", mChatA);
    await host.deliver(agentId, mChatA);
    await scheduler.advance(500);
    store.appendNdjson("inbox", mChatB);
    await host.deliver(agentId, mChatB);
    await scheduler.advance(500);
    store.appendNdjson("inbox", mThread1);
    await host.deliver(agentId, mThread1);
    await scheduler.advance(500);
    store.appendNdjson("inbox", mThread2);
    await host.deliver(agentId, mThread2);

    // At t=2000ms: chat:oc_a fires as wake.
    await scheduler.advance(500);
    assert.equal(session.prompts.length, 1);
    assert.match(session.prompts[0].text, /for chat:oc_a \(1 pending message\)/);

    // At t=2500ms, 3000ms, 3500ms: the other three targets fire independently as busyInput (since chat:oc_a opened the turn).
    await scheduler.advance(500);
    await scheduler.advance(500);
    await scheduler.advance(500);
    assert.equal(session.steers.length, 3);
    assert.match(session.steers[0].text, /for chat:oc_b \(1 pending message\)/);
    assert.match(session.steers[1].text, /for thread:oc_a:omt_1 \(1 pending message\)/);
    assert.match(session.steers[2].text, /for thread:oc_a:omt_2 \(1 pending message\)/);
  } finally {
    await host.shutdown("distinct targets test complete");
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("concurrent full poll and partial poll races never lose messages or emit duplicate notices", async () => {
  const agentId = "cli_coalesceRaceA1";
  const { root, store } = makeStore("larkin-coalesce-race-", agentId);
  const session = new FakeSession();
  const scheduler = new FakeScheduler();
  const host = createRuntimeHost({
    adapterFor: () => ({ id: "codex", capabilities: {}, async createSession() { return session; } }),
    promptBuilder: new ContextPromptBuilder(),
    stateStoreFor: () => store,
    coalescePolicy: { delayMs: 0 },
    coalesceScheduler: scheduler,
  });
  const target = "chat:oc_race";
  try {
    await host.start([{ agentId, name: agentId, runtime: "codex", model: "default", workspaceDir: root, stateDir: store.paths.root }]);

    // Case A: m1 arrives and is accepted; m2 is appended and polled together with m1 BEFORE deliver(m2) runs.
    const m1 = { message_id: "om_race_1", chat_id: "oc_race", content: "1", wake: true };
    store.appendNdjson("inbox", m1);
    assert.equal((await host.deliver(agentId, m1)).status, "accepted");
    session.emit({ type: "turn-start", turnId: "t-race-1" });

    const m2 = { message_id: "om_race_2", chat_id: "oc_race", content: "2", wake: true };
    store.appendNdjson("inbox", m2);
    assert.deepEqual(store.pollInbox({ target }).envelopes.map((r) => r.message_id), ["om_race_1", "om_race_2"]);
    // deliver(m2) reconciles absent canonical row directly to consumed without sending a redundant notice.
    const r2 = await host.deliver(agentId, m2);
    assert.equal(r2.status, "accepted");
    assert.equal(session.steers.length, 0);
    session.emit({ type: "turn-end", turnId: "t-race-1" });
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(session.prompts.length, 1);

    // Case B: m3, m4, m5 arrive; only m3 is notified; partial poll (limit=1) drains m3 while m4 & m5 remain.
    for (const id of ["om_race_3", "om_race_4", "om_race_5"]) {
      const env = { message_id: id, chat_id: "oc_race", content: id, wake: true };
      store.appendNdjson("inbox", env);
      await host.deliver(agentId, env);
    }
    assert.equal(session.prompts.length, 2);
    assert.equal(session.steers.length, 0);
    session.emit({ type: "turn-start", turnId: "t-race-2" });
    assert.deepEqual(store.pollInbox({ target, limit: 1 }).envelopes.map((r) => r.message_id), ["om_race_3"]);
    session.emit({ type: "turn-end", turnId: "t-race-2" });
    await new Promise((resolve) => setImmediate(resolve));
    // Remaining m4 & m5 trigger one fresh wake with count = 2.
    assert.equal(session.prompts.length, 3);
    assert.match(session.prompts[2].text, /for chat:oc_race \(2 pending messages\)/);
    assert.deepEqual(store.pollInbox({ target }).envelopes.map((r) => r.message_id), ["om_race_4", "om_race_5"]);
  } finally {
    await host.shutdown("race test complete");
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("restart recovers debounced/coalesced bursts as one wake per target, and turn-end backoff & exhaustion stay bounded", async () => {
  const agentId = "cli_coalesceRecoverA1";
  const { root, store } = makeStore("larkin-coalesce-recover-", agentId);
  const firstSession = new FakeSession();
  const firstScheduler = new FakeScheduler();
  const host1 = createRuntimeHost({
    adapterFor: () => ({ id: "codex", capabilities: {}, async createSession() { return firstSession; } }),
    promptBuilder: new ContextPromptBuilder(),
    stateStoreFor: () => store,
    coalescePolicy: { delayMs: 5_000, maxWaitMs: 15_000 },
    coalesceScheduler: firstScheduler,
  });
  const config = { agentId, name: agentId, runtime: "codex", model: "default", workspaceDir: root, stateDir: store.paths.root };
  try {
    await host1.start([config]);
    for (const id of ["om_rec_1", "om_rec_2", "om_rec_3"]) {
      const env = { message_id: id, chat_id: "oc_rec", content: id, wake: true };
      store.appendNdjson("inbox", env);
      assert.equal((await host1.deliver(agentId, env)).status, "deferred");
    }
    assert.equal(firstScheduler.pendingCount(), 1);
    assert.equal(firstSession.prompts.length, 0);
    // Stop before debounce expires; timer must be cleaned up cleanly.
    await host1.stop(agentId, "simulated restart");
    assert.equal(firstScheduler.pendingCount(), 0);

    // Restart with a deterministic retry scheduler.
    const secondSession = new FakeSession();
    const retryScheduler = new FakeScheduler();
    const events = [];
    const host2 = createRuntimeHost({
      adapterFor: () => ({ id: "codex", capabilities: {}, async createSession() { return secondSession; } }),
      promptBuilder: new ContextPromptBuilder(),
      stateStoreFor: () => store,
      coalescePolicy: { delayMs: 5_000, maxWaitMs: 15_000 },
      coalesceScheduler: retryScheduler,
      turnEndRetryPolicy: { baseDelayMs: 1_000, maxDelayMs: 4_000, maxAttempts: 2 },
      turnEndRetryScheduler: retryScheduler,
    });
    host2.subscribe((event) => events.push(event));
    try {
      await host2.start([config]);
      // Startup retryPending coalesces all 3 persisted pending records into ONE wake with count = 3.
      assert.equal(secondSession.prompts.length, 1);
      assert.match(secondSession.prompts[0].text, /for chat:oc_rec \(3 pending messages\)/);

      // Turn 1 ends without polling -> attempt 1 backoff (1000ms). Must NOT bypass backoff via om_rec_2/om_rec_3!
      secondSession.emit({ type: "turn-start", turnId: "rec-1" });
      secondSession.emit({ type: "turn-end", turnId: "rec-1" });
      await new Promise((resolve) => setImmediate(resolve));
      assert.equal(secondSession.prompts.length, 1, "sibling pending records must not bypass target retry backoff");

      // Advance 999ms: still waiting for backoff.
      await retryScheduler.advance(999);
      assert.equal(secondSession.prompts.length, 1);

      // Advance 1ms (1000ms total): retry #1 fires once with count = 3.
      await retryScheduler.advance(1);
      assert.equal(secondSession.prompts.length, 2);
      assert.match(secondSession.prompts[1].text, /for chat:oc_rec \(3 pending messages\)/);

      // Turn 2 ends without polling -> attempt 2 backoff (2000ms).
      secondSession.emit({ type: "turn-start", turnId: "rec-2" });
      secondSession.emit({ type: "turn-end", turnId: "rec-2" });
      await retryScheduler.advance(2_000);
      assert.equal(secondSession.prompts.length, 3);

      // Turn 3 ends without polling -> maxAttempts (2) exhausted! All 3 records in the batch become error, no 3*N storm!
      secondSession.emit({ type: "turn-start", turnId: "rec-3" });
      secondSession.emit({ type: "turn-end", turnId: "rec-3" });
      await retryScheduler.advance(10_000);
      assert.equal(secondSession.prompts.length, 3, "exhaustion must not cycle through sibling records for 3*N attempts");
      const ledger = store.readJson("runtimeDeliveries", { records: [] }).records;
      assert.deepEqual(Object.fromEntries(ledger.map((r) => [r.messageId, r.status])), {
        om_rec_1: "error",
        om_rec_2: "error",
        om_rec_3: "error",
      });
      assert.ok(ledger.every((r) => /turn-end redelivery exhausted after 2 attempts/.test(r.reason || "")));
      assert.equal(events.filter((e) => e.type === "delivery" && e.status === "error").length, 3);
    } finally {
      await host2.shutdown("restart recovery test complete");
    }
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("submission failure leaves target unwedged and retries with updated live count", async () => {
  const agentId = "cli_coalesceFailA1";
  const { root, store } = makeStore("larkin-coalesce-fail-", agentId);
  const session = new FakeSession();
  const scheduler = new FakeScheduler();
  let failOnce = true;
  session.nextPrompt = async (input) => {
    if (failOnce) {
      failOnce = false;
      throw new Error("transient transport failure");
    }
    return { status: "accepted", inputId: input.inputId };
  };
  const host = createRuntimeHost({
    adapterFor: () => ({ id: "codex", capabilities: {}, async createSession() { return session; } }),
    promptBuilder: new ContextPromptBuilder(),
    stateStoreFor: () => store,
    coalescePolicy: { delayMs: 1_000, maxWaitMs: 5_000 },
    coalesceScheduler: scheduler,
    turnEndRetryPolicy: { baseDelayMs: 1_000, maxDelayMs: 2_000, maxAttempts: 2 },
    turnEndRetryScheduler: scheduler,
  });
  try {
    await host.start([{ agentId, name: agentId, runtime: "codex", model: "default", workspaceDir: root, stateDir: store.paths.root }]);
    const m1 = { message_id: "om_fail_1", chat_id: "oc_fail", content: "1", wake: true };
    store.appendNdjson("inbox", m1);
    await host.deliver(agentId, m1);
    await scheduler.advance(1_000);
    assert.equal(session.prompts.length, 1);

    // m2 arrives after the failed attempt -> target is NOT wedged, window fires with count = 2 and succeeds.
    const m2 = { message_id: "om_fail_2", chat_id: "oc_fail", content: "2", wake: true };
    store.appendNdjson("inbox", m2);
    await host.deliver(agentId, m2);
    await scheduler.advance(1_000);
    assert.equal(session.prompts.length, 2);
    assert.match(session.prompts[1].text, /for chat:oc_fail \(2 pending messages\)/);
  } finally {
    await host.shutdown("submit failure recovery test complete");
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("reminders, card interactions on chat:*, document comments, and redeliveries bypass debounce and coalescing", async () => {
  const agentId = "cli_coalesceNonImA1";
  const { root, store } = makeStore("larkin-coalesce-nonim-", agentId);
  const session = new FakeSession();
  const scheduler = new FakeScheduler();
  const host = createRuntimeHost({
    adapterFor: () => ({ id: "codex", capabilities: {}, async createSession() { return session; } }),
    promptBuilder: new ContextPromptBuilder(),
    stateStoreFor: () => store,
    coalescePolicy: { delayMs: 5_000, maxWaitMs: 15_000 },
    coalesceScheduler: scheduler,
  });
  try {
    await host.start([{ agentId, name: agentId, runtime: "codex", model: "default", workspaceDir: root, stateDir: store.paths.root }]);

    // Put an ordinary IM message for chat:oc_shared into its 5s debounce window.
    const ordinary = { message_id: "om_ordinary_1", chat_id: "oc_shared", content: "hi", wake: true };
    store.appendNdjson("inbox", ordinary);
    assert.equal((await host.deliver(agentId, ordinary)).status, "deferred");
    assert.equal(session.prompts.length, 0);

    // Card interaction on the EXACT SAME chat:oc_shared must deliver immediately (not debounced, not coalesced).
    const interaction = { message_id: "interaction_evt_1", kind: "interaction", chat_id: "oc_shared", content: "button press" };
    store.appendNdjson("inbox", interaction);
    assert.equal((await host.deliver(agentId, interaction)).status, "accepted");
    assert.equal(session.prompts.length, 1);
    assert.match(session.prompts[0].text, /for chat:oc_shared \(1 pending message\)/);

    // Reminder delivers immediately as busyInput while session is busy.
    const reminder = { message_id: "rem_evt_1", kind: "reminder", target: "runtime:reminder", content: "due" };
    store.appendNdjson("inbox", reminder);
    assert.equal((await host.deliver(agentId, reminder)).status, "accepted");

    // Document comment delivers immediately.
    const docComment = { message_id: "doc_comment_evt_1", kind: "document_comment", target: "document-comment:doc_1:c_1", content: "comment" };
    store.appendNdjson("inbox", docComment);
    assert.equal((await host.deliver(agentId, docComment)).status, "accepted");

    // Startup redelivery delivers immediately.
    const redelivery = { message_id: "redeliver_evt_1", kind: "redelivery", target: "runtime:redelivery", content: "redeliver" };
    store.appendNdjson("inbox", redelivery);
    assert.equal((await host.deliver(agentId, redelivery)).status, "accepted");

    assert.equal(session.steers.length, 3);
    assert.match(session.steers[0].text, /for runtime:reminder \(1 pending message\)/);
    assert.match(session.steers[1].text, /for document-comment:doc_1:c_1 \(1 pending message\)/);
    assert.match(session.steers[2].text, /for runtime:redelivery \(1 pending message\)/);
  } finally {
    await host.shutdown("non-coalesceable types test complete");
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("a new message arriving after the leader's final retry submission retains its own notification opportunity", async () => {
  const agentId = "cli_coalescePostExhaustA1";
  const { root, store } = makeStore("larkin-coalesce-post-exhaust-", agentId);
  const session = new FakeSession();
  const scheduler = new FakeScheduler();
  const host = createRuntimeHost({
    adapterFor: () => ({ id: "codex", capabilities: {}, async createSession() { return session; } }),
    promptBuilder: new ContextPromptBuilder(),
    stateStoreFor: () => store,
    coalescePolicy: { delayMs: 1_000, maxWaitMs: 5_000 },
    coalesceScheduler: scheduler,
    turnEndRetryPolicy: { baseDelayMs: 1_000, maxDelayMs: 2_000, maxAttempts: 1 },
    turnEndRetryScheduler: scheduler,
  });
  const target = "chat:oc_post_exhaust";
  const statusOf = (id) => store.readJson("runtimeDeliveries", { records: [] }).records.find((r) => r.messageId === id)?.status;
  try {
    await host.start([{ agentId, name: agentId, runtime: "codex", model: "default", workspaceDir: root, stateDir: store.paths.root }]);

    const oldMsg = { message_id: "om_old_batch", chat_id: "oc_post_exhaust", content: "old", wake: true };
    store.appendCanonicalInboxOnce(oldMsg);
    await host.deliver(agentId, oldMsg);
    await scheduler.advance(1_000);
    assert.equal(session.prompts.length, 1);

    // Attempt 0 fails to poll -> schedules final retry (maxAttempts = 1).
    session.emit({ type: "turn-start", turnId: "t-old-0" });
    session.emit({ type: "turn-end", turnId: "t-old-0" });
    await scheduler.advance(1_000);
    assert.equal(session.prompts.length, 2);
    assert.match(session.prompts[1].text, /\(1 pending message\)/);

    // Final retry turn starts; a brand-new message arrives AFTER final submission and is suppressed in-flight.
    session.emit({ type: "turn-start", turnId: "t-old-1" });
    const newMsg = { message_id: "om_new_after_final", chat_id: "oc_post_exhaust", content: "new", wake: true };
    store.appendCanonicalInboxOnce(newMsg);
    assert.equal((await host.deliver(agentId, newMsg)).status, "deferred");
    assert.equal(session.steers.length, 0);

    // Final retry turn ends without polling: oldMsg exhausts to error, while newMsg MUST wake on its own.
    session.emit({ type: "turn-end", turnId: "t-old-1" });
    await scheduler.advance(5_000);
    assert.equal(statusOf("om_old_batch"), "error");
    assert.equal(statusOf("om_new_after_final"), "accepted");
    assert.equal(session.prompts.length, 3);
    assert.match(session.prompts[2].text, /for chat:oc_post_exhaust \(2 pending messages\)/);
    assert.deepEqual(store.pollInbox({ target }).envelopes.map((r) => r.message_id), ["om_old_batch", "om_new_after_final"]);
  } finally {
    await host.shutdown("post-exhaustion arrival test complete");
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("stage().commit() clears old timers and transfers pending coalescing windows to the candidate session", async () => {
  const agentId = "cli_coalesceStageA1";
  const { root, store } = makeStore("larkin-coalesce-stage-", agentId);
  const oldSession = new FakeSession();
  const nextSession = new FakeSession();
  const scheduler = new FakeScheduler();
  const host = createRuntimeHost({
    adapterFor: () => ({ id: "pi", capabilities: {}, async createSession(input) { return input.model === "next" ? nextSession : oldSession; } }),
    promptBuilder: new ContextPromptBuilder(),
    stateStoreFor: () => store,
    coalescePolicy: { delayMs: 3_000, maxWaitMs: 15_000 },
    coalesceScheduler: scheduler,
  });
  const base = { agentId, name: agentId, runtime: "pi", workspaceDir: root, stateDir: store.paths.root };
  try {
    await host.start([{ ...base, model: "old" }]);
    const env = { message_id: "om_stage_wait", chat_id: "oc_stage_wait", content: "staged", wake: true };
    store.appendCanonicalInboxOnce(env);
    assert.equal((await host.deliver(agentId, env)).status, "deferred");
    assert.equal(scheduler.pendingCount(), 1);
    const clearedBefore = scheduler.cleared.length;

    const staged = await host.stage({ ...base, model: "next" });
    await staged.commit();
    assert.equal(scheduler.cleared.length, clearedBefore + 1, "old agent debounce timer must be cleared on commit");
    assert.equal(scheduler.pendingCount(), 1, "candidate agent must take over the pending debounce window");

    await scheduler.advance(3_000);
    assert.equal(oldSession.prompts.length, 0);
    assert.equal(nextSession.prompts.length, 1);
    assert.match(nextSession.prompts[0].text, /for chat:oc_stage_wait \(1 pending message\)/);
    const status = store.readJson("runtimeDeliveries", { records: [] }).records.find((r) => r.messageId === "om_stage_wait")?.status;
    assert.equal(status, "accepted");
  } finally {
    await host.shutdown("stage handoff test complete");
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test.each([
  ["retry timer remains armed until hot-switch", false],
  ["retry timer fires while the old Pi context query is pending", true],
])("stage().commit() isolates candidate retry state from a retiring Pi session when %s", async (_scenario, retryAlreadyFired) => {
  const agentId = "cli_coalesceStagePiA1";
  const { root, store } = makeStore("larkin-coalesce-stage-pi-", agentId);
  const oldSession = new FakeSession();
  const nextSession = new FakeSession();
  const scheduler = new FakeScheduler();
  const host = createRuntimeHost({
    adapterFor: (runtime) => ({
      id: runtime,
      capabilities: {},
      async createSession(input) { return input.model === "next" ? nextSession : oldSession; },
    }),
    promptBuilder: new ContextPromptBuilder(),
    stateStoreFor: () => store,
    coalescePolicy: { delayMs: 1_000, maxWaitMs: 5_000 },
    coalesceScheduler: scheduler,
    turnEndRetryPolicy: { baseDelayMs: 1_000, maxDelayMs: 2_000, maxAttempts: 1 },
    turnEndRetryScheduler: scheduler,
  });
  const config = { agentId, name: agentId, runtime: "pi", model: "old", workspaceDir: root, stateDir: store.paths.root };
  let releaseContextUsage;
  const oldContextUsage = new Promise((resolve) => { releaseContextUsage = resolve; });
  const statusOf = (id) => store.readJson("runtimeDeliveries", { records: [] }).records.find((r) => r.messageId === id)?.status;
  try {
    await host.start([config]);
    const env = { message_id: "om_stage_pi_retry", chat_id: "oc_stage_pi", content: "retry me", wake: true };
    store.appendCanonicalInboxOnce(env);
    await host.deliver(agentId, env);
    await scheduler.advance(1_000);
    assert.equal(oldSession.prompts.length, 1);
    assert.equal(statusOf("om_stage_pi_retry"), "accepted");

    oldSession.getContextUsage = async () => oldContextUsage;
    oldSession.compact = async () => {};
    oldSession.emit({ type: "turn-start", turnId: "pi-old-1" });
    oldSession.emit({ type: "turn-end", turnId: "pi-old-1" });
    assert.equal(statusOf("om_stage_pi_retry"), "pending");
    if (retryAlreadyFired) await scheduler.advance(1_000);

    const closeOld = oldSession.close.bind(oldSession);
    oldSession.close = async (reason) => {
      releaseContextUsage(null);
      await closeOld(reason);
    };
    const staged = await host.stage({ ...config, runtime: "codex", model: "next" });
    await staged.commit();
    await scheduler.advance(15_000);
    assert.equal(oldSession.prompts.length, 1, "retired Pi session must never receive another prompt");
    assert.equal(nextSession.prompts.length, 1, "candidate session must independently send the retry wake");
    assert.equal(statusOf("om_stage_pi_retry"), "accepted");
    assert.equal(store.readNdjson("inbox").length, 1);
  } finally {
    releaseContextUsage?.(null);
    await host.shutdown("stage Pi isolation test complete");
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("stage().commit() preserves both an unexpired debounce window and a future turn-end backoff across hot-switch", async () => {
  const agentId = "cli_coalesceStageComboA1";
  const { root, store } = makeStore("larkin-coalesce-stage-combo-", agentId);
  const oldSession = new FakeSession();
  const nextSession = new FakeSession();
  const scheduler = new FakeScheduler();
  const host = createRuntimeHost({
    adapterFor: (runtime) => ({
      id: runtime,
      capabilities: {},
      async createSession(input) { return input.model === "next" ? nextSession : oldSession; },
    }),
    promptBuilder: new ContextPromptBuilder(),
    stateStoreFor: () => store,
    coalescePolicy: { delayMs: 3_000, maxWaitMs: 15_000 },
    coalesceScheduler: scheduler,
    turnEndRetryPolicy: { baseDelayMs: 1_000, maxDelayMs: 2_000, maxAttempts: 2 },
    turnEndRetryScheduler: scheduler,
  });
  const config = { agentId, name: agentId, runtime: "codex", model: "old", workspaceDir: root, stateDir: store.paths.root };
  try {
    await host.start([config]);
    // Target B gets a wake, ends without polling -> enters 1000ms retryNotBefore backoff.
    const msgB = { message_id: "om_combo_b", chat_id: "oc_combo_b", content: "b", wake: true };
    store.appendCanonicalInboxOnce(msgB);
    await host.deliver(agentId, msgB);
    await scheduler.advance(3_000);
    assert.equal(oldSession.prompts.length, 1);
    oldSession.emit({ type: "turn-start", turnId: "combo-b-0" });
    oldSession.emit({ type: "turn-end", turnId: "combo-b-0" });

    // Target A arrives and enters a 3000ms debounce window while Target B is in 1000ms backoff.
    const msgA = { message_id: "om_combo_a", chat_id: "oc_combo_a", content: "a", wake: true };
    store.appendCanonicalInboxOnce(msgA);
    assert.equal((await host.deliver(agentId, msgA)).status, "deferred");

    // Hot-switch while both Target A (debounce) and Target B (backoff) are pending.
    const staged = await host.stage({ ...config, model: "next" });
    await staged.commit();

    // At +1000ms: Target B's retry backoff fires on candidate as a wake.
    await scheduler.advance(1_000);
    assert.equal(oldSession.prompts.length, 1);
    assert.equal(nextSession.prompts.length, 1);
    assert.match(nextSession.prompts[0].text, /for chat:oc_combo_b \(1 pending message\)/);

    // Target B finishes and consumes its row before Target A's debounce expires.
    nextSession.emit({ type: "turn-start", turnId: "combo-b-1" });
    store.pollInbox({ target: "chat:oc_combo_b" });
    nextSession.emit({ type: "turn-end", turnId: "combo-b-1" });
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(nextSession.prompts.length, 1, "Target A's unexpired debounce window must still be respected");

    // At +2000ms (total 3000ms since Target A arrived): Target A fires on candidate as a wake.
    await scheduler.advance(2_000);
    assert.equal(nextSession.prompts.length, 2);
    assert.match(nextSession.prompts[1].text, /for chat:oc_combo_a \(1 pending message\)/);
  } finally {
    await host.shutdown("stage combo handoff test complete");
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("mixed batch poll anchors streaming card replies on the addressed message rather than a trailing ambient row", async () => {
  const agentId = "cli_coalesceCardAnchorA1";
  const { root, store } = makeStore("larkin-coalesce-card-anchor-", agentId);
  const target = "chat:oc_card_mixed";
  const replyTo = [];
  const ok = async () => ({ code: 0 });
  const coordinator = new StreamReplyCoordinator({
    channelFor: () => ({
      rawClient: {
        cardkit: {
          v1: {
            card: { create: async () => ({ code: 0, data: { card_id: "card_mixed_1" } }), update: ok, settings: ok },
            cardElement: { content: ok },
          },
        },
        im: {
          v1: {
            message: {
              reply: async (request) => {
                replyTo.push(request.path.message_id);
                return { code: 0, data: { message_id: "om_card_reply_1", create_time: "1000" } };
              },
            },
          },
        },
      },
    }),
    resolveSource: () => store.resolveCurrentInboxSource(),
    throttleMs: 0,
  });
  try {
    store.appendCanonicalInboxOnce({ message_id: "om_mixed_addressed", target, wake: true, mentions_you: true });
    store.appendCanonicalInboxOnce({ message_id: "om_mixed_ambient", target, mentions_you: false });
    coordinator.observe(agentId, { type: "turn-start" });
    coordinator.observe(agentId, { type: "activity", activity: "tool", name: "command", toolId: "poll" });
    const polled = store.pollInbox({ target });
    assert.deepEqual(polled.envelopes.map((row) => row.message_id), ["om_mixed_addressed", "om_mixed_ambient"]);
    assert.deepEqual(store.resolveCurrentInboxSource(), { deliveryTarget: target, deliveryAnchor: "om_mixed_addressed" });
    coordinator.observe(agentId, { type: "tool-result", toolId: "poll", ok: true });
    coordinator.observe(agentId, { type: "text-delta", text: "Anchored reply" });
    coordinator.observe(agentId, { type: "turn-end" });
    await coordinator.idle();
    assert.deepEqual(replyTo, ["om_mixed_addressed"]);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("notificationCoalesce config validates strictly, persists across mutations, and resolves priority correctly", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "larkin-coalesce-cfg-"));
  try {
    const validRaw = {
      version: 4,
      serverId: "srv-coalesce",
      mentionPolicy: "require",
      notificationCoalesce: { delayMs: 4_000, maxWaitMs: 12_000 },
      activeAgent: "cli_cfgCoalesceA1",
      agents: { cli_cfgCoalesceA1: { runtime: "codex", model: "default" } },
    };
    const hydrated = normalizeConfig(structuredClone(validRaw), root);
    assert.deepEqual(hydrated.notificationCoalesce, { delayMs: 4_000, maxWaitMs: 12_000 });
    assert.deepEqual(toStored(hydrated).notificationCoalesce, { delayMs: 4_000, maxWaitMs: 12_000 });

    // Persisted notificationCoalesce survives unrelated mutateConfig calls.
    fs.chmodSync(root, 0o700);
    fs.writeFileSync(path.join(root, "config.json"), `${JSON.stringify(validRaw, null, 2)}\n`, { mode: 0o600 });
    mutateConfig({ LARKIN_CONFIG_DIR: root }, { kind: "set-global-mention", value: "free" }, { kind: "user" });
    const reloaded = loadConfig({ LARKIN_CONFIG_DIR: root });
    assert.deepEqual(reloaded.config.notificationCoalesce, { delayMs: 4_000, maxWaitMs: 12_000 });

    // Invalid shapes/ranges are rejected.
    for (const bad of [
      "3000",
      { delayMs: -1 },
      { delayMs: 1.5 },
      { delayMs: 60_001 },
      { maxWaitMs: -1 },
      { maxWaitMs: 300_001 },
      { delayMs: 5_000, maxWaitMs: 4_000 },
      { delayMs: 3_000, extra: 1 },
    ]) {
      assert.throws(() => normalizeConfig({ ...structuredClone(validRaw), notificationCoalesce: bad }, root));
    }

    // Priority: explicit > env > config > default, and maxWaitMs >= delayMs.
    assert.deepEqual(resolveNotificationCoalescePolicy({}), {
      delayMs: DEFAULT_NOTIFICATION_COALESCE_DELAY_MS,
      maxWaitMs: DEFAULT_NOTIFICATION_COALESCE_MAX_WAIT_MS,
    });
    assert.deepEqual(resolveNotificationCoalescePolicy({
      config: { delayMs: 4_000, maxWaitMs: 12_000 },
    }), { delayMs: 4_000, maxWaitMs: 12_000 });
    assert.deepEqual(resolveNotificationCoalescePolicy({
      config: { delayMs: 4_000, maxWaitMs: 12_000 },
      env: { LARKIN_NOTIFICATION_COALESCE_DELAY_MS: "0", LARKIN_NOTIFICATION_COALESCE_MAX_WAIT_MS: "8000" },
    }), { delayMs: 0, maxWaitMs: 8_000 });
    assert.deepEqual(resolveNotificationCoalescePolicy({
      config: { delayMs: 4_000, maxWaitMs: 12_000 },
      env: { LARKIN_NOTIFICATION_COALESCE_DELAY_MS: "2000", LARKIN_NOTIFICATION_COALESCE_MAX_WAIT_MS: "8000" },
      explicit: { delayMs: 10_000 },
    }), { delayMs: 10_000, maxWaitMs: 10_000 });
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("standing prompt v39 / v46-card polls all unread messages for the target without --limit 1", () => {
  assert.equal(LARKIN_STANDING_PROMPT_VERSION, "larkin-standing-v39");
  assert.equal(LARKIN_CARD_STANDING_PROMPT_VERSION, "larkin-standing-v46-card");
  const builder = new ContextPromptBuilder();
  for (const [replyMode, expectedVersion] of [["cli", "larkin-standing-v39"], ["card", "larkin-standing-v46-card"]]) {
    const prompt = builder.build({ agentId: "cli_promptA1", runtime: "codex", replyMode });
    assert.equal(prompt.version, expectedVersion);
    assert.match(prompt.content, /first model tool call must be `larkin inbox poll --target <event_target>`/);
    assert.doesNotMatch(prompt.content, /inbox poll --target <event_target> --limit 1/);
    assert.match(prompt.content, /has_more.*true/i);
    assert.match(prompt.content, /must not call `larkin inbox check`/);
  }
});

test("transport deferral at retry deadline does not reuse the spent deadline and recovers automatically after outage", async () => {
  const agentId = "cli_coalesceRetryOutageA1";
  const { root, store } = makeStore("larkin-coalesce-retry-outage-", agentId);
  const scheduler = new FakeScheduler();
  const sessions = [];
  const submissionTimes = [];
  let outage = false;
  const host = createRuntimeHost({
    adapterFor: () => ({
      id: "orca",
      capabilities: {},
      async createSession() {
        const s = new FakeSession();
        s.sessionId = `orca-session-${sessions.length + 1}`;
        s.nextPrompt = (input) => {
          submissionTimes.push(scheduler.now());
          if (outage) {
            return { status: "deferred", inputId: input.inputId, reason: "temporary Orca send failure" };
          }
          return { status: "accepted", inputId: input.inputId };
        };
        sessions.push(s);
        return s;
      },
    }),
    promptBuilder: new ContextPromptBuilder(),
    stateStoreFor: () => store,
    coalescePolicy: { delayMs: 1_000, maxWaitMs: 5_000 },
    coalesceScheduler: scheduler,
    turnEndRetryPolicy: { baseDelayMs: 1_000, maxDelayMs: 2_000, maxAttempts: 1 },
    turnEndRetryScheduler: scheduler,
    watchdogPolicy: { initTimeoutMs: 200 },
    retryPolicy: { baseDelayMs: 5 },
  });
  const config = { agentId, name: agentId, runtime: "orca", model: "default", workspaceDir: root, stateDir: store.paths.root };
  try {
    await host.start([config]);
    const env = { message_id: "om_retry_outage_1", chat_id: "oc_retry_outage", content: "hello", wake: true };
    store.appendCanonicalInboxOnce(env);
    await host.deliver(agentId, env);
    await scheduler.advance(1_000);
    assert.equal(sessions[0].prompts.length, 1);

    // First turn ends without polling -> schedules retry at +1000ms.
    sessions[0].emit({ type: "turn-start", turnId: "outage-0" });
    sessions[0].emit({ type: "turn-end", turnId: "outage-0" });
    const retryDeadline = scheduler.now() + 1_000;

    // Transport outage occurs when the retry deadline fires.
    outage = true;
    await scheduler.advance(1_000);
    assert.deepEqual(submissionTimes.filter((time) => time === retryDeadline), [retryDeadline]);
    assert.equal(scheduler.pendingCount(), 1, "idle submission failure must schedule a single future backoff timer");
    const rowAfterFailure = store.readJson("runtimeDeliveries", { records: [] }).records
      .find((r) => r.messageId === "om_retry_outage_1");
    assert.equal(rowAfterFailure?.status, "pending");
    assert.equal(Date.parse(rowAfterFailure?.retryNotBefore ?? ""), retryDeadline + 1_000);
    assert.equal(rowAfterFailure?.submitRetryAttempts, 1);
    assert.equal(rowAfterFailure?.turnEndRetryAttempts, 1);

    // Transport recovers -> init watchdog replaces session and automatically retries.
    outage = false;
    await waitForCondition(() => store.readJson("runtimeDeliveries", { records: [] }).records
      .find((r) => r.messageId === "om_retry_outage_1")?.status === "accepted", 2_000);
    const recoveredSession = sessions.at(-1);
    assert.ok(sessions.length >= 2 && recoveredSession);

    // If the recovered turn still does not consume the row, maxAttempts=1 cap remains enforced.
    recoveredSession.emit({ type: "turn-start", turnId: "outage-1" });
    recoveredSession.emit({ type: "turn-end", turnId: "outage-1" });
    assert.equal(store.readJson("runtimeDeliveries", { records: [] }).records
      .find((r) => r.messageId === "om_retry_outage_1")?.status, "error");
  } finally {
    await host.shutdown("retry outage recovery test complete");
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("transport deferral on one topic preserves another topic's backoff timer across recovery", async () => {
  const agentId = "cli_coalesceTwoTopicRecoverA1";
  const { root, store } = makeStore("larkin-coalesce-two-topic-recover-", agentId);
  const scheduler = new FakeScheduler();
  const sessions = [];
  const attempts = [];
  let outage = false;
  const host = createRuntimeHost({
    adapterFor: () => ({
      id: "orca",
      capabilities: {},
      async createSession() {
        const s = new FakeSession();
        s.sessionId = `orca-two-recover-${sessions.length + 1}`;
        s.nextPrompt = (input) => {
          attempts.push({ at: scheduler.now(), text: input.text, session: s.sessionId });
          if (outage) return { status: "deferred", inputId: input.inputId, reason: "temporary Orca send failure" };
          return { status: "accepted", inputId: input.inputId };
        };
        sessions.push(s);
        return s;
      },
    }),
    promptBuilder: new ContextPromptBuilder(),
    stateStoreFor: () => store,
    coalescePolicy: { delayMs: 0 },
    coalesceScheduler: scheduler,
    turnEndRetryPolicy: { baseDelayMs: 1_000, maxDelayMs: 2_000, maxAttempts: 2 },
    turnEndRetryScheduler: scheduler,
    watchdogPolicy: { initTimeoutMs: 200 },
    retryPolicy: { baseDelayMs: 5 },
  });
  const config = { agentId, name: agentId, runtime: "orca", model: "default", workspaceDir: root, stateDir: store.paths.root };
  try {
    await host.start([config]);
    const msgA = { message_id: "om_two_rec_a", chat_id: "oc_two_rec_a", content: "a", wake: true };
    store.appendCanonicalInboxOnce(msgA);
    assert.equal((await host.deliver(agentId, msgA)).status, "accepted");
    sessions[0].emit({ type: "turn-start", turnId: "rec-a-0" });
    sessions[0].emit({ type: "turn-end", turnId: "rec-a-0" });
    const deadlineA = scheduler.now() + 1_000;

    // 500ms later, Topic B fails to consume and enters its own 1000ms backoff (due at deadlineA + 500).
    await scheduler.advance(500);
    const msgB = { message_id: "om_two_rec_b", chat_id: "oc_two_rec_b", content: "b", wake: true };
    store.appendCanonicalInboxOnce(msgB);
    assert.equal((await host.deliver(agentId, msgB)).status, "accepted");
    sessions[0].emit({ type: "turn-start", turnId: "rec-b-0" });
    sessions[0].emit({ type: "turn-end", turnId: "rec-b-0" });
    const deadlineB = scheduler.now() + 1_000;
    assert.equal(deadlineB - deadlineA, 500);

    // Outage starts before Topic A's deadline.
    outage = true;
    await scheduler.advance(500);
    assert.equal(attempts.filter((item) => item.at === deadlineA).length, 1, "Topic A must attempt only once at deadlineA");
    assert.equal(scheduler.pendingCount(), 1, "Topic B's future backoff timer must remain scheduled");

    // Outage clears before Topic B's deadline -> watchdog recreates session and recovers Topic A.
    outage = false;
    await waitForCondition(() => store.readJson("runtimeDeliveries", { records: [] }).records
      .find((r) => r.messageId === "om_two_rec_a")?.status === "accepted", 2_000);
    const recoveredSession = sessions.at(-1);
    assert.ok(sessions.length >= 2 && recoveredSession);
    assert.match(recoveredSession.prompts.at(-1).text, /chat:oc_two_rec_a/);
    const promptCountBeforeTurnEnd = recoveredSession.prompts.length;
    recoveredSession.emit({ type: "turn-start", turnId: "rec-a-1" });
    store.pollInbox({ target: "chat:oc_two_rec_a" });
    recoveredSession.emit({ type: "turn-end", turnId: "rec-a-1" });
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(recoveredSession.prompts.length, promptCountBeforeTurnEnd, "Topic B must wait for deadlineB");

    // Advancing to deadlineB fires Topic B cleanly on the recovered session.
    await scheduler.advance(500);
    assert.equal(recoveredSession.prompts.length, promptCountBeforeTurnEnd + 1);
    assert.match(recoveredSession.prompts.at(-1).text, /chat:oc_two_rec_b/);
  } finally {
    await host.shutdown("two topic recover test complete");
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("ongoing outage across two topics' deadlines avoids zero-delay loops and recovers both once healthy", async () => {
  const agentId = "cli_coalesceTwoTopicOutageA1";
  const { root, store } = makeStore("larkin-coalesce-two-topic-outage-", agentId);
  const scheduler = new FakeScheduler();
  const sessions = [];
  const attempts = [];
  let outage = false;
  const host = createRuntimeHost({
    adapterFor: () => ({
      id: "orca",
      capabilities: {},
      async createSession() {
        const s = new FakeSession();
        s.sessionId = `orca-two-outage-${sessions.length + 1}`;
        s.nextPrompt = (input) => {
          attempts.push({ at: scheduler.now(), text: input.text, session: s.sessionId });
          if (outage) return { status: "deferred", inputId: input.inputId, reason: "temporary Orca send failure" };
          return { status: "accepted", inputId: input.inputId };
        };
        sessions.push(s);
        return s;
      },
    }),
    promptBuilder: new ContextPromptBuilder(),
    stateStoreFor: () => store,
    coalescePolicy: { delayMs: 0 },
    coalesceScheduler: scheduler,
    turnEndRetryPolicy: { baseDelayMs: 1_000, maxDelayMs: 2_000, maxAttempts: 2 },
    turnEndRetryScheduler: scheduler,
    watchdogPolicy: { initTimeoutMs: 250 },
    retryPolicy: { baseDelayMs: 5 },
  });
  const config = { agentId, name: agentId, runtime: "orca", model: "default", workspaceDir: root, stateDir: store.paths.root };
  try {
    await host.start([config]);
    const msgA = { message_id: "om_two_out_a", chat_id: "oc_two_out_a", content: "a", wake: true };
    store.appendCanonicalInboxOnce(msgA);
    assert.equal((await host.deliver(agentId, msgA)).status, "accepted");
    sessions[0].emit({ type: "turn-start", turnId: "out-a-0" });
    sessions[0].emit({ type: "turn-end", turnId: "out-a-0" });
    const deadlineA = scheduler.now() + 1_000;

    await scheduler.advance(500);
    const msgB = { message_id: "om_two_out_b", chat_id: "oc_two_out_b", content: "b", wake: true };
    store.appendCanonicalInboxOnce(msgB);
    assert.equal((await host.deliver(agentId, msgB)).status, "accepted");
    sessions[0].emit({ type: "turn-start", turnId: "out-b-0" });
    sessions[0].emit({ type: "turn-end", turnId: "out-b-0" });
    const deadlineB = scheduler.now() + 1_000;

    // Outage spans BOTH deadlineA and deadlineB.
    outage = true;
    await scheduler.advance(500);
    assert.equal(attempts.filter((item) => item.at === deadlineA).length, 1);
    assert.match(attempts.at(-1).text, /chat:oc_two_out_a/);
    assert.equal(scheduler.pendingCount(), 1);

    await scheduler.advance(500);
    assert.equal(attempts.filter((item) => item.at === deadlineB).length, 1, "Topic B must attempt only once at deadlineB");
    assert.match(attempts.at(-1).text, /chat:oc_two_out_b/);
    assert.equal(scheduler.pendingCount(), 1, "future submit backoff timer remains armed without 0ms spin");
    assert.ok([...scheduler.timers.values()].every((timer) => timer.dueAt > deadlineB));

    // Outage clears -> watchdog recovers Topic A, and turn-end drains Topic B.
    outage = false;
    await waitForCondition(() => store.readJson("runtimeDeliveries", { records: [] }).records
      .find((r) => r.messageId === "om_two_out_a")?.status === "accepted", 2_000);
    const recoveredSession = sessions.at(-1);
    assert.ok(sessions.length >= 2 && recoveredSession);
    assert.match(recoveredSession.prompts.at(-1).text, /chat:oc_two_out_a/);
    recoveredSession.emit({ type: "turn-start", turnId: "out-a-1" });
    store.pollInbox({ target: "chat:oc_two_out_a" });
    recoveredSession.emit({ type: "turn-end", turnId: "out-a-1" });
    await waitForCondition(() => store.readJson("runtimeDeliveries", { records: [] }).records
      .find((r) => r.messageId === "om_two_out_b")?.status === "accepted", 2_000);
    assert.match(recoveredSession.prompts.at(-1).text, /chat:oc_two_out_b/);
  } finally {
    await host.shutdown("two topic ongoing outage test complete");
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("coalesce window on a topic with an elapsed retryNotBefore does not trigger a zero-delay retry spin", async () => {
  const agentId = "cli_coalesceElapsedWindowA1";
  const { root, store } = makeStore("larkin-coalesce-elapsed-win-", agentId);
  const session = new FakeSession();
  const scheduler = new FakeScheduler();
  const host = createRuntimeHost({
    adapterFor: () => ({ id: "codex", capabilities: {}, async createSession() { return session; } }),
    promptBuilder: new ContextPromptBuilder(),
    stateStoreFor: () => store,
    coalescePolicy: { delayMs: 3_000, maxWaitMs: 15_000 },
    coalesceScheduler: scheduler,
    turnEndRetryPolicy: { baseDelayMs: 1_000, maxDelayMs: 2_000, maxAttempts: 2 },
    turnEndRetryScheduler: scheduler,
  });
  const config = { agentId, name: agentId, runtime: "codex", model: "default", workspaceDir: root, stateDir: store.paths.root };
  try {
    await host.start([config]);
    // Topic C wakes and fails to consume -> retryNotBefore at +1000ms.
    const msgC1 = { message_id: "om_elap_c1", chat_id: "oc_elap_c", content: "c1", wake: true };
    store.appendCanonicalInboxOnce(msgC1);
    await host.deliver(agentId, msgC1);
    await scheduler.advance(3_000);
    session.emit({ type: "turn-start", turnId: "elap-c-0" });
    session.emit({ type: "turn-end", turnId: "elap-c-0" });

    // Use reminder so it starts a turn immediately before Topic C's retry fires.
    const reminderA = { message_id: "rem_elap_a", kind: "reminder", target: "runtime:reminder", content: "rem" };
    store.appendCanonicalInboxOnce(reminderA);
    assert.equal((await host.deliver(agentId, reminderA)).status, "accepted");
    session.emit({ type: "turn-start", turnId: "elap-a-0" });

    // Advance 1000ms: Topic C's retry timer fires while agent is busy on the reminder and exits.
    await scheduler.advance(1_000);
    assert.equal(scheduler.pendingCount(), 0);

    // Now a second message arrives on Topic C -> retryNotBefore is already elapsed so it opens a 3000ms debounce window.
    const msgC2 = { message_id: "om_elap_c2", chat_id: "oc_elap_c", content: "c2", wake: true };
    store.appendCanonicalInboxOnce(msgC2);
    assert.equal((await host.deliver(agentId, msgC2)).status, "deferred");
    assert.equal(scheduler.pendingCount(), 1);

    // Reminder finishes and consumes its row -> retryPending sees Topic C inside coalesce window and must NOT arm a 0ms retry timer.
    store.pollInbox({ target: "runtime:reminder" });
    session.emit({ type: "turn-end", turnId: "elap-a-0" });
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(scheduler.pendingCount(), 1, "only Topic C's coalesce window timer should remain");

    // Advancing 3000ms flushes Topic C once with count = 2.
    await scheduler.advance(3_000);
    assert.equal(session.prompts.length, 3);
    assert.match(session.prompts.at(-1).text, /for chat:oc_elap_c \(2 pending messages\)/);
  } finally {
    await host.shutdown("elapsed retry window test complete");
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("turn-end reconciliation with an elapsed retry on another topic does not double-submit during outage and preserves new backoff", async () => {
  const agentId = "cli_coalesceTurnEndElapsedA1";
  const { root, store } = makeStore("larkin-coalesce-turnend-elap-", agentId);
  const scheduler = new FakeScheduler();
  const sessions = [];
  const attempts = [];
  let outage = false;
  const host = createRuntimeHost({
    adapterFor: () => ({
      id: "orca",
      capabilities: {},
      async createSession() {
        const s = new FakeSession();
        s.sessionId = `orca-turnend-elap-${sessions.length + 1}`;
        s.nextPrompt = (input) => {
          attempts.push({ at: scheduler.now(), text: input.text, session: s.sessionId });
          if (outage) return { status: "deferred", inputId: input.inputId, reason: "temporary Orca send failure" };
          return { status: "accepted", inputId: input.inputId };
        };
        sessions.push(s);
        return s;
      },
    }),
    promptBuilder: new ContextPromptBuilder(),
    stateStoreFor: () => store,
    coalescePolicy: { delayMs: 0 },
    coalesceScheduler: scheduler,
    turnEndRetryPolicy: { baseDelayMs: 1_000, maxDelayMs: 2_000, maxAttempts: 2 },
    turnEndRetryScheduler: scheduler,
    watchdogPolicy: { initTimeoutMs: 250 },
    retryPolicy: { baseDelayMs: 5 },
  });
  const config = { agentId, name: agentId, runtime: "orca", model: "default", workspaceDir: root, stateDir: store.paths.root };
  try {
    await host.start([config]);
    // Topic A wakes and fails to consume -> retryNotBefore at +1000ms.
    const msgA = { message_id: "om_te_elap_a", chat_id: "oc_te_elap_a", content: "a", wake: true };
    store.appendCanonicalInboxOnce(msgA);
    assert.equal((await host.deliver(agentId, msgA)).status, "accepted");
    sessions[0].emit({ type: "turn-start", turnId: "te-a-0" });
    sessions[0].emit({ type: "turn-end", turnId: "te-a-0" });

    // Topic B starts a turn while Topic A is in backoff.
    const msgB = { message_id: "om_te_elap_b", chat_id: "oc_te_elap_b", content: "b", wake: true };
    store.appendCanonicalInboxOnce(msgB);
    assert.equal((await host.deliver(agentId, msgB)).status, "accepted");
    sessions[0].emit({ type: "turn-start", turnId: "te-b-0" });

    // Advance 1200ms so Topic A's retry timer fires while busy on Topic B and leaves retryNotBefore elapsed.
    await scheduler.advance(1_200);
    assert.equal(scheduler.pendingCount(), 0);

    // Now transport outage begins and Topic B ends without consuming -> Topic B gets retryNotBefore at +1000ms.
    outage = true;
    const turnEndAt = scheduler.now();
    sessions[0].emit({ type: "turn-end", turnId: "te-b-0" });
    await scheduler.advance(0);

    // Topic A must be attempted only once at turnEndAt, and Topic B's future backoff timer must be scheduled.
    assert.equal(attempts.filter((item) => item.at === turnEndAt).length, 1);
    assert.match(attempts.at(-1).text, /chat:oc_te_elap_a/);
    assert.equal(scheduler.pendingCount(), 1, "Topic B future backoff timer must be armed instead of a 0ms timer for Topic A");

    // Outage clears -> watchdog recovers Topic A, and after Topic A consumes, Topic B fires at its deadline.
    outage = false;
    await waitForCondition(() => store.readJson("runtimeDeliveries", { records: [] }).records
      .find((r) => r.messageId === "om_te_elap_a")?.status === "accepted", 2_000);
    const recoveredSession = sessions.at(-1);
    assert.ok(sessions.length >= 2 && recoveredSession);
    assert.match(recoveredSession.prompts.at(-1).text, /chat:oc_te_elap_a/);
    const promptsBeforeConsume = recoveredSession.prompts.length;
    recoveredSession.emit({ type: "turn-start", turnId: "te-a-1" });
    store.pollInbox({ target: "chat:oc_te_elap_a" });
    recoveredSession.emit({ type: "turn-end", turnId: "te-a-1" });
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(recoveredSession.prompts.length, promptsBeforeConsume, "Topic B must wait until its retry deadline");

    await scheduler.advance(1_000);
    assert.equal(recoveredSession.prompts.length, promptsBeforeConsume + 1);
    assert.match(recoveredSession.prompts.at(-1).text, /chat:oc_te_elap_b/);
  } finally {
    await host.shutdown("turn-end elapsed retry test complete");
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("real Pi adapter retryable compaction rejection backs off without zero-delay spin and auto-recovers coalesced batch", async () => {
  const agentId = "cli_coalescePiCompactionRetryA1";
  const { root, store } = makeStore("larkin-coalesce-pi-compaction-", agentId);
  const scheduler = new FakeScheduler();
  const submissions = [];
  let sdkListener;
  const adapter = createNativeRuntimeAdapter("pi", {
    createPiSession: async () => ({
      sessionId: "pi-compaction-retry-session",
      prompt(text) {
        submissions.push({ text, at: scheduler.now() });
        if (submissions.length === 2) {
          throw new Error("Pi RPC prompt failed: Cannot submit a prompt while compaction is in progress. Wait for compaction to finish and retry.");
        }
      },
      steer() {},
      abort() {},
      subscribe(listener) { sdkListener = listener; return () => {}; },
    }),
  });
  const host = createRuntimeHost({
    adapterFor: () => adapter,
    promptBuilder: new ContextPromptBuilder(),
    stateStoreFor: () => store,
    coalescePolicy: { delayMs: 1_000, maxWaitMs: 5_000 },
    coalesceScheduler: scheduler,
    turnEndRetryPolicy: { baseDelayMs: 1_000, maxDelayMs: 2_000, maxAttempts: 1 },
    turnEndRetryScheduler: scheduler,
    watchdogPolicy: { initTimeoutMs: 100 },
    retryPolicy: { baseDelayMs: 5 },
  });
  const target = "chat:oc_pi_compact_retry";
  const readRows = () => store.readJson("runtimeDeliveries", { records: [] }).records;
  try {
    await host.start([{ agentId, name: agentId, runtime: "pi", model: "default", workspaceDir: root, stateDir: store.paths.root }]);
    for (const id of ["om_pi_compact_1", "om_pi_compact_2"]) {
      const envelope = { message_id: id, target, content: "synthetic", wake: true };
      store.appendCanonicalInboxOnce(envelope);
      assert.equal((await host.deliver(agentId, envelope)).status, "deferred");
    }
    await scheduler.advance(1_000);
    assert.equal(submissions.length, 1);

    // First turn ends without polling -> schedules turn-end retry at +1000ms.
    sdkListener({ type: "turn_start", turnIndex: 0 });
    sdkListener({ type: "agent_end", willRetry: false, messages: [] });
    sdkListener({ type: "agent_settled" });
    const retryAt = scheduler.now() + 1_000;
    await scheduler.advance(1_000);

    // Rejection happened once at retryAt and scheduled strictly future submit backoff without touching turnEndRetryAttempts.
    assert.equal(submissions.filter((item) => item.at === retryAt).length, 1);
    assert.equal(submissions.length, 2);
    const leaderRow = readRows().find((row) => row.messageId === "om_pi_compact_1");
    assert.equal(leaderRow?.status, "pending");
    assert.equal(leaderRow?.turnEndRetryAttempts, 1);
    assert.equal(leaderRow?.submitRetryAttempts, 1);
    assert.equal(Date.parse(leaderRow?.retryNotBefore ?? ""), retryAt + 1_000);

    // Compaction ends without starting a turn; advancing backoff automatically recovers and delivers both messages.
    sdkListener({ type: "compaction_end", reason: "manual", aborted: false });
    await scheduler.advance(1_000);
    assert.equal(submissions.length, 3);
    assert.deepEqual(readRows().map((row) => row.status).sort(), ["accepted", "pending"]);
    const recoveredLeader = readRows().find((row) => row.messageId === "om_pi_compact_1");
    assert.equal(recoveredLeader?.submitRetryAttempts, undefined);
    assert.equal(recoveredLeader?.retryNotBefore, undefined);
    assert.equal(recoveredLeader?.turnEndRetryAttempts, 1);
    assert.deepEqual(
      store.pollInbox({ target }).envelopes.map((row) => row.message_id),
      ["om_pi_compact_1", "om_pi_compact_2"],
    );
  } finally {
    await host.shutdown("pi compaction retry test complete");
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("all idle submission failure modes use bounded non-zero backoff, preserve another topic's timer, and recover automatically", async () => {
  const failureModes = [
    {
      name: "deferred",
      fail: (input) => ({ status: "deferred", inputId: input.inputId, reason: "temporary transport deferral" }),
    },
    {
      name: "rejected-retryable",
      fail: (input) => ({ status: "rejected", inputId: input.inputId, retryable: true, reason: "compaction busy" }),
    },
    {
      name: "thrown-error",
      fail: () => { throw new Error("transient RPC exception"); },
    },
  ];
  for (const mode of failureModes) {
    const modeTag = mode.name.replace(/-/g, "");
    const agentId = `cli_coalesceMode${modeTag}A1`;
    const { root, store } = makeStore(`larkin-coalesce-mode-${mode.name}-`, agentId);
    const scheduler = new FakeScheduler();
    const session = new FakeSession();
    const attempts = [];
    let failing = false;
    session.nextPrompt = (input) => {
      attempts.push({ at: scheduler.now(), text: input.text });
      if (failing) return mode.fail(input);
      return { status: "accepted", inputId: input.inputId };
    };
    const host = createRuntimeHost({
      adapterFor: () => ({ id: "codex", capabilities: {}, async createSession() { return session; } }),
      promptBuilder: new ContextPromptBuilder(),
      stateStoreFor: () => store,
      coalescePolicy: { delayMs: 0 },
      coalesceScheduler: scheduler,
      turnEndRetryPolicy: { baseDelayMs: 1_000, maxDelayMs: 2_000, maxAttempts: 1 },
      turnEndRetryScheduler: scheduler,
      watchdogPolicy: { initTimeoutMs: 60_000 },
      retryPolicy: { baseDelayMs: 5 },
    });
    const config = { agentId, name: agentId, runtime: "codex", model: "default", workspaceDir: root, stateDir: store.paths.root };
    try {
      await host.start([config]);
      const msgA = { message_id: `om_${mode.name}_a`, chat_id: `oc_${mode.name}_a`, content: "a", wake: true };
      store.appendCanonicalInboxOnce(msgA);
      assert.equal((await host.deliver(agentId, msgA)).status, "accepted");
      session.emit({ type: "turn-start", turnId: `${mode.name}-a-0` });
      session.emit({ type: "turn-end", turnId: `${mode.name}-a-0` });
      const deadlineA = scheduler.now() + 1_000;

      // 500ms later, Topic B fails to consume and enters backoff due at deadlineA + 500.
      await scheduler.advance(500);
      const msgB = { message_id: `om_${mode.name}_b`, chat_id: `oc_${mode.name}_b`, content: "b", wake: true };
      store.appendCanonicalInboxOnce(msgB);
      assert.equal((await host.deliver(agentId, msgB)).status, "accepted");
      session.emit({ type: "turn-start", turnId: `${mode.name}-b-0` });
      session.emit({ type: "turn-end", turnId: `${mode.name}-b-0` });
      const deadlineB = scheduler.now() + 1_000;

      // Failure mode triggers only at deadlineA; Topic A backs off by +1000ms while Topic B still fires at deadlineB (+500ms).
      failing = true;
      await scheduler.advance(500);
      assert.equal(attempts.filter((item) => item.at === deadlineA).length, 1, `${mode.name}: at most one attempt at deadlineA`);
      const rowA1 = store.readJson("runtimeDeliveries", { records: [] }).records.find((r) => r.messageId === msgA.message_id);
      assert.equal(rowA1?.submitRetryAttempts, 1, `${mode.name}: submitRetryAttempts increments`);
      assert.equal(rowA1?.turnEndRetryAttempts, 1, `${mode.name}: turnEndRetryAttempts stays unchanged`);
      assert.equal(Date.parse(rowA1?.retryNotBefore ?? ""), deadlineA + 1_000, `${mode.name}: future non-zero backoff`);

      // Fault clears before deadlineB -> Topic B fires right on schedule at deadlineB.
      failing = false;
      await scheduler.advance(500);
      assert.equal(attempts.filter((item) => item.at === deadlineB).length, 1, `${mode.name}: Topic B fires on schedule`);
      assert.match(attempts.at(-1).text, new RegExp(`chat:oc_${mode.name}_b`));
      session.emit({ type: "turn-start", turnId: `${mode.name}-b-1` });
      store.pollInbox({ target: `chat:oc_${mode.name}_b` });
      session.emit({ type: "turn-end", turnId: `${mode.name}-b-1` });
      await new Promise((resolve) => setImmediate(resolve));

      // Topic A still waits for its +1000ms backoff (500ms remaining) and then recovers automatically without any new inbound event.
      assert.equal(
        store.readJson("runtimeDeliveries", { records: [] }).records.find((r) => r.messageId === msgA.message_id)?.status,
        "pending",
        `${mode.name}: Topic A waits for its backoff deadline`,
      );
      await scheduler.advance(500);
      assert.equal(
        store.readJson("runtimeDeliveries", { records: [] }).records.find((r) => r.messageId === msgA.message_id)?.status,
        "accepted",
        `${mode.name}: Topic A recovers automatically at its backoff deadline`,
      );
      assert.match(attempts.at(-1).text, new RegExp(`chat:oc_${mode.name}_a`));
      assert.deepEqual(store.pollInbox({ target: `chat:oc_${mode.name}_a` }).envelopes.map((r) => r.message_id), [msgA.message_id]);
    } finally {
      await host.shutdown(`${mode.name} failure mode test complete`);
      fs.rmSync(root, { recursive: true, force: true });
    }
  }
});
