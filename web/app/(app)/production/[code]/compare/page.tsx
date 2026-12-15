import { notFound } from "next/navigation";
import { contentByCode } from "../../../../../lib/data/production";
import { diffLines } from "../../../../../lib/production";
import { PLATFORM_LABEL } from "../../../../../lib/format";
import { Card, CardHeader, PageHeader, cx } from "../../../../../components/ui";

type Params = Promise<{ code: string }>;
type SP = Promise<Record<string, string | undefined>>;
export const metadata = { title: "Compare script versions" };

export default async function CompareScriptsPage({ params, searchParams }: { params: Params; searchParams: SP }) {
  const { code } = await params;
  const sp = await searchParams;
  const data = await contentByCode(code);
  if (!data) notFound();
  const { scripts, mc } = data;
  const a = scripts.find((s) => s.version === Number(sp.a)) ?? scripts[1];
  const b = scripts.find((s) => s.version === Number(sp.b)) ?? scripts[0];
  if (!a || !b) notFound();
  const rows = diffLines(a.body.split("\n"), b.body.split("\n"));
  const fields: Array<[string, string, string]> = [
    ["Title", a.title ?? "", b.title ?? ""],
    ["Alternative hooks", a.hooks.map((h) => `${h.label}: ${h.text}`).join("\n"), b.hooks.map((h) => `${h.label}: ${h.text}`).join("\n")],
    ["Visual hook", a.visualHook ?? "", b.visualHook ?? ""], ["Delivery notes", a.deliveryNotes ?? "", b.deliveryNotes ?? ""],
    ["Suggested B-roll", a.broll ?? "", b.broll ?? ""], ["On-screen text", a.onScreenText ?? "", b.onScreenText ?? ""], ["CTA", a.cta ?? "", b.cta ?? ""],
    ...["instagram", "tiktok", "youtube"].map((p) => [`${PLATFORM_LABEL[p]} caption`, a.captions[p] ?? "", b.captions[p] ?? ""] as [string, string, string]),
    ["Trial instructions", a.trialInstructions ?? "", b.trialInstructions ?? ""],
  ];
  const changed = fields.filter(([, x, y]) => x !== y);
  const opts = scripts.map((s) => <option key={s.version} value={s.version}>v{s.version}</option>);

  return (
    <div className="space-y-4">
      <PageHeader crumbs={[{ href: "/production", label: "Production" }, { href: `/production/${code}`, label: code }]}
        title={`Compare v${a.version} and v${b.version}`} subtitle={mc.working_title}
        actions={<form className="flex items-center gap-2 text-xs" action={`/production/${code}/compare`}>
          <select name="a" defaultValue={a.version} aria-label="Older version" className="h-8 rounded-lg border border-line bg-sidebar px-2">{opts}</select>
          <span className="text-faint">with</span>
          <select name="b" defaultValue={b.version} aria-label="Newer version" className="h-8 rounded-lg border border-line bg-sidebar px-2">{opts}</select>
          <button className="h-8 rounded-lg border border-line px-3 hover:border-line-2">Compare</button>
        </form>} />
      <Card pad={false} className="overflow-x-auto">
        <div className="grid min-w-[640px] grid-cols-2 border-b border-line text-xs font-semibold text-muted">
          <div className="px-3 py-2">v{a.version}{a.changeNote ? ` · ${a.changeNote}` : ""}</div>
          <div className="border-l border-line px-3 py-2">v{b.version}{b.changeNote ? ` · ${b.changeNote}` : ""}</div>
        </div>
        <div className="min-w-[640px] font-mono text-[13px] leading-relaxed">
          {rows.map((r, i) => (
            <div key={i} className="grid grid-cols-2">
              <div className={cx("whitespace-pre-wrap px-3", r.kind === "del" && "bg-bad/10 text-red-200")}>{r.kind === "add" ? "" : r.a || " "}</div>
              <div className={cx("whitespace-pre-wrap border-l border-line px-3", r.kind === "add" && "bg-good/10 text-green-200")}>{r.kind === "del" ? "" : r.b || " "}</div>
            </div>
          ))}
        </div>
      </Card>
      <Card>
        <CardHeader title="Other fields" subtitle={changed.length ? `${changed.length} changed` : "No other field changed"} />
        {changed.length > 0 && (
          <table className="data-table w-full text-xs"><thead><tr><th>Field</th><th>v{a.version}</th><th>v{b.version}</th></tr></thead>
            <tbody>{changed.map(([k, x, y]) => <tr key={k}><td>{k}</td><td className="whitespace-pre-wrap">{x || "Empty"}</td><td className="whitespace-pre-wrap">{y || "Empty"}</td></tr>)}</tbody>
          </table>
        )}
      </Card>
    </div>
  );
}
