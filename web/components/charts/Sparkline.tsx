/** Tiny inline trend line drawn only from real observations (no smoothing, no interpolation beyond straight segments). */
export function Sparkline({ points, className = "h-8 w-full", tone = "accent", label }: { points: Array<[number, number]>; className?: string; tone?: "accent" | "good" | "bad" | "muted"; label?: string }) {
  if (points.length < 2) return null;
  const xs = points.map((p) => p[0]), ys = points.map((p) => p[1]);
  const x0 = Math.min(...xs), x1 = Math.max(...xs), y0 = Math.min(...ys), y1 = Math.max(...ys);
  const W = 100, H = 30;
  const sx = (x: number) => (x1 === x0 ? W / 2 : ((x - x0) / (x1 - x0)) * W);
  const sy = (y: number) => (y1 === y0 ? H / 2 : H - 2 - ((y - y0) / (y1 - y0)) * (H - 4));
  const d = points.map((p, i) => `${i ? "L" : "M"}${sx(p[0]).toFixed(2)},${sy(p[1]).toFixed(2)}`).join("");
  const color = tone === "good" ? "#22c55e" : tone === "bad" ? "#ef4444" : tone === "muted" ? "#71717a" : "#dc2626";
  return (
    <svg viewBox={`0 0 ${W} ${H}`} preserveAspectRatio="none" className={className} role="img" aria-label={label ?? `Trend from ${points.length} observations`}>
      <path d={`${d}L${W},${H}L0,${H}Z`} fill={color} opacity="0.12" />
      <path d={d} fill="none" stroke={color} strokeWidth="1.5" vectorEffect="non-scaling-stroke" />
    </svg>
  );
}
