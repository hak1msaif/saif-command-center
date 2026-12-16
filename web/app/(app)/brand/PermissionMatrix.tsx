"use client";

import { Fragment, useMemo, useState } from "react";
import { AlertTriangle, Check, ChevronDown, ChevronRight, Lock, ShieldCheck } from "lucide-react";
import { ACTIVE_AGENTS, AGENT_SLUGS, roleAgents } from "../../../../src/brand/knowledge";
import { Badge, buttonCls, cx } from "../../../components/ui";
import { applyBrandPermissions } from "./actions";

export interface MatrixRow {
  key: string; version: number; title: string; category: string; status: "draft" | "approved"; body: string; sourceDoc: string | null; flagged: boolean;
  current: string[] | null; recStatus: "none" | "private" | "recommended" | "ambiguous"; recAgents: string[]; recNote: string | null;
  decided: string | null; versions: number;
}

const SHORT: Record<string, string> = {
  creative_director: "Chief Creative Director", editorial_director: "Editorial Director", intelligence_director: "Chief Intelligence Officer",
  publishing_agent: "Publishing Agent", ai_chats: "Your AI chats",
};
const SUB: Record<string, string> = { creative_director: "ChatGPT", editorial_director: "Claude", intelligence_director: "GrokBot", publishing_agent: "not active", ai_chats: "connector" };
const label = (c: string) => c.replace(/_/g, " ").replace(/^./, (x) => x.toUpperCase());
const order = (s: Iterable<string>) => { const set = new Set(s); return AGENT_SLUGS.filter((a) => set.has(a)); };
const same = (a: readonly string[], b: readonly string[]) => order(a).join(",") === order(b).join(",");
const recommended = (r: MatrixRow) => (r.recStatus === "recommended" ? order(r.recAgents) : []);

type PresetKey = "recommended" | "role" | "creative" | "agents" | "everyone" | "private";
const PRESETS: Array<{ key: PresetKey; name: string; help: string; agents: (r: MatrixRow) => string[] }> = [
  { key: "recommended", name: "As recommended", help: "What each section's access line says. Missing or unclear lines stay private.", agents: recommended },
  { key: "role", name: "By role", help: "Each agent gets the categories its job needs. Personal categories stay private; your AI chats are never ticked by a preset.", agents: (r) => (r.flagged ? [] : roleAgents(r.category)) },
  { key: "creative", name: "Creative team", help: "Chief Creative Director and Editorial Director.", agents: () => ["creative_director", "editorial_director"] },
  { key: "agents", name: "All agents", help: "ChatGPT, Claude and Grok. The Publishing Agent and your AI chats are ticked one entry at a time; SAIF Studio never gets brand knowledge here.", agents: () => [...ACTIVE_AGENTS] },
  { key: "everyone", name: "All agents and AI chats", help: "ChatGPT, Claude, Grok and your connected AI chats.", agents: () => [...ACTIVE_AGENTS, "ai_chats"] },
  { key: "private", name: "Private", help: "No agent or chat can read it.", agents: () => [] },
];

const REC_BADGE: Record<MatrixRow["recStatus"], { text: string; tone: "good" | "neutral" | "warn" }> = {
  recommended: { text: "Recommended", tone: "good" }, private: { text: "Private in source", tone: "neutral" },
  none: { text: "No recommendation", tone: "neutral" }, ambiguous: { text: "Unclear: kept private", tone: "warn" },
};

export function PermissionMatrix({ rows, back }: { rows: MatrixRow[]; back: string }) {
  const initial = useMemo(() => Object.fromEntries(rows.map((r) => [r.key, r.status === "approved" ? order(r.current ?? []) : recommended(r)])), [rows]);
  const [cells, setCells] = useState<Record<string, string[]>>(initial);
  const [picked, setPicked] = useState<Set<string>>(() => new Set(rows.filter((r) => r.status === "draft").map((r) => r.key)));
  const [open, setOpen] = useState<Set<string>>(new Set());
  const [reviewing, setReviewing] = useState(false);
  const [sending, setSending] = useState(false);

  const pick = (keys: string[], on: boolean) => setPicked((p) => { const n = new Set(p); keys.forEach((k) => (on ? n.add(k) : n.delete(k))); return n; });
  const toggleCell = (key: string, agent: string) => {
    setCells((c) => { const cur = new Set(c[key]); if (cur.has(agent)) cur.delete(agent); else cur.add(agent); return { ...c, [key]: order(cur) }; });
    pick([key], true); // an individual change always takes part in the next apply
  };
  const applyPreset = (key: PresetKey) => {
    const p = PRESETS.find((x) => x.key === key)!;
    setCells((c) => { const n = { ...c }; for (const r of rows) if (picked.has(r.key)) n[r.key] = order(p.agents(r)); return n; });
  };
  const toggleColumn = (agent: string) => {
    const sel = rows.filter((r) => picked.has(r.key));
    const allOn = sel.length > 0 && sel.every((r) => cells[r.key]?.includes(agent));
    setCells((c) => { const n = { ...c }; for (const r of sel) { const s = new Set(n[r.key]); if (allOn) s.delete(agent); else s.add(agent); n[r.key] = order(s); } return n; });
  };

  const selected = rows.filter((r) => picked.has(r.key));
  const summary = useMemo(() => {
    const plan = selected.map((r) => ({ r, agents: cells[r.key] ?? [] }));
    const changes = plan.filter(({ r, agents }) => r.status === "draft" || !same(agents, r.current ?? []));
    const perAgent = Object.fromEntries(AGENT_SLUGS.map((a) => [a, changes.filter((p) => p.agents.includes(a)).length]));
    return {
      plan, changes, perAgent,
      unchanged: plan.length - changes.length,
      shared: changes.filter((p) => p.agents.length).length,
      privateCount: changes.filter((p) => !p.agents.length).length,
      overrides: changes.filter(({ r, agents }) => !same(agents, recommended(r))),
      flaggedShared: changes.filter(({ r, agents }) => r.flagged && agents.length),
      unclearShared: changes.filter(({ r, agents }) => (r.recStatus === "ambiguous" || r.recStatus === "none") && agents.length),
      chats: changes.filter(({ agents }) => agents.includes("ai_chats")),
      approvedChanged: changes.filter(({ r }) => r.status === "approved"),
    };
  }, [selected, cells]);

  if (!rows.length) return null;
  const allPicked = selected.length === rows.length;
  const names = (a: string[]) => (a.length ? a.map((x) => SHORT[x]).join(", ") : "Private");

  return (
    <div className="space-y-3">
      <div className="flex flex-wrap items-center gap-2 rounded-lg bg-white/[0.03] px-3 py-2 text-xs ring-1 ring-white/5">
        <span className="font-medium text-ink tabular-nums">{selected.length} of {rows.length} selected</span>
        <button type="button" className={buttonCls("secondary")} onClick={() => pick(rows.map((r) => r.key), true)} disabled={allPicked}>Select all</button>
        <button type="button" className={buttonCls("secondary")} onClick={() => pick(rows.map((r) => r.key), false)} disabled={!selected.length}>Deselect all</button>
        <button type="button" className={buttonCls("ghost")} onClick={() => { pick(rows.map((r) => r.key), false); pick(rows.filter((r) => r.status === "draft").map((r) => r.key), true); }}>Only drafts</button>
        <span className="mx-1 h-4 w-px bg-line" aria-hidden />
        <span className="text-muted">Preset for selected:</span>
        {PRESETS.map((p) => (
          <button key={p.key} type="button" title={p.help} className={buttonCls(p.key === "recommended" ? "primary" : "secondary")} disabled={!selected.length} onClick={() => applyPreset(p.key)}>
            {p.key === "private" && <Lock className="size-3.5" />}{p.name}
          </button>
        ))}
        <button type="button" className={buttonCls("ghost")} onClick={() => setCells(initial)}>Undo all changes</button>
      </div>

      <div className="overflow-x-auto rounded-xl border border-line">
        <table className="w-full min-w-[56rem] text-xs">
          <thead className="bg-white/[0.03] text-left text-muted">
            <tr>
              <th className="w-8 px-2 py-2"><input type="checkbox" aria-label="Select all entries" checked={allPicked} ref={(el) => { if (el) el.indeterminate = !allPicked && selected.length > 0; }} onChange={(e) => pick(rows.map((r) => r.key), e.target.checked)} /></th>
              <th className="px-2 py-2 font-medium">Entry</th>
              {AGENT_SLUGS.map((a) => (
                <th key={a} className="w-28 px-1 py-2 text-center font-medium">
                  <button type="button" onClick={() => toggleColumn(a)} disabled={!selected.length} className="rounded px-1 hover:text-ink disabled:hover:text-muted" title={`Tick or untick ${SHORT[a]} for every selected entry`}>
                    <span className="block leading-tight">{SHORT[a]}</span><span className="block text-2xs font-normal text-faint">{SUB[a]}</span>
                  </button>
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {rows.map((r) => {
              const agents = cells[r.key] ?? [];
              const isOpen = open.has(r.key);
              const override = !same(agents, recommended(r));
              const changed = r.status === "approved" && !same(agents, r.current ?? []);
              const rb = REC_BADGE[r.recStatus];
              return (
                <Fragment key={r.key}>
                  <tr data-entry={r.key} className={cx("border-t border-line align-top", picked.has(r.key) ? "bg-accent/[0.04]" : "")}>
                    <td className="px-2 py-2"><input type="checkbox" aria-label={`Select ${r.title}`} checked={picked.has(r.key)} onChange={(e) => pick([r.key], e.target.checked)} /></td>
                    <td className="px-2 py-2">
                      <button type="button" onClick={() => setOpen((o) => { const n = new Set(o); if (n.has(r.key)) n.delete(r.key); else n.add(r.key); return n; })}
                        className="flex items-start gap-1 text-left font-medium text-ink hover:underline" aria-expanded={isOpen}>
                        {isOpen ? <ChevronDown className="mt-0.5 size-3.5 shrink-0" /> : <ChevronRight className="mt-0.5 size-3.5 shrink-0" />}{r.title}
                      </button>
                      <div className="mt-1 flex flex-wrap items-center gap-1">
                        <Badge>{label(r.category)}</Badge>
                        {r.status === "draft" ? <Badge tone="warn">Draft v{r.version}</Badge> : <Badge tone="good">Approved v{r.version}</Badge>}
                        <Badge tone={rb.tone} title={r.recNote ?? undefined}>{rb.text}</Badge>
                        {r.flagged && <Badge tone="bad">Marked private in source</Badge>}
                        {override && <Badge tone="info">Your override</Badge>}
                        {changed && <Badge tone="warn">Access changes</Badge>}
                      </div>
                      {r.recNote && r.recStatus !== "none" && <p className="mt-1 text-2xs text-faint">{r.recNote}</p>}
                    </td>
                    {AGENT_SLUGS.map((a) => {
                      const on = agents.includes(a);
                      const rec = recommended(r).includes(a);
                      return (
                        <td key={a} className="px-1 py-2 text-center">
                          <label className={cx("inline-flex size-7 cursor-pointer items-center justify-center rounded-md ring-1 ring-inset", on ? "bg-good/15 ring-good/40" : "ring-line hover:bg-white/5", rec !== on && "outline outline-1 outline-offset-1 outline-info/60")}
                            title={`${SHORT[a]}: ${on ? "can read" : "can't read"}${rec ? " (recommended)" : ""}`}>
                            <input type="checkbox" className="sr-only" checked={on} onChange={() => toggleCell(r.key, a)} aria-label={`${SHORT[a]} can read ${r.title}`} />
                            {on ? <Check className="size-4 text-good" /> : <span className="text-faint">·</span>}
                          </label>
                        </td>
                      );
                    })}
                  </tr>
                  {isOpen && (
                    <tr className="border-t border-line/50">
                      <td />
                      <td colSpan={AGENT_SLUGS.length + 1} className="px-2 pb-3">
                        <p className="mb-1 text-2xs text-faint">{r.sourceDoc ?? "No source"} · version {r.version}{r.versions > 1 ? ` of ${r.versions}` : ""}{r.decided ? ` · ${r.decided}` : ""}</p>
                        <pre className="max-h-72 overflow-auto whitespace-pre-wrap rounded-lg bg-black/30 p-3 font-sans text-xs leading-relaxed text-muted">{r.body}</pre>
                      </td>
                    </tr>
                  )}
                </Fragment>
              );
            })}
          </tbody>
        </table>
      </div>
      <p className="text-2xs text-faint">Outlined cells differ from the document&apos;s recommendation. Click a column name to tick or untick that agent for every selected entry.</p>

      {!reviewing ? (
        <div className="sticky bottom-3 z-10 flex flex-wrap items-center gap-3 rounded-xl border border-line bg-card/95 px-3 py-2 shadow-lg backdrop-blur">
          <span className="text-xs text-muted">{summary.changes.length ? `${summary.changes.length} entr${summary.changes.length === 1 ? "y" : "ies"} to decide` : "Nothing selected changes"}{summary.unchanged ? ` · ${summary.unchanged} already set this way` : ""}</span>
          <button type="button" className={cx(buttonCls("primary"), "ml-auto")} disabled={!summary.changes.length} onClick={() => setReviewing(true)}>Review and apply</button>
        </div>
      ) : (
        <section aria-label="Final review" className="space-y-3 rounded-xl border border-accent/40 bg-card p-4">
          <h2 className="flex items-center gap-2 text-sm font-semibold text-ink"><ShieldCheck className="size-4" /> Final review</h2>
          <p className="text-xs text-muted">
            You&apos;re deciding <b className="text-ink">{summary.changes.length}</b> entr{summary.changes.length === 1 ? "y" : "ies"}: <b className="text-ink">{summary.shared}</b> shared with at least one reader,
            {" "}<b className="text-ink">{summary.privateCount}</b> approved as private. Each decision covers the exact version shown and is logged.
            {summary.unchanged ? ` ${summary.unchanged} selected entr${summary.unchanged === 1 ? "y is" : "ies are"} already set this way and won't be touched.` : ""}
          </p>
          <ul className="grid gap-1.5 sm:grid-cols-2 lg:grid-cols-5">
            {AGENT_SLUGS.map((a) => (
              <li key={a} className="rounded-lg bg-white/[0.03] px-3 py-2 ring-1 ring-white/5">
                <span className="block text-2xs text-faint">{SHORT[a]}</span><span className="text-sm font-semibold tabular-nums text-ink">{summary.perAgent[a]}</span> <span className="text-2xs text-faint">{summary.perAgent[a] === 1 ? "entry" : "entries"}</span>
              </li>
            ))}
          </ul>
          <p className="text-xs text-muted">{summary.changes.length - summary.overrides.length} follow the document&apos;s recommendation; {summary.overrides.length} {summary.overrides.length === 1 ? "is your override" : "are your overrides"}.</p>
          {summary.overrides.length > 0 && <Details title="Your overrides" items={summary.overrides.map(({ r, agents }) => `${r.title}: ${names(agents)} (recommended: ${names(recommended(r))})`)} />}
          {summary.approvedChanged.length > 0 && <Details title="Already-approved entries whose access changes" items={summary.approvedChanged.map(({ r, agents }) => `${r.title}: ${names(r.current ?? [])} → ${names(agents)}`)} />}
          {summary.flaggedShared.length > 0 && <Warn text={`${summary.flaggedShared.length} entr${summary.flaggedShared.length === 1 ? "y the source marks private is" : "ies the source marks private are"} being shared`} items={summary.flaggedShared.map(({ r, agents }) => `${r.title}: ${names(agents)}`)} />}
          {summary.unclearShared.length > 0 && <Warn text={`${summary.unclearShared.length} entr${summary.unclearShared.length === 1 ? "y has" : "ies have"} no clear recommendation and you're sharing ${summary.unclearShared.length === 1 ? "it" : "them"}`} items={summary.unclearShared.map(({ r, agents }) => `${r.title}: ${names(agents)}`)} />}
          {summary.chats.length > 0 && <Warn text={`${summary.chats.length} entr${summary.chats.length === 1 ? "y goes" : "ies go"} to your connected AI chats (Claude and ChatGPT)`} items={summary.chats.map(({ r }) => r.title)} />}
          <form action={applyBrandPermissions} onSubmit={() => setSending(true)} className="flex flex-wrap items-center gap-2 border-t border-line pt-3">
            <input type="hidden" name="back" value={back} />
            <input type="hidden" name="plan" value={JSON.stringify(summary.changes.map(({ r, agents }) => ({ key: r.key, version: r.version, agents })))} />
            <button type="button" className={buttonCls("secondary")} onClick={() => setReviewing(false)} disabled={sending}>Back to the matrix</button>
            <button className={buttonCls("primary")} disabled={sending}>{sending ? "Applying…" : `Confirm and apply ${summary.changes.length}`}</button>
          </form>
        </section>
      )}
    </div>
  );
}

function Details({ title, items }: { title: string; items: string[] }) {
  return (
    <details className="text-xs"><summary className="cursor-pointer text-muted hover:text-ink">{title} ({items.length})</summary>
      <ul className="mt-1 list-disc space-y-0.5 pl-5 text-faint">{items.slice(0, 100).map((t, i) => <li key={i}>{t}</li>)}</ul>
    </details>
  );
}

function Warn({ text, items }: { text: string; items: string[] }) {
  return (
    <div className="rounded-lg bg-warn/10 px-3 py-2 text-xs text-warn ring-1 ring-inset ring-warn/30">
      <p className="flex items-center gap-1.5 font-medium"><AlertTriangle className="size-3.5" />{text}</p>
      <ul className="mt-1 list-disc space-y-0.5 pl-5 text-warn/80">{items.slice(0, 50).map((t, i) => <li key={i}>{t}</li>)}</ul>
    </div>
  );
}
