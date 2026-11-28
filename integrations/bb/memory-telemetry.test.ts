import { createFakePluginHost, makeThreadResponse } from "@get-bb/plugin-sdk/testing";
import { afterEach, expect, test, vi } from "vitest";
import type { CortexRunner } from "./cli";
import { createMemoryTracker } from "./memory";
import { createMemoryTelemetry, TELEMETRY_MIGRATIONS } from "./memory-telemetry";
import { DAY_MS, type RecallFacts } from "./memory-telemetry-report";
import { createCortexState } from "./state";
import { type EventRow, registerMemoryTurns } from "./turns";

const THREAD = "thr_synthetic01";
const request = { shape: "first", initiator: "user", child: false, steerable: true } as const;
const read: RecallFacts = { shape: "task", outcome: "read_ok", cliStarted: true, scoped: false, ids: [7] };

const disposers: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const dispose of disposers.splice(0).reverse()) await dispose();
  vi.useRealTimers();
});

function setup(threads?: number) {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  const { bb, harness } = createFakePluginHost({ pluginId: "cortex" });
  disposers.push(() => harness.lifecycle.dispose());
  const db = bb.storage.database();
  bb.storage.migrate(db, TELEMETRY_MIGRATIONS);
  let clock = 60 * DAY_MS;
  const now = () => clock;
  const limits = { buffer: 4, rows: 6, flushMs: 20, maintenanceMs: 100, ...(threads === undefined ? {} : { threads }) };
  const make = () => createMemoryTelemetry(db, { now, limits });
  const telemetry = make();
  const rows = () => db.prepare("SELECT payload FROM cortex_memory_events ORDER BY id").pluck().all().map(row => JSON.parse(String(row)));
  return { bb, harness, telemetry, db, make, rows, tick: () => vi.advanceTimersByTime(20), clock: (by: number) => { clock += by; } };
}

function activeSetup() {
  const s = setup(3);
  const restrictedId = "thr_synthrestricted";
  const recorded = new Map<string, EventRow[] | (() => Promise<EventRow[]>)>();
  s.harness.sdk.stub("threads.events.list", async ({ threadId }) => {
    const value = recorded.get(threadId);
    return (typeof value === "function" ? await value() : value ?? []) as never;
  });
  const runner: CortexRunner = { binary: "fixture", run: async (_args, schema) => schema.parse({ hits: [], hitsText: "" }), text: async () => "" };
  registerMemoryTurns(s.bb, {
    runner,
    state: { ...createCortexState(s.bb, runner), locate: async () => ({ projectId: "proj_synthetic", cwd: null }) },
    tracker: createMemoryTracker(3), telemetry: s.telemetry, checkpoints: false,
    restricted: thread => thread.id === restrictedId, publish: () => {}, modeOf: async () => "write",
  });
  s.telemetry.setEnabled(true);
  s.telemetry.setFeedbackEnabled(true);
  const requestRow = (seq: number): EventRow => ({ seq, type: "client/turn/requested", createdAt: Date.now(), data: {
    target: { kind: "thread-start" }, initiator: "user", input: [{ type: "text", text: "synthetic observation" }],
  } });
  return { ...s, recorded, restrictedId, requestRow,
    active: (id: string, visibility: "visible" | "hidden" = "visible") => s.harness.behavior.emitThreadEvent("thread.active", {
      thread: makeThreadResponse({ id, status: "active", providerId: "pi", visibility }),
    }),
  };
}

test("writes only deferred typed metadata, drops pending/in-flight work on off, and preserves older rows", () => {
  const { telemetry: t, rows, tick, make } = setup();
  expect(t.observe(THREAD, 1, request)).toBeUndefined();
  tick();
  expect(rows()).toEqual([]);
  t.setEnabled(true);
  const seen = t.observe(THREAD, 1, { ...request, untrusted: "not stored" } as typeof request)!;
  seen.decision("off", "off");
  expect(rows()).toEqual([]);
  tick();
  expect(rows()).toMatchObject([{ kind: "request", decision: "off", seq: 1, thread: expect.stringMatching(/^[a-f0-9]{64}$/) }]);
  const key = rows()[0].thread;
  expect(JSON.stringify(rows())).not.toMatch(/thr_synthetic01|untrusted|not stored/);
  const inflight = t.recall(THREAD);
  t.observe(THREAD, 2, request)?.decision("write", "eligible");
  t.setEnabled(false);
  t.setEnabled(true);
  inflight?.(read);
  tick();
  t.dispose();
  expect(rows()).toHaveLength(1);

  const reloaded = make();
  reloaded.setEnabled(true);
  reloaded.observe(THREAD, 1, request)?.decision("off", "off");
  reloaded.observe(THREAD, 3, request)?.decision("off", "off");
  reloaded.dispose();
  expect(rows().map(row => [row.seq, row.thread])).toEqual([[1, key], [3, key]]);
});

test("rolls back a failed batch, reports losses and prunes by row cap and age", () => {
  const { telemetry: t, db, rows, tick, clock } = setup();
  t.setEnabled(true);
  db.exec("CREATE TRIGGER fail_synthetic BEFORE INSERT ON cortex_memory_events WHEN NEW.request_seq = 2 BEGIN SELECT RAISE(ABORT, 'synthetic failure'); END");
  for (let seq = 1; seq <= 5; seq++) t.observe(THREAD, seq, request)?.decision("read", "eligible");
  tick();
  expect(rows()).toEqual([]);
  expect(t.report().health).toMatchObject({ bufferDropped: 1, storageDropped: 4, storageErrors: 1 });
  db.exec("DROP TRIGGER fail_synthetic");
  for (let seq = 6; seq < 14; seq++) {
    t.observe(THREAD, seq, request)?.decision("read", "eligible");
    if (seq === 9 || seq === 13) tick();
  }
  expect(rows().map(row => row.seq)).toEqual([8, 9, 10, 11, 12, 13]);
  expect(t.report().health.capPruned).toBe(2);
  clock(91 * DAY_MS);
  vi.advanceTimersByTime(100);
  expect(rows()).toEqual([]);
  t.dispose();
});

test("a replacement collector recovers when disposal commits the old instance's key first", () => {
  const { telemetry: old, rows, make } = setup();
  old.setEnabled(true);
  old.observe(THREAD, 1, request)?.decision("write", "eligible");
  const replacement = make();
  replacement.setEnabled(true);
  const stale = replacement.recall(THREAD);
  old.dispose();
  replacement.observe(THREAD, 2, request)?.decision("write", "eligible");
  vi.advanceTimersByTime(20);
  expect(replacement.report().health).toMatchObject({ storageDropped: 1, storageErrors: 1 });

  stale?.(read);
  replacement.observe(THREAD, 3, request)?.decision("read", "eligible");
  replacement.dispose();
  expect(rows().map(row => row.seq)).toEqual([1, 3]);
  expect(rows()[0].thread).toBe(rows()[1].thread);
});

test("age maintenance runs on disabled startup and stays active while collecting is off", () => {
  const { telemetry: t, db, make, rows, tick, clock } = setup();
  t.setEnabled(true);
  t.observe(THREAD, 1, request)?.decision("read", "eligible");
  t.dispose();
  expect(rows()).toHaveLength(1);
  clock(91 * DAY_MS);
  const disabled = make();
  expect(disabled.report()).toMatchObject({ enabled: false, coverage: { retainedEvents: 0 } });
  expect(rows()).toHaveLength(1);
  tick();
  expect(rows()).toEqual([]);

  disabled.setEnabled(true);
  disabled.observe(THREAD, 2, request)?.decision("read", "eligible");
  tick();
  disabled.observe(THREAD, 3, request)?.decision("read", "eligible");
  disabled.setEnabled(false);
  db.exec("CREATE TRIGGER unexpected_write BEFORE INSERT ON cortex_memory_events BEGIN SELECT RAISE(ABORT, 'unexpected insert'); END");
  clock(91 * DAY_MS);
  vi.advanceTimersByTime(100);
  expect(rows()).toEqual([]);
  expect(disabled.report().health).toMatchObject({ storageErrors: 0, storageDropped: 0 });
  disabled.dispose();
});

test("90-day default retains the boundary and reports independent inclusive 7/30/90-day slices", () => {
  const { telemetry: t, rows, tick, clock } = setup();
  t.setEnabled(true);
  let offset = 0;
  [0, 60 * DAY_MS - 1, 60 * DAY_MS, 83 * DAY_MS - 1, 83 * DAY_MS, 90 * DAY_MS].forEach((at, index) => {
    clock(at - offset);
    offset = at;
    t.observe(THREAD, index + 1, request)?.decision("read", "off");
    tick();
  });
  expect(rows()).toHaveLength(6);
  expect(t.report()).toMatchObject({ coverage: { periodDays: 7, retentionDays: 90, windowStartMs: 143 * DAY_MS,
    retentionLimited: false, retainedEvents: 2 } });
  expect(t.report(30)).toMatchObject({ coverage: { periodDays: 30, windowStartMs: 120 * DAY_MS, retainedEvents: 4 } });
  expect(t.report(90)).toMatchObject({ coverage: { periodDays: 90, windowStartMs: 60 * DAY_MS,
    firstRetainedEventAtMs: 60 * DAY_MS, retainedEvents: 6 } });
  clock(1);
  vi.advanceTimersByTime(120);
  expect(rows().map(row => row.seq)).toEqual([2, 3, 4, 5, 6]);
  t.dispose();
});

test("capacity loss survives reload and is scoped to the requested window", () => {
  const { telemetry: t, tick, make, clock } = setup();
  t.setEnabled(true);
  for (let seq = 1; seq <= 7; seq++) {
    t.observe(THREAD, seq, request)?.decision("read", "off");
    tick();
  }
  expect(t.report(90)).toMatchObject({ coverage: { capacityLimited: true, capacityPrunedThroughMs: 60 * DAY_MS, rowLimit: 6 } });
  t.dispose();
  clock(8 * DAY_MS);
  const replacement = make();
  expect(replacement.report(7)).toMatchObject({ coverage: { capacityLimited: false } });
  expect(replacement.report(30)).toMatchObject({ coverage: { capacityLimited: true, capacityPrunedThroughMs: 60 * DAY_MS } });
  expect(replacement.report(30).health.capPruned).toBe(0);
  replacement.dispose();
});

test("keeps valid samples when stored rows cannot be decoded or have a future timestamp", () => {
  const { telemetry: t, db, rows, tick } = setup();
  t.setEnabled(true);
  t.observe(THREAD, 1, request)?.decision("write", "eligible");
  tick();
  const event = rows()[0];
  const insert = db.prepare("INSERT INTO cortex_memory_events (at_ms, thread_key, request_seq, payload) VALUES (?, ?, NULL, ?)");
  insert.run(event.at, event.thread, "{ unreadable");
  insert.run(event.at, event.thread, JSON.stringify({ ...event, decision: "future_reason" }));
  insert.run(event.at + 500, event.thread, JSON.stringify({ ...event, at: event.at + 500 }));
  expect(t.report()).toMatchObject({
    requests: { observed: 1 },
    coverage: { retainedEvents: 1, unreadableRowsSkipped: 2, futureRowsSkipped: 1 },
  });
  t.dispose();
});

test("retains an older observed request with unknown position, without reassigning the active request", () => {
  const { telemetry: t, rows, tick } = setup();
  t.setEnabled(true);
  t.observe(THREAD, 5, request)?.decision("write", "eligible");
  t.observe(THREAD, 3, request)?.decision("write", "eligible");
  t.recall(THREAD)?.(read);
  tick();
  expect(rows()).toMatchObject([
    { kind: "request", seq: 5, index: 1 },
    { kind: "request", seq: 3, index: null },
    { kind: "recall", seq: 5, index: 1 },
  ]);
  expect(t.report().health.invalidDropped).toBe(0);
  t.dispose();
});

test("legacy listings and actions with pruned request links do not inflate per-request or read counts", () => {
  const { telemetry: t, tick } = setup();
  t.setEnabled(true);
  const observed = t.observe(THREAD, 1, request)!;
  observed.decision("read", "eligible");
  observed.lookup()?.({ outcome: "steer_sent", cliStarted: true, hitCount: 1, hits: [{ id: 7 }] });
  t.recall(THREAD)?.({ ...read, shape: "search" });
  t.recall(THREAD)?.(read);
  tick();
  for (const seq of [2, 3, 4]) t.observe(THREAD, seq, request)?.decision("read", "eligible");
  tick();
  expect(t.report()).toMatchObject({
    requests: { observed: 3, ordinaryLookupEligibleWithTerminal: 0 },
    lookups: { terminalActions: 1, distinctRequestsWithTerminal: 1, terminalActionsWithoutRetainedRequest: 1,
      ordinaryHitSteers: { sentRequests: 1, sentRetainedEligibleRequests: 0, sentTaskRefsWithLaterRead: 1 } },
    recalls: { attempts: 2, taskReads: 1, searchListings: 1, repeatTaskReads: 0, attemptsMissingRetainedRequest: 2, correlatedAttempts: 0 },
    cadence: { taskReads: { threadsWithOne: 1, threadsWithTwoOrMore: 0 },
      attempts: { gapsMissingRetainedRequest: 1, observedRequestGaps: { samples: 0, missing: 1 } } },
  });
  t.dispose();
});

test("an off interval has unknown coverage and cannot bridge a gap", () => {
  const { telemetry: t, tick, clock } = setup();
  t.setEnabled(true);
  t.observe(THREAD, 1, request)?.decision("read", "eligible");
  t.recall(THREAD)?.(read);
  tick();
  clock(500);
  t.setEnabled(false);
  clock(500);
  expect(t.report()).toMatchObject({ enabled: false, coverage: {
    windowEndMs: 60 * DAY_MS + 1000, firstRetainedEventAtMs: 60 * DAY_MS, lastRetainedEventAtMs: 60 * DAY_MS,
    continuousCoverageKnown: false, enabledSinceThisLoadMs: null,
  } });
  t.setEnabled(true);
  t.observe(THREAD, 50, request)?.decision("read", "eligible");
  t.recall(THREAD)?.(read);
  t.observe("thr_synthetic02", 1, request)?.decision("read", "eligible");
  t.recall("thr_synthetic02")?.(read);
  tick();
  expect(t.report()).toMatchObject({
    coverage: { enabledSinceThisLoadMs: 60 * DAY_MS + 1000, continuousCoverageKnown: false },
    threads: { withObservedRequest: 2, observedRequestAttemptCounts: { zeroRecorded: 0, oneRecorded: 1, twoOrMoreRecorded: 1 } },
    cadence: { taskReads: { threadsWithOne: 1, threadsWithTwoOrMore: 1, gapsAcrossSegments: 1,
      wallMs: { samples: 0, missing: 1 }, observedRequestGaps: { samples: 0, missing: 1 } } },
  });
  t.dispose();
});

test("unobserved, hidden and restricted feedback notifications neither evict nor refresh ordinary request state", async () => {
  const s = activeSetup();
  const t = s.telemetry;
  s.recorded.set(THREAD, [s.requestRow(1)]);
  await s.active(THREAD);
  const original = t.feedbackRequest(THREAD)!;
  original.read(7);
  const stale = original.report({ task_id: 7, disposition: "helped" });
  t.recall(THREAD)?.(read);
  s.tick();

  s.recorded.set("thr_synthhidden", [s.requestRow(1)]);
  await s.active("thr_synthhidden", "hidden");
  await s.active(s.restrictedId);
  await s.active("thr_synthunobserved");
  expect(t.feedbackRequest(THREAD)).toBeDefined();

  s.recorded.delete(THREAD);
  await s.active(THREAD);
  stale?.();
  expect(t.feedbackRequest(THREAD)).toBeUndefined();
  s.recorded.set(THREAD, [s.requestRow(2)]);
  await s.active(THREAD);
  t.recall(THREAD)?.(read);
  s.tick();

  const recalls = s.rows().filter(row => row.kind === "recall");
  expect(recalls.map(row => row.index)).toEqual([1, 2]);
  expect(new Set(recalls.map(row => row.segment)).size).toBe(1);
  expect(t.report()).toMatchObject({ feedback: { recordedReports: 0 }, cadence: {
    attempts: { gapsAcrossSegments: 0, observedRequestGaps: { samples: 1, p50: 1 } },
  } });
  t.dispose();
});

test("an unobserved activation does not refresh an existing cursor's eviction order", async () => {
  const s = activeSetup();
  const t = s.telemetry;
  s.recorded.set(THREAD, [s.requestRow(1)]);
  await s.active(THREAD);
  for (const id of ["thr_synthcursor1", "thr_synthcursor2"]) t.observe(id, 1, request)?.decision("read", "off");
  s.tick();
  s.recorded.delete(THREAD);
  await s.active(THREAD);
  expect(t.feedbackRequest(THREAD)).toBeUndefined();
  t.observe("thr_synthcursor3", 1, request)?.decision("read", "off");
  t.recall(THREAD)?.(read);
  s.tick();
  expect(s.rows().at(-1)).toMatchObject({ kind: "recall", seq: null, index: null });
  t.dispose();
});

test.each(["unobserved notification", "collection toggle", "feedback toggle"])("a first delayed feedback observation cannot bind after %s", async reason => {
  const s = activeSetup();
  let entered!: () => void;
  const enteredList = new Promise<void>(resolve => { entered = resolve; });
  let release!: (rows: EventRow[]) => void;
  s.recorded.set(THREAD, () => new Promise(resolve => { release = resolve; entered(); }));
  const originalRow = s.requestRow(1);
  const pending = s.active(THREAD);
  await enteredList;
  if (reason === "unobserved notification") {
    s.recorded.delete(THREAD);
    await s.active(THREAD);
  } else if (reason === "collection toggle") {
    s.telemetry.setEnabled(false);
    s.telemetry.setEnabled(true);
  } else {
    s.telemetry.setFeedbackEnabled(false);
    s.telemetry.setFeedbackEnabled(true);
  }
  release([originalRow]);
  await pending;
  s.tick();
  expect(s.rows()).toMatchObject([{ kind: "request", seq: 1 }, { kind: "lookup", seq: 1 }]);
  expect(s.telemetry.feedbackRequest(THREAD)).toBeUndefined();
  s.telemetry.dispose();
});

test("feedback opt-out discards queued reports without dropping ordinary telemetry", () => {
  const { telemetry: t, tick, rows } = setup();
  t.setEnabled(true);
  t.setFeedbackEnabled(true);
  const activation = t.beginFeedbackRequest(THREAD)!;
  const observed = t.observe(THREAD, 1, request, "visible_root")!;
  observed.decision("write", "eligible");
  observed.bindFeedback(activation);
  const active = t.feedbackRequest(THREAD)!;
  active.read(7);
  active.report({ task_id: 7, disposition: "unsure" })?.();
  expect(t.report().health.buffered).toBe(2);
  t.setFeedbackEnabled(false);
  t.setFeedbackEnabled(true);
  tick();
  expect(rows().map(row => row.kind)).toEqual(["request"]);
  expect(t.feedbackRequest(THREAD)).toBeUndefined();
  expect(t.report().feedback.recordedReports).toBe(0);
  t.dispose();
});

test("retained feedback deduplicates by request across collector reloads", () => {
  const { telemetry: t, tick, rows, make } = setup();
  const observeAndReport = (instance: typeof t) => {
    instance.setEnabled(true);
    instance.setFeedbackEnabled(true);
    const activation = instance.beginFeedbackRequest(THREAD)!;
    const observed = instance.observe(THREAD, 1, request, "visible_root")!;
    observed.decision("write", "eligible");
    observed.bindFeedback(activation);
    const active = instance.feedbackRequest(THREAD)!;
    active.read(7);
    active.report({ task_id: 7, disposition: "helped" })?.();
    tick();
  };
  observeAndReport(t);
  t.dispose();
  const next = make();
  observeAndReport(next);
  expect(rows().map(row => [row.kind, row.seq])).toEqual([["request", 1], ["feedback", 1]]);
  expect(next.report()).toMatchObject({
    requests: { observed: 1 }, recalls: { attempts: 0 }, feedback: { recordedReports: 1, byDisposition: { helped: 1 } },
  });
  next.dispose();
});

test("recall gaps use invocation order, observed-request coverage and same-thread grouping", () => {
  const { telemetry: t, tick, clock, rows } = setup();
  t.setEnabled(true);
  expect(t.report()).toMatchObject({
    requests: { observed: 0 }, recalls: { correlatedAttemptsPerObservedRequest: null },
    coverage: { windowStartMs: 53 * DAY_MS, windowEndMs: 60 * DAY_MS, firstRetainedEventAtMs: null, lastRetainedEventAtMs: null,
      retainedEvents: 0, continuousCoverageKnown: false, enabledSinceThisLoadMs: 60 * DAY_MS },
  });
  t.observe(THREAD, 1, request)?.decision("write", "eligible");
  t.observe("thr_synthetic02", 1, request)?.decision("read", "eligible");
  const first = t.recall(THREAD);
  tick();
  clock(80);
  t.observe(THREAD, 50, request)?.decision("write", "eligible");
  t.recall(THREAD)?.(read);
  first?.(read);
  tick();
  clock(-30);
  t.endRequest(THREAD);
  t.recall(THREAD)?.({ ...read, outcome: "error", ids: [] });
  tick();
  expect(rows().filter(row => row.kind === "recall").map(row => row.seq)).toEqual([50, 1, null]);
  clock(30);
  expect(t.report()).toMatchObject({
    requests: { observed: 3, ordinaryLookupEligible: 3, ordinaryLookupEligibleWithoutTerminal: 3 },
    threads: { withRetainedEvents: 2, withObservedRequest: 2,
      observedRequestAttemptCounts: { zeroRecorded: 1, oneRecorded: 0, twoOrMoreRecorded: 1 } },
    coverage: { firstRetainedEventAtMs: 60 * DAY_MS, lastRetainedEventAtMs: 60 * DAY_MS + 80, retainedEvents: 6, continuousCoverageKnown: false },
    recalls: { attempts: 3, taskReads: 2, correlatedAttempts: 2, attemptsWithoutRequestContext: 1,
      attemptsMissingRetainedRequest: 0, repeatTaskReads: 1, revisionUnknown: 1 },
    cadence: {
      attempts: { wallMs: { samples: 1, missing: 1, p50: 80 }, observedRequestGaps: { samples: 1, missing: 1, p50: 1 } },
      taskReads: { wallMs: { samples: 1, missing: 0, p50: 80 }, observedRequestGaps: { samples: 1, missing: 0, p50: 1 } },
    },
  });
  t.dispose();
});
