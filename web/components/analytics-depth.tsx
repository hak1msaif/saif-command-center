import Link from "next/link";
import type { RadarRow, RadarStatus } from "../../src/metrics/breakouts";
import { BREAKOUT_MIN_VIEWS, BREAKOUT_RATIO, MIN_PEERS } from "../../src/metrics/breakouts";
import type { Progress } from "../../src/metrics/targets";
import { PLATFORM_LABEL, ago, fmtAge, fmtNum } from "../lib/format";
import { Badge, cx, type Tone } from "./ui";
import { PlatformIcon } from "./platform";
import { Thumb } from "./thumb";

const dayName = (ymd: string, today: string) =>
  ymd === today ? "Today" : new Date(`${ymd}T12:00:00Z`).toLocaleDateString("en-US", { weekday: "short", day: "numeric", timeZone: "UTC" });

/** One count against a range target: green when inside it, amber when short, neutral when there is no target. */
function Count({ n, min, max, muted }: { n: number; min: number; max?: number; muted?: boolean }) {
  const tone = min === 0 && !max ? "" : n >= min && (max === undefined || n <= max) ? "text-good" : n > (max ?? Infinity) ? "text-info" : "text-warn";
  return <span className={cx("num font-semibold", muted ? "text-faint" : tone)}>{n}</span>;
}

/** Today's output and the last 7 days against the owner's production targets, counted from what the platforms report. */
export function TargetsPanel({ p, compact = false }: { p: Progress; compact?: boolean }) {
  const t = p.targets;
  const today = p.days[p.days.length - 1]!;
  const range = t.originalsPerDayMin === t.originalsPerDayMax ? `${t.originalsPerDayMin}` : `${t.originalsPerDayMin}–${t.originalsPerDayMax}`;
  const variantsNeeded = today.igOriginals * t.variantsPerOriginal;
  const items = [
    { label: "Instagram originals", n: today.igOriginals, sub: `target ${range} a day`, min: t.originalsPerDayMin, max: t.originalsPerDayMax },
    { label: "Trial Reel variants", n: today.igTrials, sub: today.igOriginals ? `${t.variantsPerOriginal} per original = ${variantsNeeded}` : `${t.variantsPerOriginal} per original`, min: variantsNeeded },
    { label: "TikTok videos", n: today.tiktok, sub: `target ${range} a day`, min: t.originalsPerDayMin, max: t.originalsPerDayMax },
    { label: "YouTube long-form", n: p.week.youtubeLong, sub: `last 7 days · target ${t.youtubeLongPerWeek} a week`, min: t.youtubeLongPerWeek },
  ];
  return (
    <div className="space-y-3">
      <div className="grid grid-cols-2 gap-3 sm:grid-cols-4">
        {items.map((i) => (
          <div key={i.label}>
            <p className="text-xs text-muted">{i.label}</p>
            <p className="text-2xl"><Count n={i.n} min={i.min} max={i.max} /></p>
            <p className="text-2xs text-faint">{i.sub}</p>
          </div>
        ))}
      </div>
      {today.igUnclassified > 0 && (
        <p className="text-xs text-warn">{today.igUnclassified} Reel{today.igUnclassified === 1 ? "" : "s"} published today {today.igUnclassified === 1 ? "isn't" : "aren't"} classified yet, so {today.igUnclassified === 1 ? "it isn't" : "they aren't"} counted as an original or a Trial Reel. <Link href="/trials#classify" className="underline">Classify</Link></p>
      )}
      {!compact && (
        <div className="overflow-x-auto scroll-area">
          <table className="data-table min-w-[520px]">
            <thead><tr><th>Day (NY)</th><th className="r">IG originals</th><th className="r">Trials</th><th className="r">Unclassified</th><th className="r">TikTok</th><th className="r">YT Shorts</th><th className="r">YT long</th></tr></thead>
            <tbody>
              {[...p.days].reverse().map((d) => (
                <tr key={d.day}>
                  <td>{dayName(d.day, p.today)}</td>
                  <td className="r"><Count n={d.igOriginals} min={t.originalsPerDayMin} max={t.originalsPerDayMax} /></td>
                  <td className="r"><Count n={d.igTrials} min={d.igOriginals * t.variantsPerOriginal} /></td>
                  <td className="r"><Count n={d.igUnclassified} min={0} muted={d.igUnclassified === 0} /></td>
                  <td className="r"><Count n={d.tiktok} min={t.originalsPerDayMin} max={t.originalsPerDayMax} /></td>
                  <td className="r"><Count n={d.youtubeShort} min={0} /></td>
                  <td className="r"><Count n={d.youtubeLong} min={0} /></td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      <p className="text-2xs text-faint">
        Counted from published posts the platforms report{(["instagram", "tiktok", "youtube"] as const).map((pl) => p.lastSync[pl] ? ` · ${PLATFORM_LABEL[pl]} synced ${ago(p.lastSync[pl])}` : "").join("")}.
        {" "}YouTube has no Shorts flag, so videos over 3 minutes count as long-form. {p.saved ? "" : "Default targets: "}
        <Link href="/settings#targets" className="underline">{p.saved ? "Change targets" : "set your own in Settings"}</Link>.
      </p>
    </div>
  );
}

const STATUS: Record<RadarStatus, { label: string; tone: Tone }> = {
  breakout: { label: "Breakout", tone: "good" }, above: { label: "Above typical", tone: "info" }, typical: { label: "Typical", tone: "neutral" },
  below: { label: "Below typical", tone: "warn" }, too_early: { label: "Too early", tone: "neutral" },
  not_enough_history: { label: "Not enough history", tone: "neutral" }, no_views: { label: "No views yet", tone: "neutral" },
};

/** Recent posts against similar posts at the same age. Breakouts first, then the rest newest first. */
export function BreakoutList({ rows, limit = 12, onlyNotable = false }: { rows: RadarRow[]; limit?: number; onlyNotable?: boolean }) {
  const rank: Record<RadarStatus, number> = { breakout: 0, above: 1, typical: 2, below: 2, too_early: 3, not_enough_history: 3, no_views: 4 };
  const list = rows.filter((r) => !onlyNotable || r.status === "breakout" || r.status === "above")
    .sort((a, b) => rank[a.status] - rank[b.status] || (b.ratio ?? 0) - (a.ratio ?? 0) || new Date(b.publishedAt).getTime() - new Date(a.publishedAt).getTime());
  if (!list.length) return <p className="mt-2 text-sm text-muted">{onlyNotable ? "Nothing is running ahead of similar posts right now." : "No posts in this window."}</p>;
  return (
    <div>
      <ul className="divide-y divide-line">
        {list.slice(0, limit).map((r) => (
          <li key={r.id} className="flex items-center gap-2.5 py-2">
            <Link href={`/content/${r.id}`} className="w-8 shrink-0"><Thumb id={r.id} src={r.thumbnailUrl} platform={r.platform} /></Link>
            <div className="min-w-0 flex-1">
              <p className="flex items-center gap-1 text-2xs text-faint"><PlatformIcon platform={r.platform} className="size-3" /> {fmtAge(r.ageH)} old when last counted · vs {r.peers} {r.group}</p>
              <Link href={`/content/${r.id}`} className="line-clamp-1 text-xs hover:underline">{(r.caption || "(no caption)").replace(/\s+/g, " ")}</Link>
            </div>
            <div className="shrink-0 text-right">
              <p className="num text-sm font-semibold">{fmtNum(r.views)}</p>
              <p className="text-2xs text-faint">{r.ratio !== null ? `${r.ratio.toFixed(1)}× median ${fmtNum(r.peerMedian)}` : "views"}</p>
            </div>
            <Badge tone={STATUS[r.status].tone} className="w-[7.5rem] justify-center">{STATUS[r.status].label}</Badge>
          </li>
        ))}
      </ul>
      <p className="mt-2 text-2xs text-faint">
        Each post is compared with similar posts from the 90 days before it, using their views at about the same age (within 25%). Breakout = at least {BREAKOUT_RATIO}× the median and {fmtNum(BREAKOUT_MIN_VIEWS)} views.
        Comparisons need at least {MIN_PEERS} similar posts with a real count at that age; nothing is estimated.
      </p>
    </div>
  );
}
