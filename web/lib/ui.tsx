import type { Value } from "./queries";
import { SOURCE_LABEL, fmtDate, fmtNum } from "./format";

/** A metric value that always shows where it came from; provisional/estimated values are visibly marked. */
export function Metric({ v }: { v?: Value | null }) {
  if (!v) return <span className="text-muted/60" title="Not available from this platform's API or not yet observed">—</span>;
  const flag = v.quality === "provisional" ? "Provisional" : v.quality === "estimated" ? "Estimated" : v.quality === "suspect" ? "Suspect" : null;
  return (
    <span className="tabular" title={`${SOURCE_LABEL[v.source] ?? v.source} · observed ${fmtDate(v.observedAt, true)} · ${v.quality}`}>
      {fmtNum(v.value)}
      {flag && <sup className={flag === "Suspect" ? "ml-0.5 text-warn" : "ml-0.5 text-muted"}>{flag === "Provisional" ? "p" : flag === "Estimated" ? "e" : "!"}</sup>}
    </span>
  );
}

const STATUS_STYLE: Record<string, string> = {
  active: "bg-good/15 text-good", degraded: "bg-warn/15 text-warn", pending_review: "bg-warn/15 text-warn",
  expired: "bg-oxblood/40 text-ink", revoked: "bg-oxblood/40 text-ink", error: "bg-oxblood/40 text-ink", not_configured: "bg-line text-muted",
};

export function StatusPill({ status }: { status: string }) {
  return <span className={`rounded-full px-2 py-0.5 text-xs ${STATUS_STYLE[status] ?? "bg-line text-muted"}`}>{status.replace("_", " ")}</span>;
}

export function Card({ title, children, className = "" }: { title?: string; children: React.ReactNode; className?: string }) {
  return (
    <section className={`rounded-xl border border-line bg-panel p-5 ${className}`}>
      {title && <h2 className="mb-3 text-sm font-medium text-muted">{title}</h2>}
      {children}
    </section>
  );
}
