import Link from "next/link";
import { ScrollText, Search } from "lucide-react";
import { scriptLibrary } from "../../../lib/data/founder";
import { fmtDate, fmtDuration } from "../../../lib/format";
import { Badge, Card, EmptyState, PageHeader, buttonCls } from "../../../components/ui";
import { StateBadge, inputCls } from "../../../components/production";

export const metadata = { title: "Script Library" };
type SP = Promise<Record<string, string | undefined>>;

export default async function ScriptsPage({ searchParams }: { searchParams: SP }) {
  const sp = await searchParams;
  const q = sp.q?.trim() || undefined;
  const rows = await scriptLibrary(q);
  return (
    <div className="space-y-4">
      <PageHeader title="Script Library" subtitle="The current script of every content item. Every earlier version is kept on the item's page." />
      <form className="flex max-w-md gap-2" role="search">
        <input name="q" defaultValue={q} placeholder="Search titles, IDs and script text" aria-label="Search scripts" className={inputCls} />
        <button className={buttonCls("secondary")}><Search className="size-4" /> Search</button>
      </form>
      <Card pad={false}>
        {rows.length === 0 ? (
          <div className="p-4"><EmptyState compact icon={<ScrollText className="size-5" />} title={q ? "No scripts match" : "No scripts yet"}>
            Scripts are written on each item in the <Link className="underline" href="/production">Production Command Center</Link>.
          </EmptyState></div>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full min-w-[720px] text-sm">
              <thead><tr className="border-b border-line text-left text-2xs uppercase tracking-wide text-faint">
                <th className="px-3 py-2 font-medium">Content</th><th className="px-3 py-2 font-medium">Version</th><th className="px-3 py-2 font-medium">Approval</th>
                <th className="px-3 py-2 font-medium">Length</th><th className="px-3 py-2 font-medium">Stage</th><th className="px-3 py-2 font-medium">Saved</th>
              </tr></thead>
              <tbody className="divide-y divide-line">
                {rows.map((r) => (
                  <tr key={r.code} className="align-top">
                    <td className="max-w-sm px-3 py-2">
                      <p className="font-mono text-2xs text-faint">{r.code}{r.pillar ? ` · ${r.pillar}` : ""}</p>
                      <Link href={`/production/${r.code}#script`} className="font-medium text-ink hover:underline">{r.title}</Link>
                      {r.firstLine && <p className="line-clamp-1 text-xs text-muted">{r.firstLine}</p>}
                    </td>
                    <td className="whitespace-nowrap px-3 py-2">v{r.version}<span className="text-faint"> of {r.versions}</span></td>
                    <td className="px-3 py-2">
                      {r.approvedCurrent ? <Badge tone="good">Approved</Badge> : r.decision === "changes_requested" ? <Badge tone="warn">Changes requested</Badge> : <Badge>Not decided</Badge>}
                    </td>
                    <td className="whitespace-nowrap px-3 py-2 text-muted">About {fmtDuration(r.seconds)}</td>
                    <td className="px-3 py-2"><StateBadge state={r.state} /></td>
                    <td className="whitespace-nowrap px-3 py-2 text-muted">{fmtDate(r.updatedAt)}{r.author ? <span className="block text-2xs text-faint">{r.author}</span> : null}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </Card>
    </div>
  );
}
