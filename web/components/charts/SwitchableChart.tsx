"use client";
import { useState } from "react";
import { Chart, type ChartProps } from "./Chart";

/** One chart card body with a metric picker; every option is prepared server-side from real observations. */
export function SwitchableChart({ options, initial }: { options: Array<{ key: string; label: string; note?: string; chart: ChartProps }>; initial?: string }) {
  const [key, setKey] = useState(initial ?? options[0]?.key);
  const cur = options.find((o) => o.key === key) ?? options[0];
  if (!cur) return null;
  return (
    <div className="min-w-0">
      <div role="tablist" aria-label="Metric" className="mb-3 flex max-w-full gap-1 overflow-x-auto scroll-area">
        {options.map((o) => (
          <button key={o.key} role="tab" aria-selected={o.key === cur.key} onClick={() => setKey(o.key)}
            className={`whitespace-nowrap rounded-md px-2.5 py-1 text-xs font-medium ${o.key === cur.key ? "bg-card-2 text-ink ring-1 ring-line-2" : "text-muted hover:text-ink"}`}>
            {o.label}
          </button>
        ))}
      </div>
      <Chart key={cur.key} {...cur.chart} />
      {cur.note && <p className="mt-2 text-2xs leading-relaxed text-faint">{cur.note}</p>}
    </div>
  );
}
