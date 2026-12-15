"use client";
import { useMemo, useState } from "react";
import { Chart } from "../../../../components/charts/Chart";

export interface HistSeries { key: string; label: string; unit: "count" | "ms" | "pct"; points: Array<[number, number, string]> }

const RES = [
  { key: "obs", label: "Observations", ms: 0 }, { key: "minute", label: "Minute", ms: 60_000 }, { key: "hour", label: "Hour", ms: 3_600_000 },
  { key: "day", label: "Day", ms: 86_400_000 }, { key: "week", label: "Week", ms: 7 * 86_400_000 }, { key: "month", label: "Month", ms: 30 * 86_400_000 },
] as const;

/** Metric history from stored observations. Coarser resolutions keep the last observation in each bucket; finer ones
 *  are offered only when observations are actually that frequent, so polling cadence is never presented as real-time data. */
export function History({ series, publishedAt }: { series: HistSeries[]; publishedAt: number | null }) {
  const withData = series.filter((s) => s.points.length > 0);
  const [key, setKey] = useState(withData[0]?.key);
  const cur = withData.find((s) => s.key === key) ?? withData[0];
  const gaps = useMemo(() => {
    if (!cur || cur.points.length < 2) return null;
    const d = cur.points.slice(1).map((p, i) => p[0] - cur.points[i][0]).sort((a, b) => a - b);
    return d[Math.floor(d.length / 2)];
  }, [cur]);
  const span = cur && cur.points.length > 1 ? cur.points.at(-1)![0] - cur.points[0][0] : 0;
  const allowed = RES.filter((r) => r.key === "obs" || (gaps !== null && r.ms >= gaps * 0.9 && span / r.ms >= 1));
  const [res, setRes] = useState<string>("obs");
  const active = allowed.find((r) => r.key === res) ?? allowed[0];
  const [mode, setMode] = useState<"time" | "age">("time");
  if (!cur) return <p className="rounded-lg border border-dashed border-line p-6 text-center text-xs text-muted">No observations stored for this publication.</p>;
  let pts = cur.points;
  if (active.ms > 0) {
    const m = new Map<number, [number, number, string]>();
    for (const p of pts) m.set(Math.floor(p[0] / active.ms), p);
    pts = [...m.values()];
  }
  const data: Array<[number, number]> = pts.map((p) => [mode === "age" && publishedAt ? (p[0] - publishedAt) / 3_600_000 : p[0], p[1]]);
  const btn = (on: boolean) => `whitespace-nowrap rounded-md px-2 py-1 text-xs font-medium ${on ? "bg-card-2 text-ink ring-1 ring-line-2" : "text-muted hover:text-ink"}`;
  return (
    <div className="min-w-0">
      <div className="mb-3 flex flex-wrap items-center gap-2">
        <div role="tablist" aria-label="Metric" className="flex max-w-full gap-1 overflow-x-auto scroll-area">
          {withData.map((s) => <button key={s.key} role="tab" aria-selected={s.key === cur.key} className={btn(s.key === cur.key)} onClick={() => setKey(s.key)}>{s.label}</button>)}
        </div>
        <div className="ml-auto flex flex-wrap items-center gap-1">
          <select aria-label="Time resolution" value={active.key} onChange={(e) => setRes(e.target.value)} className="h-7 rounded-md border border-line bg-card px-1.5 text-xs">
            {RES.map((r) => <option key={r.key} value={r.key} disabled={!allowed.includes(r)}>{r.label}{!allowed.includes(r) ? " (not enough observations)" : ""}</option>)}
          </select>
          <button className={btn(mode === "time")} onClick={() => setMode("time")}>Date</button>
          <button className={btn(mode === "age")} onClick={() => setMode("age")} disabled={!publishedAt}>Hours since publish</button>
        </div>
      </div>
      {mode === "age" ? (
        <Chart key={`${cur.key}-age-${active.key}`} label={`${cur.label} by hours since publish`} x="category" unit={cur.unit} height={260}
          series={[{ name: cur.label, data: data.map(([h, v]) => [`${h.toFixed(1)} h`, v]), symbols: true }]} />
      ) : (
        <Chart key={`${cur.key}-${active.key}`} label={`${cur.label} over time`} unit={cur.unit} height={260} zoom={data.length > 30}
          series={[{ name: cur.label, data, symbols: true, area: true }]} />
      )}
      <p className="mt-2 text-2xs text-faint">
        {cur.points.length} stored observation{cur.points.length === 1 ? "" : "s"}
        {gaps !== null && <> · typical gap {gaps < 3_600_000 ? `${Math.round(gaps / 60_000)} min` : gaps < 172_800_000 ? `${(gaps / 3_600_000).toFixed(1)} h` : `${Math.round(gaps / 86_400_000)} d`} (sync cadence, not real-time)</>}
        {cur.points.some((p) => p[2] === "provisional") && " · includes provisional values (post under 48 h old)"}
      </p>
    </div>
  );
}
