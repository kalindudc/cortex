import type { ReactNode } from "react";
import { Icon } from "@/components/ui/icon";
import { cn } from "@/lib/utils";
export function percent(part: number, whole: number): number | null {
  return whole > 0 ? Math.round((100 * part) / whole) : null;
}

export function SectionTitle({ id, children, trailing }: { id: string; children: ReactNode; trailing?: ReactNode }) {
  return (
    <div className="mb-2 flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1">
      <h2 id={id} className="text-[13px] font-semibold">{children}</h2>
      <span className="flex-1" />
      {trailing}
    </div>
  );
}

function Bar({ value, unknown = 0, scale }: { value: number; unknown?: number; scale: number }) {
  return (
    <span aria-hidden className="flex h-4 min-w-0 bg-surface-recessed">
      <span className="cortex-insights-bar h-full bg-primary" style={{ width: `${(100 * value) / scale}%` }} />
      {unknown > 0 ? <span className="cortex-insights-bar cortex-insights-hatch h-full" style={{ width: `${(100 * unknown) / scale}%` }} /> : null}
    </span>
  );
}

// Fixed label and count columns, so every bar shares one track and the bars compare.
const STAGE_ROW = "grid min-w-0 grid-cols-[minmax(0,1fr)_auto] items-baseline gap-x-3 gap-y-1 border-b border-border-seam py-2 @min-[540px]:grid-cols-[6.5rem_minmax(0,1fr)_11.5rem] @min-[540px]:items-center";
const STAGE_BAR = "order-last col-span-2 @min-[540px]:order-none @min-[540px]:col-span-1";
const STAGE_NOTE = "order-last col-span-2 flex min-w-0 flex-wrap items-center gap-x-2 text-[11.5px] text-muted-foreground @min-[540px]:col-start-2";

export function Stage({ label, count, scale, of, unknown = 0, unknownWord, note }: {
  label: string;
  count: number;
  scale: number;
  of?: [number, string];
  unknown?: number;
  unknownWord?: string;
  note?: ReactNode;
}) {
  const share = of ? percent(count, of[0]) : null;
  return (
    <li className={STAGE_ROW}>
      <span className="text-[12.5px] font-semibold">{label}</span>
      <span className={STAGE_BAR}><Bar value={count} unknown={unknown} scale={scale} /></span>
      <span className="text-right text-[12px] tabular-nums">
        <b className="text-[15px] font-semibold">{count}</b>
        {of ? <span className="text-muted-foreground"> · {share === null ? "none" : `${share}%`} of {of[1]}</span> : null}
      </span>
      {unknown > 0 || note ? (
        <span className={STAGE_NOTE}>
          {unknown > 0 ? <span className="inline-flex items-center gap-1 text-foreground"><span aria-hidden className="cortex-insights-hatch inline-block size-2.5" />{unknown} {unknownWord}</span> : null}
          {/* The separator leads the note, so a wrapped note never leaves it dangling at a line end. */}
          {note ? <span>{unknown > 0 ? <span aria-hidden>· </span> : null}{note}</span> : null}
        </span>
      ) : null}
    </li>
  );
}

/** The step nobody measures: drawn as a dashed range from none to `upTo`. */
export function UsedStage({ upTo, scale, note }: { upTo: number; scale: number; note: string }) {
  return (
    <li data-part="UsedStage" className={STAGE_ROW}>
      <span className="text-[12.5px] font-semibold">Used</span>
      <span className={STAGE_BAR}>
        <span aria-hidden className="flex h-4 min-w-0">
          {upTo > 0 ? (
            <span className="cortex-insights-bar cortex-insights-unmeasured grid h-full place-items-center border border-dashed border-foreground/60 text-[11px] leading-none font-semibold" style={{ width: `${(100 * upTo) / scale}%` }}>?</span>
          ) : null}
        </span>
      </span>
      <span className="text-right text-[12px]">
        <b className="text-[15px] font-semibold">?</b>
        <span className="text-muted-foreground"> · not measured</span>
      </span>
      <span className={STAGE_NOTE}>{note}</span>
    </li>
  );
}

/** One square per thread, filled for the marked ones, with the words beside it. */
export function ThreadSquares({ total, marked, children }: { total: number; marked: number; children: ReactNode }) {
  return (
    <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1 text-[12px]">
      {total <= 24 ? (
        <span aria-hidden className="flex flex-wrap gap-1">
          {Array.from({ length: total }, (_, index) => <span key={index} className={cn("size-2.5", index < marked ? "bg-primary" : "border border-muted-foreground")} />)}
        </span>
      ) : (
        <span aria-hidden className="w-24"><Bar value={marked} scale={total} /></span>
      )}
      <span className="tabular-nums">{children}</span>
    </div>
  );
}

export function LimitList({ id, items }: { id: string; items: ReadonlyArray<[icon: string, text: string]> }) {
  return (
    <section aria-labelledby={id} data-part="Limits" className="min-w-0">
      <SectionTitle id={id}>These counts cannot tell</SectionTitle>
      <ul className={cn("grid min-w-0 gap-x-6 gap-y-1.5 border-t border-border-seam pt-2 text-[12.5px]", items.length === 4 ? "@min-[720px]:grid-cols-2 @min-[1100px]:grid-cols-4" : "@min-[720px]:grid-cols-3")}>
        {items.map(([icon, text]) => <li key={text} className="flex items-start gap-2"><Icon name={icon} className="mt-0.5 size-3.5 shrink-0 text-muted-foreground" aria-hidden />{text}</li>)}
      </ul>
    </section>
  );
}
