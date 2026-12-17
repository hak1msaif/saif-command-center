"use client";
import { useRef, useState } from "react";
import Link from "next/link";
import { ExternalLink, Lock } from "lucide-react";
import { Thumb } from "./thumb";
import { buttonCls } from "./ui";
import { setReelClassAction } from "../app/(app)/trials/actions";

type Cls = "original" | "trial" | "graduated_trial" | "unclassified";
export interface ClassifyRow {
  id: string; caption: string | null; permalink: string | null; thumbnailUrl: string | null; publishedAt: string; cls: Cls; source: string;
  locked: boolean; note: string | null; sharedToFeed: boolean | null; legacyTrial: boolean | null; views: number | null; masterCode: string | null;
}

const LABEL: Record<Cls, string> = { original: "Original", trial: "Trial", graduated_trial: "Graduated", unclassified: "Unclassified" };
const TONE: Record<Cls, string> = {
  original: "bg-sky-500/20 text-sky-200", trial: "bg-accent/25 text-red-200", graduated_trial: "bg-amber-500/20 text-amber-200", unclassified: "bg-white/10 text-white/70",
};
const SOURCE: Record<string, string> = { none: "not set", owner: "set by you", publish_job: "published by the Command Center" };
const fmt = (n: number | null) => (n === null ? "—" : n >= 1e6 ? `${(n / 1e6).toFixed(1)}M` : n >= 1e3 ? `${(n / 1e3).toFixed(1)}K` : String(n));
const day = (s: string) => new Date(s).toLocaleDateString("en-US", { month: "short", day: "numeric", year: "numeric", timeZone: "America/New_York" });

/** Thumbnail grid with multi-select (shift-click selects a range) and a bulk action bar for the owner. */
export function ReelClassifyGrid({ rows, total, canEdit, back }: { rows: ClassifyRow[]; total: number; canEdit: boolean; back: string }) {
  const [sel, setSel] = useState<string[]>([]);
  const last = useRef<number | null>(null);
  const toggle = (i: number, shift: boolean) => {
    const id = rows[i]!.id;
    if (shift && last.current !== null) {
      const [a, b] = [Math.min(last.current, i), Math.max(last.current, i)];
      const range = rows.slice(a, b + 1).map((r) => r.id);
      setSel((s) => [...new Set([...s, ...range])]);
    } else setSel((s) => (s.includes(id) ? s.filter((x) => x !== id) : [...s, id]));
    last.current = i;
  };
  if (!rows.length) return <p className="py-8 text-center text-sm text-muted">No Reels match these filters.</p>;
  return (
    <form action={setReelClassAction}>
      <input type="hidden" name="back" value={back} />
      {sel.map((id) => <input key={id} type="hidden" name="pid" value={id} />)}
      {canEdit && (
        <div className="sticky top-0 z-10 mb-3 flex flex-wrap items-center gap-2 rounded-xl border border-line bg-[#121214]/95 p-2.5 text-xs backdrop-blur">
          <span className="font-medium">{sel.length} selected</span>
          <button type="button" className="text-faint underline" onClick={() => setSel(rows.map((r) => r.id))}>Select all {rows.length} on this page</button>
          {sel.length > 0 && <button type="button" className="text-faint underline" onClick={() => setSel([])}>Clear</button>}
          <span className="text-faint">· {total} match</span>
          <input name="note" maxLength={500} placeholder="Note (optional)" className="h-8 w-48 rounded-md border border-line bg-card px-2" />
          <div className="ml-auto flex flex-wrap gap-1.5">
            <button name="to" value="original" disabled={!sel.length} className={buttonCls("secondary")}>Original</button>
            <button name="to" value="trial" disabled={!sel.length} className={buttonCls("primary")}>Trial Reel</button>
            <button name="to" value="graduated_trial" disabled={!sel.length} className={buttonCls("secondary")} title="A Trial Reel that was later shared with everyone">Graduated Trial</button>
            <button name="to" value="unclassified" disabled={!sel.length} className={buttonCls("ghost")}>Unclassified</button>
            <button name="lock" value="lock" disabled={!sel.length} className={buttonCls("ghost")} title="Locked classifications can't change until unlocked">Lock</button>
            <button name="lock" value="unlock" disabled={!sel.length} className={buttonCls("ghost")}>Unlock</button>
          </div>
        </div>
      )}
      <ul className="grid grid-cols-2 gap-2.5 sm:grid-cols-4 lg:grid-cols-6 2xl:grid-cols-8">
        {rows.map((r, i) => {
          const on = sel.includes(r.id);
          return (
            <li key={r.id} className={`relative overflow-hidden rounded-xl border bg-card ${on ? "border-accent ring-1 ring-accent" : "border-line"}`}>
              <button type="button" disabled={!canEdit} onClick={(e) => toggle(i, e.shiftKey)} className="block w-full text-left" aria-pressed={on} aria-label={`Select Reel from ${day(r.publishedAt)}`}>
                <Thumb id={r.id} src={r.thumbnailUrl} platform="instagram" className="rounded-none ring-0" ratio="9/16" />
              </button>
              <div className="pointer-events-none absolute left-1.5 top-1.5 flex flex-wrap gap-1">
                <span className={`rounded px-1.5 text-[10px] font-semibold uppercase ${TONE[r.cls]}`}>{LABEL[r.cls]}</span>
                {r.locked && <span className="rounded bg-black/70 px-1 text-white" title="Locked"><Lock className="size-3" /></span>}
              </div>
              {canEdit && <span className={`pointer-events-none absolute right-1.5 top-1.5 size-4 rounded border ${on ? "border-accent bg-accent" : "border-white/50 bg-black/40"}`} />}
              <div className="space-y-0.5 p-2 text-2xs">
                <div className="flex items-center gap-1 text-faint">
                  <span className="num">{day(r.publishedAt)}</span><span>·</span><span className="num">{fmt(r.views)} views</span>
                  {r.permalink && <a href={r.permalink} target="_blank" rel="noopener noreferrer nofollow" className="ml-auto hover:text-ink" aria-label="Open on Instagram"><ExternalLink className="size-3" /></a>}
                </div>
                <Link href={`/content/${r.id}`} className="line-clamp-2 text-xs hover:underline">{(r.caption || "(no caption)").replace(/\s+/g, " ")}</Link>
                <p className="text-faint">
                  {SOURCE[r.source] ?? r.source}
                  {r.sharedToFeed === true ? " · in Feed" : r.sharedToFeed === false ? " · not in Feed" : ""}
                  {r.legacyTrial ? " · had Dec 15 trial label" : ""}
                  {r.masterCode ? ` · ${r.masterCode}` : ""}
                </p>
                {r.note && <p className="line-clamp-2 text-faint" title={r.note}>“{r.note}”</p>}
              </div>
            </li>
          );
        })}
      </ul>
    </form>
  );
}
