import { useCallback, useEffect, useId, useRef, useState } from "react";
import { z } from "zod";
import { experimental_useServers, useRpc, useSdk } from "@get-bb/plugin-sdk/app";
import { Button } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import { Skeleton } from "@/components/ui/skeleton";
import { cn } from "@/lib/utils";
import { DAY_MS, telemetryPeriodDaysSchema, telemetrySummarySchema } from "../memory-telemetry-report";
import { plural } from "./copy";
import { failureOf, type RpcFailure } from "./data";
import { activeServerIdentity } from "./draft-intent";
import { type Period, percent } from "./insights-model";
import { LimitList, SectionTitle, Stage, ThreadSquares, UsedStage } from "./insights-parts";
import { shortTime } from "./model";
import { EmptyNote, FailureNotice, Hint, Segmented } from "./parts";
import { oneOf, usePlaceState } from "./place";

/** The client's view of the backend's summary read; the backend also accepts null, which this page never sends. */
export const telemetryRpcContract = {
  memoryTelemetrySummary: { input: z.strictObject({ days: telemetryPeriodDaysSchema }), output: telemetrySummarySchema },
} as const;
type Summary = z.infer<typeof telemetrySummarySchema>;
type Distribution = Summary["cadence"]["attempts"]["wallMs"];
type Target = { host: object; server: string; period: Period };
export type SummaryRead = { summary: Summary | null; error: RpcFailure | null; loading: boolean; canRead: boolean; refresh: () => void };

const MISMATCH: RpcFailure = { code: "invalid_output", message: "The answer did not match the chosen period, so nothing from it is shown." };
const UNREADABLE: RpcFailure = { code: "invalid_output", message: "The answer could not be read, so nothing from it is shown." };
// A shape failure carries the validator's issue list as its message; the page says what it means instead.
const plainFailure = (cause: unknown): RpcFailure => {
  const failure = failureOf(cause);
  return failure.code === "invalid_output" || failure.code === "invalid_input" ? UNREADABLE : failure;
};

/**
 * One summary read per chosen period and server: on entry, on a period or server change and on Refresh, never on
 * realtime signals. Answers live only in this component, tagged with the client, the active server and the period they
 * were asked for, so a late answer for another period or server is dropped and nothing is cached or stored. Nothing is
 * read until the active server can be named, because one client can switch servers.
 */
export function useTelemetrySummary(period: Period, active: boolean): SummaryRead {
  const rpc = useRpc<typeof telemetryRpcContract>();
  const host = useSdk();
  const servers = experimental_useServers();
  const { identity, error: serverError } = activeServerIdentity(servers, window.location.origin);
  const server = identity ? JSON.stringify(identity) : null;
  const waiting = servers?.status === "loading";
  const [answer, setAnswer] = useState<Target & { summary: Summary } | null>(null);
  const [failure, setFailure] = useState<Target & { error: RpcFailure } | null>(null);
  const [pending, setPending] = useState<Target | null>(null);
  const latest = useRef(0);
  const asked = useRef<Target | null>(null);
  const load = useCallback(() => {
    if (server === null) return;
    const id = ++latest.current;
    const target = { host, server, period };
    asked.current = target;
    setPending(target);
    rpc.call("memoryTelemetrySummary", { days: period }).then(
      out => {
        if (id !== latest.current) return;
        const parsed = telemetrySummarySchema.safeParse(out);
        if (!parsed.success) setFailure({ ...target, error: UNREADABLE });
        else if (parsed.data.coverage.periodDays !== period) setFailure({ ...target, error: MISMATCH });
        else {
          setAnswer({ ...target, summary: parsed.data });
          setFailure(null);
        }
        setPending(null);
      },
      cause => {
        if (id !== latest.current) return;
        setFailure({ ...target, error: plainFailure(cause) });
        setPending(null);
      },
    );
  }, [rpc, host, server, period]);
  const current = useCallback((value: Target | null) => value !== null && value.host === host && value.server === server && value.period === period, [host, server, period]);
  useEffect(() => {
    if (active && server !== null && !current(asked.current)) load();
  }, [active, server, current, load]);
  if (server === null) return { summary: null, error: waiting ? null : { code: "unavailable", message: serverError ?? "The active server is unknown." }, loading: waiting, canRead: false, refresh: load };
  return {
    summary: current(answer) ? answer!.summary : null,
    error: current(failure) ? failure!.error : null,
    loading: current(pending),
    canRead: true,
    refresh: load,
  };
}

const at = (ms: number) => shortTime(new Date(ms).toISOString());

/** A duration in the largest unit that keeps it readable. */
export function duration(ms: number): string {
  if (ms < 1000) return `${ms} ms`;
  const steps: Array<[number, string]> = [[1000, "s"], [60_000, "min"], [3_600_000, "h"], [DAY_MS, "d"]];
  const limits = [60_000, 3_600_000, 2 * DAY_MS, Number.POSITIVE_INFINITY];
  const index = limits.findIndex(limit => ms < limit);
  const [unit, word] = steps[index]!;
  const value = ms / unit;
  return `${value < 10 ? value.toFixed(1) : Math.round(value)} ${word}`;
}
const requestsWord = (n: number) => plural(n, "request");

export function LocalInsights({ period, read }: { period: Period; read: SummaryRead }) {
  const limitsId = useId();
  const { summary, error } = read;
  if (!summary) {
    return (
      <div className="px-4 py-4 @min-[900px]:px-5">
        {error ? <FailureNotice failure={error} onRetry={read.canRead ? read.refresh : undefined} title="Local data is unavailable." /> : (
          <div role="status" aria-label="Loading local data" aria-busy="true" className="flex flex-col gap-2 py-2">
            <Skeleton className="h-6 w-full" /><Skeleton className="h-24 w-full" /><Skeleton className="h-24 w-4/5" />
          </div>
        )}
      </div>
    );
  }
  return (
    <div className="flex flex-col gap-6 px-4 py-4 @min-[900px]:px-5">
      {error ? <FailureNotice failure={error} onRetry={read.refresh} title="Showing the earlier answer." /> : null}
      <LocalStatus summary={summary} />
      {summary.coverage.retainedEvents === 0 ? (
        <div role="status">
          <EmptyNote icon="ChartColumn" action={<Button variant="outline" size="sm" onClick={read.refresh} disabled={read.loading}>Refresh</Button>}>
            No events recorded in the last {period} days · unknown, not zero use{summary.enabled ? "" : " · recording is off"}
          </EmptyNote>
        </div>
      ) : (<>
        <div className="grid min-w-0 gap-6 @min-[900px]:grid-cols-[minmax(0,3fr)_minmax(17rem,2fr)]">
          <LocalPath summary={summary} />
          <LocalRecalls summary={summary} />
        </div>
        <LocalTiming summary={summary} />
        <LimitList
          id={limitsId}
          items={[
            ["CircleQuestion", "Whether a note helped the work"],
            ["EyeOff", "Whether the model read a sent reference"],
            ["Link", "Which send led to a later read"],
            ["Clock", "What happened between events"],
          ]}
        />
      </>)}
    </div>
  );
}

function LocalStatus({ summary }: { summary: Summary }) {
  const { coverage, health, enabled } = summary;
  const dropped = health.bufferDropped + health.invalidDropped + health.storageDropped;
  const uncovered = Math.round((coverage.effectiveStartMs - coverage.windowStartMs) / DAY_MS);
  const healthFacts = [
    health.buffered > 0 ? `${health.buffered} waiting to save, not counted` : null,
    dropped > 0 ? `${dropped} dropped` : null,
    health.storageErrors > 0 ? plural(health.storageErrors, "storage error") : null,
    health.capPruned > 0 ? `${health.capPruned} trimmed at the cap` : null,
  ].filter(fact => fact !== null);
  const skipped = [
    coverage.unreadableRowsSkipped > 0 ? `${plural(coverage.unreadableRowsSkipped, "unreadable row")} skipped` : null,
    coverage.futureRowsSkipped > 0 ? `${plural(coverage.futureRowsSkipped, "row")} dated later than now skipped` : null,
  ].filter(fact => fact !== null);
  return (
    <section aria-label="Local data status" data-part="LocalStatus" className="flex min-w-0 flex-col gap-2">
      <div className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1 text-[12.5px]">
        <span className="font-semibold">Last {coverage.periodDays} days</span>
        <span className="text-muted-foreground">As of {at(coverage.windowEndMs)}</span>
        <span className="flex-1" />
        <span className="inline-flex min-w-0 flex-wrap items-center gap-x-1.5">
          <Icon name={enabled ? "CircleCheck" : "Pause"} className={cn("size-3.5 shrink-0", enabled ? "text-success" : "text-muted-foreground")} aria-hidden />
          <b className="font-semibold whitespace-nowrap">{enabled ? "Recording on" : "Recording off"}</b>
          {enabled && coverage.enabledSinceThisLoadMs !== null ? <span className="whitespace-nowrap text-muted-foreground">· current run since {at(coverage.enabledSinceThisLoadMs)}</span> : null}
        </span>
        <span className="tabular-nums">{plural(coverage.retainedEvents, "event")} recorded</span>
      </div>
      <TimeBounds coverage={coverage} />
      <ul className="flex min-w-0 flex-col gap-1 text-[11.5px] text-muted-foreground">
        <li>
          {coverage.retentionLimited ? <span className="text-warning-text">Kept for {coverage.retentionDays} days, so the oldest {uncovered} days of this period are not covered</span> : `Kept for ${coverage.retentionDays} days`}
          {coverage.capacityLimited ? null : ` · nothing trimmed at the ${coverage.rowLimit.toLocaleString("en-US")}-event cap`}
        </li>
        {coverage.capacityLimited ? (
          <li className="text-warning-text">Oldest events trimmed at the {coverage.rowLimit.toLocaleString("en-US")}-event cap{coverage.capacityPrunedThroughMs !== null ? ` · events before ${at(coverage.capacityPrunedThroughMs)} may be missing` : ""}</li>
        ) : null}
        {skipped.length > 0 ? <li>{skipped.join(" · ")}</li> : null}
        <li>Time between events is not covered: idle, off and closed look the same</li>
        <li>Since Cortex loaded: {healthFacts.length > 0 ? healthFacts.join(" · ") : "nothing dropped"}</li>
      </ul>
    </section>
  );
}

/** The period as a line: what retention and the cap leave out, and the span from the first to the last kept event. */
function TimeBounds({ coverage }: { coverage: Summary["coverage"] }) {
  const span = Math.max(1, coverage.windowEndMs - coverage.windowStartMs);
  const pos = (ms: number) => Math.min(100, Math.max(0, (100 * (ms - coverage.windowStartMs)) / span));
  const retention = coverage.retentionLimited ? pos(coverage.effectiveStartMs) : 0;
  const trimmedTo = coverage.capacityLimited ? pos(coverage.capacityPrunedThroughMs ?? coverage.firstRetainedEventAtMs ?? coverage.effectiveStartMs) : retention;
  const first = coverage.firstRetainedEventAtMs;
  const last = coverage.lastRetainedEventAtMs;
  const parts = [
    coverage.retentionLimited ? "the oldest part is outside retention" : null,
    coverage.capacityLimited ? "the oldest kept events were trimmed at the cap" : null,
    first !== null && last !== null ? `events from ${at(first)} to ${at(last)}, with gaps unknown` : "no events",
  ].filter(part => part !== null);
  return (
    <div data-part="TimeBounds" className="flex min-w-0 flex-col gap-1">
      <div role="img" aria-label={`Last ${coverage.periodDays} days: ${parts.join(", ")}.`} className="relative h-5 min-w-0 bg-surface-recessed">
        {retention > 0 ? <span className="cortex-insights-unmeasured absolute inset-y-0 left-0 border border-dashed border-foreground/60" style={{ width: `${retention}%` }} /> : null}
        {trimmedTo > retention ? <span className="cortex-insights-hatch absolute inset-y-0" style={{ left: `${retention}%`, width: `${trimmedTo - retention}%` }} /> : null}
        {first !== null && last !== null ? <span className="absolute inset-y-1 min-w-0.5 bg-primary" style={{ left: `${pos(first)}%`, width: `${pos(last) - pos(first)}%` }} /> : null}
      </div>
      <div aria-hidden className="flex justify-between gap-x-3 text-[11px] text-muted-foreground">
        <span>{coverage.periodDays} days ago</span>
        <span>now</span>
      </div>
      {first !== null || trimmedTo > retention || retention > 0 ? (
        <div aria-hidden className="flex flex-wrap gap-x-3 text-[11px] text-muted-foreground">
          {first !== null ? <span className="inline-flex items-center gap-1"><span className="inline-block h-2 w-3 bg-primary" />first to last event</span> : null}
          {trimmedTo > retention ? <span className="inline-flex items-center gap-1"><span className="cortex-insights-hatch inline-block size-2.5" />trimmed</span> : null}
          {retention > 0 ? <span className="inline-flex items-center gap-1"><span className="cortex-insights-unmeasured inline-block size-2.5 border border-dashed border-foreground/60" />outside retention</span> : null}
        </div>
      ) : null}
    </div>
  );
}

const DECISION_WORD = { off: "memory off", unsupported_provider: "provider", not_user: "not a person", automated: "automated", too_short: "too short", no_cue: "no recall cue" } as const;
const LOOKUP_WORD = {
  no_hits: "no hits", no_offer_text: "nothing to send", late: "too late", brief_preempted: "section brief instead",
  setup_error: "setup error", lookup_error: "lookup error", steer_error: "send error", steer_return_unknown: "send result unknown",
} as const;
const AUDIENCE_WORD = { visible_root: "Your threads", visible_delegate: "Delegated", unknown: "Unknown" } as const;

function joined<K extends string>(words: Record<K, string>, counts: Readonly<Partial<Record<string, number>>>, before?: string) {
  const keys = (Object.keys(words) as K[]).filter(key => (counts[key] ?? 0) > 0);
  if (keys.length === 0) return undefined;
  // Each fact wraps as a whole, so a count never sits on one line and its word on the next.
  return <>{before ? <span className="whitespace-nowrap">{before}</span> : null}{keys.map((key, index) => <span key={key}>{before || index > 0 ? " " : ""}<span className="whitespace-nowrap">{counts[key]} {words[key]}{index === keys.length - 1 ? "" : " ·"}</span></span>)}</>;
}

function audience(counts: Partial<Record<keyof typeof AUDIENCE_WORD, number>>) {
  const keys = (Object.keys(AUDIENCE_WORD) as Array<keyof typeof AUDIENCE_WORD>).filter(key => (counts[key] ?? 0) > 0);
  return keys.length === 0 ? undefined : keys.map(key => `${AUDIENCE_WORD[key]} ${counts[key]}`).join(" · ");
}

function LocalPath({ summary }: { summary: Summary }) {
  const id = useId();
  const { requests, lookups } = summary;
  const steers = lookups.ordinaryHitSteers;
  const scale = Math.max(1, requests.observed);
  const looked = requests.ordinaryLookupEligibleWithTerminal;
  const refs = steers.trackedSentTaskRefs;
  const later = steers.sentTaskRefsWithLaterRead;
  const extras = [
    lookups.extraTerminalActionsForSameRequest > 0 ? `${lookups.extraTerminalActionsForSameRequest} extra for one request` : null,
    lookups.terminalActionsWithoutRetainedRequest > 0 ? `${lookups.terminalActionsWithoutRetainedRequest} without a kept request` : null,
  ].filter(fact => fact !== null);
  const outcomes = joined(LOOKUP_WORD, lookups.outcomes, "Other results:");
  const unkept = steers.sentRequests - steers.sentRetainedEligibleRequests;
  return (
    <section aria-labelledby={id} data-part="LocalPath" className="@container min-w-0">
      <SectionTitle id={id} trailing={<span className="text-[11.5px] text-muted-foreground">Counted in requests, then task references</span>}>From request to offer</SectionTitle>
      <p data-part="GapLine" className="mb-3 flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1 text-[12.5px]">
        <span className="inline-flex items-baseline gap-1.5"><b className="text-2xl font-semibold tabular-nums">{refs}</b>task references sent</span>
        <Icon name="ArrowRight" className="size-3.5 text-muted-foreground" aria-hidden />
        <span className="inline-flex items-baseline gap-1.5"><b className="text-2xl font-semibold tabular-nums">{later}</b>with a later matching read{refs > 0 ? <span className="text-muted-foreground">{percent(later, refs)}%</span> : null}</span>
        <Icon name="ArrowRight" className="size-3.5 text-muted-foreground" aria-hidden />
        <span className="inline-flex items-baseline gap-1.5"><b className="cortex-insights-unmeasured border border-dashed border-foreground/60 px-1.5 text-2xl font-semibold">?</b>used<span className="text-muted-foreground">not measured</span></span>
      </p>
      {requests.observed === 0 ? <EmptyNote icon="ChartColumn">No requests observed in this period.</EmptyNote> : (
        <ol aria-label="Requests, from observed to sent" className="flex flex-col border-t border-border-seam">
          <Stage label="Requests" count={requests.observed} scale={scale} note={audience({ visible_root: requests.byAudience.visible_root?.observed, visible_delegate: requests.byAudience.visible_delegate?.observed, unknown: requests.byAudience.unknown?.observed })} />
          <Stage label="Eligible" count={requests.ordinaryLookupEligible} of={[requests.observed, "observed"]} scale={scale} unknown={requests.decisions.unknown ?? 0} unknownWord="unknown" note={joined(DECISION_WORD, requests.decisions, "Not eligible:")} />
          <Stage label="Looked up" count={looked} of={[requests.ordinaryLookupEligible, "eligible"]} scale={scale} unknown={requests.ordinaryLookupEligibleWithoutTerminal} unknownWord="no record" note={outcomes || extras.length > 0 ? <>{outcomes}{extras.length > 0 ? `${outcomes ? " · " : ""}${extras.join(" · ")}` : ""}</> : undefined} />
          <Stage label="Sent" count={steers.sentRetainedEligibleRequests} of={[looked, "looked up"]} scale={scale} note={`Sent to the thread · not proof the model read it${unkept > 0 ? ` · ${unkept} more without a kept request` : ""}`} />
          <Stage label="Queued" count={steers.queuedRetainedEligibleRequests} of={[looked, "looked up"]} scale={scale} note="Queued by bb · not counted as sent" />
        </ol>
      )}
      <ol aria-label="Task references, from sent to used" className="mt-3 flex flex-col border-t border-border-seam">
        <Stage label="References" count={refs} scale={Math.max(1, refs)} note={`Task references in sent lookups${steers.sentTaskRefsWithEarlierReadStart > 0 ? ` · ${steers.sentTaskRefsWithEarlierReadStart} already read before sending` : ""}`} />
        <Stage label="Read later" count={later} of={[refs, "sent references"]} scale={Math.max(1, refs)} note="A later read of the same task · one read can match several sends" />
        <UsedStage upTo={refs} scale={Math.max(1, refs)} note={refs > 0 ? `Anywhere from 0 to ${refs} · a matching read is not proof of use · delivery to the model is not measured` : "Nothing sent, so nothing to use"} />
      </ol>
    </section>
  );
}

const RECALL_LOOK = {
  read_ok: { word: "Task reads", icon: "CircleCheck", text: "text-success", fill: "bg-success", hint: undefined },
  listed: { word: "Search listings", icon: "Search", text: "text-primary", fill: "bg-primary", hint: "A search that listed tasks. It reads no task." },
  duplicate: { word: "Duplicate", icon: "Copy", text: "text-muted-foreground", fill: "cortex-insights-hatch", hint: "The same query again in one request: a notice, no new text." },
  budget_refused: { word: "Over budget", icon: "Limitation", text: "text-warning-text", fill: "bg-warning", hint: "Refused: the request's recall budget was already used." },
  error: { word: "Error", icon: "AlertTriangle", text: "text-destructive-text", fill: "bg-destructive", hint: undefined },
} as const;
const OTHER_RECALL = { no_match: "no match", unknown_text: "unrecognised answer", scoped_only: "section brief only", scoped_no_match: "section, no match", scoped_unavailable: "section unavailable" } as const;

function LocalRecalls({ summary }: { summary: Summary }) {
  const id = useId();
  const { recalls, threads } = summary;
  const keys = Object.keys(RECALL_LOOK) as Array<keyof typeof RECALL_LOOK>;
  const other = (Object.keys(OTHER_RECALL) as Array<keyof typeof OTHER_RECALL>).reduce((sum, key) => sum + (recalls.outcomes[key] ?? 0), 0);
  const counts = threads.observedRequestAttemptCounts;
  const recorded = counts.oneRecorded + counts.twoOrMoreRecorded;
  const audiences = audience(recalls.byAudience);
  return (
    <section aria-labelledby={id} data-part="LocalRecalls" className="min-w-0">
      <SectionTitle id={id} trailing={<Hint text="Recall tool calls in agent threads. Automatic lookups are counted in From request to offer."><Icon name="Info" className="size-3.5 text-muted-foreground" aria-hidden /><span className="sr-only">About recalls</span></Hint>}>Recalls</SectionTitle>
      <div className="flex flex-col gap-3 border-t border-border-seam pt-3">
        <p className="flex min-w-0 flex-wrap items-baseline gap-x-2 text-[12.5px]">
          <span className="text-2xl font-semibold tabular-nums">{recalls.attempts}</span>
          <span>{recalls.attempts === 1 ? "attempt" : "attempts"}</span>
          {recalls.correlatedAttemptsPerObservedRequest !== null ? <span className="text-muted-foreground tabular-nums">{recalls.correlatedAttemptsPerObservedRequest.toFixed(2)} per observed request</span> : null}
        </p>
        <p className="text-[12px] text-muted-foreground tabular-nums">
          {recalls.correlatedAttempts} in an observed request · {recalls.attemptsWithoutRequestContext} outside a request{recalls.attemptsMissingRetainedRequest > 0 ? ` · ${recalls.attemptsMissingRetainedRequest} whose request was not kept` : ""}
        </p>
        {recalls.attempts === 0 ? <EmptyNote icon="Search">No recall attempts recorded.</EmptyNote> : <>
          <span aria-hidden className="flex h-3 min-w-0 bg-surface-recessed">
            {keys.map(key => (recalls.outcomes[key] ?? 0) > 0 ? <span key={key} className={cn("cortex-insights-bar h-full", RECALL_LOOK[key].fill)} style={{ width: `${(100 * (recalls.outcomes[key] ?? 0)) / recalls.attempts}%` }} /> : null)}
            {other > 0 ? <span className="cortex-insights-bar cortex-insights-unmeasured h-full" style={{ width: `${(100 * other) / recalls.attempts}%` }} /> : null}
          </span>
          <ul aria-label="Recall outcomes" className="grid grid-cols-2 gap-x-4 gap-y-1.5 text-[12px]">
            {keys.map(key => {
              const look = RECALL_LOOK[key];
              const item = (
                <span className="inline-flex items-center gap-1.5">
                  <Icon name={look.icon} className={cn("size-3.5 shrink-0", look.text)} aria-hidden />
                  {look.word}
                  <b className="font-semibold tabular-nums">{recalls.outcomes[key] ?? 0}</b>
                </span>
              );
              return <li key={key}>{look.hint ? <Hint text={look.hint}>{item}</Hint> : item}</li>;
            })}
            {other > 0 ? <li className="col-span-2 text-muted-foreground">{joined(OTHER_RECALL, recalls.outcomes, "Other:")}</li> : null}
          </ul>
          <p className="text-[12px] text-muted-foreground tabular-nums">{plural(recalls.cliStarts, "attempt")} started a Cortex read</p>
          <p className="flex min-w-0 flex-wrap items-center gap-x-2 text-[12px]">
            <Icon name="Repeat" className="size-3.5 shrink-0 text-muted-foreground" aria-hidden />
            <span>Same task read again: <b className="font-semibold tabular-nums">{recalls.repeatTaskReads}</b></span>
            <span className="text-muted-foreground">· whether it changed is not recorded</span>
          </p>
          {audiences ? <p className="text-[12px] text-muted-foreground tabular-nums">{audiences}</p> : null}
        </>}
        {threads.withObservedRequest > 0 ? (
          <ThreadSquares total={threads.withObservedRequest} marked={recorded}>
            {`${recorded} of ${threads.withObservedRequest} threads with an observed request recorded an attempt · ${counts.zeroRecorded} none`}
          </ThreadSquares>
        ) : null}
      </div>
    </section>
  );
}

type Axis = "requests" | "time";

function Quantiles({ title, unit, distribution, axis, empty, footer }: {
  title: string;
  unit: [string, string];
  distribution: Distribution | null;
  axis: Axis;
  empty: string;
  footer: Array<string | null>;
}) {
  const show = (value: number) => (axis === "time" ? duration(value) : requestsWord(value));
  const facts = footer.filter(fact => fact !== null);
  const values = distribution ? ([["p50", distribution.p50], ["p90", distribution.p90], ["p99", distribution.p99]] as const) : [];
  const top = Math.max(1, ...values.map(([, value]) => value ?? 0));
  return (
    <figure data-part="Quantiles" className="m-0 flex min-w-0 flex-col gap-3 border border-border-seam p-3">
      <figcaption className="flex min-w-0 flex-wrap items-baseline justify-between gap-x-2">
        <span className="text-[12.5px] font-semibold">{title}</span>
        {distribution ? <span className="text-[11.5px] text-muted-foreground tabular-nums">{plural(distribution.samples, ...unit)}</span> : null}
      </figcaption>
      {distribution === null ? <p className="text-[12px] text-muted-foreground">Measured in time only</p>
        : distribution.samples === 0 ? <EmptyNote icon="Clock">{empty}</EmptyNote>
        : (
          <ul aria-label={`${title}, ${axis === "time" ? "time" : "observed requests"}`} className="flex flex-col gap-1.5">
            {values.map(([label, value]) => (
              <li key={label} className="grid grid-cols-[2rem_minmax(0,1fr)_auto] items-center gap-2 text-[12px]">
                <span className="sr-only">{label}: {value === null ? "none" : show(value)}</span>
                <span aria-hidden className="text-muted-foreground">{label}</span>
                <span aria-hidden className="flex h-3 min-w-0 bg-surface-recessed"><span className="cortex-insights-bar h-full bg-primary" style={{ width: `${(100 * (value ?? 0)) / top}%` }} /></span>
                <span aria-hidden className="text-right font-semibold tabular-nums">{value === null ? "none" : show(value)}</span>
              </li>
            ))}
          </ul>
        )}
      {facts.length > 0 ? <p className="text-[11.5px] text-muted-foreground">{facts.join(" · ")}</p> : null}
    </figure>
  );
}

function LocalTiming({ summary }: { summary: Summary }) {
  const id = useId();
  const [axis, setAxis] = usePlaceState<Axis>("local-axis", "requests", oneOf("requests", "time"));
  const { cadence, lookups, recalls } = summary;
  const pick = (cadence: Summary["cadence"]["attempts"]) => (axis === "time" ? cadence.wallMs : cadence.observedRequestGaps);
  // The summary's missing count already includes restarts and, in requests, gaps without a kept request.
  const notes = (cadence: Summary["cadence"]["attempts"], one: string) => {
    const { missing } = pick(cadence);
    const kept = axis === "requests" ? cadence.gapsMissingRetainedRequest : 0;
    const other = missing - cadence.gapsAcrossSegments - kept;
    const reasons = [
      cadence.gapsAcrossSegments > 0 ? `${cadence.gapsAcrossSegments} across a restart` : null,
      kept > 0 ? `${kept} without a kept request` : null,
      // In time, the only other reason is a later event stamped before the earlier one.
      other > 0 ? `${other} ${axis === "time" ? "out of order" : "other"}` : null,
    ].filter(reason => reason !== null);
    return [
      missing > 0 ? `${plural(missing, "gap")} not measured: ${reasons.join(" · ")}` : null,
      cadence.threadsWithOne > 0 ? `${plural(cadence.threadsWithOne, "thread")} with one ${one}, so no gap` : null,
    ];
  };
  const laterMissing = lookups.ordinaryHitSteers.sentToLaterReadMs.missing;
  const rows: Array<[string, Distribution]> = [
    ["Automatic lookup", lookups.pipelineMs.ordinaryCli],
    ["Lookup, too late", lookups.pipelineMs.lateDrop],
    ["Recall", recalls.pipelineMs.ordinaryCli],
  ];
  return (
    <section aria-labelledby={id} data-part="LocalTiming" className="@container min-w-0">
      <SectionTitle id={id} trailing={<Segmented label="Measure in" value={axis} onChange={setAxis} options={[{ value: "requests", label: "Requests" }, { value: "time", label: "Time" }]} />}>When recalls happen</SectionTitle>
      <div className="grid min-w-0 gap-3 @min-[720px]:grid-cols-3">
        <Quantiles title="Between attempts" unit={["gap", "gaps"]} distribution={pick(cadence.attempts)} axis={axis} empty="No gaps recorded" footer={notes(cadence.attempts, "attempt")} />
        <Quantiles title="Between task reads" unit={["gap", "gaps"]} distribution={pick(cadence.taskReads)} axis={axis} empty="No gaps recorded" footer={notes(cadence.taskReads, "read")} />
        <Quantiles title="Sent to later read" unit={["matching read", "matching reads"]} distribution={axis === "time" ? lookups.ordinaryHitSteers.sentToLaterReadMs : null} axis={axis} empty="No later reads recorded" footer={[axis === "time" && laterMissing > 0 ? `${plural(laterMissing, "matching read")} not measured` : null]} />
      </div>
      <table aria-label="How long reads took" className="mt-3 w-full min-w-0 table-fixed text-left text-[12px]">
        <thead className="border-b border-border-seam text-[11px] text-muted-foreground">
          <tr><th scope="col" className="w-[34%] py-1.5 font-medium">How long reads took</th><th scope="col" className="py-1.5 text-right font-medium">Typical (p50)</th><th scope="col" className="py-1.5 text-right font-medium">p90</th><th scope="col" className="py-1.5 text-right font-medium">p99</th><th scope="col" className="py-1.5 text-right font-medium">Reads</th></tr>
        </thead>
        <tbody className="tabular-nums">
          {rows.map(([label, value]) => (
            <tr key={label} className="border-b border-border-seam">
              <th scope="row" className="py-1.5 font-normal">{label}</th>
              {[value.p50, value.p90, value.p99].map((ms, index) => <td key={index} className="py-1.5 text-right">{ms === null ? "none" : duration(ms)}</td>)}
              <td className="py-1.5 text-right">{value.samples}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </section>
  );
}
