"use client";
import { useEffect, useRef, useState } from "react";
import * as echarts from "echarts/core";
import { BarChart, LineChart, ScatterChart } from "echarts/charts";
import { DataZoomComponent, GridComponent, LegendComponent, MarkLineComponent, TooltipComponent } from "echarts/components";
import { CanvasRenderer } from "echarts/renderers";

echarts.use([LineChart, BarChart, ScatterChart, GridComponent, TooltipComponent, LegendComponent, DataZoomComponent, MarkLineComponent, CanvasRenderer]);

export type SeriesPoint = [number | string, number | null];
export interface ChartSeries {
  name: string;
  type?: "line" | "bar" | "scatter";
  data: SeriesPoint[];
  color?: string;
  stack?: string;
  area?: boolean;
  /** right axis */
  right?: boolean;
  dashed?: boolean;
  step?: boolean;
  /** draw points (use for sparse observations) */
  symbols?: boolean;
  /** bars: green when ≥ 0, red when negative */
  signed?: boolean;
}
export interface ChartProps {
  series: ChartSeries[];
  /** "time" = timestamps (ms), "category" = labels */
  x?: "time" | "category" | "value";
  /** suffix for value x-axis labels, e.g. "h" */
  xSuffix?: string;
  height?: number;
  unit?: "count" | "pct" | "ms" | "minutes" | "seconds";
  rightUnit?: "count" | "pct" | "ms" | "minutes" | "seconds";
  zoom?: boolean;
  legend?: boolean;
  goal?: { value: number; label: string };
  /** label for screen readers */
  label: string;
  emptyText?: string;
}

export const PALETTE = ["#dc2626", "#60a5fa", "#22c55e", "#f59e0b", "#a78bfa", "#2dd4bf", "#f472b6"];

function fmt(v: number, unit: ChartProps["unit"] = "count", short = true): string {
  if (v === null || v === undefined || Number.isNaN(v)) return "—";
  if (unit === "pct") return `${v.toFixed(1)}%`;
  if (unit === "ms") { const s = v / 1000; return s < 60 ? `${s.toFixed(1)}s` : `${Math.floor(s / 60)}m ${Math.round(s % 60)}s`; }
  if (unit === "seconds") return v < 60 ? `${v.toFixed(0)}s` : `${Math.floor(v / 60)}m ${Math.round(v % 60)}s`;
  if (unit === "minutes") return v >= 600 ? `${(v / 60).toFixed(0)} h` : `${v.toFixed(0)} min`;
  return new Intl.NumberFormat("en-US", { notation: short && Math.abs(v) >= 10_000 ? "compact" : "standard", maximumFractionDigits: Math.abs(v) < 10 ? 2 : 1 }).format(v);
}

export function Chart({ xSuffix = "", series, x = "time", height = 260, unit = "count", rightUnit, zoom, legend, goal, label, emptyText = "No observations in this period." }: ChartProps) {
  const ref = useRef<HTMLDivElement>(null);
  const [empty] = useState(() => series.every((s) => s.data.filter((d) => d[1] !== null).length === 0));
  useEffect(() => {
    if (!ref.current || empty) return;
    const chart = echarts.init(ref.current, undefined, { renderer: "canvas" });
    const hasRight = series.some((s) => s.right);
    chart.setOption({
      animation: false,
      textStyle: { fontFamily: "Inter Variable, Inter, system-ui, sans-serif" },
      grid: { left: 8, right: hasRight ? 8 : 12, top: legend ? 34 : 12, bottom: zoom ? 44 : 8, containLabel: true },
      legend: legend ? { top: 0, left: 0, textStyle: { color: "#a1a1aa", fontSize: 11 }, icon: "roundRect", itemWidth: 10, itemHeight: 10 } : undefined,
      tooltip: {
        trigger: x === "value" ? "item" : "axis", confine: true, backgroundColor: "#111113", borderColor: "#3f3f46", textStyle: { color: "#fafafa", fontSize: 12 },
        axisPointer: { type: "line", lineStyle: { color: "#52525b" } },
        valueFormatter: undefined,
        formatter: (ps: unknown) => {
          const arr = (Array.isArray(ps) ? ps : [ps]) as Array<{ seriesName: string; value: [number | string, number | null]; marker: string; axisValueLabel: string; seriesIndex: number }>;
          if (!arr.length) return "";
          const head = x === "value" ? `${Number(arr[0].value[0]).toFixed(1)}${xSuffix} since publish` : x === "time"
            ? new Date(Number(arr[0].value[0])).toLocaleString("en-US", { month: "short", day: "numeric", year: "numeric", ...(series.some((s) => s.symbols) ? { hour: "numeric", minute: "2-digit" } : {}) })
            : arr[0].axisValueLabel;
          const lines = arr.filter((p) => p.value?.[1] !== null && p.value?.[1] !== undefined)
            .map((p) => `${p.marker}${p.seriesName}<span style="float:right;margin-left:16px;font-variant-numeric:tabular-nums">${fmt(p.value[1] as number, series[p.seriesIndex]?.right ? rightUnit : unit, false)}</span>`);
          return `<div style="font-size:11px;color:#a1a1aa;margin-bottom:4px">${head}</div>${lines.join("<br/>")}`;
        },
      },
      xAxis: {
        type: x, boundaryGap: series.some((s) => s.type === "bar") ? true : false,
        axisLine: { lineStyle: { color: "#27272a" } }, axisTick: { show: false },
        axisLabel: { color: "#71717a", fontSize: 11, hideOverlap: true, ...(x === "value" ? { formatter: (v: number) => `${v}${xSuffix}` } : {}) },
        splitLine: { show: false },
      },
      yAxis: [
        { type: "value", scale: false, axisLabel: { color: "#71717a", fontSize: 11, formatter: (v: number) => fmt(v, unit) }, splitLine: { lineStyle: { color: "#1f1f23" } } },
        ...(hasRight ? [{ type: "value", axisLabel: { color: "#71717a", fontSize: 11, formatter: (v: number) => fmt(v, rightUnit) }, splitLine: { show: false } }] : []),
      ],
      dataZoom: zoom ? [{ type: "inside", throttle: 50 }, { type: "slider", height: 18, bottom: 6, borderColor: "#27272a", fillerColor: "rgba(220,38,38,0.12)", handleStyle: { color: "#3f3f46" }, textStyle: { color: "#71717a" }, dataBackground: { lineStyle: { color: "#3f3f46" }, areaStyle: { color: "#27272a" } } }] : [],
      series: series.map((s, i) => {
        const color = s.color ?? PALETTE[i % PALETTE.length];
        return {
          name: s.name, type: s.type ?? "line", data: s.data, stack: s.stack, yAxisIndex: s.right ? 1 : 0, step: s.step ? "end" : undefined,
          showSymbol: !!s.symbols, symbolSize: 5, connectNulls: false, barMaxWidth: 18,
          itemStyle: { color: s.signed ? (p: { value: [unknown, number] }) => ((p.value?.[1] ?? 0) < 0 ? "#ef4444" : "#22c55e") : color, borderRadius: s.type === "bar" ? [2, 2, 0, 0] : undefined },
          lineStyle: { width: 1.75, type: s.dashed ? "dashed" : "solid", color },
          areaStyle: s.area ? { color: new echarts.graphic.LinearGradient(0, 0, 0, 1, [{ offset: 0, color: `${color}40` }, { offset: 1, color: `${color}00` }]) } : undefined,
          markLine: i === 0 && goal ? { symbol: "none", silent: true, lineStyle: { color: "#f59e0b", type: "dashed" }, label: { color: "#f59e0b", formatter: goal.label, position: "insideEndTop" }, data: [{ yAxis: goal.value }] } : undefined,
        };
      }),
    });
    const ro = new ResizeObserver(() => chart.resize());
    ro.observe(ref.current);
    return () => { ro.disconnect(); chart.dispose(); };
  }, [xSuffix, series, x, unit, rightUnit, zoom, legend, goal, empty]);
  if (empty) {
    return <div style={{ height }} className="flex items-center justify-center rounded-lg border border-dashed border-line text-xs text-muted">{emptyText}</div>;
  }
  return <div ref={ref} role="img" aria-label={label} style={{ height }} className="w-full min-w-0" />;
}
