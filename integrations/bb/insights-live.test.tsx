// @vitest-environment jsdom
import { act, cleanup, fireEvent, waitFor, within } from "@testing-library/react";
import { createFakePluginHost } from "@get-bb/plugin-sdk/testing";
import { loadPluginApp, renderSlot } from "@get-bb/plugin-sdk/testing/app";
import { afterEach, beforeAll, describe, expect, test, vi } from "vitest";
import { registerMemoryTelemetry, TELEMETRY_MIGRATIONS } from "./memory-telemetry";
import { DAY_MS, summarizeTelemetry, type TelemetryEvent, telemetrySummarySchema } from "./memory-telemetry-report";
import { telemetryRpcContract } from "./ui/insights-local";
import { CortexPage, CortexSidebar, useCortexPageTitle } from "./ui/page";

vi.mock("sonner", () => ({ toast: Object.assign(vi.fn(), { error: vi.fn(), success: vi.fn() }) }));
let app: Awaited<ReturnType<typeof loadPluginApp>>;
beforeAll(async () => { app = await loadPluginApp(() => import("./app")); });
afterEach(() => { cleanup(); localStorage.clear(); sessionStorage.clear(); });

type Days = 7 | 30 | 90;
type Summary = ReturnType<typeof telemetrySummarySchema.parse>;
const NOW = 100 * DAY_MS;
const A = "a".repeat(64);
const B = "b".repeat(64);
const C = "c".repeat(64);
let order = 0;
const at = (daysAgo: number) => NOW - daysAgo * DAY_MS;
const request = (thread: string, seq: number, time: number, decision: "eligible" | "off" | "no_cue" | "unknown" = "eligible", audience: "visible_root" | "visible_delegate" = "visible_root"): TelemetryEvent =>
  ({ kind: "request", thread, segment: 0, order: order++, at: time, seq, index: seq, decision, mode: "write", shape: "later", initiator: "user", child: audience === "visible_delegate", steerable: true, audience });
const lookup = (thread: string, seq: number, time: number, outcome: "steer_sent" | "steer_queued" | "no_hits" | "late", hits: number[] = []): TelemetryEvent =>
  ({ kind: "lookup", thread, segment: 0, order: order++, at: time, seq, index: seq, elapsedMs: 400, outcome, cliStarted: true, hitCount: hits.length, hits: hits.map(id => ({ id })) });
const recall = (thread: string, seq: number | null, time: number, outcome: "read_ok" | "listed" | "duplicate" | "budget_refused" | "error", ids: number[] = [], shape: "task" | "search" = "task"): TelemetryEvent =>
  ({ kind: "recall", thread, segment: 0, order: order++, at: time, seq, index: seq, mode: "write", audience: "visible_root", elapsedMs: 300, shape, outcome, cliStarted: outcome !== "duplicate" && outcome !== "budget_refused", scoped: false, ids });

// Two eligible requests: one sends task references 7 and 8, one is queued with 9. One task read matches 7.
// Thread C has an observed request and no recall, so zero-recall threads stay in the count.
function activity(): TelemetryEvent[] {
  order = 0;
  return [
    request(A, 1, at(3)), lookup(A, 1, at(3) + 1000, "steer_sent", [7, 8]),
    request(A, 2, at(3) + 60_000), lookup(A, 2, at(3) + 61_000, "steer_queued", [9]),
    recall(A, 2, at(3) + 120_000, "read_ok", [7]),
    recall(A, 2, at(3) + 130_000, "listed", [], "search"),
    recall(A, 2, at(3) + 131_000, "duplicate"),
    recall(A, 2, at(3) + 132_000, "budget_refused"),
    recall(B, null, at(2), "read_ok", [11]),
    request(B, 1, at(1), "off", "visible_delegate"),
    request(B, 2, at(1) + 1000, "unknown", "visible_delegate"),
    request(C, 1, at(1) + 2000, "no_cue"),
  ];
}

function summary(days: Days, events: TelemetryEvent[] = activity(), over: { enabled?: boolean; coverage?: Partial<Summary["coverage"]>; health?: Partial<Summary["health"]> } = {}): Summary {
  const times = events.map(event => event.at);
  return telemetrySummarySchema.parse({
    surface: "bb",
    enabled: over.enabled ?? true,
    health: { buffered: 0, bufferDropped: 0, invalidDropped: 0, storageDropped: 0, storageErrors: 0, capPruned: 0, ...over.health },
    coverage: {
      periodDays: days, windowStartMs: NOW - days * DAY_MS, windowEndMs: NOW, effectiveStartMs: NOW - days * DAY_MS,
      retentionDays: 90, retentionLimited: false, rowLimit: 10_000, capacityLimited: false, capacityPrunedThroughMs: null,
      firstRetainedEventAtMs: times.length ? Math.min(...times) : null, lastRetainedEventAtMs: times.length ? Math.max(...times) : null,
      retainedEvents: events.length, futureRowsSkipped: 0, unreadableRowsSkipped: 0, continuousCoverageKnown: false,
      enabledSinceThisLoadMs: over.enabled === false ? null : NOW - 2 * DAY_MS, ...over.coverage,
    },
    ...summarizeTelemetry(events),
  });
}

const summaryCalls = (slot: ReturnType<typeof renderSlot>) => slot.inspection.rpcCalls.filter(call => call.method === "memoryTelemetrySummary");
const empty = { items: [], total: 0, limit: 100, offset: 0 };
const pageRpc = {
  reviewQueue: () => empty, problems: () => ({ problems: [] }), sectionList: () => ({ sections: [] }), sectionBindings: () => ({ bindings: [] }),
  workstreamList: () => ({ workstreams: [], total: 0, limit: 100, offset: 0 }), knowledgeSearch: () => ({ items: [], total: 0, limit: 50, offset: 0 }),
};
function options(handler: (input: { days: Days }) => Summary | Promise<Summary> = input => summary(input.days)) {
  return { rpc: { ...pageRpc, memoryTelemetrySummary: handler }, experimental_rpcContract: telemetryRpcContract } as never;
}
const renderInsights = (opts = options()) => renderSlot({ component: CortexPage }, { subPath: "insights" }, opts);
const period = (slot: ReturnType<typeof renderSlot>, days: Days) => within(slot.getByRole("radiogroup", { name: "Period" })).getByRole("radio", { name: `Last ${days} days` });
function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}

describe("local data requests", () => {
  test("reads the chosen period on entry, change and refresh, but not on a repeated choice", async () => {
    const slot = renderInsights();
    await slot.findByRole("region", { name: "Local data status" });
    expect(summaryCalls(slot).map(call => call.input)).toEqual([{ days: 7 }]);
    fireEvent.click(period(slot, 30));
    await waitFor(() => expect(slot.getByRole("region", { name: "Local data status" }).textContent).toContain("Last 30 days"));
    fireEvent.click(period(slot, 30));
    expect(summaryCalls(slot).map(call => call.input)).toEqual([{ days: 7 }, { days: 30 }]);
    fireEvent.click(period(slot, 90));
    await waitFor(() => expect(slot.getByRole("region", { name: "Local data status" }).textContent).toContain("Last 90 days"));
    fireEvent.click(slot.getByRole("button", { name: "Refresh" }));
    await waitFor(() => expect(summaryCalls(slot)).toHaveLength(4));
    expect(summaryCalls(slot).map(call => call.input)).toEqual([{ days: 7 }, { days: 30 }, { days: 90 }, { days: 90 }]);
  });

  test("switching the active server on one client never shows the other server's answer", async () => {
    const servers = { status: "ready", servers: [{ id: "server_primary", origin: "https://bb.example", name: "Primary", active: true, kind: "custom" }], switchTo: () => {} };
    let answer = summary(7);
    const opts = { ...(options(() => answer) as object), servers } as never;
    const View = () => <CortexPage subPath="insights" />;
    const slot = renderSlot({ component: View }, {}, opts);
    expect((await slot.findByRole("region", { name: "Local data status" })).textContent).toContain("12 events recorded");
    let release!: () => void;
    const held = new Promise<void>(resolve => { release = resolve; });
    answer = summary(7, []);
    (opts as unknown as { rpc: Record<string, unknown> }).rpc.memoryTelemetrySummary = async () => { await held; return answer; };
    servers.servers[0]!.id = "server_other";
    slot.rerender(<View />);
    expect(slot.getByRole("status", { name: "Loading local data" })).toBeTruthy();
    expect(slot.container.textContent).not.toContain("12 events recorded");
    await act(async () => { release(); await held; });
    expect(await slot.findByText(/unknown, not zero use/)).toBeTruthy();
    expect(summaryCalls(slot)).toHaveLength(2);
  });

  test("while the server list loads, nothing is read or shown", async () => {
    const opts = { ...(options() as object), servers: { status: "loading", servers: [], switchTo: () => {} } } as never;
    const slot = renderInsights(opts);
    expect(slot.getByRole("status", { name: "Loading local data" })).toBeTruthy();
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 20)); });
    expect(summaryCalls(slot)).toEqual([]);
  });

  test("an active server that cannot be named safely is unavailable, with nothing read", async () => {
    const server = (id: string) => ({ id, origin: "https://bb.example", name: id, active: true, kind: "custom" });
    const slot = renderInsights({ ...(options() as object), servers: { status: "ready", servers: [server("one"), server("two")], switchTo: () => {} } } as never);
    expect(slot.getByRole("alert").textContent).toContain("cannot be identified safely");
    expect(within(slot.getByRole("alert")).queryByRole("button", { name: "Retry" })).toBeNull();
    expect(slot.getByRole("button", { name: "Refresh" }).hasAttribute("disabled")).toBe(true);
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 20)); });
    expect(summaryCalls(slot)).toEqual([]);
  });

  test("ignores the retired source preference and loads local data", async () => {
    sessionStorage.setItem("test-plugin.cortex.place:insights:source", JSON.stringify("sample"));
    const slot = renderInsights();
    expect(slot.queryByRole("radiogroup", { name: "Data" })).toBeNull();
    expect(await slot.findByRole("region", { name: "Local data status" })).toBeTruthy();
    expect(summaryCalls(slot).map(call => call.input)).toEqual([{ days: 7 }]);
  });

  test("other Cortex pages and the sidebar never read the summary", async () => {
    for (const subPath of ["overview", "review", "library", "workstreams"]) {
      const slot = renderSlot({ component: CortexPage }, { subPath }, options());
      await act(async () => { await new Promise(resolve => setTimeout(resolve, 20)); });
      expect(summaryCalls(slot)).toEqual([]);
      slot.unmount();
    }
    const sidebar = renderSlot({ component: CortexSidebar }, { subPath: "insights" }, options());
    expect((await sidebar.findByRole("button", { name: "Insights" })).getAttribute("aria-current")).toBe("page");
    expect(summaryCalls(sidebar)).toEqual([]);
  });

  test("the Insights sidebar row navigates without reading telemetry", async () => {
    const slot = renderSlot({ component: CortexSidebar }, { subPath: "insights" }, options());
    const row = await slot.findByRole("button", { name: "Insights" });
    expect(row.getAttribute("aria-current")).toBe("page");
    expect(slot.getByRole("button", { name: "Overview" }).getAttribute("aria-current")).toBeNull();
    fireEvent.click(row);
    expect(slot.inspection.navigateCalls.at(-1)).toMatchObject({ method: "toPluginPanel", path: "cortex", options: { subPath: "insights" } });
    expect(summaryCalls(slot)).toEqual([]);
  });

  test("the title is Insights and the root restores Insights", async () => {
    function PageTitle({ subPath }: { subPath: string }) { return <span>{useCortexPageTitle({ subPath })?.title}</span>; }
    const title = renderSlot({ component: PageTitle }, { subPath: "insights" }, options());
    expect(await title.findByText("Insights")).toBeTruthy();
    title.unmount();
    const previous = renderSlot(app.navPanels[0]!, { subPath: "insights" }, options());
    await previous.findByRole("region", { name: "Local data status" });
    previous.unmount();
    const slot = renderSlot(app.navPanels[0]!, { subPath: "" }, options());
    await waitFor(() => expect(slot.inspection.navigateCalls.at(-1)).toMatchObject({ options: { subPath: "insights", replace: true } }));
  });

  test("realtime signals and a reconnect do not reread the summary", async () => {
    const slot = renderInsights();
    await slot.findByRole("region", { name: "Local data status" });
    await act(async () => {
      for (const channel of ["memory", "all", "workstreams", "sections", "thread", "task"]) await slot.behavior.emitRealtime(channel, null);
      await slot.behavior.setRealtimeConnectionState("reconnecting");
      await slot.behavior.setRealtimeConnectionState("connected");
    });
    expect(summaryCalls(slot)).toHaveLength(1);
  });

  test("a late answer for an earlier period is ignored", async () => {
    const pending = new Map<Days, ReturnType<typeof deferred<Summary>>>();
    const slot = renderInsights(options(input => { const d = deferred<Summary>(); pending.set(input.days, d); return d.promise; }));
    await waitFor(() => expect(pending.has(7)).toBe(true));
    fireEvent.click(period(slot, 30));
    await waitFor(() => expect(pending.has(30)).toBe(true));
    await act(async () => { pending.get(30)!.resolve(summary(30)); });
    await waitFor(() => expect(slot.getByRole("region", { name: "Local data status" }).textContent).toContain("Last 30 days"));
    await act(async () => { pending.get(7)!.resolve(summary(7, [])); });
    expect(slot.getByRole("region", { name: "Local data status" }).textContent).toContain("Last 30 days");
    expect(slot.queryByText(/No events recorded/)).toBeNull();
  });

  test("an answer for another period than the one asked is refused, not shown", async () => {
    const slot = renderInsights(options(() => summary(30)));
    expect((await slot.findByRole("alert")).textContent).toContain("did not match");
    expect(slot.queryByRole("region", { name: "From request to offer" })).toBeNull();
  });

  test("an answer the contract rejects says so in words, never as a raw issue list", async () => {
    const slot = renderInsights(options(input => ({ ...summary(input.days), coverage: { ...summary(input.days).coverage, windowEndMs: 1.5 } })));
    const alert = await slot.findByRole("alert");
    expect(alert.textContent).toContain("could not be read");
    expect(alert.textContent).not.toMatch(/invalid_type|expected|\[|\{/);
    expect(slot.queryByRole("region", { name: "From request to offer" })).toBeNull();
  });

  test("nothing from an earlier page survives into a new one before its own answer", async () => {
    const first = renderInsights();
    await first.findByRole("region", { name: "Local data status" });
    first.unmount();
    const second = renderInsights(options(() => new Promise<Summary>(() => {})));
    expect(second.getByRole("status", { name: "Loading local data" })).toBeTruthy();
    expect(second.queryByRole("region", { name: "From request to offer" })).toBeNull();
    expect(JSON.stringify({ ...localStorage, ...sessionStorage })).not.toMatch(/retainedEvents|trackedSentTaskRefs/);
  });
});

describe("local data states", () => {
  test("a failure says local data is unavailable and Retry reads again", async () => {
    let fail = true;
    const slot = renderInsights(options(input => { if (fail) throw new Error("Could not read local memory telemetry."); return summary(input.days); }));
    const alert = await slot.findByRole("alert");
    expect(alert.textContent).toContain("Could not read local memory telemetry.");
    expect(slot.queryByRole("region", { name: "From request to offer" })).toBeNull();
    fail = false;
    fireEvent.click(within(alert).getByRole("button", { name: "Retry" }));
    expect(await slot.findByRole("region", { name: "From request to offer" })).toBeTruthy();
    expect(summaryCalls(slot)).toHaveLength(2);
  });

  test("a failed refresh keeps the earlier answer for the same period, marked as earlier", async () => {
    let fail = false;
    const slot = renderInsights(options(input => { if (fail) throw new Error("Storage busy"); return summary(input.days); }));
    await slot.findByRole("region", { name: "From request to offer" });
    fail = true;
    fireEvent.click(slot.getByRole("button", { name: "Refresh" }));
    expect((await slot.findByRole("alert")).textContent).toMatch(/Showing the earlier answer.*Storage busy/);
    expect(slot.getByRole("region", { name: "From request to offer" })).toBeTruthy();
  });

  test("no recorded events is unknown, not zero use, with a working refresh", async () => {
    const slot = renderInsights(options(input => summary(input.days, [])));
    const note = await slot.findByText(/No events recorded in the last 7 days/);
    expect(note.closest("[role=status]")?.textContent).toContain("unknown, not zero use");
    expect(slot.queryByRole("region", { name: "From request to offer" })).toBeNull();
    expect(slot.queryByText(/^0 attempts/)).toBeNull();
    fireEvent.click(within(note.closest("[role=status]") as HTMLElement).getByRole("button", { name: "Refresh" }));
    await waitFor(() => expect(summaryCalls(slot)).toHaveLength(2));
  });

  test("recording off is a state, not a control, and kept events still show", async () => {
    const slot = renderInsights(options(input => summary(input.days, activity(), { enabled: false })));
    const status = await slot.findByRole("region", { name: "Local data status" });
    expect(status.textContent).toContain("Recording off");
    expect(status.textContent).toContain("12 events recorded");
    expect(slot.getByRole("region", { name: "From request to offer" })).toBeTruthy();
    expect(slot.queryAllByRole("switch")).toEqual([]);
    expect(slot.queryAllByRole("checkbox")).toEqual([]);
    expect(slot.queryAllByRole("link")).toEqual([]);
    expect(slot.container.textContent).not.toMatch(/turn on|turn off|enable|disable|opt[ -]?in|by default/i);
  });

  test("retention, the storage cap, skipped rows and dropped events are explicit", async () => {
    const slot = renderInsights(options(input => summary(input.days, activity(), {
      coverage: { retentionDays: 30, retentionLimited: true, effectiveStartMs: NOW - 30 * DAY_MS, capacityLimited: true, capacityPrunedThroughMs: NOW - 20 * DAY_MS, unreadableRowsSkipped: 2 },
      health: { buffered: 3, bufferDropped: 4 },
    })));
    fireEvent.click(period(slot, 90));
    const status = await slot.findByRole("region", { name: "Local data status" });
    await waitFor(() => expect(status.textContent).toContain("Last 90 days"));
    expect(status.textContent).toContain("Kept for 30 days, so the oldest 60 days of this period are not covered");
    expect(status.textContent).toContain("Oldest events trimmed at the 10,000-event cap");
    expect(status.textContent).toContain("2 unreadable rows skipped");
    expect(status.textContent).toContain("3 waiting to save, not counted");
    expect(status.textContent).toContain("4 dropped");
    expect(status.textContent).toContain("Time between events is not covered");
    expect(within(status).getByRole("img").getAttribute("aria-label")).toMatch(/outside retention.*trimmed/);
  });
});

describe("local data meaning", () => {
  test("sent and queued are separate, matching reads count task references, and use is not measured", async () => {
    const slot = renderInsights();
    const path = await slot.findByRole("region", { name: "From request to offer" });
    const rows = within(path).getAllByRole("listitem");
    const row = (label: string) => rows.find(item => item.firstElementChild?.textContent === label)!;
    expect(row("Requests").textContent).toContain("5");
    expect(row("Eligible").textContent).toContain("2 · 40% of observed");
    expect(row("Eligible").textContent).toContain("1 unknown");
    expect(row("Eligible").textContent).toContain("1 memory off · 1 no recall cue");
    expect(row("Sent").textContent).toContain("1 · 50% of looked up");
    expect(row("Queued").textContent).toContain("1 · 50% of looked up");
    expect(row("Queued").textContent).toContain("not counted as sent");
    expect(row("Read later").textContent).toContain("1 · 50% of sent references");
    expect(row("Read later").textContent).toContain("one read can match several sends");
    expect(row("Used").textContent).toContain("not measured");
    expect(slot.container.querySelector('[data-part="GapLine"]')?.textContent).toMatch(/2task references sent.*1with a later matching read50%.*\?used/);
    expect(path.textContent).not.toMatch(/\bopened\b/i);
  });

  test("attempts, task reads and search listings are counted apart, with the per-request rate from correlated attempts", async () => {
    const slot = renderInsights();
    const recalls = await slot.findByRole("region", { name: "Recalls" });
    expect(recalls.textContent).toContain("5attempts");
    expect(recalls.textContent).toContain("4 in an observed request · 1 outside a request");
    expect(recalls.textContent).toContain("0.80 per observed request");
    const outcomes = within(recalls).getByRole("list", { name: "Recall outcomes" });
    expect(within(outcomes).getByText("Task reads").parentElement?.textContent).toBe("Task reads2");
    expect(within(outcomes).getByText("Search listings").parentElement?.textContent).toBe("Search listings1");
    expect(within(outcomes).getByText("Duplicate").parentElement?.textContent).toBe("Duplicate1");
    expect(within(outcomes).getByText("Over budget").parentElement?.textContent).toBe("Over budget1");
    expect(recalls.textContent).toContain("whether it changed is not recorded");
    expect(recalls.textContent).toContain("2 of 3 threads with an observed request recorded an attempt · 1 none");
    expect(recalls.textContent).not.toMatch(/person|agent \d/);
  });

  test("timing shows only recorded quantiles, marks missing ones and never draws days or first-recall charts", async () => {
    const slot = renderInsights();
    const timing = await slot.findByRole("region", { name: "When recalls happen" });
    const attempts = within(timing).getByRole("list", { name: "Between attempts, observed requests" });
    expect(within(attempts).getByText("p50: 0 requests")).toBeTruthy();
    expect(within(timing).getByText("No gaps recorded")).toBeTruthy();
    fireEvent.click(within(timing).getByRole("radio", { name: "Time" }));
    expect(within(within(timing).getByRole("list", { name: "Sent to later read, time" })).getByText("p50: 2.0 min")).toBeTruthy();
    expect(within(timing).getByRole("table", { name: "How long reads took" })).toBeTruthy();
    expect(slot.container.textContent).not.toMatch(/First recall|None yet|days ago to today/);
  });

  test("a gap that is not measured is counted once, with each reason named", async () => {
    order = 0;
    const events = [
      recall(A, null, at(3), "read_ok", [1]),
      { ...recall(A, null, at(3) + 60_000, "read_ok", [2]), segment: 1 },
      { ...recall(A, null, at(3) + 120_000, "read_ok", [3]), segment: 1 },
    ];
    const slot = renderInsights(options(input => summary(input.days, events)));
    const timing = await slot.findByRole("region", { name: "When recalls happen" });
    fireEvent.click(within(timing).getByRole("radio", { name: "Time" }));
    const attempts = within(timing).getAllByRole("figure").find(figure => figure.textContent?.startsWith("Between attempts"))!;
    expect(attempts.textContent).toContain("1 gap not measured: 1 across a restart");
    expect(attempts.textContent?.match(/not measured/g)).toHaveLength(1);
  });
});

test("the client contract matches what the backend registers", async () => {
  const { bb, harness } = createFakePluginHost({ pluginId: "cortex" });
  bb.storage.migrate(bb.storage.database(), TELEMETRY_MIGRATIONS);
  registerMemoryTelemetry(bb);
  const out = await harness.behavior.callRpc("memoryTelemetrySummary", { days: 90 });
  expect(telemetryRpcContract.memoryTelemetrySummary.output.parse(out).coverage.periodDays).toBe(90);
  expect(telemetryRpcContract.memoryTelemetrySummary.input.parse({ days: 30 })).toEqual({ days: 30 });
  await harness.lifecycle.dispose();
});
