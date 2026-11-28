/**
 * The Insights page's data shape and the pure summary it draws. Today only the invented sample in
 * `insights-sample.ts` feeds it; nothing here reads Cortex, bb or any recorded measurement.
 */

export type IneligibleReason = "delegated" | "memory-off" | "no-cue" | "provider";
export type LookupOutcome = "found" | "none" | "error" | "late";
export type RecallBy = "agent" | "person";
export type RecallOutcome = "read" | "duplicate" | "refused" | "error";

/** One recall attempt in a turn. `changed` marks a re-read after the note was revised. */
export type SampleRecall = { note: string; by: RecallBy; outcome: RecallOutcome; changed?: boolean };

/**
 * One observed request. `lookup` is the automatic lookup's last outcome; on an eligible turn its
 * absence means no record, never "no lookup". `offered` lists the notes sent into the thread.
 */
export type SampleTurn = {
  minute: number;
  eligible: true | IneligibleReason | "unknown";
  lookup?: LookupOutcome;
  offered?: readonly string[];
  recalls?: readonly SampleRecall[];
};

export type SampleSlice = "you" | "delegated";
/** `startedEarlier` marks a thread cut by the period's start: its first turns are outside the period. */
export type SampleThread = { id: string; slice: SampleSlice; turns: readonly SampleTurn[]; startedEarlier?: boolean };

/** Turn minutes count from the start of the sample's today, so earlier days are negative. */
export type Period = 7 | 30 | 90;
export const PERIODS: readonly Period[] = [7, 30, 90];
/** What the sample could have seen: nothing before `firstDay` days ago, and rows dropped at the size limit. */
export type SampleCoverage = { firstDay: number; trimmedRows: number };
/** Requests per day, oldest first; null is a day outside coverage (unknown, not zero). */
export type PeriodCoverage = { period: Period; observedDays: number; firstDay: number; trimmedRows: number; days: Array<number | null> };

export type Bucket = { key: string; label: string; count: number; censored?: boolean };
export type Distribution = { turns: Bucket[]; time: Bucket[]; total: number };

export type InsightsSummary = {
  threads: { total: number; withRecall: number; oneRead: number; startedEarlier: number };
  requests: { seen: number; eligible: number; eligibilityUnknown: number; notEligible: Record<IneligibleReason, number> };
  lookups: { recorded: number; noRecord: number; outcomes: Record<LookupOutcome, number> };
  /**
   * `opened*` counts offers whose note had a later matching read in the same thread. One read matches every earlier
   * offer of that note, so it never says which offer led to the read, and a matching read is not proof of use.
   */
  offers: { requests: number; openedRequests: number; notes: number; openedNotes: number };
  /** Attempts on any observed request, eligible for automatic lookup or not; `observedTurns` is that denominator. */
  recalls: {
    attempts: number;
    observedTurns: number;
    by: Record<RecallBy, number>;
    outcomes: Record<RecallOutcome, number>;
    repeats: { same: number; changed: number };
  };
  firstRecall: Distribution;
  between: Distribution;
  offerToOpen: Distribution;
};

const DAY = 24 * 60;
const dayOf = (minute: number) => Math.floor(minute / DAY);

/** The threads' turns inside the last `period` days; a thread cut at the start is marked, never dropped. */
export function inPeriod(threads: readonly SampleThread[], period: Period): SampleThread[] {
  const start = -(period - 1) * DAY;
  return threads.flatMap(thread => {
    const turns = thread.turns.filter(turn => turn.minute >= start);
    if (turns.length === 0) return [];
    return [turns.length < thread.turns.length ? { ...thread, turns, startedEarlier: true } : { ...thread, turns }];
  });
}

export function periodCoverage(threads: readonly SampleThread[], period: Period, coverage: SampleCoverage): PeriodCoverage {
  const observedDays = Math.min(period, coverage.firstDay + 1);
  const days: Array<number | null> = Array.from({ length: period }, (_, index) => (index < period - observedDays ? null : 0));
  for (const turn of threads.flatMap(thread => thread.turns)) {
    const index = dayOf(turn.minute) + period - 1;
    if (index >= 0 && index < period) days[index] = (days[index] ?? 0) + 1;
  }
  return { period, observedDays, firstDay: coverage.firstDay, trimmedRows: coverage.trimmedRows, days };
}

type Rule = { key: string; label: string; test: (value: number) => boolean };

function bucketize(values: readonly number[], rules: readonly Rule[], censored?: { key: string; label: string; count: number }): Bucket[] {
  const buckets: Bucket[] = rules.map(rule => ({ key: rule.key, label: rule.label, count: values.filter(rule.test).length }));
  return censored ? [...buckets, { ...censored, censored: true }] : buckets;
}

const FIRST_TURNS: Rule[] = [
  { key: "t1", label: "Turn 1", test: n => n === 0 },
  { key: "t2", label: "Turns 2–3", test: n => n >= 1 && n <= 2 },
  { key: "t4", label: "Turns 4–10", test: n => n >= 3 && n <= 9 },
  { key: "t11", label: "Turn 11+", test: n => n >= 10 },
];
const FIRST_TIME: Rule[] = [
  { key: "m5", label: "< 5 min", test: m => m < 5 },
  { key: "h1", label: "5–60 min", test: m => m >= 5 && m < 60 },
  { key: "d1", label: "1–24 h", test: m => m >= 60 && m < DAY },
  { key: "later", label: "> 1 day", test: m => m >= DAY },
];
const GAP_TURNS: Rule[] = [
  { key: "same", label: "Same request", test: n => n === 0 },
  { key: "next", label: "Next turn", test: n => n === 1 },
  { key: "few", label: "2–5 turns", test: n => n >= 2 && n <= 5 },
  { key: "many", label: "6+ turns", test: n => n >= 6 },
];
const GAP_TIME: Rule[] = [
  { key: "m2", label: "< 2 min", test: m => m < 2 },
  { key: "m30", label: "2–30 min", test: m => m >= 2 && m < 30 },
  { key: "d1", label: "30 min–1 day", test: m => m >= 30 && m < DAY },
  { key: "later", label: "> 1 day", test: m => m >= DAY },
];
const OPEN_TURNS: Rule[] = [
  { key: "same", label: "Same request", test: n => n === 0 },
  { key: "few", label: "1–5 turns", test: n => n >= 1 && n <= 5 },
  { key: "many", label: "6+ turns", test: n => n >= 6 },
];
const OPEN_TIME: Rule[] = [
  { key: "m5", label: "< 5 min", test: m => m < 5 },
  { key: "h1", label: "5–60 min", test: m => m >= 5 && m < 60 },
  { key: "later", label: "> 1 h", test: m => m >= 60 },
];

const zero = <K extends string>(keys: readonly K[]) => Object.fromEntries(keys.map(key => [key, 0])) as Record<K, number>;

export function summarize(threads: readonly SampleThread[]): InsightsSummary {
  const notEligible = zero(["delegated", "memory-off", "no-cue", "provider"] as const);
  const outcomes = zero(["found", "none", "error", "late"] as const);
  const recallOutcomes = zero(["read", "duplicate", "refused", "error"] as const);
  const by = zero(["agent", "person"] as const);
  let seen = 0, eligible = 0, eligibilityUnknown = 0, recorded = 0, noRecord = 0;
  let offerRequests = 0, openedRequests = 0, offeredNotes = 0, openedNotes = 0;
  let attempts = 0, same = 0, changed = 0, withRecall = 0, oneRead = 0, startedEarlier = 0;
  const first = { turns: [] as number[], time: [] as number[], none: 0 };
  const gaps = { turns: [] as number[], time: [] as number[] };
  const opens = { turns: [] as number[], time: [] as number[], none: 0 };

  for (const thread of threads) {
    const turns = thread.turns;
    const start = turns[0]?.minute ?? 0;
    let firstAttempt: number | null = null;
    let lastRead: { index: number; minute: number } | null = null;
    let reads = 0;
    const readBefore = new Set<string>();
    turns.forEach((turn, index) => {
      seen++;
      if (turn.eligible === true) {
        eligible++;
        if (turn.lookup) { recorded++; outcomes[turn.lookup]++; } else noRecord++;
      } else if (turn.eligible === "unknown") eligibilityUnknown++;
      else notEligible[turn.eligible]++;
      for (const recall of turn.recalls ?? []) {
        attempts++;
        by[recall.by]++;
        recallOutcomes[recall.outcome]++;
        firstAttempt ??= index;
        if (recall.outcome !== "read") continue;
        if (readBefore.has(recall.note)) { if (recall.changed) changed++; else same++; }
        readBefore.add(recall.note);
        if (lastRead) { gaps.turns.push(index - lastRead.index); gaps.time.push(turn.minute - lastRead.minute); }
        lastRead = { index, minute: turn.minute };
        reads++;
      }
      const offered = turn.offered ?? [];
      if (offered.length === 0) return;
      offerRequests++;
      let anyOpened = false;
      for (const note of offered) {
        offeredNotes++;
        const at = turns.findIndex((later, laterIndex) => laterIndex >= index && (later.recalls ?? []).some(r => r.note === note && r.outcome === "read"));
        if (at < 0) { opens.none++; continue; }
        openedNotes++;
        anyOpened = true;
        opens.turns.push(at - index);
        opens.time.push(turns[at]!.minute - turn.minute);
      }
      if (anyOpened) openedRequests++;
    });
    if (firstAttempt !== null) withRecall++;
    // A thread that began before the period has no observed first turn to measure from.
    if (thread.startedEarlier) startedEarlier++;
    else if (firstAttempt === null) first.none++;
    else { first.turns.push(firstAttempt); first.time.push(turns[firstAttempt]!.minute - start); }
    if (reads === 1) oneRead++;
  }

  return {
    threads: { total: threads.length, withRecall, oneRead, startedEarlier },
    requests: { seen, eligible, eligibilityUnknown, notEligible },
    lookups: { recorded, noRecord, outcomes },
    offers: { requests: offerRequests, openedRequests, notes: offeredNotes, openedNotes },
    recalls: { attempts, observedTurns: seen, by, outcomes: recallOutcomes, repeats: { same, changed } },
    firstRecall: {
      turns: bucketize(first.turns, FIRST_TURNS, { key: "none", label: "None yet", count: first.none }),
      time: bucketize(first.time, FIRST_TIME, { key: "none", label: "None yet", count: first.none }),
      total: threads.length - startedEarlier,
    },
    between: { turns: bucketize(gaps.turns, GAP_TURNS), time: bucketize(gaps.time, GAP_TIME), total: gaps.turns.length },
    offerToOpen: {
      turns: bucketize(opens.turns, OPEN_TURNS, { key: "none", label: "No later read", count: opens.none }),
      time: bucketize(opens.time, OPEN_TIME, { key: "none", label: "No later read", count: opens.none }),
      total: offeredNotes,
    },
  };
}

/** A whole-number percentage, or null when there is nothing to divide by. */
export function percent(part: number, whole: number): number | null {
  return whole > 0 ? Math.round((100 * part) / whole) : null;
}
