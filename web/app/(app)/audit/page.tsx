import Link from "next/link";
import { auditLog } from "../../../lib/data/founder";
import { requireUser } from "../../../lib/session";
import { fmtDate } from "../../../lib/format";
import { Card, PageHeader, buttonCls } from "../../../components/ui";
import { inputCls } from "../../../components/production";

export const metadata = { title: "Audit Log" };
type SP = Promise<Record<string, string | undefined>>;

export default async function AuditPage({ searchParams }: { searchParams: SP }) {
  await requireUser("owner");
  const sp = await searchParams;
  const { rows, actions } = await auditLog({ action: sp.action || undefined });
  return (
    <div className="space-y-4">
      <PageHeader title="Audit Log" subtitle="Every recorded change, newest first. Entries can't be edited or removed." />
      <form className="flex max-w-md gap-2">
        <select name="action" defaultValue={sp.action ?? ""} aria-label="Filter by action" className={inputCls}>
          <option value="">All actions</option>
          {actions.map((a) => <option key={a} value={a}>{a.replace(/_/g, " ")}</option>)}
        </select>
        <button className={buttonCls("secondary")}>Filter</button>
      </form>
      <Card pad={false}>
        <div className="overflow-x-auto">
          <table className="w-full min-w-[720px] text-sm">
            <thead><tr className="border-b border-line text-left text-2xs uppercase tracking-wide text-faint">
              <th className="px-3 py-2 font-medium">When</th><th className="px-3 py-2 font-medium">Who</th><th className="px-3 py-2 font-medium">Action</th>
              <th className="px-3 py-2 font-medium">Subject</th><th className="px-3 py-2 font-medium">Detail</th>
            </tr></thead>
            <tbody className="divide-y divide-line">
              {rows.length === 0 && <tr><td colSpan={5} className="px-3 py-6 text-center text-muted">No entries.</td></tr>}
              {rows.map((r, i) => (
                <tr key={i} className="align-top">
                  <td className="whitespace-nowrap px-3 py-2 text-muted">{fmtDate(r.at, true)}</td>
                  <td className="px-3 py-2">{r.who}</td>
                  <td className="px-3 py-2">{r.action.replace(/_/g, " ")}</td>
                  <td className="px-3 py-2">{r.code ? <Link href={`/production/${r.code}`} className="font-mono text-xs hover:underline">{r.code}</Link>
                    : <span className="text-xs text-faint">{r.subjectType ?? ""}</span>}</td>
                  <td className="max-w-md px-3 py-2"><code className="line-clamp-2 break-all text-2xs text-muted">{Object.keys(r.detail ?? {}).length ? JSON.stringify(r.detail) : ""}</code></td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </Card>
      <p className="text-2xs text-faint">Showing the latest {rows.length} entries.</p>
    </div>
  );
}
