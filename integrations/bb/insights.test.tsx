// @vitest-environment jsdom
import { cleanup, fireEvent, waitFor, within } from "@testing-library/react";
import { loadPluginApp, renderSlot } from "@get-bb/plugin-sdk/testing/app";
import { afterEach, beforeAll, beforeEach, describe, expect, test, vi } from "vitest";
import { InsightsPage } from "./ui/insights";
import { inPeriod, percent, periodCoverage, type SampleThread, type SampleTurn, summarize } from "./ui/insights-model";
import { SAMPLE_COVERAGE, SAMPLE_THREADS } from "./ui/insights-sample";
import { CortexPage, CortexSidebar, parseRoute, useCortexPageTitle } from "./ui/page";

vi.mock("sonner", () => ({ toast: Object.assign(vi.fn(), { error: vi.fn(), success: vi.fn() }) }));
let app: Awaited<ReturnType<typeof loadPluginApp>>;
beforeAll(async () => { app = await loadPluginApp(() => import("./app")); });
afterEach(() => { cleanup(); localStorage.clear(); sessionStorage.clear(); vi.restoreAllMocks(); });

const DAY = 24 * 60;
const thread = (turns: SampleTurn[], slice: SampleThread["slice"] = "you"): SampleThread => ({ id: "t", slice, turns });
const read = (note: string) => ({ note, by: "agent" as const, outcome: "read" as const });

describe("summary of sample threads", () => {
  test("an eligible turn without a lookup outcome is no record, never a lookup with nothing found", () => {
    const s = summarize([thread([{ minute: 0, eligible: true }, { minute: 1, eligible: true, lookup: "none" }, { minute: 2, eligible: "unknown" }, { minute: 3, eligible: "memory-off" }])]);
    expect(s.requests).toEqual({ seen: 4, eligible: 2, eligibilityUnknown: 1, notEligible: { delegated: 0, "memory-off": 1, "no-cue": 0, provider: 0 } });
    expect(s.lookups).toEqual({ recorded: 1, noRecord: 1, outcomes: { found: 0, none: 1, error: 0, late: 0 } });
  });

  test("duplicates, refusals and errors are attempts but not reads, and repeats split by revision", () => {
    const s = summarize([thread([
      { minute: 0, eligible: true, lookup: "none", recalls: [read("n1"), { note: "n1", by: "agent", outcome: "duplicate" }, { note: "n2", by: "agent", outcome: "refused" }] },
      { minute: 5, eligible: true, lookup: "none", recalls: [{ note: "n3", by: "person", outcome: "error" }, read("n1")] },
      { minute: 9, eligible: true, lookup: "none", recalls: [{ ...read("n1"), changed: true }] },
    ])]);
    expect(s.recalls).toEqual({ attempts: 6, observedTurns: 3, by: { agent: 5, person: 1 }, outcomes: { read: 3, duplicate: 1, refused: 1, error: 1 }, repeats: { same: 1, changed: 1 } });
    expect(s.between.total).toBe(2);
    expect(s.between.turns.map(bucket => bucket.count)).toEqual([0, 2, 0, 0]);
  });

  test("an offer opens only by a later read of that note; a read before the offer does not count", () => {
    const s = summarize([thread([
      { minute: 0, eligible: true, lookup: "none", recalls: [read("n2")] },
      { minute: 1, eligible: true, lookup: "found", offered: ["n1", "n2"], recalls: [read("n1")] },
      { minute: 30, eligible: true, lookup: "found", offered: ["n3"] },
      { minute: 100, eligible: true, lookup: "none", recalls: [read("n3")] },
    ])]);
    expect(s.offers).toEqual({ requests: 2, openedRequests: 2, notes: 3, openedNotes: 2 });
    expect(s.offerToOpen.turns).toEqual([
      { key: "same", label: "Same request", count: 1 },
      { key: "few", label: "1–5 turns", count: 1 },
      { key: "many", label: "6+ turns", count: 0 },
      { key: "none", label: "No later read", count: 1, censored: true },
    ]);
    expect(s.offerToOpen.time.map(bucket => bucket.count)).toEqual([1, 0, 1, 1]);
  });

  test("one read matches every earlier offer of its note, so matched offers can outnumber reads", () => {
    const s = summarize([thread([
      { minute: 0, eligible: true, lookup: "found", offered: ["n1"] },
      { minute: 5, eligible: true, lookup: "found", offered: ["n1"] },
      { minute: 10, eligible: true, lookup: "none", recalls: [read("n1")] },
    ])]);
    expect(s.offers).toEqual({ requests: 2, openedRequests: 2, notes: 2, openedNotes: 2 });
    expect(s.recalls.outcomes.read).toBe(1);
  });

  test("a recall on a request that was not eligible for lookup still counts, against observed requests", () => {
    const s = summarize([thread([{ minute: 0, eligible: "memory-off", recalls: [{ note: "n1", by: "person", outcome: "read" }] }])]);
    expect(s.requests.eligible).toBe(0);
    expect(s.recalls).toMatchObject({ attempts: 1, observedTurns: 1, by: { agent: 0, person: 1 } });
  });

  test("threads that never recall stay in the denominator as None yet", () => {
    const s = summarize([thread([{ minute: 0, eligible: true, lookup: "none" }]), thread([{ minute: 0, eligible: true, lookup: "none" }, { minute: 90, eligible: true, lookup: "none", recalls: [read("n1")] }])]);
    expect(s.threads).toEqual({ total: 2, withRecall: 1, oneRead: 1, startedEarlier: 0 });
    expect(s.firstRecall.total).toBe(2);
    expect(s.firstRecall.turns.find(bucket => bucket.censored)).toEqual({ key: "none", label: "None yet", count: 1, censored: true });
    expect(s.firstRecall.time.map(bucket => bucket.count)).toEqual([0, 0, 1, 0, 1]);
  });

  test("nothing to summarize gives zeros and no percentage", () => {
    const s = summarize([]);
    expect(s.requests.seen).toBe(0);
    expect(s.between.total).toBe(0);
    expect(percent(3, 0)).toBeNull();
    expect(percent(7, 17)).toBe(41);
  });

  test("a period keeps only its days and marks a thread cut at its start, which leaves first recall", () => {
    const cut = thread([{ minute: -8 * DAY, eligible: true, lookup: "none" }, { minute: -2 * DAY, eligible: true, lookup: "none", recalls: [read("n1")] }]);
    const whole = { ...thread([{ minute: -3 * DAY, eligible: true, lookup: "none" }]), id: "w" };
    const gone = { ...thread([{ minute: -20 * DAY, eligible: true, lookup: "none" }]), id: "g" };
    const kept = inPeriod([cut, whole, gone], 7);
    expect(kept.map(t => [t.id, t.turns.length, t.startedEarlier ?? false])).toEqual([["t", 1, true], ["w", 1, false]]);
    const s = summarize(kept);
    expect(s.threads).toEqual({ total: 2, withRecall: 1, oneRead: 1, startedEarlier: 1 });
    expect(s.firstRecall.total).toBe(1);
    expect(s.firstRecall.turns.map(bucket => bucket.count)).toEqual([0, 0, 0, 0, 1]);
    expect(inPeriod([cut, whole, gone], 30).map(t => t.startedEarlier ?? false)).toEqual([false, false, false]);
  });

  test("coverage marks days before the first observed day unknown and counts real zeros", () => {
    const threads = [thread([{ minute: -2 * DAY + 60, eligible: true, lookup: "none" }, { minute: 30, eligible: "memory-off" }, { minute: 90, eligible: "no-cue" }])];
    expect(periodCoverage(threads, 7, { firstDay: 3, trimmedRows: 5 })).toEqual({ period: 7, observedDays: 4, firstDay: 3, trimmedRows: 5, days: [null, null, null, 0, 1, 0, 2] });
    expect(periodCoverage(threads, 7, { firstDay: 40, trimmedRows: 0 }).observedDays).toBe(7);
  });

  test("the sample's path narrows at every step and keeps its unknowns", () => {
    const s = summarize(inPeriod(SAMPLE_THREADS, 7));
    expect([s.requests.seen, s.requests.eligible, s.lookups.recorded, s.lookups.outcomes.found, s.offers.requests, s.offers.openedRequests]).toEqual([51, 37, 35, 18, 17, 7]);
    expect(s.requests.eligible + s.requests.eligibilityUnknown + Object.values(s.requests.notEligible).reduce((a, b) => a + b, 0)).toBe(s.requests.seen);
    expect(s.lookups.recorded + s.lookups.noRecord).toBe(s.requests.eligible);
    expect(s.threads.total - s.threads.withRecall).toBeGreaterThan(0);
    expect(new Set(SAMPLE_THREADS.map(t => t.id)).size).toBe(SAMPLE_THREADS.length);
    expect(Math.min(...SAMPLE_THREADS.flatMap(t => t.turns.map(turn => turn.minute)))).toBeGreaterThanOrEqual(-SAMPLE_COVERAGE.firstDay * DAY);
    expect([7, 30, 90].map(period => summarize(inPeriod(SAMPLE_THREADS, period as 7 | 30 | 90)).requests.seen)).toEqual([51, 104, 123]);
  });
});

describe("Insights route", () => {
  // The sample preview is chosen explicitly; a direct render has no route scope, so it reads the page scope.
  beforeEach(() => { for (const scope of ["insights", "page"]) sessionStorage.setItem(`test-plugin.cortex.place:${scope}:source`, JSON.stringify("sample")); });

  test("parses insights and refuses extra segments", () => {
    expect(parseRoute("insights")).toEqual({ kind: "insights" });
    expect(parseRoute("insights/extra")).toEqual({ kind: "overview" });
  });

  // The page alone: the registration's title hook reads workstreams on every route, Insights included.
  test("the page is labelled sample data and makes no RPC, SDK or network call", async () => {
    const fetch = vi.spyOn(globalThis, "fetch");
    const slot = renderSlot({ component: CortexPage }, { subPath: "insights" }, {});
    expect(await slot.findByText("Sample data")).toBeTruthy();
    expect(slot.getByText("Invented threads and counts")).toBeTruthy();
    const path = slot.getByRole("list", { name: "Sample requests, from seen to used" });
    expect(within(path).getAllByRole("listitem").map(item => item.firstElementChild?.textContent)).toEqual(["Requests", "Eligible", "Looked up", "Found notes", "Offered", "Read later", "Used"]);
    expect(within(path).getByText("not proof the model read it", { exact: false })).toBeTruthy();
    expect(path.querySelector('[data-part="UsedStage"]')?.textContent).toContain("not measured");
    expect(slot.getByRole("heading", { name: "These counts cannot tell" })).toBeTruthy();
    expect(slot.inspection.rpcCalls).toEqual([]);
    expect(slot.inspection.sdkCalls).toEqual([]);
    expect(fetch).not.toHaveBeenCalled();
  });

  test("offers no control over collection and no links", async () => {
    const slot = renderSlot(app.navPanels[0]!, { subPath: "insights" }, {});
    await slot.findByText("Sample data");
    expect(slot.queryAllByRole("switch")).toEqual([]);
    expect(slot.queryAllByRole("checkbox")).toEqual([]);
    expect(slot.queryAllByRole("link")).toEqual([]);
    expect(slot.container.textContent).not.toMatch(/collect|telemetry|turn on|turned off|enable|disable|opt[ -]?in/i);
    const buttons = slot.getAllByRole("radio").map(button => button.textContent);
    expect(buttons).toEqual(["Local data", "Sample preview", "Last 7 days", "Last 30 days", "Last 90 days", "All · 9", "Your threads · 9", "Delegated · 0", "Turns", "Time"]);
  });

  test("periods select their own sample days, with coverage shown apart from the choice", async () => {
    const slot = renderSlot(app.navPanels[0]!, { subPath: "insights" }, {});
    const period = await slot.findByRole("radiogroup", { name: "Period" });
    expect(within(period).getByRole("radio", { name: "Last 7 days" }).getAttribute("aria-checked")).toBe("true");
    const coverage = () => slot.getByRole("region", { name: "Sample period" });
    const requests = () => within(slot.getByRole("list", { name: "Sample requests, from seen to used" })).getAllByRole("listitem")[0]!.textContent;
    expect(coverage().textContent).toContain("Observed 7 of 7 days");
    expect(requests()).toContain("51");
    expect(slot.getByText("1 thread began before this period, not counted")).toBeTruthy();
    fireEvent.click(within(period).getByRole("radio", { name: "Last 30 days" }));
    expect(coverage().textContent).toContain("Last 30 days");
    expect(coverage().textContent).toContain("Observed 30 of 30 days");
    expect(requests()).toContain("104");
    fireEvent.click(within(period).getByRole("radio", { name: "Last 90 days" }));
    expect(coverage().textContent).toContain("Observed 41 of 90 days · partial");
    expect(coverage().textContent).toContain("Nothing before 40 days ago · those days are unknown, not zero");
    expect(within(coverage()).getByRole("img").getAttribute("aria-label")).toContain("the 49 oldest have no data");
    expect(coverage().textContent).toContain("Nothing trimmed at the size limit");
    expect(requests()).toContain("123");
    expect(slot.getByText("Sample data")).toBeTruthy();
  });

  test("a trimmed sample says how many rows were dropped", () => {
    const slot = renderSlot({ component: InsightsPage }, { coverage: { firstDay: 40, trimmedRows: 120 } });
    expect(slot.getByRole("region", { name: "Sample period" }).textContent).toContain("120 older rows trimmed at the size limit");
  });

  test("a slice with no requests in the period says so and offers a longer period", async () => {
    const slot = renderSlot(app.navPanels[0]!, { subPath: "insights" }, {});
    fireEvent.click(await slot.findByRole("radio", { name: "Delegated · 0" }));
    expect(slot.getByRole("status").textContent).toContain("No sample requests from delegated threads in the last 7 days.");
    expect(slot.getByRole("region", { name: "Sample period" }).textContent).toContain("Observed 7 of 7 days");
    fireEvent.click(slot.getByRole("button", { name: "Show last 30 days" }));
    expect(within(slot.getByRole("radiogroup", { name: "Period" })).getByRole("radio", { name: "Last 30 days" }).getAttribute("aria-checked")).toBe("true");
    expect(slot.getByRole("radio", { name: "Delegated · 4" }).getAttribute("aria-checked")).toBe("true");
  });

  test("a slice filters the sample, keeps the label and shows its real empty states", async () => {
    const slot = renderSlot(app.navPanels[0]!, { subPath: "insights" }, {});
    fireEvent.click(within(await slot.findByRole("radiogroup", { name: "Period" })).getByRole("radio", { name: "Last 30 days" }));
    fireEvent.click(slot.getByRole("radio", { name: "Delegated · 4" }));
    const path = slot.getByRole("list", { name: "Sample requests, from seen to used" });
    expect(within(path).getAllByRole("listitem")[0]!.textContent).toContain("15");
    expect(slot.getByText("Sample data")).toBeTruthy();
    expect(slot.getByText("No recall attempts in this slice.")).toBeTruthy();
    expect(slot.getByText("No thread read two notes.")).toBeTruthy();
    expect(slot.getByText("0 of 4 threads recalled ·", { exact: false })).toBeTruthy();
    expect(within(slot.getByRole("list", { name: "First recall attempt, threads" })).getByText("None yet: 4, still open")).toBeTruthy();
    slot.unmount();
    const again = renderSlot(app.navPanels[0]!, { subPath: "insights" }, {});
    expect((await again.findByRole("radio", { name: "Delegated · 4" })).getAttribute("aria-checked")).toBe("true");
  });

  test("timing switches between turns and time", async () => {
    const slot = renderSlot(app.navPanels[0]!, { subPath: "insights" }, {});
    const gaps = await slot.findByRole("list", { name: "Between reads, gaps" });
    expect(within(gaps).getByText("Same request: 3")).toBeTruthy();
    fireEvent.click(slot.getByRole("radio", { name: "Time" }));
    expect(within(slot.getByRole("list", { name: "Between reads, gaps" })).getByText("> 1 day: 3")).toBeTruthy();
    expect(slot.getByText("2 threads read once, so no gap")).toBeTruthy();
  });

  test("matched offers are worded as later matching reads, never as opens that prove use", () => {
    const sample = [thread([
      { minute: 0, eligible: true, lookup: "found", offered: ["n1"] },
      { minute: 5, eligible: true, lookup: "found", offered: ["n1"] },
      { minute: 10, eligible: true, lookup: "none", recalls: [read("n1")] },
    ])];
    const slot = renderSlot({ component: InsightsPage }, { sample });
    const path = slot.getByRole("list", { name: "Sample requests, from seen to used" });
    const row = within(path).getAllByRole("listitem").find(item => item.firstElementChild?.textContent === "Read later")!;
    expect(row.textContent).toContain("2 · 100% of offered");
    expect(row.textContent).toContain("Offers with a later matching read (2 of 2 notes) · one read can match repeated offers");
    expect(slot.container.querySelector('[data-part="GapLine"]')?.textContent).toContain("2with a later matching read100%");
    expect(path.querySelector('[data-part="UsedStage"]')?.textContent).toContain("a matching read is not proof of use");
    expect(within(slot.getByRole("list", { name: "Recall outcomes" })).getByText("Read").textContent).toBe("Read1");
    expect(within(slot.getByRole("list", { name: "Offer to matching read, offered notes" })).getByText("Same request: 0")).toBeTruthy();
    expect(slot.container.textContent).not.toMatch(/\bopened\b/i);
  });

  test("a recall on a non-eligible request shows against observed requests, not eligible turns", () => {
    const sample = [thread([{ minute: 0, eligible: "memory-off", recalls: [{ note: "n1", by: "person", outcome: "read" }] }])];
    const slot = renderSlot({ component: InsightsPage }, { sample });
    const recalls = slot.container.querySelector('[data-part="Recalls"]')!;
    expect(recalls.textContent).toContain("1attempt across 1 observed request");
    expect(recalls.textContent).toContain("agent 0 · person 1");
    expect(slot.container.textContent).not.toContain("eligible turns");
    expect(slot.getByRole("list", { name: "First recall attempt, threads" })).toBeTruthy();
  });

  test("an empty sample says so and stays labelled", () => {
    const slot = renderSlot({ component: InsightsPage }, { sample: [] });
    expect(slot.getByRole("status").textContent).toContain("No sample requests in the last 7 days.");
    expect(slot.getByText("Sample data")).toBeTruthy();
    expect(slot.queryByRole("list", { name: "Sample requests, from seen to used" })).toBeNull();
  });

  test("the sidebar row is plain Insights, marks itself current and navigates", async () => {
    const slot = renderSlot({ component: CortexSidebar }, { subPath: "insights" }, {});
    const row = await slot.findByRole("button", { name: "Insights" });
    expect(row.getAttribute("aria-current")).toBe("page");
    expect(row.textContent).toBe("Insights");
    expect(slot.getByRole("button", { name: "Overview" }).getAttribute("aria-current")).toBeNull();
    fireEvent.click(row);
    expect(slot.inspection.navigateCalls.at(-1)).toMatchObject({ method: "toPluginPanel", path: "cortex", options: { subPath: "insights" } });
  });

  test("the title is Insights and the root restores Insights", async () => {
    function PageTitle({ subPath }: { subPath: string }) { return <span>{useCortexPageTitle({ subPath })?.title}</span>; }
    const title = renderSlot({ component: PageTitle }, { subPath: "insights" }, {});
    expect(await title.findByText("Insights")).toBeTruthy();
    title.unmount();
    const previous = renderSlot(app.navPanels[0]!, { subPath: "insights" }, {});
    await previous.findByText("Sample data");
    previous.unmount();
    const slot = renderSlot(app.navPanels[0]!, { subPath: "" }, {});
    await waitFor(() => expect(slot.inspection.navigateCalls.at(-1)).toMatchObject({ options: { subPath: "insights", replace: true } }));
  });
});
