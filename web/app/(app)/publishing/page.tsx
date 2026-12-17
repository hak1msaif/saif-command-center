import Link from "next/link";
import { CheckCircle2, CirclePause, CirclePlay, ExternalLink, Pencil, Send } from "lucide-react";
import { requireUser } from "../../../lib/session";
import { postCounts, posts, publishingSettings, type PostRow } from "../../../lib/data/publishing";
import { PLATFORM_LABEL, ago, fmtDate } from "../../../lib/format";
import { Badge, Card, CardHeader, EmptyState, Notice, PageHeader, Stat, buttonCls, type Tone } from "../../../components/ui";
import { PlatformIcon } from "../../../components/platform";
import { approvePostAction, cancelPostAction, pauseAction, resolvePostAction, revokePostAction, youtubeUploadsAction } from "./actions";

export const metadata = { title: "Publishing Queue" };
type SP = Promise<Record<string, string | undefined>>;

const STATUS: Record<string, { label: string; tone: Tone }> = {
  draft: { label: "Draft", tone: "neutral" },
  awaiting_approval: { label: "Waiting for your approval", tone: "warn" },
  approved: { label: "Approved, scheduled", tone: "info" },
  queued: { label: "Approved, scheduled", tone: "info" },
  uploading: { label: "Sending to the platform", tone: "accent" },
  processing: { label: "Platform is processing", tone: "accent" },
  verifying: { label: "Checking", tone: "accent" },
  published: { label: "Posted", tone: "good" },
  failed: { label: "Failed", tone: "bad" },
  manual_required: { label: "Check the platform", tone: "bad" },
  cancelled: { label: "Cancelled", tone: "neutral" },
  paused: { label: "Paused", tone: "neutral" },
};

const PRIVACY: Record<string, string> = {
  PUBLIC_TO_EVERYONE: "Everyone", MUTUAL_FOLLOW_FRIENDS: "Friends", FOLLOWER_OF_CREATOR: "Followers", SELF_ONLY: "Only me",
  public: "Public", unlisted: "Unlisted", private: "Private",
};

function settingsLine(p: PostRow): string {
  const o = p.options ?? {};
  if (p.platform === "instagram") return [o.trial ? `Trial Reel (graduation: ${o.trial === "MANUAL" ? "you decide" : "automatic if it performs"})` : "Reel", o.shareToFeed === false ? "not shared to the feed" : "shared to the feed"].join(" · ");
  if (p.platform === "tiktok") {
    const allowed = [o.allowComment && "comments", o.allowDuet && "duets", o.allowStitch && "stitches"].filter(Boolean);
    return [`Who can watch: ${PRIVACY[String(o.privacy)] ?? "not chosen"}`, allowed.length ? `allows ${allowed.join(", ")}` : "comments, duets and stitches off",
      o.commercial ? `commercial: ${[o.yourBrand && "your brand", o.brandedContent && "branded content"].filter(Boolean).join(" + ")}` : null, o.aigc ? "AI-generated label" : null].filter(Boolean).join(" · ");
  }
  return [`"${String(o.title ?? "")}"`, PRIVACY[String(o.privacy)] ?? "Private", o.madeForKids ? "made for kids" : "not made for kids"].join(" · ");
}

function PostCard({ p, owner, admin }: { p: PostRow; owner: boolean; admin: boolean }) {
  const st = STATUS[p.status] ?? { label: p.status, tone: "neutral" as Tone };
  const input = "h-8 rounded-lg border border-line bg-sidebar px-2 text-xs outline-none focus:border-accent";
  const editable = ["awaiting_approval", "approved", "queued", "failed"].includes(p.status);
  return (
    <Card as="article">
      <div id={`post-${p.id}`} className="flex scroll-mt-20 flex-col gap-3 md:flex-row md:items-start">
        <div className="min-w-0 flex-1 space-y-1.5">
          <div className="flex flex-wrap items-center gap-2 text-sm">
            <PlatformIcon platform={p.platform} />
            <span className="font-medium">{PLATFORM_LABEL[p.platform]} @{p.handle.replace(/^@/, "")}</span>
            <Badge tone={st.tone} dot>{st.label}</Badge>
            <Link href={`/production/${p.code}`} className="text-xs text-muted hover:text-ink">{p.code}{p.title ? ` · ${p.title}` : ""}</Link>
          </div>
          <p className="text-xs text-muted">
            {p.status === "published" ? `Posted ${fmtDate(p.publishedAt, true)}` : `${new Date(p.scheduledFor) <= new Date() ? "Goes out as soon as approved and ready" : `Scheduled for ${fmtDate(p.scheduledFor, true)} ET`}`}
            {" · "}finished edit v{p.assetVersion}{p.assetSha ? <span title={p.assetSha}> ({p.assetSha.slice(0, 8)})</span> : null}
            {p.approvedAt ? ` · approved ${ago(p.approvedAt)}${p.approvedBy ? ` by ${p.approvedBy}` : ""}` : ""}
          </p>
          <p className="line-clamp-3 whitespace-pre-wrap text-sm">{p.caption || <span className="text-faint">No caption</span>}</p>
          <p className="text-xs text-muted">{settingsLine(p)}</p>
          {p.holdReason && <p className="text-xs text-warn">{p.holdReason}</p>}
          {p.lastError && p.status !== "published" && <p className="text-xs text-bad">Last error: {p.lastError}</p>}
          {p.problems.length > 0 && <p className="text-xs text-warn">Before approving: {p.problems.join(". ")}.</p>}
        </div>
        <div className="flex shrink-0 flex-wrap items-start gap-2 md:max-w-[22rem] md:justify-end">
          <a href={`/api/media/footage/${p.assetId}`} className={buttonCls("ghost")} title="Download the exact file this post sends">Watch file</a>
          {p.permalink && <a href={p.permalink} target="_blank" rel="noreferrer" className={buttonCls("secondary")}><ExternalLink className="size-3.5" /> View post</a>}
          {admin && editable && <Link href={`/publishing/new?id=${p.id}`} className={buttonCls("secondary")}><Pencil className="size-3.5" /> Edit</Link>}
          {owner && p.status === "awaiting_approval" && (
            <form action={approvePostAction}>
              <input type="hidden" name="id" value={p.id} /><input type="hidden" name="hash" value={p.hash} />
              <button className={buttonCls("primary")} disabled={p.problems.length > 0} title="Approve exactly this file, caption, time and settings"><CheckCircle2 className="size-3.5" /> Approve post</button>
            </form>
          )}
          {owner && ["approved", "queued"].includes(p.status) && (
            <form action={revokePostAction}><input type="hidden" name="id" value={p.id} /><button className={buttonCls("secondary")}>Withdraw approval</button></form>
          )}
          {admin && ["awaiting_approval", "approved", "queued", "failed"].includes(p.status) && (
            <form action={cancelPostAction}><input type="hidden" name="id" value={p.id} /><button className={buttonCls("ghost")}>Cancel</button></form>
          )}
        </div>
      </div>
      {owner && p.status === "manual_required" && (
        <div className="mt-3 grid gap-2 rounded-lg border border-line p-3 md:grid-cols-2">
          <form action={resolvePostAction} className="flex flex-wrap items-center gap-2">
            <input type="hidden" name="id" value={p.id} /><input type="hidden" name="posted" value="yes" />
            <input name="permalink" required placeholder="https:// link to the post" aria-label="Post link" className={`${input} min-w-0 flex-1`} />
            <button className={buttonCls("secondary")}>It went out</button>
          </form>
          <form action={resolvePostAction} className="flex items-center gap-2">
            <input type="hidden" name="id" value={p.id} /><input type="hidden" name="posted" value="no" />
            <button className={buttonCls("secondary")}>It isn&apos;t there: try again</button>
          </form>
        </div>
      )}
    </Card>
  );
}

export default async function PublishingPage({ searchParams }: { searchParams: SP }) {
  const [user, sp, list, settings, counts] = await Promise.all([requireUser("viewer"), searchParams, posts(), publishingSettings(), postCounts()]);
  const owner = user.role === "owner";
  const admin = owner || user.role === "admin";
  const open = list.filter((p) => !["published", "cancelled"].includes(p.status));
  const done = list.filter((p) => p.status === "published").slice(0, 30);

  return (
    <div className="space-y-4">
      <PageHeader title="Publishing Queue"
        subtitle="Every post goes out only after you approve its exact file, caption, time and settings"
        actions={owner ? (
          <form action={pauseAction}>
            <input type="hidden" name="paused" value={settings.paused ? "0" : "1"} />
            <button className={buttonCls(settings.paused ? "primary" : "secondary")}>
              {settings.paused ? <><CirclePlay className="size-3.5" /> Resume publishing</> : <><CirclePause className="size-3.5" /> Pause all publishing</>}
            </button>
          </form>
        ) : undefined} />
      {sp.error && <Notice tone="warn">{sp.error}</Notice>}
      {settings.paused && <Notice tone="warn">Publishing is paused. Nothing is sent to any platform until you resume it. Posts the platforms were already processing are left as they are.</Notice>}
      {sp.created && <Notice tone="good">Post added. It waits for your approval before anything goes out.</Notice>}
      {sp.edited && <Notice tone="good">Post updated. If it was approved, that approval was withdrawn: approve this version.</Notice>}
      {sp.approved && <Notice tone="good">Approved. It goes out at its time; this page shows each step.</Notice>}
      {sp.withdrawn && <Notice tone="good">Approval withdrawn. The post won&apos;t go out unless you approve it again.</Notice>}
      {sp.paused && <Notice tone="good">Publishing paused.</Notice>}
      {sp.resumed && <Notice tone="good">Publishing resumed.</Notice>}

      <div className="grid grid-cols-2 gap-3 md:grid-cols-5">
        <Card><Stat label="Waiting for approval" value={counts.waiting} /></Card>
        <Card><Stat label="Approved, scheduled" value={counts.scheduled} /></Card>
        <Card><Stat label="Going out now" value={counts.posting} /></Card>
        <Card><Stat label="Need attention" value={counts.attention} /></Card>
        <Card><Stat label="Posted, last 7 days" value={counts.week} /></Card>
      </div>

      <Card>
        <CardHeader title="How posting works"
          info="The approval covers a fingerprint of the file plus the caption, account, time and every setting. Change any of them and the approval is withdrawn. A publish call is never repeated blindly: if its answer is lost, the post waits here for you to check the platform." />
        <ul className="list-disc space-y-1 pl-5 text-xs leading-relaxed text-muted">
          <li>Start from a video whose finished edit you approved: open it in Production and press <span className="text-ink">Publish</span>.</li>
          <li>Instagram posts as Reels (Trial Reels optional). TikTok posts are visible only to you until TikTok&apos;s audit of this app passes.</li>
          <li>YouTube uploads {settings.youtube ? <span className="text-good">are on</span> : <span className="text-warn">wait for Google&apos;s API audit</span>}: before it passes, YouTube locks uploads private for good, so they are held here.</li>
        </ul>
        {owner && (
          <form action={youtubeUploadsAction} className="mt-3 flex flex-wrap items-center gap-2 text-xs text-muted">
            <input type="hidden" name="enabled" value={settings.youtube ? "0" : "1"} />
            <span>{settings.youtube ? "Turn YouTube uploads off again if Google withdraws the audit." : "Turn this on only after Google confirms the audit passed."}</span>
            <button className={buttonCls("ghost")}>{settings.youtube ? "Hold YouTube uploads" : "YouTube audit passed: allow uploads"}</button>
          </form>
        )}
      </Card>

      <section className="space-y-3">
        <h2 className="text-sm font-semibold">In the queue</h2>
        {open.length === 0
          ? <EmptyState compact icon={<Send className="size-5" />} title="Nothing in the queue">Approve a finished edit in Production, then press Publish on that video.</EmptyState>
          : open.map((p) => <PostCard key={p.id} p={p} owner={owner} admin={admin} />)}
      </section>

      {done.length > 0 && (
        <section className="space-y-3">
          <h2 className="text-sm font-semibold">Posted</h2>
          {done.map((p) => <PostCard key={p.id} p={p} owner={owner} admin={admin} />)}
        </section>
      )}
    </div>
  );
}
