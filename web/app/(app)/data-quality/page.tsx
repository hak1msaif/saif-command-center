import Link from "next/link";
import { CheckCircle2, Download, History } from "lucide-react";
import { db } from "../../../lib/db";
import { currentUser } from "../../../lib/session";
import { PLATFORM_LABEL, SOURCE_LABEL, fmtDate, fmtInt } from "../../../lib/format";
import { Badge, Card, CardHeader, EmptyState, Notice, PageHeader, Segmented, buttonCls, type Tone } from "../../../components/ui";
import { PlatformIcon } from "../../../components/platform";
import { setIssueStatus } from "./actions";

export const metadata = { title: "Data Quality" };
type SP = Promise<Record<string, string | undefined>>;

const KIND: Record<string, { label: string; reason: string; effect: string }> = {
  suspect_backfill: { label: "Suspect backfill", reason: "Instagram reported zero follows for several days, then a single-day spike. This matches a known reporting gap followed by a backfill.",
    effect: "Daily follower charts and period totals would show false drops and a false spike. These days are excluded from growth totals and charts; the original values stay stored." },
  counter_decreased: { label: "Counter decreased", reason: "A lifetime counter (e.g. views) was lower than an earlier observation, which can't happen for genuine lifetime totals.",
    effect: "Growth velocity between those observations would be negative. Latest-value metrics use the newest observation; review whether the platform corrected the count." },
  stale: { label: "Stale data", reason: "An integration hasn't synced within its expected cadence.", effect: "Dashboards show older values than expected. Resolves automatically when syncing recovers." },
  never_synced: { label: "Never synced", reason: "An integration is connected but has never completed a sync.", effect: "That platform shows no data. Resolves automatically after the first successful sync." },
  missing_thumbnail: { label: "Missing thumbnails", reason: "Posts without a thumbnail link (or with an expired one).", effect: "Gallery cards show a placeholder. The daily catalog sync refreshes Instagram links; TikTok covers expire after 6 h." },
  gap: { label: "Gap", reason: "Expected observations are missing for a period.", effect: "Charts show a gap rather than an estimated value." },
  unmatched_publication: { label: "Unmatched publication", reason: "A post couldn't be linked to its master content.", effect: "Cross-platform grouping is incomplete." },
  import_conflict: { label: "Import conflict", reason: "An import disagreed with an existing value.", effect: "Both values are kept; the newest observation is used." },
};
const SEV_TONE: Record<string, Tone> = { critical: "bad", warning: "warn", notice: "info", info: "neutral" };

export default async function DataQualityPage({ searchParams }: { searchParams: SP }) {
  const sp = await searchParams;
  const status = sp.status === "resolved" ? "resolved" : sp.status === "all" ? "all" : "open";
  const user = await currentUser();
  const canEdit = !!user && (user.role === "owner" || user.role === "admin");
  const [rows, counts, audit] = await Promise.all([
    db().query(
      `SELECT d.id, d.kind, d.severity::text AS severity, d.detail, d.detected_at AS "detectedAt", d.resolved_at AS "resolvedAt", d.resolution,
              d.publication_id AS "publicationId", d.observation_id AS "observationId",
              p.platform::text AS "pubPlatform", left(coalesce(p.title, p.caption), 80) AS "pubCaption",
              o.metric_name AS "obsMetric", o.value::float8 AS "obsValue", o.source::text AS "obsSource", o.observed_at AS "obsAt", o.platform::text AS "obsPlatform"
       FROM data_quality_issues d LEFT JOIN publications p ON p.id = d.publication_id LEFT JOIN metric_observations o ON o.id = d.observation_id
       WHERE ${status === "open" ? "d.resolved_at IS NULL" : status === "resolved" ? "d.resolved_at IS NOT NULL" : "true"}
       ORDER BY d.resolved_at IS NOT NULL, array_position(ARRAY['critical','warning','notice','info']::alert_severity[], d.severity), d.detected_at DESC LIMIT 500`,
    ),
    db().query("SELECT count(*) FILTER (WHERE resolved_at IS NULL)::int AS open, count(*) FILTER (WHERE resolved_at IS NOT NULL)::int AS resolved FROM data_quality_issues"),
    db().query(
      `SELECT l.subject_id AS id, l.action, l.detail, l.created_at AS at, coalesce(u.display_name, l.actor_service, 'system') AS who
       FROM audit_log l LEFT JOIN app_users u ON u.id = l.actor_user_id WHERE l.subject_type = 'data_quality_issue' ORDER BY l.created_at DESC LIMIT 200`,
    ),
  ]);
  const c = counts.rows[0];
  const groups = new Map<string, typeof rows.rows>();
  for (const r of rows.rows) groups.set(r.kind, [...(groups.get(r.kind) ?? []), r]);
  const hist = (id: string) => audit.rows.filter((a) => a.id === id);
  return (
    <div className="space-y-4">
      <PageHeader title="Data Quality" subtitle="Suspicious or missing data, what it affects, and how it was handled. Original observations are never altered or deleted."
        actions={<a href="/reports/data-quality" className={buttonCls("secondary")}><Download className="size-3.5" /> CSV</a>} />
      {sp.done && <Notice tone="good">Issue {sp.done === "resolve" ? "resolved" : "reopened"} and recorded in the audit history.</Notice>}
      {sp.error && <Notice tone="warn">{sp.error === "note_required" ? "Add a short resolution note before resolving." : "That action couldn't be applied."}</Notice>}
      <div className="flex flex-wrap items-center justify-between gap-2">
        <Segmented label="Status" active={status} items={[
          { key: "open", label: `Open (${fmtInt(c.open)})`, href: "/data-quality" },
          { key: "resolved", label: `Resolved (${fmtInt(c.resolved)})`, href: "/data-quality?status=resolved" },
          { key: "all", label: "All", href: "/data-quality?status=all" },
        ]} />
        <p className="text-xs text-faint">Detected by importers and the hourly quality check.</p>
      </div>
      {rows.rows.length === 0 ? (
        <EmptyState icon={<CheckCircle2 className="size-5 text-good" />} title={status === "open" ? "No open issues" : "Nothing here"}>The importers and the hourly quality check haven&apos;t flagged anything in this view.</EmptyState>
      ) : [...groups.entries()].map(([kind, items]) => {
        const k = KIND[kind] ?? { label: kind.replaceAll("_", " "), reason: "Flagged by a data check.", effect: "See detail." };
        return (
          <Card key={kind} pad={false}>
            <div className="p-4 pb-3">
              <CardHeader title={<>{k.label} <span className="num font-normal text-faint">· {items.length}</span></>} subtitle={k.reason} />
              <p className="-mt-1 text-xs text-muted"><span className="font-medium text-ink">Potential effect on analytics: </span>{k.effect}</p>
            </div>
            <div className="overflow-x-auto border-t border-line scroll-area">
              <table className="data-table min-w-[900px]">
                <thead><tr><th>Severity</th><th>Platform</th><th>Affected records</th><th>Source</th><th>Detection detail</th><th>Detected</th><th>Resolution</th></tr></thead>
                <tbody>
                  {items.map((r) => {
                    const d = r.detail ?? {};
                    const platform = d.platform ?? r.pubPlatform ?? r.obsPlatform ?? (kind === "suspect_backfill" ? "instagram" : null);
                    const source = d.source ?? r.obsSource ?? (kind === "suspect_backfill" ? "buzzfy" : d.provider ?? null);
                    const h = hist(r.id);
                    return (
                      <tr key={r.id} id={r.id} className="align-top">
                        <td><Badge tone={SEV_TONE[r.severity] ?? "neutral"}>{r.severity}</Badge></td>
                        <td>{platform ? <span className="flex items-center gap-1.5 whitespace-nowrap"><PlatformIcon platform={platform} className="size-3.5" />{PLATFORM_LABEL[platform] ?? platform}</span> : "—"}</td>
                        <td className="max-w-[260px]">
                          {r.publicationId ? <Link href={`/content/${r.publicationId}`} className="line-clamp-2 hover:underline">{r.pubCaption || "Post"}</Link> : null}
                          {d.date && <p className="whitespace-nowrap">Follows on <span className="num">{d.date}</span>{d.value !== undefined && <> = <b className="num">{fmtInt(d.value)}</b></>}</p>}
                          {r.observationId && <p className="text-2xs text-faint">Observation #{r.observationId}{r.obsMetric && !d.date ? ` · ${r.obsMetric} = ${fmtInt(r.obsValue)}` : ""}</p>}
                          {d.handle && <p>@{String(d.handle).replace(/^@/, "")}{d.provider ? ` · ${d.provider}` : ""}</p>}
                          {d.count !== undefined && <p className="num">{fmtInt(d.count)} posts</p>}
                        </td>
                        <td className="text-muted">{source ? (SOURCE_LABEL[source] ?? source).replace(" (Instagram API data)", "") : "—"}</td>
                        <td className="max-w-[240px] text-xs text-muted">
                          {d.reason ?? (d.previous !== undefined ? <>Was <b className="num text-ink">{fmtInt(d.previous)}</b>, then <b className="num text-ink">{fmtInt(d.current)}</b>{d.metric ? ` (${d.metric})` : ""}</> : d.cadence_hours ? `Expected every ${d.cadence_hours} h` : "—")}
                        </td>
                        <td className="text-muted"><span className="num whitespace-nowrap">{fmtDate(r.detectedAt)}</span></td>
                        <td className="min-w-[220px]">
                          {r.resolvedAt ? (
                            <div className="space-y-1">
                              <Badge tone="good">Resolved {fmtDate(r.resolvedAt)}</Badge>
                              <p className="text-xs text-muted">{r.resolution}</p>
                              {canEdit && <form action={setIssueStatus}><input type="hidden" name="id" value={r.id} /><input type="hidden" name="op" value="reopen" /><button className="text-2xs text-faint underline hover:text-ink">Reopen</button></form>}
                            </div>
                          ) : canEdit ? (
                            <form action={setIssueStatus} className="flex flex-col gap-1 sm:flex-row">
                              <input type="hidden" name="id" value={r.id} /><input type="hidden" name="op" value="resolve" />
                              <input name="note" required maxLength={1000} placeholder="Resolution note" aria-label="Resolution note" className="h-7 min-w-0 flex-1 rounded-md border border-line bg-sidebar px-2 text-xs" />
                              <button className={buttonCls("secondary")}>Resolve</button>
                            </form>
                          ) : <Badge tone="warn">Open</Badge>}
                          {h.length > 0 && (
                            <details className="mt-1 text-2xs text-faint"><summary className="flex cursor-pointer items-center gap-1"><History className="size-3" /> History ({h.length})</summary>
                              <ul className="mt-1 space-y-0.5">{h.map((a, i) => <li key={i}>{fmtDate(a.at, true)} · {a.who} · {a.action.replace("dq_issue_", "")}{a.detail?.note ? `: ${a.detail.note}` : ""}</li>)}</ul>
                            </details>
                          )}
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          </Card>
        );
      })}
      <Notice tone="neutral">Resolving an issue only records a decision. Suspect observations stay stored with their quality flag and stay excluded from totals; corrections are added as new observations that reference the original.</Notice>
    </div>
  );
}
