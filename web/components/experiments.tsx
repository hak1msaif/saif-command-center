import Link from "next/link";
import { ExternalLink } from "lucide-react";
import type { Evidence } from "../../src/trials/decisions";
import { classifyReelsAction, decideExperimentAction } from "../app/(app)/trials/actions";
import { fmtAge, fmtDate, fmtNum } from "../lib/format";
import { Notice, buttonCls } from "./ui";
import { Thumb } from "./thumb";

/** The owner's decision on one experiment: pick the winning variant or record no winner. Bound to the numbers shown. */
export function ExperimentDecision({ ev, back }: { ev: Evidence; back: string }) {
  if (!["running", "analysing"].includes(ev.status)) return null;
  if (!ev.ready) return <p className="mt-2 text-xs text-muted">You can decide once every variant has view data from at least 24 hours after publishing.</p>;
  return (
    <form action={decideExperimentAction} className="mt-3 space-y-2 rounded-lg border border-line p-3">
      <input type="hidden" name="id" value={ev.id} />
      <input type="hidden" name="sha" value={ev.sha} />
      <input type="hidden" name="back" value={back} />
      <fieldset>
        <legend className="text-xs font-medium">Your decision on {ev.code}</legend>
        <div className="mt-1.5 flex flex-wrap gap-x-4 gap-y-1.5">
          {ev.variations.filter((v) => v.views !== null).map((v) => (
            <label key={v.code} className="flex items-center gap-1.5 text-xs">
              <input type="radio" name="choice" value={v.code} required defaultChecked={ev.suggested === v.code} className="accent-[#dc2626]" />
              <span><b>{v.code}</b> wins <span className="text-muted">({fmtNum(v.views)} views at {fmtAge(v.obsAgeH)}){ev.suggested === v.code ? " · suggested" : ""}</span></span>
            </label>
          ))}
          <label className="flex items-center gap-1.5 text-xs">
            <input type="radio" name="choice" value="none" required defaultChecked={!ev.suggested} className="accent-[#dc2626]" /> No winner
          </label>
        </div>
      </fieldset>
      <input name="note" maxLength={1000} placeholder="Note for the record (optional)" aria-label="Note" className="h-8 w-full rounded-lg border border-line bg-sidebar px-2 text-xs" />
      <div className="flex flex-wrap items-center justify-between gap-2">
        <p className="text-2xs text-faint">Recording a winner doesn&apos;t publish anything. Share it with your followers in Instagram when you&apos;re ready.</p>
        <button className={buttonCls("primary")}>Record decision</button>
      </div>
    </form>
  );
}

export interface ReelToClassify { id: string; caption: string | null; permalink: string | null; thumbnailUrl: string | null; publishedAt: Date; views: number | null }

/** New Instagram Reels from the live API, which can't tell a Trial Reel from a regular Reel. The owner says which is which. */
export function ReelClassifier({ total, rows, back }: { total: number; rows: ReelToClassify[]; back: string }) {
  if (!total) return <p className="mt-2 text-sm text-muted">Every Reel is classified.</p>;
  return (
    <form action={classifyReelsAction} className="mt-2">
      <input type="hidden" name="back" value={back} />
      <ul className="max-h-[420px] divide-y divide-line overflow-auto scroll-area">
        {rows.map((r) => (
          <li key={r.id} className="flex items-center gap-2.5 py-2">
            <input type="checkbox" name="pid" value={r.id} className="accent-[#dc2626]" aria-label="Select this Reel" />
            <Link href={`/content/${r.id}`} className="w-8 shrink-0"><Thumb id={r.id} src={r.thumbnailUrl} platform="instagram" /></Link>
            <div className="min-w-0 flex-1">
              <p className="text-2xs text-faint">{fmtDate(r.publishedAt, true)} · {fmtNum(r.views)} views</p>
              <Link href={`/content/${r.id}`} className="line-clamp-1 text-xs hover:underline">{(r.caption || "(no caption)").replace(/\s+/g, " ")}</Link>
            </div>
            {r.permalink && <a href={r.permalink} target="_blank" rel="noopener noreferrer nofollow" className="text-faint hover:text-ink" aria-label="Open on Instagram"><ExternalLink className="size-3.5" /></a>}
          </li>
        ))}
      </ul>
      {total > rows.length && <Notice tone="info">Showing the newest {rows.length} of {total}. Classify these and the next ones appear.</Notice>}
      <div className="mt-2 flex flex-wrap items-center justify-end gap-2">
        <button name="as" value="regular" className={buttonCls("secondary")}>Mark selected as regular posts</button>
        <button name="as" value="trial" className={buttonCls("primary")}>Mark selected as Trial Reels</button>
      </div>
    </form>
  );
}
