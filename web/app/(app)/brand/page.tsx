import Link from "next/link";
import { BookOpen, Lock, Search, Upload } from "lucide-react";
import { brandCounts, brandEntries, brandMatrix, type BrandEntry, type BrandView } from "../../../lib/data/brand";
import { PermissionMatrix, type MatrixRow } from "./PermissionMatrix";
import { currentUser } from "../../../lib/session";
import { fmtDate } from "../../../lib/format";
import { Badge, Card, CardHeader, EmptyState, Notice, PageHeader, buttonCls, cx } from "../../../components/ui";
import { Field, areaCls, inputCls } from "../../../components/production";
import { AGENT_SLUGS, CATEGORIES } from "../../../../src/brand/knowledge";
import { decideBrandBatch, decideBrandEntry, editBrandEntry, importBrandDocument, retireBrandEntry, retireBrandImport } from "./actions";

export const metadata = { title: "Brand Knowledge" };
type SP = Promise<Record<string, string | undefined>>;

const AGENT_LABEL: Record<string, string> = {
  creative_director: "Chief Creative Director (ChatGPT)", editorial_director: "Editorial Director (Claude)",
  intelligence_director: "Chief Intelligence Officer (GrokBot)", publishing_agent: "Publishing Agent",
  ai_chats: "Your AI chats (Claude/ChatGPT connector)",
};
const label = (c: string) => c.replace(/_/g, " ").replace(/^./, (x) => x.toUpperCase());
const VIEWS: Array<[BrandView, string]> = [["review", "Waiting for review"], ["agents", "Approved for agents"], ["private", "Private"], ["retired", "Retired"]];

function Tabs({ active, counts }: { active: string; counts: Record<string, number> }) {
  const all = [["permissions", "Permission matrix", counts.review + counts.agents + counts.private] as const, ...VIEWS.map(([v, l]) => [v, l, counts[v]] as const)];
  return (
    <>
      {all.map(([v, l, n]) => (
        <Link key={v} href={`/brand?view=${v}`} className={cx("rounded-lg px-3 py-1.5 text-sm ring-1 ring-inset", v === active ? "bg-white/10 text-ink ring-white/20" : "text-muted ring-line hover:text-ink")}>
          {l} <span className="tabular-nums text-faint">{n}</span>
        </Link>
      ))}
    </>
  );
}

async function MatrixPage({ sp }: { sp: Record<string, string | undefined> }) {
  const [user, counts] = await Promise.all([currentUser(), brandCounts()]);
  const { entries, sources } = await brandMatrix();
  const source = sp.source && sources.some((s) => s.name === sp.source) ? sp.source : undefined;
  const shown = source ? entries.filter((e) => e.sourceDoc === source) : entries;
  const back = `/brand?view=permissions${source ? `&source=${encodeURIComponent(source)}` : ""}`;
  const rows: MatrixRow[] = shown.map((e) => ({
    key: e.key, version: e.version, title: e.title, category: e.category, status: e.status, body: e.body, sourceDoc: e.sourceDoc, flagged: e.flagged,
    current: e.current, recStatus: e.recStatus, recAgents: e.recAgents, recNote: e.recNote, versions: e.versions,
    decided: e.decidedAt ? `decided ${fmtDate(e.decidedAt, true)}${e.decidedBy ? ` by ${e.decidedBy}` : ""}` : null,
  }));
  const n = (k: string) => Number(sp[k] ?? 0);
  return (
    <div className="space-y-4">
      <PageHeader title="Brand Knowledge" subtitle="Review a whole import, check who can read each entry, and approve it all with one confirmation. Nothing reaches an agent until you confirm." />
      {sp.error && <Notice tone="bad">{sp.error}</Notice>}
      {sp.imported && (
        <Notice tone="good">
          Imported {n("imported")} new section{n("imported") === 1 ? "" : "s"} as private drafts{n("unchanged") ? ` (${n("unchanged")} unchanged)` : ""}.
          {" "}{n("recommended")} named recommended access{n("ambiguous") ? `, ${n("ambiguous")} had an access line I couldn't read with certainty` : ""}{n("missing") ? `, ${n("missing")} named none` : ""}; those stay private unless you tick them.
          {n("flagged") ? ` ${n("flagged")} ${n("flagged") === 1 ? "is" : "are"} marked private in the source.` : ""} Nothing is visible to agents yet.
        </Notice>
      )}
      {sp.applied && (
        <Notice tone="good">Applied {sp.applied} decision{sp.applied === "1" ? "" : "s"}: {sp.shared} shared, {sp.private} approved as private{Number(sp.kept) ? `, ${sp.kept} already set that way` : ""}. Each is recorded in the audit log against its exact version.</Notice>
      )}
      {sp.retired && (
        <Notice tone="good">Retired {sp.retired} draft{sp.retired === "1" ? "" : "s"} from {sp.from ?? "that document"}.{Number(sp.kept) ? ` ${sp.kept} approved ${sp.kept === "1" ? "entry was" : "entries were"} left as they are.` : ""} Retired entries stay in the Retired tab and the audit log; no agent can read them.</Notice>
      )}
      <div className="flex flex-wrap items-center gap-2">
        <Tabs active="permissions" counts={counts} />
        {sources.length > 0 && (
          <form className="ml-auto flex gap-2">
            <input type="hidden" name="view" value="permissions" />
            <select name="source" defaultValue={source ?? ""} aria-label="Source document" className={cx(inputCls, "w-64")}>
              <option value="">All documents ({entries.length})</option>
              {sources.map((s) => <option key={s.name} value={s.name}>{s.name} ({s.drafts} to review)</option>)}
            </select>
            <button className={buttonCls("secondary")}>Show</button>
          </form>
        )}
      </div>
      {source && user?.role === "owner" && (sources.find((x) => x.name === source)?.drafts ?? 0) > 0 && (() => {
        const drafts = sources.find((x) => x.name === source)!.drafts;
        return (
          <details className="rounded-lg border border-line px-3 py-2 text-xs">
            <summary className="cursor-pointer text-muted hover:text-ink">Retire this import</summary>
            <form action={retireBrandImport} className="mt-2 flex flex-wrap items-center gap-3">
              <input type="hidden" name="source" value={source} /><input type="hidden" name="expected" value={drafts} />
              <span className="text-muted">Retires the {drafts} draft{drafts === 1 ? "" : "s"} from <b className="text-ink">{source}</b>. Entries you already approved are not touched, and nothing an agent can read changes.</span>
              <label className="flex items-center gap-1.5 text-muted"><input type="checkbox" name="confirm" required />I want to retire {drafts === 1 ? "it" : `all ${drafts}`}</label>
              <button className={cx(buttonCls("secondary"), "text-bad")}>Retire {drafts} draft{drafts === 1 ? "" : "s"}</button>
            </form>
          </details>
        );
      })()}
      {rows.length === 0 ? (
        <EmptyState icon={<BookOpen className="size-5" />} title="No entries to review">Import a document on the Waiting for review tab, or write an entry there.</EmptyState>
      ) : user?.role === "owner" ? (
        <PermissionMatrix key={back} rows={rows} back={back} />
      ) : (
        <Notice tone="info">Only the owner can approve brand knowledge and choose who reads it.</Notice>
      )}
    </div>
  );
}

export default async function BrandPage({ searchParams }: { searchParams: SP }) {
  const sp = await searchParams;
  if (sp.view === "permissions") return <MatrixPage sp={sp} />;
  const view = (VIEWS.find(([v]) => v === sp.view)?.[0] ?? "review") as BrandView;
  const category = CATEGORIES.includes(sp.category as never) ? sp.category : undefined;
  const q = sp.q?.trim() || undefined;
  const [user, counts, rows] = await Promise.all([currentUser(), brandCounts(), brandEntries(view, category, q)]);
  const isOwner = user?.role === "owner";
  const canEdit = isOwner || user?.role === "admin";
  const qs = (o: Record<string, string | undefined>) => {
    const p = new URLSearchParams(Object.entries({ view, category, q, ...o }).filter(([, v]) => v) as Array<[string, string]>);
    return `/brand?${p}`;
  };
  const back = qs({});

  return (
    <div className="space-y-4">
      <PageHeader title="Brand Knowledge" subtitle="What the AI team may know about you. Every entry starts private; an agent sees only what you approve for it." />
      {sp.error && <Notice tone="bad">{sp.error}</Notice>}
      {sp.imported && !sp.recommended && <Notice tone="good">Imported {sp.imported} new section{sp.imported === "1" ? "" : "s"} as private drafts{Number(sp.unchanged) ? ` (${sp.unchanged} unchanged)` : ""}.{Number(sp.flagged) ? ` ${sp.flagged} ${sp.flagged === "1" ? "was" : "were"} marked private in the source; keep ${sp.flagged === "1" ? "it" : "those"} private.` : ""} Nothing is visible to agents until you approve it.</Notice>}
      {sp.decided && <Notice tone="good">Saved {sp.decided} decision{sp.decided === "1" ? "" : "s"}.</Notice>}
      {sp.saved && <Notice tone="good">Saved as a new private draft. Approve it to share it with agents.</Notice>}

      <div className="grid gap-3 md:grid-cols-[1fr_20rem]">
        <Card>
          <CardHeader title="What each agent can read" subtitle={<>Counts of approved, current entries. This is what each agent receives with its tasks; agents are set up in the <Link href="/agents" className="underline hover:text-ink">AI War Room</Link>.</>} />
          <ul className="grid gap-2 sm:grid-cols-2">
            {AGENT_SLUGS.map((s) => (
              <li key={s} className="flex items-center justify-between rounded-lg bg-white/[0.03] px-3 py-2 text-sm ring-1 ring-white/5">
                <span className="text-muted">{AGENT_LABEL[s]}</span><span className="font-semibold tabular-nums text-ink">{counts.perAgent[s] ?? 0}</span>
              </li>
            ))}
          </ul>
        </Card>
        {isOwner && (
          <Card>
            <CardHeader title={<span className="flex items-center gap-2"><Upload className="size-4" /> Import a document</span>} subtitle={<>.txt or .md, split at its headings into private drafts. A line like <code className="text-ink">Recommended access: ChatGPT, Claude, Grok</code> in a section pre-fills the permission matrix (ChatGPT = Chief Creative Director, Claude = Editorial Director, Grok = Chief Intelligence Officer). SAIF Studio is never given access here. Missing or unclear lines stay private.</>} />
            <form action={importBrandDocument} className="space-y-2">
              <Field label="Source name"><input name="source" required maxLength={200} placeholder="Creative Team Brief (Dec 15, 2026)" className={inputCls} /></Field>
              <input name="file" type="file" accept=".txt,.md,.markdown,text/plain,text/markdown" aria-label="Document file" className="block w-full text-xs text-muted file:mr-2 file:rounded-md file:border-0 file:bg-white/10 file:px-2 file:py-1 file:text-ink" />
              <details><summary className="cursor-pointer text-xs text-faint hover:text-muted">or paste text</summary><textarea name="text" rows={4} className={cx(areaCls, "mt-1")} /></details>
              <button className={buttonCls("primary")}>Import as private drafts</button>
            </form>
          </Card>
        )}
      </div>

      <div className="flex flex-wrap items-center gap-2">
        <Tabs active={view} counts={counts} />
        <form className="ml-auto flex gap-2" role="search">
          <input type="hidden" name="view" value={view} />
          <select name="category" defaultValue={category ?? ""} aria-label="Category" className={cx(inputCls, "w-44")}><option value="">All categories</option>{CATEGORIES.map((c) => <option key={c} value={c}>{label(c)}</option>)}</select>
          <input name="q" defaultValue={q} placeholder="Search" aria-label="Search brand knowledge" className={cx(inputCls, "w-44")} />
          <button className={buttonCls("secondary")}><Search className="size-4" /></button>
        </form>
      </div>

      {rows.length === 0 ? (
        <EmptyState icon={<BookOpen className="size-5" />} title={view === "review" ? "Nothing waiting for review" : "No entries here"}>
          {view === "review" && isOwner ? "Import your brand document above, or write an entry below." : null}
        </EmptyState>
      ) : (
        <>
          {view === "review" && isOwner && (
            <form id="batch" action={decideBrandBatch} className="flex flex-wrap items-center gap-2 rounded-lg bg-white/[0.03] px-3 py-2 text-xs ring-1 ring-white/5">
              <input type="hidden" name="back" value={back} />
              <span className="text-muted">Ticked entries:</span>
              <button name="audience" value="all" className={buttonCls("primary")}>Approve for all agents</button>
              <button name="audience" value="private" className={buttonCls("secondary")}><Lock className="size-3.5" /> Keep private</button>
              <span className="text-faint">Each decision covers the exact version shown. Read each one first.</span>
            </form>
          )}
          <ul className="space-y-2">{rows.map((e) => <EntryCard key={e.key} e={e} isOwner={isOwner} canEdit={canEdit} back={back} batch={view === "review" && isOwner} />)}</ul>
        </>
      )}

      {canEdit && (
        <Card>
          <CardHeader title="Write an entry" subtitle="For a fact, story, claim or rule that isn't in a document. It starts as a private draft." />
          <EditForm back={back} />
        </Card>
      )}
    </div>
  );
}

function EntryCard({ e, isOwner, canEdit, back, batch }: { e: BrandEntry; isOwner: boolean; canEdit: boolean; back: string; batch: boolean }) {
  const audience = e.status !== "approved" ? null : e.visibility === "owner_only" ? "Private" : e.visibility === "all_agents" ? "All agents" : e.agents.map((a) => AGENT_LABEL[a]?.split(" (")[0] ?? a).join(", ");
  const flagged = /marked private in the source/.test(e.sourceRef ?? "");
  return (
    <li className="rounded-xl border border-line bg-card p-3" data-entry={e.key}>
      <div className="flex flex-wrap items-start gap-2">
        {batch && <input type="checkbox" name="pick" value={`${e.key}@${e.version}`} form="batch" aria-label={`Select ${e.title}`} className="mt-1" />}
        <div className="min-w-0 flex-1">
          <p className="flex flex-wrap items-center gap-1.5">
            <span className="font-medium text-ink">{e.title}</span>
            <Badge>{label(e.category)}</Badge>
            {e.status === "draft" && <Badge tone="warn">Waiting for review</Badge>}
            {audience && <Badge tone={e.visibility === "owner_only" ? "neutral" : "good"}>{e.visibility === "owner_only" ? <Lock className="size-3" /> : null}{audience}</Badge>}
            {e.status === "retired" && <Badge>Retired</Badge>}
            {flagged && <Badge tone="bad">Marked private in source</Badge>}
          </p>
          <p className="mt-0.5 text-2xs text-faint">{e.sourceDoc ?? "No source"}{e.sourceRef && e.sourceRef !== e.title ? ` · ${e.sourceRef}` : ""} · v{e.version}{e.versions > 1 ? ` of ${e.versions}` : ""} · {e.approvedAt ? `decided ${fmtDate(e.approvedAt, true)} by ${e.approvedBy}` : `saved ${fmtDate(e.createdAt, true)}`}</p>
          <details className="mt-1"><summary className="cursor-pointer text-xs text-muted hover:text-ink">Read ({e.body.length.toLocaleString()} characters)</summary>
            <pre className="mt-2 max-h-96 overflow-auto whitespace-pre-wrap rounded-lg bg-black/30 p-3 font-sans text-xs leading-relaxed text-muted">{e.body}</pre>
          </details>
        </div>
      </div>
      {(isOwner || canEdit) && e.status !== "retired" && (
        <div className="mt-2 flex flex-wrap items-start gap-2 border-t border-line pt-2 text-xs">
          {isOwner && (
            <form action={decideBrandEntry} className="flex flex-wrap items-center gap-2">
              <input type="hidden" name="key" value={e.key} /><input type="hidden" name="version" value={e.version} /><input type="hidden" name="back" value={back} />
              <button name="audience" value="all" className={buttonCls("secondary")}>All agents</button>
              <details><summary className="cursor-pointer text-muted hover:text-ink">Only some agents</summary>
                <div className="mt-1 flex flex-wrap gap-2">{AGENT_SLUGS.map((s) => <label key={s} className="flex items-center gap-1 text-muted"><input type="checkbox" name="agents" value={s} defaultChecked={e.agents.includes(s)} />{AGENT_LABEL[s]}</label>)}
                  <button name="audience" value="some" className={buttonCls("secondary")}>Approve for these</button></div>
              </details>
              <button name="audience" value="private" className={buttonCls("secondary")}><Lock className="size-3.5" /> Private</button>
            </form>
          )}
          {canEdit && <details className="min-w-0 flex-1"><summary className="cursor-pointer text-muted hover:text-ink">Edit</summary><div className="mt-2"><EditForm e={e} back={back} /></div></details>}
          {isOwner && <form action={retireBrandEntry}><input type="hidden" name="key" value={e.key} /><input type="hidden" name="back" value={back} /><button className="text-faint hover:text-bad">Retire</button></form>}
        </div>
      )}
    </li>
  );
}

function EditForm({ e, back }: { e?: BrandEntry; back: string }) {
  return (
    <form action={editBrandEntry} className="grid gap-2 md:grid-cols-[1fr_14rem]">
      <input type="hidden" name="key" value={e?.key ?? ""} /><input type="hidden" name="back" value={back} />
      <Field label="Title"><input name="title" required maxLength={200} defaultValue={e?.title ?? ""} className={inputCls} /></Field>
      <Field label="Category"><select name="category" defaultValue={e?.category ?? "other"} className={inputCls}>{CATEGORIES.map((c) => <option key={c} value={c}>{label(c)}</option>)}</select></Field>
      <Field label="Text" className="md:col-span-2"><textarea name="body" required rows={e ? 10 : 5} maxLength={20000} defaultValue={e?.body ?? ""} className={areaCls} /></Field>
      <div className="md:col-span-2 flex items-center gap-2"><button className={buttonCls("primary")}>{e ? "Save as new version" : "Save draft"}</button>{e && <span className="text-2xs text-faint">A changed entry goes back to review and is hidden from agents until you approve it again.</span>}</div>
    </form>
  );
}
