import { z } from "zod";

export const DAY_MS = 86_400_000;
export const DEFAULT_TELEMETRY_PERIOD_DAYS = 7;
export const telemetryPeriodDaysSchema = z.literal([7, 30, 90]);
export type TelemetryPeriodDays = z.infer<typeof telemetryPeriodDaysSchema>;
export const TELEMETRY_RETENTION = { min: 1, max: 365, default: 90 } as const;
export const telemetryRetentionDaysSchema = z.number().int().min(TELEMETRY_RETENTION.min).max(TELEMETRY_RETENTION.max);
export const TASKS_PER_EVENT = 5;
const count = z.number().int().nonnegative();
const taskId = z.number().int().positive();
const mode = z.enum(["write", "read", "off", "unknown"]);
const audience = z.enum(["visible_root", "visible_delegate", "unknown"]);
export type ThreadAudience = z.infer<typeof audience> | "hidden";

export function threadAudience(visibility: "visible" | "hidden" | undefined, child: boolean): ThreadAudience {
  if (visibility === "hidden") return "hidden";
  if (visibility !== "visible") return "unknown";
  return child ? "visible_delegate" : "visible_root";
}

const position = {
  thread: z.string().regex(/^[a-f0-9]{64}$/),
  segment: count,
  order: count,
  at: count,
  seq: count.nullable(),
  index: count.nullable(),
};
const request = z.strictObject({
  ...position,
  kind: z.literal("request"),
  seq: count,
  decision: z.enum(["eligible", "off", "unsupported_provider", "not_user", "automated", "too_short", "no_cue", "unknown"]),
  mode,
  shape: z.enum(["first", "later", "unknown"]),
  initiator: z.enum(["user", "agent", "system", "unknown"]),
  child: z.boolean(),
  steerable: z.boolean(),
  audience: audience.default("unknown"),
});
const lookup = z.strictObject({
  ...position,
  kind: z.literal("lookup"),
  seq: count,
  elapsedMs: count.nullable(),
  outcome: z.enum([
    "setup_error", "brief_preempted", "lookup_error", "no_hits", "no_offer_text", "late", "steer_error",
    "steer_sent", "steer_queued", "steer_return_unknown",
  ]),
  cliStarted: z.boolean(),
  hitCount: count.nullable(),
  hits: z.array(z.strictObject({
    id: taskId,
    synced: count.optional(),
    link: z.enum(["named", "parent", "thread", "ticket", "pr"]).optional(),
  })).max(TASKS_PER_EVENT),
});
const recall = z.strictObject({
  ...position,
  kind: z.literal("recall"),
  mode,
  audience: audience.default("unknown"),
  elapsedMs: count.nullable(),
  shape: z.enum(["task", "section", "search", "scoped", "unknown"]),
  outcome: z.enum(["read_ok", "listed", "no_match", "unknown_text", "scoped_only", "scoped_no_match", "scoped_unavailable", "duplicate", "budget_refused", "error"]),
  cliStarted: z.boolean(),
  scoped: z.boolean(),
  ids: z.array(taskId).max(TASKS_PER_EVENT),
});
const disposition = z.enum(["helped", "already_known", "irrelevant", "stale_or_conflict", "unsure"]);
export const memoryFeedbackSchema = z.strictObject({ task_id: taskId, disposition });
export type MemoryFeedback = z.infer<typeof memoryFeedbackSchema>;
const feedback = z.strictObject({
  ...position,
  kind: z.literal("feedback"),
  seq: count,
  disposition,
  via: z.literal("explicit_read"),
});
export const telemetryEvent = z.discriminatedUnion("kind", [request, lookup, recall, feedback]);
export type TelemetryEvent = z.infer<typeof telemetryEvent>;
export type RequestDecision = z.infer<typeof request>["decision"];
export type RequestShape = Pick<z.infer<typeof request>, "shape" | "initiator" | "child" | "steerable">;
export type LookupFacts = Omit<z.infer<typeof lookup>, keyof typeof position | "kind" | "elapsedMs">;
export type RecallFacts = Omit<z.infer<typeof recall>, keyof typeof position | "kind" | "elapsedMs" | "mode" | "audience">;

type Request = z.infer<typeof request>;
type Lookup = z.infer<typeof lookup>;
type Recall = z.infer<typeof recall>;
type CountBy<T extends string> = Partial<Record<T, number>>;

const distribution = z.strictObject({
  samples: count, missing: count,
  p50: count.nullable(), p90: count.nullable(), p99: count.nullable(),
});
const cadenceSchema = z.strictObject({
  wallMs: distribution, observedRequestGaps: distribution,
  threadsWithOne: count, threadsWithTwoOrMore: count, gapsAcrossSegments: count, gapsMissingRetainedRequest: count,
});
const requestCohort = z.strictObject({ observed: count, ordinaryLookupEligible: count });
const healthSchema = z.strictObject({
  buffered: count, bufferDropped: count, invalidDropped: count, storageDropped: count, storageErrors: count, capPruned: count,
});
export const telemetrySummarySchema = z.strictObject({
  surface: z.literal("bb"),
  enabled: z.boolean(),
  health: healthSchema,
  coverage: z.strictObject({
    periodDays: telemetryPeriodDaysSchema,
    windowStartMs: z.number().int(), windowEndMs: count, effectiveStartMs: z.number().int(),
    retentionDays: telemetryRetentionDaysSchema, retentionLimited: z.boolean(),
    rowLimit: count, capacityLimited: z.boolean(), capacityPrunedThroughMs: count.nullable(),
    firstRetainedEventAtMs: count.nullable(), lastRetainedEventAtMs: count.nullable(), retainedEvents: count,
    futureRowsSkipped: count, unreadableRowsSkipped: count,
    continuousCoverageKnown: z.literal(false), enabledSinceThisLoadMs: count.nullable(),
  }),
  threads: z.strictObject({
    withRetainedEvents: count, withObservedRequest: count,
    observedRequestAttemptCounts: z.strictObject({ zeroRecorded: count, oneRecorded: count, twoOrMoreRecorded: count }),
  }),
  requests: z.strictObject({
    observed: count, ordinaryLookupEligible: count, ordinaryLookupEligibleWithTerminal: count, ordinaryLookupEligibleWithoutTerminal: count,
    decisions: z.partialRecord(request.shape.decision, count), byAudience: z.partialRecord(audience, requestCohort),
  }),
  lookups: z.strictObject({
    terminalActions: count, distinctRequestsWithTerminal: count, extraTerminalActionsForSameRequest: count,
    terminalActionsWithoutRetainedRequest: count, cliStarts: count,
    outcomes: z.partialRecord(lookup.shape.outcome, count),
    ordinaryHitSteers: z.strictObject({
      sentActions: count, queuedActions: count, unknownReturnActions: count,
      sentRequests: count, queuedRequests: count, sentRetainedEligibleRequests: count, queuedRetainedEligibleRequests: count,
      providerDelivery: z.null(),
      reportedHitsInSentActions: count, sentActionsMissingHitCount: count,
      trackedSentTaskRefs: count, sentTaskRefsWithLaterRead: count, sentTaskRefsWithEarlierReadStart: count,
      sentToLaterReadMs: distribution,
    }),
    pipelineMs: z.strictObject({ ordinaryCli: distribution, lateDrop: distribution, preLookup: distribution }),
  }),
  recalls: z.strictObject({
    attempts: count, taskReads: count, searchListings: count, cliStarts: count,
    outcomes: z.partialRecord(recall.shape.outcome, count), byAudience: z.partialRecord(audience, count),
    correlatedAttempts: count, attemptsWithoutRequestContext: count, attemptsMissingRetainedRequest: count,
    correlatedAttemptsPerObservedRequest: z.number().nonnegative().nullable(),
    repeatTaskReads: count, revisionUnknown: count,
    pipelineMs: z.strictObject({ ordinaryCli: distribution, duplicateOrRefusal: distribution, scopedOnly: distribution, preCliFailure: distribution }),
  }),
  cadence: z.strictObject({ attempts: cadenceSchema, taskReads: cadenceSchema }),
  feedback: z.strictObject({ recordedReports: count, byDisposition: z.partialRecord(disposition, count) }),
});

type Summary = z.infer<typeof telemetrySummarySchema>;
const requestKey = (event: Request | Lookup | Recall) => `${event.thread}:${event.seq}`;

function summarize(values: readonly (number | null)[], extraMissing = 0): z.infer<typeof distribution> {
  const sorted = values.filter((n): n is number => n !== null && n >= 0).sort((a, b) => a - b);
  const percentile = (p: number) => sorted[Math.ceil(sorted.length * p) - 1] ?? null;
  return { samples: sorted.length, missing: values.length - sorted.length + extraMissing, p50: percentile(0.5), p90: percentile(0.9), p99: percentile(0.99) };
}

const isTaskRead = ({ outcome, shape }: Recall) => outcome === "read_ok" && (shape === "task" || shape === "section");

/** Request indexes describe observations, not provider turns; even same-segment gaps can be missing a retained endpoint. */
function cadence(groups: Iterable<(Lookup | Recall)[]>, observed: ReadonlySet<string>, onlyReads: boolean) {
  const wall: number[] = [];
  const indexes: (number | null)[] = [];
  let boundaries = 0;
  let missingEndpoint = 0;
  let threadsWithOne = 0;
  let threadsWithTwoOrMore = 0;
  for (const group of groups) {
    let previous: Recall | undefined;
    let seen = 0;
    for (const event of group) {
      if (event.kind !== "recall" || (onlyReads && !isTaskRead(event))) continue;
      seen++;
      if (previous !== undefined) {
        if (event.segment !== previous.segment) boundaries++;
        else {
          wall.push(event.at - previous.at);
          const hasRequests = observed.has(requestKey(event)) && observed.has(requestKey(previous));
          if (!hasRequests) missingEndpoint++;
          indexes.push(hasRequests && event.index !== null && previous.index !== null ? event.index - previous.index : null);
        }
      }
      previous = event;
    }
    if (seen === 1) threadsWithOne++;
    if (seen >= 2) threadsWithTwoOrMore++;
  }
  return { wallMs: summarize(wall, boundaries), observedRequestGaps: summarize(indexes, boundaries), threadsWithOne, threadsWithTwoOrMore,
    gapsAcrossSegments: boundaries, gapsMissingRetainedRequest: missingEndpoint };
}

export function summarizeTelemetry(events: readonly TelemetryEvent[]): Pick<Summary, "threads" | "requests" | "lookups" | "recalls" | "cadence" | "feedback"> {
  const requests: Request[] = [];
  const lookups: Lookup[] = [];
  const recalls: Recall[] = [];
  const groups = new Map<string, (Lookup | Recall)[]>();
  const observedRequestThreads = new Set<string>();
  const observedThreads = new Set<string>();
  const decisions: CountBy<RequestDecision> = {};
  const requestAudience: Summary["requests"]["byAudience"] = {};
  const lookupOutcomes: CountBy<Lookup["outcome"]> = {};
  const recallOutcomes: CountBy<Recall["outcome"]> = {};
  const recallAudience: Summary["recalls"]["byAudience"] = {};
  const lookupMs = { ordinaryCli: [] as (number | null)[], lateDrop: [] as (number | null)[], preLookup: [] as (number | null)[] };
  const recallMs = { ordinaryCli: [] as (number | null)[], duplicateOrRefusal: [] as (number | null)[],
    scopedOnly: [] as (number | null)[], preCliFailure: [] as (number | null)[] };
  const attemptsByThread = new Map<string, number>();
  const sentRequests = new Set<string>();
  const queuedRequests = new Set<string>();
  let reportedHitsInSentActions = 0;
  let sentActionsMissingHitCount = 0;
  const feedback = { recordedReports: 0, byDisposition: {} as Summary["feedback"]["byDisposition"] };
  for (const event of events) {
    if (event.kind === "feedback") {
      feedback.recordedReports++;
      feedback.byDisposition[event.disposition] = (feedback.byDisposition[event.disposition] ?? 0) + 1;
      continue;
    }
    observedThreads.add(event.thread);
    if (event.kind === "request") {
      requests.push(event);
      observedRequestThreads.add(event.thread);
      decisions[event.decision] = (decisions[event.decision] ?? 0) + 1;
      const cohort = (requestAudience[event.audience] ??= { observed: 0, ordinaryLookupEligible: 0 });
      cohort.observed++;
      if (event.decision === "eligible") cohort.ordinaryLookupEligible++;
      continue;
    }
    const group = groups.get(event.thread) ?? [];
    if (group.length === 0) groups.set(event.thread, group);
    group.push(event);
    if (event.kind === "lookup") {
      lookups.push(event);
      lookupOutcomes[event.outcome] = (lookupOutcomes[event.outcome] ?? 0) + 1;
      lookupMs[event.outcome === "late" ? "lateDrop" : event.cliStarted ? "ordinaryCli" : "preLookup"].push(event.elapsedMs);
      if (event.outcome === "steer_sent") {
        sentRequests.add(requestKey(event));
        if (event.hitCount === null) sentActionsMissingHitCount++;
        else reportedHitsInSentActions += event.hitCount;
      } else if (event.outcome === "steer_queued") queuedRequests.add(requestKey(event));
    } else {
      recalls.push(event);
      // A legacy search row used read_ok for a listing. Keep it out of actual task-read metrics without rewriting it.
      const outcome = event.outcome === "read_ok" && !isTaskRead(event) ? "listed" : event.outcome;
      recallOutcomes[outcome] = (recallOutcomes[outcome] ?? 0) + 1;
      recallAudience[event.audience] = (recallAudience[event.audience] ?? 0) + 1;
      attemptsByThread.set(event.thread, (attemptsByThread.get(event.thread) ?? 0) + 1);
      const bucket = outcome === "duplicate" || outcome === "budget_refused" ? "duplicateOrRefusal"
        : event.cliStarted ? "ordinaryCli" : event.shape === "scoped" && outcome !== "error" ? "scopedOnly" : "preCliFailure";
      recallMs[bucket].push(event.elapsedMs);
    }
  }
  let trackedSentTaskRefs = 0;
  let sentTaskRefsWithEarlierReadStart = 0;
  let repeatTaskReads = 0;
  const sentToLaterRead: number[] = [];
  for (const group of groups.values()) {
    group.sort((a, b) => a.segment - b.segment || a.order - b.order);
    const read = new Set<number>();
    const sends = new Map<number, number[]>();
    let previousSegment: number | undefined;
    for (const event of group) {
      if (event.segment !== previousSegment) {
        previousSegment = event.segment;
        read.clear();
        sends.clear();
      }
      if (event.kind === "lookup" && event.outcome === "steer_sent") {
        for (const id of new Set(event.hits.map(hit => hit.id))) {
          trackedSentTaskRefs++;
          if (read.has(id)) sentTaskRefsWithEarlierReadStart++;
          const pending = sends.get(id) ?? [];
          if (pending.length === 0) sends.set(id, pending);
          pending.push(event.at);
        }
      } else if (event.kind === "recall" && isTaskRead(event)) {
        for (const id of new Set(event.ids)) {
          if (read.has(id)) repeatTaskReads++;
          read.add(id);
          for (const at of sends.get(id) ?? []) sentToLaterRead.push(event.at - at);
          sends.delete(id);
        }
      }
    }
  }
  const hasTerminal = new Set(lookups.map(requestKey));
  const observed = new Set(requests.map(requestKey));
  const eligible = requests.filter(event => event.decision === "eligible");
  const eligibleWithTerminal = eligible.filter(event => hasTerminal.has(requestKey(event))).length;
  const noRequestContext = recalls.filter(event => event.seq === null).length;
  const correlated = recalls.filter(event => event.seq !== null && observed.has(requestKey(event))).length;
  const attemptCounts = { zeroRecorded: 0, oneRecorded: 0, twoOrMoreRecorded: 0 };
  for (const thread of observedRequestThreads) {
    const n = attemptsByThread.get(thread) ?? 0;
    attemptCounts[n === 0 ? "zeroRecorded" : n === 1 ? "oneRecorded" : "twoOrMoreRecorded"]++;
  }
  return {
    threads: { withRetainedEvents: observedThreads.size, withObservedRequest: observedRequestThreads.size, observedRequestAttemptCounts: attemptCounts },
    requests: {
      observed: requests.length, ordinaryLookupEligible: eligible.length, ordinaryLookupEligibleWithTerminal: eligibleWithTerminal,
      ordinaryLookupEligibleWithoutTerminal: eligible.length - eligibleWithTerminal, decisions, byAudience: requestAudience,
    },
    lookups: {
      terminalActions: lookups.length, distinctRequestsWithTerminal: hasTerminal.size, extraTerminalActionsForSameRequest: lookups.length - hasTerminal.size,
      terminalActionsWithoutRetainedRequest: lookups.filter(event => !observed.has(requestKey(event))).length,
      cliStarts: lookups.filter(event => event.cliStarted).length, outcomes: lookupOutcomes,
      ordinaryHitSteers: {
        sentActions: lookupOutcomes.steer_sent ?? 0, queuedActions: lookupOutcomes.steer_queued ?? 0,
        unknownReturnActions: lookupOutcomes.steer_return_unknown ?? 0, sentRequests: sentRequests.size, queuedRequests: queuedRequests.size,
        sentRetainedEligibleRequests: eligible.filter(event => sentRequests.has(requestKey(event))).length,
        queuedRetainedEligibleRequests: eligible.filter(event => queuedRequests.has(requestKey(event))).length,
        providerDelivery: null, reportedHitsInSentActions, sentActionsMissingHitCount, trackedSentTaskRefs,
        sentTaskRefsWithLaterRead: sentToLaterRead.length,
        sentTaskRefsWithEarlierReadStart, sentToLaterReadMs: summarize(sentToLaterRead),
      },
      pipelineMs: { ordinaryCli: summarize(lookupMs.ordinaryCli), lateDrop: summarize(lookupMs.lateDrop), preLookup: summarize(lookupMs.preLookup) },
    },
    recalls: {
      attempts: recalls.length, taskReads: recallOutcomes.read_ok ?? 0, searchListings: recallOutcomes.listed ?? 0,
      cliStarts: recalls.filter(event => event.cliStarted).length, outcomes: recallOutcomes, byAudience: recallAudience,
      correlatedAttempts: correlated, attemptsWithoutRequestContext: noRequestContext,
      attemptsMissingRetainedRequest: recalls.length - correlated - noRequestContext,
      correlatedAttemptsPerObservedRequest: requests.length === 0 ? null : correlated / requests.length,
      repeatTaskReads, revisionUnknown: repeatTaskReads,
      pipelineMs: { ordinaryCli: summarize(recallMs.ordinaryCli), duplicateOrRefusal: summarize(recallMs.duplicateOrRefusal),
        scopedOnly: summarize(recallMs.scopedOnly), preCliFailure: summarize(recallMs.preCliFailure) },
    },
    cadence: { attempts: cadence(groups.values(), observed, false), taskReads: cadence(groups.values(), observed, true) },
    feedback,
  };
}
