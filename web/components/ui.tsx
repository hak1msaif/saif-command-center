import Link from "next/link";
import type { ReactNode } from "react";
import { Info } from "lucide-react";

export type Tone = "good" | "bad" | "warn" | "info" | "neutral" | "accent";
const TONE: Record<Tone, string> = {
  good: "bg-good/10 text-good ring-good/25", bad: "bg-bad/10 text-bad ring-bad/25", warn: "bg-warn/10 text-warn ring-warn/25",
  info: "bg-info/10 text-info ring-info/25", neutral: "bg-white/5 text-muted ring-white/10", accent: "bg-accent/15 text-red-300 ring-accent/30",
};

export function cx(...c: Array<string | false | null | undefined>): string {
  return c.filter(Boolean).join(" ");
}

export function Badge({ tone = "neutral", children, className, title, dot }: { tone?: Tone; children: ReactNode; className?: string; title?: string; dot?: boolean }) {
  return (
    <span title={title} className={cx("inline-flex shrink-0 items-center gap-1 whitespace-nowrap rounded-md px-1.5 py-0.5 text-2xs font-medium ring-1 ring-inset", TONE[tone], className)}>
      {dot && <span className="size-1.5 rounded-full bg-current" aria-hidden />}
      {children}
    </span>
  );
}

export function Card({ children, className, pad = true, as: As = "section" }: { children: ReactNode; className?: string; pad?: boolean; as?: "section" | "div" | "article" }) {
  return <As className={cx("min-w-0 rounded-xl border border-line bg-card", pad && "p-4", className)}>{children}</As>;
}

export function CardHeader({ title, subtitle, action, info }: { title: ReactNode; subtitle?: ReactNode; action?: ReactNode; info?: string }) {
  return (
    <div className="mb-3 flex min-w-0 items-start justify-between gap-3">
      <div className="min-w-0">
        <h2 className="flex items-center gap-1.5 text-sm font-semibold text-ink">
          <span className="truncate">{title}</span>
          {info && <InfoTip text={info} />}
        </h2>
        {subtitle && <p className="mt-0.5 text-xs text-muted">{subtitle}</p>}
      </div>
      {action && <div className="flex shrink-0 items-center gap-2">{action}</div>}
    </div>
  );
}

export function InfoTip({ text }: { text: string }) {
  return (
    <span className="group relative inline-flex">
      <button type="button" aria-label={text} className="text-faint hover:text-muted focus-visible:text-muted"><Info className="size-3.5" aria-hidden /></button>
      <span role="tooltip" className="pointer-events-none absolute left-1/2 top-full z-30 mt-1.5 hidden w-64 -translate-x-1/2 rounded-lg border border-line-2 bg-sidebar p-2.5 text-xs font-normal leading-relaxed text-muted shadow-xl group-focus-within:block group-hover:block">
        {text}
      </span>
    </span>
  );
}

export function PageHeader({ title, subtitle, actions, crumbs }: { title: ReactNode; subtitle?: ReactNode; actions?: ReactNode; crumbs?: Array<{ href: string; label: string }> }) {
  return (
    <header className="mb-5 flex min-w-0 flex-wrap items-end justify-between gap-3">
      <div className="min-w-0">
        {crumbs && (
          <nav aria-label="Breadcrumb" className="mb-1 flex items-center gap-1 text-xs text-faint">
            {crumbs.map((c, i) => (
              <span key={c.href} className="flex items-center gap-1">
                {i > 0 && <span aria-hidden>/</span>}
                <Link href={c.href} className="hover:text-muted">{c.label}</Link>
              </span>
            ))}
          </nav>
        )}
        <h1 className="truncate text-xl font-semibold tracking-tight">{title}</h1>
        {subtitle && <p className="mt-0.5 text-sm text-muted">{subtitle}</p>}
      </div>
      {actions && <div className="flex flex-wrap items-center gap-2">{actions}</div>}
    </header>
  );
}

export function EmptyState({ icon, title, children, action, compact }: { icon?: ReactNode; title: string; children?: ReactNode; action?: ReactNode; compact?: boolean }) {
  return (
    <div className={cx("flex flex-col items-center justify-center rounded-lg border border-dashed border-line text-center", compact ? "px-4 py-6" : "px-6 py-12")}>
      {icon && <div className="mb-2 text-faint">{icon}</div>}
      <p className="text-sm font-medium text-ink">{title}</p>
      {children && <div className="mt-1 max-w-md text-xs leading-relaxed text-muted">{children}</div>}
      {action && <div className="mt-3">{action}</div>}
    </div>
  );
}

/** Shown where a platform does not provide a metric at all (distinct from a real zero). */
export function NotAvailable({ why = "Not provided by this platform's API" }: { why?: string }) {
  return <span className="text-faint" title={why} aria-label={why}>n/a</span>;
}

export function Segmented({ items, active, label }: { items: Array<{ key: string; label: ReactNode; href: string; title?: string }>; active: string; label: string }) {
  return (
    <div role="group" aria-label={label} className="inline-flex max-w-full overflow-x-auto rounded-lg border border-line bg-sidebar p-0.5 scroll-area">
      {items.map((i) => (
        <Link key={i.key} href={i.href} title={i.title} aria-current={i.key === active ? "true" : undefined} scroll={false}
          className={cx("whitespace-nowrap rounded-md px-2.5 py-1 text-xs font-medium transition-colors", i.key === active ? "bg-card-2 text-ink shadow-sm ring-1 ring-line-2" : "text-muted hover:text-ink")}>
          {i.label}
        </Link>
      ))}
    </div>
  );
}

export function ButtonLink({ href, children, variant = "secondary", external, className, title }: { href: string; children: ReactNode; variant?: "primary" | "secondary" | "ghost"; external?: boolean; className?: string; title?: string }) {
  const cls = cx(
    "inline-flex items-center gap-1.5 whitespace-nowrap rounded-lg px-3 py-1.5 text-xs font-medium transition-colors",
    variant === "primary" && "bg-accent text-white hover:bg-accent-hover",
    variant === "secondary" && "border border-line bg-card-2 text-ink hover:border-line-2",
    variant === "ghost" && "text-muted hover:bg-white/5 hover:text-ink",
    className,
  );
  return external
    ? <a href={href} target="_blank" rel="noopener noreferrer nofollow" className={cls} title={title}>{children}</a>
    : <Link href={href} className={cls} title={title}>{children}</Link>;
}

export const buttonCls = (variant: "primary" | "secondary" | "ghost" = "secondary") => cx(
  "inline-flex items-center justify-center gap-1.5 whitespace-nowrap rounded-lg px-3 py-1.5 text-xs font-medium transition-colors disabled:cursor-not-allowed disabled:opacity-50",
  variant === "primary" && "bg-accent text-white hover:bg-accent-hover",
  variant === "secondary" && "border border-line bg-card-2 text-ink hover:border-line-2",
  variant === "ghost" && "text-muted hover:bg-white/5 hover:text-ink",
);

export function Stat({ label, value, sub, title }: { label: string; value: ReactNode; sub?: ReactNode; title?: string }) {
  return (
    <div className="min-w-0" title={title}>
      <dt className="truncate text-xs text-muted">{label}</dt>
      <dd className="num mt-0.5 truncate text-lg font-semibold">{value}</dd>
      {sub && <dd className="truncate text-2xs text-faint">{sub}</dd>}
    </div>
  );
}

export function Delta({ pct, abs, invert, suffix }: { pct?: number | null; abs?: string; invert?: boolean; suffix?: string }) {
  if (pct === null || pct === undefined || !Number.isFinite(pct)) return null;
  const up = pct > 0.05, down = pct < -0.05;
  const good = invert ? down : up, bad = invert ? up : down;
  return (
    <span className={cx("num inline-flex items-center gap-0.5 text-xs font-medium", good ? "text-good" : bad ? "text-bad" : "text-muted")}>
      <span aria-hidden>{up ? "▲" : down ? "▼" : "■"}</span>
      {`${Math.abs(pct) >= 1000 ? ">999" : Math.abs(pct).toFixed(1)}%`}
      {abs && <span className="text-faint">({abs})</span>}
      {suffix && <span className="font-normal text-faint">{suffix}</span>}
    </span>
  );
}

export function Progress({ value, tone = "accent", label }: { value: number; tone?: "accent" | "good" | "warn"; label?: string }) {
  const pct = Math.max(0, Math.min(100, value));
  return (
    <div className="h-2 w-full overflow-hidden rounded-full bg-white/5" role="progressbar" aria-valuenow={Math.round(pct)} aria-valuemin={0} aria-valuemax={100} aria-label={label}>
      <div className={cx("h-full rounded-full", tone === "accent" ? "bg-accent" : tone === "good" ? "bg-good" : "bg-warn")} style={{ width: `${pct}%` }} />
    </div>
  );
}

export function Notice({ tone = "info", children }: { tone?: Tone; children: ReactNode }) {
  return <div className={cx("rounded-lg px-3 py-2 text-xs leading-relaxed ring-1 ring-inset", TONE[tone])}>{children}</div>;
}
