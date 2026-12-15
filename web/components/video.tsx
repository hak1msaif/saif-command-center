import Link from "next/link";
import { ExternalLink } from "lucide-react";
import { PlatformIcon } from "./platform";
import { Thumb } from "./thumb";
import { Badge } from "./ui";
import { fmtAge, fmtDate, fmtDuration, fmtNum } from "../lib/format";

export interface VideoLite {
  id: string; platform: string; caption: string | null; title: string | null; thumbnailUrl: string | null; permalink: string | null;
  publishedAt: Date | string | null; isTrialReel: boolean; durationMs?: number | null;
}

export const captionText = (v: { title: string | null; caption: string | null }) => (v.title || v.caption || "(no caption)").replace(/\s+/g, " ").trim();
export const ageHours = (d: Date | string | null) => (d ? (Date.now() - new Date(d).getTime()) / 3_600_000 : null);

/** Compact card for dashboard sections. `stat` is the headline metric for that section. */
export function VideoTile({ v, stat, statLabel, sub }: { v: VideoLite; stat: string; statLabel: string; sub?: string }) {
  return (
    <article className="group flex min-w-0 gap-3 rounded-lg p-1.5 hover:bg-white/[0.03]">
      <Link href={`/content/${v.id}`} className="w-12 shrink-0" aria-label={`Open ${captionText(v).slice(0, 60)}`}>
        <Thumb id={v.id} src={v.thumbnailUrl} platform={v.platform} />
      </Link>
      <div className="min-w-0 flex-1">
        <div className="flex items-center gap-1.5 text-2xs text-faint">
          <PlatformIcon platform={v.platform} className="size-3" />
          <span className="truncate">{fmtDate(v.publishedAt)} · {fmtAge(ageHours(v.publishedAt))} ago</span>
          {v.isTrialReel && <Badge tone="accent" className="!px-1 !py-0 text-[10px]">Trial</Badge>}
        </div>
        <Link href={`/content/${v.id}`} className="mt-0.5 line-clamp-2 text-xs leading-snug text-ink hover:underline">{captionText(v)}</Link>
        <div className="mt-1 flex items-baseline gap-1.5">
          <span className="num text-sm font-semibold">{stat}</span>
          <span className="text-2xs text-faint">{statLabel}</span>
          {sub && <span className="num truncate text-2xs text-muted">· {sub}</span>}
        </div>
      </div>
      {v.permalink && (
        <a href={v.permalink} target="_blank" rel="noopener noreferrer nofollow" className="self-start rounded p-1 text-faint opacity-0 hover:text-ink focus:opacity-100 group-hover:opacity-100" aria-label="Open on platform" title="Open on platform">
          <ExternalLink className="size-3.5" />
        </a>
      )}
    </article>
  );
}

export function DurationBadge({ ms }: { ms: number | null | undefined }) {
  if (!ms) return null;
  return <span className="num rounded bg-black/70 px-1 text-[10px] font-medium text-white">{fmtDuration(ms / 1000)}</span>;
}

export { fmtNum };
