import { useId } from "react";
import { Button } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import { cn } from "@/lib/utils";
import { type Distribution, type InsightsSummary, inPeriod, type Period, type PeriodCoverage, PERIODS, percent, periodCoverage, type SampleCoverage, type SampleThread, summarize } from "./insights-model";
import { SAMPLE_COVERAGE, SAMPLE_THREADS } from "./insights-sample";
import { plural } from "./copy";
import { LocalInsights, useTelemetrySummary } from "./insights-local";
import { LimitList, SectionTitle, Stage, ThreadSquares, UsedStage } from "./insights-parts";
import { EmptyNote, Hint, Segmented } from "./parts";
import { oneOf, usePlaceState } from "./place";
import "./insights.css";

type Slice = "all" | SampleThread["slice"];
type Axis = "turns" | "time";
type PeriodChoice = `${Period}`;

const SLICE_WORD: Record<Slice, string> = { all: "All", you: "Your threads", delegated: "Delegated" };
const NOT_ELIGIBLE_WORD: Record<keyof InsightsSummary["requests"]["notEligible"], string> = {
  delegated: "delegated",
  "memory-off": "memory off",
  "no-cue": "no recall cue",
  provider: "provider",
};

// Range labels keep "2–3" together: a line may break after an en dash.
const keepRange = (label: string) => label.replace(/–/g, "\u2060–\u2060");

type Source = "local" | "sample";

/**
 * Insights: local data from this bb server's Cortex measurements, read on demand, or an explicitly chosen sample
 * preview of invented threads. The sample is never shown in place of local data.
 */
export function InsightsPage({ sample, coverage }: { sample?: readonly SampleThread[]; coverage?: SampleCoverage }) {
  const [source, setSource] = usePlaceState<Source>("source", "local", oneOf("local", "sample"));
  const [choice, setChoice] = usePlaceState<PeriodChoice>("period", "7", oneOf("7", "30", "90"));
  const period = Number(choice) as Period;
  const local = useTelemetrySummary(period, source === "local");
  return (
    <div data-cortex data-cortex-scroll="main" data-part="InsightsPage" className="@container h-full min-w-0 overflow-y-auto">
      {/* Sticky only where it costs one row; on narrow screens the choice stays at the top of the page. */}
      <header data-part="InsightsBar" className="relative z-10 flex @min-[900px]:sticky @min-[900px]:top-0 flex-wrap items-center gap-x-3 gap-y-2 border-b border-border-seam bg-background px-4 py-2 @min-[900px]:px-5">
        <Segmented label="Data" value={source} onChange={setSource} options={[{ value: "local", label: "Local data" }, { value: "sample", label: "Sample preview" }]} />
        {source === "sample" ? (
          <p className="inline-flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1 text-[12.5px]">
            <span className="inline-flex items-center gap-1.5 rounded-sm border border-dashed border-warning/60 px-2 py-0.5 font-semibold text-warning-text">
              <Icon name="Beaker" className="size-3.5" aria-hidden />
              Sample data
            </span>
            <span className="text-muted-foreground">Invented threads and counts</span>
            <Hint text="A design preview. Every number is invented, and this view reads nothing from Cortex or your threads.">
              <Icon name="Info" className="size-3.5 text-muted-foreground" aria-hidden />
              <span className="sr-only">About this sample</span>
            </Hint>
          </p>
        ) : (
          <p className="inline-flex min-w-0 items-center gap-1.5 text-[12.5px] text-muted-foreground">
            From this bb server
            <Hint text="Counts Cortex keeps on the bb server this page is connected to. They never include prompts, queries or task text.">
              <Icon name="Info" className="size-3.5 text-muted-foreground" aria-hidden />
              <span className="sr-only">About local data</span>
            </Hint>
          </p>
        )}
        <span className="flex-1" />
        <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
          <span className="inline-flex items-center gap-1.5">
            <Segmented label="Period" value={choice} onChange={setChoice} options={PERIODS.map(value => ({ value: `${value}` as PeriodChoice, label: `Last ${value} days` }))} />
            <Hint text="Changes only what this page shows, not how long data is kept.">
              <Icon name="Info" className="size-3.5 text-muted-foreground" aria-hidden />
              <span className="sr-only">About periods</span>
            </Hint>
          </span>
          {source === "local" ? (
            <Button variant="outline" size="sm" onClick={local.refresh} disabled={local.loading || !local.canRead} aria-busy={local.loading || undefined}>
              <Icon name="ArrowReloadHorizontal" aria-hidden />
              Refresh
            </Button>
          ) : null}
        </div>
      </header>
      {source === "sample" ? <SamplePreview period={period} onPeriod={value => setChoice(`${value}`)} sample={sample} coverage={coverage} /> : <LocalInsights period={period} read={local} />}
    </div>
  );
}

/** The invented sample, drawn only when the person chooses it; it makes no reads or calls. */
export function SamplePreview({ period, onPeriod, sample = SAMPLE_THREADS, coverage = SAMPLE_COVERAGE }: { period: Period; onPeriod: (period: Period) => void; sample?: readonly SampleThread[]; coverage?: SampleCoverage }) {
  const [slice, setSlice] = usePlaceState<Slice>("slice", "all", oneOf("all", "you", "delegated"));
  const [axis, setAxis] = usePlaceState<Axis>("axis", "turns", oneOf("turns", "time"));
  const inSlice = (value: Slice) => inPeriod(value === "all" ? sample : sample.filter(thread => thread.slice === value), period);
  const threads = inSlice(slice);
  const summary = summarize(threads);
  const longer = PERIODS.find(value => value > period);
  return (
    <div className="flex flex-col gap-6 px-4 py-4 @min-[900px]:px-5">
      <Segmented
        label="Sample threads"
        className="self-start"
        value={slice}
        onChange={setSlice}
        options={(["all", "you", "delegated"] as const).map(value => ({ value, label: `${SLICE_WORD[value]} · ${inSlice(value).length}` }))}
      />
      <Coverage coverage={periodCoverage(threads, period, coverage)} />
      {summary.requests.seen === 0 ? (
        <div role="status">
          <EmptyNote
            icon="ChartColumn"
            action={longer ? <Button variant="outline" size="sm" onClick={() => onPeriod(longer)}>Show last {longer} days</Button> : slice !== "all" ? <Button variant="outline" size="sm" onClick={() => setSlice("all")}>Show all threads</Button> : undefined}
          >
            No sample requests{slice === "all" ? "" : ` from ${slice === "you" ? "your threads" : "delegated threads"}`} in the last {period} days.
          </EmptyNote>
        </div>
      ) : (<>
        <div className="grid min-w-0 gap-6 @min-[900px]:grid-cols-[minmax(0,3fr)_minmax(17rem,2fr)]">
          <Path summary={summary} />
          <Recalls summary={summary} />
        </div>
        <Timing summary={summary} axis={axis} onAxis={setAxis} />
        <Limits />
      </>)}
    </div>
  );
}

/** The chosen period and, apart from it, what the sample actually observed in it. */
function Coverage({ coverage }: { coverage: PeriodCoverage }) {
  const { period, observedDays, days } = coverage;
  const partial = observedDays < period;
  const unobserved = period - observedDays;
  const busiest = Math.max(1, ...days.map(day => day ?? 0));
  return (
    <section aria-label="Sample period" data-part="PeriodCoverage" className="flex min-w-0 flex-col gap-1.5">
      <div className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1 text-[12.5px]">
        <span className="font-semibold">Last {period} days</span>
        <span className="text-muted-foreground">{period - 1} days ago to today</span>
        <span className="flex-1" />
        <span className={cn("inline-flex items-center gap-1.5", partial && "font-semibold text-warning-text")}>
          <Icon name={partial ? "AlertTriangle" : "CircleCheck"} className={cn("size-3.5 shrink-0", partial ? "text-warning-text" : "text-success")} aria-hidden />
          Observed {observedDays} of {period} days{partial ? " · partial" : ""}
        </span>
        <span className="text-muted-foreground tabular-nums">{coverage.trimmedRows === 0 ? "Nothing trimmed at the size limit" : `${coverage.trimmedRows} older rows trimmed at the size limit`}</span>
      </div>
      <div
        role="img"
        aria-label={`Sample requests per day over the last ${period} days. ${observedDays} days observed${partial ? `, the ${unobserved} oldest have no data` : ""}.`}
        className="grid h-7 min-w-0 items-end gap-px border-b border-border-seam"
        style={{ gridTemplateColumns: `repeat(${period}, minmax(0, 1fr))` }}
      >
        {unobserved > 0 ? <span className="cortex-insights-unmeasured grid h-full place-items-center border border-b-0 border-dashed border-foreground/60 text-[11px]" style={{ gridColumn: `span ${unobserved}` }}>{unobserved >= 8 ? "no data" : ""}</span> : null}
        {days.slice(unobserved).map((count, index) => {
          const ago = observedDays - 1 - index;
          return <span key={index} title={`${count ?? 0} requests · ${ago === 0 ? "today" : `${ago} days ago`}`} className="cortex-insights-col bg-primary" style={{ height: count ? `${Math.max(12, (100 * (count ?? 0)) / busiest)}%` : 0 }} />;
        })}
      </div>
      <div aria-hidden className="flex justify-between text-[11px] text-muted-foreground"><span>{period - 1} days ago</span><span>today</span></div>
      {partial ? <p className="text-[11.5px] text-muted-foreground">Nothing before {coverage.firstDay} days ago · those days are unknown, not zero</p> : null}
    </section>
  );
}

function Path({ summary }: { summary: InsightsSummary }) {
  const id = useId();
  const { requests, lookups, offers } = summary;
  const scale = Math.max(1, requests.seen);
  const reasons = (Object.keys(NOT_ELIGIBLE_WORD) as Array<keyof typeof NOT_ELIGIBLE_WORD>).filter(reason => requests.notEligible[reason] > 0);
  // Each reason wraps as a whole, so a count never sits on one line and its reason on the next.
  const notEligible = reasons.length > 0 ? <><span className="whitespace-nowrap">Not eligible:</span>{reasons.map(reason => <span key={reason}> <span className="whitespace-nowrap">{requests.notEligible[reason]} {NOT_ELIGIBLE_WORD[reason]}{reason === reasons.at(-1) ? "" : " ·"}</span></span>)}</> : undefined;
  return (
    <section aria-labelledby={id} data-part="RequestPath" className="@container min-w-0">
      <SectionTitle id={id} trailing={<span className="text-[11.5px] text-muted-foreground">Counted in requests</span>}>From request to use</SectionTitle>
      <p data-part="GapLine" className="mb-3 flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1 text-[12.5px]">
        <span className="inline-flex items-baseline gap-1.5"><b className="text-2xl font-semibold tabular-nums">{offers.requests}</b>offered</span>
        <Icon name="ArrowRight" className="size-3.5 text-muted-foreground" aria-hidden />
        <span className="inline-flex items-baseline gap-1.5"><b className="text-2xl font-semibold tabular-nums">{offers.openedRequests}</b>with a later matching read{offers.requests > 0 ? <span className="text-muted-foreground">{percent(offers.openedRequests, offers.requests)}%</span> : null}</span>
        <Icon name="ArrowRight" className="size-3.5 text-muted-foreground" aria-hidden />
        <span className="inline-flex items-baseline gap-1.5"><b className="cortex-insights-unmeasured border border-dashed border-foreground/60 px-1.5 text-2xl font-semibold">?</b>used<span className="text-muted-foreground">not measured</span></span>
      </p>
      <ol aria-label="Sample requests, from seen to used" className="flex flex-col border-t border-border-seam">
        <Stage label="Requests" count={requests.seen} scale={scale} />
        <Stage label="Eligible" count={requests.eligible} of={[requests.seen, "seen"]} scale={scale} unknown={requests.eligibilityUnknown} unknownWord="unknown" note={notEligible} />
        <Stage label="Looked up" count={lookups.recorded} of={[requests.eligible, "eligible"]} scale={scale} unknown={lookups.noRecord} unknownWord="no record" />
        <Stage label="Found notes" count={lookups.outcomes.found} of={[lookups.recorded, "looked up"]} scale={scale} note={`Nothing found ${lookups.outcomes.none} · error ${lookups.outcomes.error} · too late ${lookups.outcomes.late}`} />
        <Stage label="Offered" count={offers.requests} of={[lookups.outcomes.found, "found"]} scale={scale} note="Sent to the thread · not proof the model read it" />
        <Stage label="Read later" count={offers.openedRequests} of={[offers.requests, "offered"]} scale={scale} note={`Offers with a later matching read (${offers.openedNotes} of ${plural(offers.notes, "note")}) · one read can match repeated offers`} />
        <UsedStage upTo={offers.requests} scale={scale} note={offers.requests > 0 ? `Anywhere from 0 to ${offers.requests} · a matching read is not proof of use` : "Nothing offered, so nothing to use"} />
      </ol>
    </section>
  );
}

const OUTCOME_LOOK = {
  read: { word: "Read", icon: "CircleCheck", text: "text-success", fill: "bg-success", hint: undefined },
  duplicate: { word: "Duplicate", icon: "Copy", text: "text-muted-foreground", fill: "cortex-insights-hatch", hint: "The same note asked again in one request: a notice, no new text." },
  refused: { word: "Over budget", icon: "Limitation", text: "text-warning-text", fill: "bg-warning", hint: "Refused: the request's recall budget was already used." },
  error: { word: "Error", icon: "AlertTriangle", text: "text-destructive-text", fill: "bg-destructive", hint: undefined },
} as const;

function Recalls({ summary }: { summary: InsightsSummary }) {
  const id = useId();
  const { recalls, threads } = summary;
  const keys = Object.keys(OUTCOME_LOOK) as Array<keyof typeof OUTCOME_LOOK>;
  return (
    <section aria-labelledby={id} data-part="Recalls" className="min-w-0">
      <SectionTitle id={id} trailing={<Hint text="Recall attempts by an agent or a person on any observed request, eligible or not. Automatic lookups are counted in From request to use."><Icon name="Info" className="size-3.5 text-muted-foreground" aria-hidden /><span className="sr-only">About recalls</span></Hint>}>Recalls</SectionTitle>
      <div className="flex flex-col gap-3 border-t border-border-seam pt-3">
        <p className="flex min-w-0 flex-wrap items-baseline gap-x-2 text-[12.5px]">
          <span className="text-2xl font-semibold tabular-nums">{recalls.attempts}</span>
          <span>{recalls.attempts === 1 ? "attempt" : "attempts"} across <b className="font-semibold tabular-nums">{recalls.observedTurns}</b> observed {recalls.observedTurns === 1 ? "request" : "requests"}</span>
          <span className="text-muted-foreground tabular-nums">agent {recalls.by.agent} · person {recalls.by.person}</span>
        </p>
        {recalls.attempts === 0 ? <EmptyNote icon="Search">No recall attempts in this slice.</EmptyNote> : <>
          <span aria-hidden className="flex h-3 min-w-0 bg-surface-recessed">
            {keys.map(key => recalls.outcomes[key] > 0 ? <span key={key} className={cn("cortex-insights-bar h-full", OUTCOME_LOOK[key].fill)} style={{ width: `${(100 * recalls.outcomes[key]) / recalls.attempts}%` }} /> : null)}
          </span>
          <ul aria-label="Recall outcomes" className="grid grid-cols-2 gap-x-4 gap-y-1.5 text-[12px]">
            {keys.map(key => {
              const look = OUTCOME_LOOK[key];
              const item = (
                <span className="inline-flex items-center gap-1.5">
                  <Icon name={look.icon} className={cn("size-3.5 shrink-0", look.text)} aria-hidden />
                  {look.word}
                  <b className="font-semibold tabular-nums">{recalls.outcomes[key]}</b>
                </span>
              );
              return <li key={key}>{look.hint ? <Hint text={look.hint}>{item}</Hint> : item}</li>;
            })}
          </ul>
          <p className="flex min-w-0 flex-wrap items-center gap-x-2 text-[12px]">
            <Icon name="Repeat" className="size-3.5 shrink-0 text-muted-foreground" aria-hidden />
            <span>Read again later:</span>
            <span className="tabular-nums"><b className="font-semibold">{recalls.repeats.same}</b> unchanged · <b className="font-semibold">{recalls.repeats.changed}</b> after a change</span>
          </p>
        </>}
        <ThreadSquares total={threads.total} marked={threads.withRecall}>{threads.withRecall} of {threads.total} threads recalled · <b className="font-semibold">{threads.total - threads.withRecall} never</b></ThreadSquares>
      </div>
    </section>
  );
}

function Histogram({ title, unit, distribution, axis, empty, footer }: {
  title: string;
  unit: [string, string];
  distribution: Distribution;
  axis: Axis;
  empty: string;
  footer?: string;
}) {
  const buckets = distribution[axis];
  const max = Math.max(1, ...buckets.map(bucket => bucket.count));
  return (
    <figure data-part="Distribution" className="m-0 flex min-w-0 flex-col gap-3 border border-border-seam p-3">
      <figcaption className="flex min-w-0 flex-wrap items-baseline justify-between gap-x-2">
        <span className="text-[12.5px] font-semibold">{title}</span>
        <span className="text-[11.5px] text-muted-foreground tabular-nums">{plural(distribution.total, ...unit)}</span>
      </figcaption>
      {distribution.total === 0 ? (
        <EmptyNote icon="Clock">{empty}</EmptyNote>
      ) : (
        <ul aria-label={`${title}, ${unit[1]}`} className="grid min-w-0 auto-cols-fr grid-flow-col gap-1.5">
          {buckets.map(bucket => (
            <li key={bucket.key} className="flex min-w-0 flex-col">
              <span className="sr-only">{bucket.label}: {bucket.count}{bucket.censored ? ", still open" : ""}</span>
              <span aria-hidden className="flex h-24 flex-col justify-end">
                <span className="pb-0.5 text-center text-[12px] font-semibold tabular-nums">{bucket.count}</span>
                <span
                  className={cn("cortex-insights-col w-full", bucket.censored ? "cortex-insights-unmeasured border border-dashed border-foreground/60" : "bg-primary")}
                  style={{ height: `${(76 * bucket.count) / max}%` }}
                />
              </span>
              <span aria-hidden className={cn("border-t border-border-seam pt-1 text-center text-[11px] leading-tight break-words", bucket.censored ? "text-foreground" : "text-muted-foreground")}>{keepRange(bucket.label)}</span>
            </li>
          ))}
        </ul>
      )}
      {footer ? <p className="text-[11.5px] text-muted-foreground">{footer}</p> : null}
    </figure>
  );
}

function Timing({ summary, axis, onAxis }: { summary: InsightsSummary; axis: Axis; onAxis: (axis: Axis) => void }) {
  const id = useId();
  const once = summary.threads.oneRead;
  const early = summary.threads.startedEarlier;
  return (
    <section aria-labelledby={id} data-part="Timing" className="@container min-w-0">
      <SectionTitle id={id} trailing={<Segmented label="Measure in" value={axis} onChange={onAxis} options={[{ value: "turns", label: "Turns" }, { value: "time", label: "Time" }]} />}>When recalls happen</SectionTitle>
      <div className="grid min-w-0 gap-3 @min-[720px]:grid-cols-3">
        <Histogram title="First recall attempt" unit={["thread", "threads"]} distribution={summary.firstRecall} axis={axis} empty="Every thread began before this period." footer={early > 0 ? `${early} ${early === 1 ? "thread" : "threads"} began before this period, not counted` : undefined} />
        <Histogram title="Between reads" unit={["gap", "gaps"]} distribution={summary.between} axis={axis} empty="No thread read two notes." footer={once > 0 ? `${once} ${once === 1 ? "thread" : "threads"} read once, so no gap` : undefined} />
        <Histogram title="Offer to matching read" unit={["offered note", "offered notes"]} distribution={summary.offerToOpen} axis={axis} empty="Nothing was offered." />
      </div>
    </section>
  );
}

function Limits() {
  return (
    <LimitList
      id={useId()}
      items={[
        ["CircleQuestion", "Whether a note helped the work"],
        ["EyeOff", "Whether the model read an offer"],
        ["Clock", "Why an offered note was never read"],
      ]}
    />
  );
}
