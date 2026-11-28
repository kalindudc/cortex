import { createHmac, randomBytes, randomInt } from "node:crypto";
import { type BbPluginApi, defineRpcContract } from "@get-bb/plugin-sdk";
import { z } from "zod";
import type { MemoryMode } from "./memory";
import {
  DAY_MS,
  DEFAULT_TELEMETRY_PERIOD_DAYS,
  type LookupFacts,
  type MemoryFeedback,
  type RecallFacts,
  type RequestDecision,
  type RequestShape,
  summarizeTelemetry,
  TELEMETRY_RETENTION,
  TASKS_PER_EVENT,
  type TelemetryEvent,
  type ThreadAudience,
  telemetryEvent,
  telemetryPeriodDaysSchema,
  telemetryRetentionDaysSchema,
  telemetrySummarySchema,
} from "./memory-telemetry-report";

export const TELEMETRY_MIGRATIONS = [
  "CREATE TABLE IF NOT EXISTS cortex_memory_events (id INTEGER PRIMARY KEY, at_ms INTEGER NOT NULL, thread_key TEXT NOT NULL, request_seq INTEGER, payload TEXT NOT NULL, UNIQUE(thread_key, request_seq))",
  "CREATE INDEX IF NOT EXISTS cortex_memory_events_age ON cortex_memory_events (at_ms)",
  "CREATE TABLE IF NOT EXISTS cortex_memory_telemetry_key (id INTEGER PRIMARY KEY CHECK (id = 1), salt TEXT NOT NULL)",
  "CREATE TABLE IF NOT EXISTS cortex_memory_capacity (id INTEGER PRIMARY KEY CHECK (id = 1), newest_pruned_at_ms INTEGER NOT NULL)",
];

const DEFAULT_LIMITS = { buffer: 256, rows: 10_000, threads: 500, flushMs: 250, maintenanceMs: 60 * 60_000 };
const rpcContract = defineRpcContract({
  memoryTelemetrySummary: {
    input: z.union([z.null(), z.strictObject({ days: telemetryPeriodDaysSchema })]),
    output: telemetrySummarySchema,
  },
});

export function registerMemoryTelemetry(bb: BbPluginApi) {
  const telemetry = createMemoryTelemetry(bb.storage.database());
  bb.rpc.register(rpcContract, {
    memoryTelemetrySummary: (input, { experimental_caller }) => {
      if (experimental_caller.kind !== "client") throw new Error("Memory telemetry is for BB clients only.");
      return telemetry.report(input?.days);
    },
  }, { experimental_discoverable: false });
  bb.onDispose(telemetry.dispose);
  return telemetry;
}

type Database = ReturnType<BbPluginApi["storage"]["database"]>;
type Position = { thread: string; segment: number; seq: number; index: number | null };
type ObservedMode = MemoryMode | "unknown";
type FeedbackObservation = { thread: string; generation: number; feedbackGeneration: number };
type FeedbackRequest = { position: Position; readIds: Set<number>; reported: boolean };
type Cursor = {
  segment: number; last: number; index: number; active: boolean; mode: ObservedMode; audience: ThreadAudience;
  feedback?: FeedbackRequest;
};
type EventKind = TelemetryEvent["kind"];
const emptyHealth = () => ({ bufferDropped: 0, invalidDropped: 0, storageDropped: 0, storageErrors: 0, capPruned: 0 });

export function createMemoryTelemetry(
  db: Database,
  options: { now?: () => number; limits?: Partial<typeof DEFAULT_LIMITS> } = {},
) {
  const now = options.now ?? Date.now;
  const limits = { ...DEFAULT_LIMITS, ...options.limits };
  const cursors = new Map<string, Cursor>();
  const health = emptyHealth();
  let queue: TelemetryEvent[] = [];
  let salt: Buffer | null = null;
  let saltPersisted = false;
  let enabled = false;
  let feedbackEnabled = false;
  let feedbackGeneration = 0;
  let retentionDays: number = TELEMETRY_RETENTION.default;
  let enabledSinceThisLoadMs: number | null = null;
  let disposed = false;
  let generation = 0;
  let order = 0;
  let flushTimer: ReturnType<typeof setTimeout> | undefined;
  let maintenance: ReturnType<typeof setTimeout> | undefined;

  function ensureSalt(): void {
    if (salt !== null) return;
    try {
      const row = db.prepare("SELECT salt FROM cortex_memory_telemetry_key WHERE id = 1").pluck().get();
      if (row !== undefined && (typeof row !== "string" || !/^[a-f0-9]{64}$/.test(row))) throw new Error("Invalid telemetry key");
      salt = row === undefined ? randomBytes(32) : Buffer.from(row, "hex");
      saltPersisted = row !== undefined;
    } catch {
      health.storageErrors++;
    }
  }

  function prune(): number {
    const till = now();
    const cutoff = till - retentionDays * DAY_MS;
    db.prepare("DELETE FROM cortex_memory_events WHERE at_ms < ?").run(cutoff);
    db.prepare("DELETE FROM cortex_memory_capacity WHERE newest_pruned_at_ms < ?").run(cutoff);
    const lastExcessId = db.prepare("SELECT id FROM cortex_memory_events ORDER BY id DESC LIMIT 1 OFFSET ?")
      .pluck().get(limits.rows) as number | undefined;
    if (lastExcessId === undefined) return 0;
    const newestPrunedAt = db.prepare("SELECT max(at_ms) FROM cortex_memory_events WHERE id <= ? AND at_ms <= ?")
      .pluck().get(lastExcessId, till) as number | null;
    const pruned = db.prepare("DELETE FROM cortex_memory_events WHERE id <= ?").run(lastExcessId).changes;
    // Remember loss after reload without keeping any deleted activity row or a future timestamp.
    if (newestPrunedAt !== null) {
      db.prepare(`INSERT INTO cortex_memory_capacity VALUES (1, ?)
        ON CONFLICT(id) DO UPDATE SET newest_pruned_at_ms = max(newest_pruned_at_ms, excluded.newest_pruned_at_ms)`)
        .run(newestPrunedAt);
    }
    return pruned;
  }

  function flush(): void {
    if (flushTimer !== undefined) clearTimeout(flushTimer);
    flushTimer = undefined;
    if (!enabled) return;
    const batch = queue;
    queue = [];
    ensureSalt();
    let keyChanged = false;
    try {
      const pruned = db.transaction(() => {
        if (batch.length > 0) {
          if (salt === null) throw new Error("Missing telemetry key");
          const encoded = salt.toString("hex");
          const stored = db.prepare("SELECT salt FROM cortex_memory_telemetry_key WHERE id = 1").pluck().get();
          if (stored === undefined && !saltPersisted) {
            db.prepare("INSERT INTO cortex_memory_telemetry_key VALUES (1, ?)").run(encoded);
          } else if (stored !== encoded) {
            keyChanged = true;
            throw new Error("Telemetry key changed");
          }
          const put = db.prepare(`INSERT INTO cortex_memory_events (at_ms, thread_key, request_seq, payload) VALUES (?, ?, ?, ?)
            ON CONFLICT(thread_key, request_seq) DO NOTHING`);
          for (const event of batch) {
            // Negative keys reserve a second deduplication slot per request without changing the saved event sequence.
            const dedupKey = event.kind === "request" ? event.seq : event.kind === "feedback" ? -BigInt(event.seq) - 1n : null;
            put.run(event.at, event.thread, dedupKey, JSON.stringify(event));
          }
        }
        return prune();
      })();
      if (batch.length > 0) saltPersisted = true;
      health.capPruned += pruned;
    } catch {
      health.storageErrors++;
      health.storageDropped += batch.length;
      if (keyChanged) {
        // A replacement instance can start before the old one flushes. Never persist a batch under the wrong key.
        resetPending();
        salt = null;
        saltPersisted = false;
        ensureSalt();
      }
    }
  }

  function scheduleFlush(): void {
    flushTimer ??= setTimeout(flush, limits.flushMs).unref();
  }

  function scheduleMaintenance(delay: number): void {
    if (maintenance !== undefined) clearTimeout(maintenance);
    maintenance = setTimeout(() => {
      maintenance = undefined;
      if (disposed) return;
      // Retention still expires saved rows after opt-out. This path never inserts an event or a key.
      try {
        health.capPruned += db.transaction(prune)();
      } catch {
        health.storageErrors++;
      }
      if (enabled) ensureSalt();
      scheduleMaintenance(limits.maintenanceMs);
    }, delay).unref();
  }

  function resetPending(): void {
    generation++;
    queue = [];
    cursors.clear();
    if (flushTimer !== undefined) clearTimeout(flushTimer);
    flushTimer = undefined;
  }

  function record(event: unknown, captured: number): void {
    if (!enabled || captured !== generation) return;
    const parsed = telemetryEvent.safeParse(event);
    if (!parsed.success) {
      health.invalidDropped++;
      return;
    }
    if (queue.length >= limits.buffer) {
      health.bufferDropped++;
      return;
    }
    queue.push(parsed.data);
    scheduleFlush();
  }

  function key(threadId: string): string | null {
    if (!enabled) return null;
    if (salt === null) {
      health.storageDropped++;
      return null;
    }
    return createHmac("sha256", salt).update(threadId).digest("hex");
  }

  function cursor(thread: string): Cursor {
    const entry: Cursor = cursors.get(thread) ?? {
      segment: randomInt(2 ** 48 - 1), last: -1, index: 0, active: false, mode: "unknown", audience: "unknown",
    };
    cursors.delete(thread);
    cursors.set(thread, entry);
    if (cursors.size > limits.threads) {
      const oldest = cursors.keys().next().value;
      if (oldest !== undefined) cursors.delete(oldest);
    }
    return entry;
  }

  function stamp(kind: EventKind) {
    return { kind, at: now(), order: ++order };
  }

  function timed() {
    const start = performance.now();
    return () => {
      const elapsed = Math.round(performance.now() - start);
      return Number.isSafeInteger(elapsed) && elapsed >= 0 ? elapsed : null;
    };
  }

  scheduleMaintenance(limits.flushMs);
  return {
    setRetentionDays(value: number) {
      const next = telemetryRetentionDaysSchema.safeParse(value);
      const days = next.success ? next.data : TELEMETRY_RETENTION.default;
      if (disposed || days === retentionDays) return;
      retentionDays = days;
      scheduleMaintenance(limits.flushMs);
    },
    setEnabled(next: boolean) {
      if (disposed || next === enabled) return;
      enabled = next;
      enabledSinceThisLoadMs = enabled ? now() : null;
      if (enabled) ensureSalt();
      else resetPending();
    },
    setFeedbackEnabled(next: boolean) {
      if (disposed || next === feedbackEnabled) return;
      feedbackEnabled = next;
      feedbackGeneration++;
      if (!next) {
        for (const entry of cursors.values()) delete entry.feedback;
        queue = queue.filter(event => event.kind !== "feedback");
      }
    },
    beginFeedbackRequest(threadId: string): FeedbackObservation | undefined {
      if (!feedbackEnabled || !enabled || salt === null) return;
      const thread = createHmac("sha256", salt).update(threadId).digest("hex");
      const entry = cursors.get(thread);
      // A lifecycle notice is not a request observation and must not touch ordinary LRU recency.
      if (entry) delete entry.feedback;
      return { thread, generation, feedbackGeneration };
    },
    feedbackRequest(threadId: string) {
      if (!feedbackEnabled) return;
      const thread = key(threadId);
      if (thread === null) return;
      const entry = cursors.get(thread);
      const turn = entry?.feedback;
      if (!turn) return;
      const { position } = turn;
      const current = () => cursors.get(thread)?.feedback === turn && entry?.active === true &&
        entry.audience !== "hidden" && entry.last === position.seq && entry.mode !== "off" && !turn.reported;
      if (!current()) return;
      return {
        read(id: number) {
          if (current() && turn.readIds.size < TASKS_PER_EVENT) turn.readIds.add(id);
        },
        report(input: MemoryFeedback) {
          if (!turn.readIds.has(input.task_id)) return;
          return () => {
            if (!current()) return;
            turn.reported = true;
            record({ ...stamp("feedback"), ...position, disposition: input.disposition, via: "explicit_read" }, generation);
          };
        },
      };
    },
    noteAudience(threadId: string, audience: ThreadAudience) {
      if (!enabled || salt === null || audience === "unknown") return;
      const thread = key(threadId);
      if (thread === null) return;
      const entry = cursor(thread);
      entry.audience = audience;
      if (audience === "hidden") {
        entry.active = false;
        delete entry.feedback;
      }
    },
    observe(threadId: string, seq: number, shape: RequestShape, knownAudience: ThreadAudience = "unknown") {
      if (knownAudience === "hidden" || !Number.isSafeInteger(seq) || seq < 0) return;
      const thread = key(threadId);
      if (thread === null) return;
      const captured = generation;
      const entry = cursor(thread);
      const audience = knownAudience === "unknown" ? entry.audience : knownAudience;
      if (audience === "hidden") return;
      entry.audience = audience;
      const duplicate = entry.last === seq;
      const advanced = seq > entry.last;
      if (advanced) {
        entry.last = seq;
        entry.index++;
        entry.active = true;
        entry.mode = "unknown";
      }
      const position: Position = { thread, segment: entry.segment, seq, index: seq === entry.last ? entry.index : null };
      const request = stamp("request");
      let decided = duplicate;
      return {
        decision(mode: ObservedMode, decision: RequestDecision) {
          if (decided || !enabled || captured !== generation) return;
          decided = true;
          if (entry.last === seq) entry.mode = mode;
          const { initiator, child, steerable } = shape;
          record({ ...request, ...position, mode, decision, shape: shape.shape, initiator, child, steerable, audience }, captured);
        },
        bindFeedback(observation: FeedbackObservation) {
          if (!feedbackEnabled || !enabled || !advanced || observation.thread !== thread ||
            observation.generation !== captured || captured !== generation || observation.feedbackGeneration !== feedbackGeneration ||
            cursors.get(thread) !== entry || seq !== entry.last || !entry.active ||
            entry.audience === "hidden" || entry.audience === "unknown" || entry.mode === "off" || entry.mode === "unknown") return;
          entry.feedback = { position, readIds: new Set(), reported: false };
        },
        lookup() {
          if (!enabled || captured !== generation) return;
          const elapsed = timed();
          return (facts: LookupFacts) => record({ ...stamp("lookup"), ...position, ...facts, elapsedMs: elapsed() }, captured);
        },
      };
    },
    endRequest(threadId: string) {
      if (!enabled || salt === null) return;
      const entry = cursors.get(createHmac("sha256", salt).update(threadId).digest("hex"));
      if (entry) {
        entry.active = false;
        delete entry.feedback;
      }
    },
    recall(threadId: string) {
      const thread = key(threadId);
      if (thread === null) return;
      const captured = generation;
      const { active, segment, last, index, mode, audience } = cursor(thread);
      if (audience === "hidden") return;
      const time = stamp("recall");
      const elapsed = timed();
      return (facts: RecallFacts) => {
        if (audience === "unknown" && cursors.get(thread)?.audience === "hidden") return;
        record({
          ...time, thread, segment, mode: active ? mode : "unknown", seq: active ? last : null, index: active ? index : null,
          audience, ...facts, elapsedMs: elapsed(),
        }, captured);
      };
    },
    report(periodDays: z.infer<typeof telemetryPeriodDaysSchema> = DEFAULT_TELEMETRY_PERIOD_DAYS): z.infer<typeof telemetrySummarySchema> {
      const windowEndMs = now();
      const windowStartMs = windowEndMs - periodDays * DAY_MS;
      const effectiveStartMs = Math.max(windowStartMs, windowEndMs - retentionDays * DAY_MS);
      try {
        const capacityPrunedThroughMs = (db.prepare("SELECT newest_pruned_at_ms FROM cortex_memory_capacity WHERE newest_pruned_at_ms >= ?")
          .pluck().get(effectiveStartMs) as number | undefined) ?? null;
        const rows = db.prepare(`SELECT at_ms, CASE WHEN length(payload) <= 4096 THEN payload END AS payload
          FROM cortex_memory_events WHERE at_ms >= ? ORDER BY at_ms DESC, id DESC LIMIT ?`)
          .all(effectiveStartMs, limits.rows + 1) as { at_ms: number; payload: string | null }[];
        const capacityLimited = rows.length > limits.rows || capacityPrunedThroughMs !== null;
        if (rows.length > limits.rows) rows.length = limits.rows;
        const events: TelemetryEvent[] = [];
        let firstRetainedEventAtMs: number | null = null;
        let lastRetainedEventAtMs: number | null = null;
        let unreadableRowsSkipped = 0;
        let futureRowsSkipped = 0;
        for (const row of rows) {
          if (row.at_ms > windowEndMs) {
            futureRowsSkipped++;
            continue;
          }
          try {
            const event = telemetryEvent.parse(row.payload === null ? null : JSON.parse(row.payload));
            if (event.at !== row.at_ms) {
              unreadableRowsSkipped++;
              continue;
            }
            events.push(event);
            firstRetainedEventAtMs = Math.min(firstRetainedEventAtMs ?? event.at, event.at);
            lastRetainedEventAtMs = Math.max(lastRetainedEventAtMs ?? event.at, event.at);
          } catch {
            unreadableRowsSkipped++;
          }
        }
        return {
          surface: "bb", enabled, health: { buffered: queue.length, ...health },
          coverage: {
            periodDays, windowStartMs, windowEndMs, effectiveStartMs, retentionDays, retentionLimited: effectiveStartMs > windowStartMs,
            rowLimit: limits.rows, capacityLimited, capacityPrunedThroughMs, firstRetainedEventAtMs, lastRetainedEventAtMs,
            retainedEvents: events.length, futureRowsSkipped, unreadableRowsSkipped, continuousCoverageKnown: false, enabledSinceThisLoadMs,
          },
          ...summarizeTelemetry(events),
        };
      } catch {
        health.storageErrors++;
        throw new Error("Could not read local memory telemetry.");
      }
    },
    dispose() {
      if (enabled && queue.length > 0) flush();
      enabled = false;
      enabledSinceThisLoadMs = null;
      disposed = true;
      resetPending();
      if (maintenance !== undefined) clearTimeout(maintenance);
    },
  };
}
