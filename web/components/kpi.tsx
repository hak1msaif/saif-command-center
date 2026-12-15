import type { ReactNode } from "react";
import { Sparkline } from "./charts/Sparkline";
import { Delta, InfoTip, cx } from "./ui";

export interface KpiProps {
  label: string;
  value: ReactNode;
  /** raw numbers to compute a valid change; omit either to hide the comparison */
  current?: number | null;
  previous?: number | null;
  invert?: boolean;
  compare?: boolean;
  /** shown under the value: where the number comes from */
  source: string;
  /** reason shown instead of a delta when no valid comparison exists */
  noCompare?: string;
  spark?: Array<[number, number]>;
  sparkTone?: "accent" | "good" | "bad" | "muted";
  unavailable?: boolean;
  info?: string;
  className?: string;
}

export function KpiCard({ label, value, current, previous, invert, compare = true, source, noCompare, spark, sparkTone, unavailable, info, className }: KpiProps) {
  const pct = compare && current !== null && current !== undefined && previous !== null && previous !== undefined && previous !== 0
    ? ((current - previous) / Math.abs(previous)) * 100 : null;
  return (
    <div className={cx("flex min-w-0 flex-col rounded-xl border border-line bg-card p-4", className)}>
      <div className="flex items-center gap-1.5">
        <p className="truncate text-xs font-medium text-muted">{label}</p>
        {info && <InfoTip text={info} />}
      </div>
      <div className="mt-1.5 flex min-w-0 items-baseline gap-2">
        <p className={cx("num truncate text-2xl font-semibold tracking-tight", unavailable && "text-faint")}>{unavailable ? "n/a" : value}</p>
      </div>
      <div className="mt-1 min-h-4">
        {pct !== null ? <Delta pct={pct} invert={invert} suffix=" vs prev." /> : compare && noCompare ? <span className="text-2xs text-faint">{noCompare}</span> : null}
      </div>
      {spark && spark.length >= 2 && <div className="mt-2"><Sparkline points={spark} tone={sparkTone} className="h-8 w-full" label={`${label} trend`} /></div>}
      <p className="mt-auto pt-2 line-clamp-2 text-2xs leading-snug text-faint" title={source}>{source}</p>
    </div>
  );
}
