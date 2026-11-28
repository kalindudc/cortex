import type { SampleCoverage, SampleRecall, SampleThread, SampleTurn } from "./insights-model";

/**
 * Invented threads for the Insights preview: no real thread, note or count. Each shape covers a case
 * the page must draw: bursts, later-day re-reads, offers never opened, zero-recall threads, no
 * record, unknown eligibility, duplicates and over-budget refusals. The last 7 days hold no delegated
 * thread, and nothing is older than 40 days, so the 90-day view is partial.
 */

const DAY = 24 * 60;
const at = (daysAgo: number, hour: number, minute = 0) => -daysAgo * DAY + hour * 60 + minute;
const ask = (minute: number, extra: Omit<SampleTurn, "minute" | "eligible"> = { lookup: "none" }): SampleTurn => ({ minute, eligible: true, ...extra });
const skip = (minute: number, eligible: Exclude<SampleTurn["eligible"], true>): SampleTurn => ({ minute, eligible });
const read = (note: string, by: SampleRecall["by"] = "agent", changed = false): SampleRecall => ({ note, by, outcome: "read", ...(changed ? { changed } : {}) });
const tried = (note: string, outcome: Exclude<SampleRecall["outcome"], "read">): SampleRecall => ({ note, by: "agent", outcome });

const BASE: readonly SampleThread[] = [
  { id: "sample-a", slice: "you", turns: [
    ask(at(6, 9), { lookup: "found", offered: ["n1", "n2"], recalls: [read("n1")] }),
    ask(at(6, 9, 4), { lookup: "none", recalls: [read("n4"), tried("n4", "duplicate")] }),
    ask(at(6, 9, 6), { lookup: "found", offered: ["n3"] }),
    ask(at(6, 9, 20), { lookup: "none", recalls: [read("n3")] }),
    ask(at(6, 9, 45)),
    ask(at(6, 10, 30), { lookup: "found", offered: ["n2"] }),
    ask(at(6, 11), {}),
    ask(at(4, 9, 10), { lookup: "found", offered: ["n5"], recalls: [read("n1")] }),
  ] },
  { id: "sample-b", slice: "you", turns: [
    ask(at(6, 13), { lookup: "found", offered: ["n6", "n7"] }),
    ask(at(6, 13, 10), { lookup: "found" }),
    skip(at(6, 13, 30), "no-cue"),
    skip(at(6, 14), "no-cue"),
    ask(at(6, 14, 20), { lookup: "found", offered: ["n8"] }),
    skip(at(6, 15), "no-cue"),
  ] },
  { id: "sample-c", slice: "you", turns: [
    ask(at(5, 10), { lookup: "found", offered: ["n9"], recalls: [read("n9"), read("n10"), read("n11"), read("n12"), tried("n13", "refused")] }),
    ask(at(5, 10, 8), { lookup: "none", recalls: [read("n13")] }),
    ask(at(5, 11), { lookup: "error" }),
    ask(at(5, 11, 5), { lookup: "found", offered: ["n14"], recalls: [read("n14", "person")] }),
    ask(at(5, 16)),
  ] },
  { id: "sample-d", slice: "you", turns: [
    skip(at(5, 9), "memory-off"),
    skip(at(5, 9, 30), "memory-off"),
    skip(at(5, 10, 15), "memory-off"),
    skip(at(5, 12), "memory-off"),
  ] },
  { id: "sample-e", slice: "you", turns: [
    ask(at(4, 14), { lookup: "late" }),
    ask(at(4, 14, 3), { lookup: "found", offered: ["n15", "n16"], recalls: [read("n16")] }),
    skip(at(4, 14, 9), "unknown"),
    ask(at(4, 14, 30), { lookup: "none", recalls: [tried("n17", "error")] }),
    ask(at(4, 15), { lookup: "found", offered: ["n24"], recalls: [read("n17")] }),
    ask(at(3, 9), { lookup: "found", offered: ["n15"], recalls: [read("n16", "agent", true)] }),
    ask(at(3, 9, 40), {}),
  ] },
  { id: "sample-f", slice: "you", turns: [
    skip(at(3, 10), "provider"),
    skip(at(3, 10, 20), "provider"),
    skip(at(3, 11), "provider"),
  ] },
  { id: "sample-g", slice: "you", turns: [
    ask(at(2, 9), { lookup: "found", offered: ["n18"], recalls: [read("n18")] }),
    ask(at(2, 9, 15)),
    ask(at(2, 10)),
    ask(at(1, 9), { lookup: "found", offered: ["n22"], recalls: [read("n18")] }),
    ask(at(0, 9, 30), { lookup: "found", offered: ["n19"], recalls: [read("n18"), tried("n18", "duplicate")] }),
  ] },
  { id: "sample-h", slice: "you", turns: [
    ask(at(1, 13)),
    ask(at(1, 13, 5)),
    skip(at(1, 13, 15), "no-cue"),
    ask(at(1, 13, 40), { lookup: "found", offered: ["n20"] }),
    ask(at(1, 14, 10)),
    skip(at(1, 14, 30), "no-cue"),
    ask(at(1, 15)),
    ask(at(1, 15, 20), { lookup: "found", offered: ["n21"] }),
    ask(at(1, 16)),
    skip(at(1, 16, 30), "no-cue"),
    ask(at(1, 17), { lookup: "none", recalls: [read("n20")] }),
    ask(at(1, 17, 5), { lookup: "none", recalls: [tried("n23", "error")] }),
  ] },
  { id: "sample-i", slice: "delegated", turns: [
    skip(at(16, 10, 2), "delegated"),
    skip(at(16, 10, 5), "delegated"),
    skip(at(16, 10, 9), "delegated"),
    skip(at(16, 10, 14), "delegated"),
  ] },
  { id: "sample-j", slice: "delegated", turns: [
    skip(at(15, 14, 5), "delegated"),
    ask(at(15, 14, 7), { lookup: "found", offered: ["n15"] }),
    skip(at(15, 14, 12), "delegated"),
    skip(at(15, 14, 20), "delegated"),
  ] },
  { id: "sample-k", slice: "delegated", turns: [
    skip(at(14, 9, 5), "delegated"),
    skip(at(14, 9, 8), "delegated"),
    skip(at(14, 9, 12), "unknown"),
  ] },
  { id: "sample-l", slice: "delegated", turns: [
    skip(at(13, 9, 20), "delegated"),
    skip(at(13, 9, 25), "delegated"),
    ask(at(13, 9, 40)),
    skip(at(13, 9, 50), "delegated"),
  ] },
];

const byId = new Map(BASE.map(thread => [thread.id, thread]));
const earlier = (id: string, copy: string, days: number): SampleThread => {
  const thread = byId.get(id)!;
  return { ...thread, id: copy, turns: thread.turns.map(turn => ({ ...turn, minute: turn.minute - days * DAY })) };
};

export const SAMPLE_THREADS: readonly SampleThread[] = [
  ...BASE,
  earlier("sample-a", "sample-a2", 2),
  earlier("sample-b", "sample-b2", 10),
  earlier("sample-c", "sample-c2", 9),
  earlier("sample-e", "sample-e2", 18),
  earlier("sample-h", "sample-h2", 20),
  earlier("sample-g", "sample-g2", 29),
  earlier("sample-j", "sample-j2", 22),
  earlier("sample-c", "sample-c3", 33),
  earlier("sample-b", "sample-b3", 34),
];

export const SAMPLE_COVERAGE: SampleCoverage = { firstDay: 40, trimmedRows: 0 };
