import { Button } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import { DEFAULT_TELEMETRY_PERIOD_DAYS, telemetryPeriodDaysSchema, type TelemetryPeriodDays } from "../memory-telemetry-report";
import { LocalInsights, useTelemetrySummary } from "./insights-local";
import { Hint, Segmented } from "./parts";
import { oneOf, usePlaceState } from "./place";
import "./insights.css";

const periods = Array.from(telemetryPeriodDaysSchema.values, days => `${days}` as const);

export function InsightsPage() {
  const [choice, setChoice] = usePlaceState("period", `${DEFAULT_TELEMETRY_PERIOD_DAYS}`, oneOf(...periods));
  const period = Number(choice) as TelemetryPeriodDays;
  const local = useTelemetrySummary(period);
  return (
    <div data-cortex data-cortex-scroll="main" data-part="InsightsPage" className="@container h-full min-w-0 overflow-y-auto">
      <header data-part="InsightsBar" className="relative z-10 flex @min-[900px]:sticky @min-[900px]:top-0 flex-wrap items-center gap-x-3 gap-y-2 border-b border-border-seam bg-background px-4 py-2 @min-[900px]:px-5">
        <p className="inline-flex min-w-0 items-center gap-1.5 text-[12.5px] text-muted-foreground">
          From this bb server
          <Hint text="Counts Cortex keeps on the bb server this page is connected to. They never include prompts, queries or task text.">
            <Icon name="Info" className="size-3.5 shrink-0" aria-hidden />
            <span className="sr-only">About local data</span>
          </Hint>
        </p>
        <span className="flex-1" />
        <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
          <span className="inline-flex items-center gap-1.5">
            <Segmented label="Period" value={choice} onChange={setChoice} options={periods.map(value => ({ value, label: `Last ${value} days` }))} />
            <Hint text="Changes only what this page shows, not how long data is kept.">
              <Icon name="Info" className="size-3.5 shrink-0" aria-hidden />
              <span className="sr-only">About periods</span>
            </Hint>
          </span>
          <Button variant="outline" size="sm" onClick={local.refresh} disabled={local.loading || !local.canRead} aria-busy={local.loading || undefined}>
            <Icon name="ArrowReloadHorizontal" aria-hidden />
            Refresh
          </Button>
        </div>
      </header>
      <LocalInsights period={period} read={local} />
    </div>
  );
}
