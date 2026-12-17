import Link from "next/link";
import { notFound } from "next/navigation";
import { requireUser } from "../../../../lib/session";
import { composeContext, post, postingAccounts, tiktokCreator } from "../../../../lib/data/publishing";
import { PLATFORM_LABEL } from "../../../../lib/format";
import { Badge, Card, CardHeader, Notice, PageHeader, buttonCls } from "../../../../components/ui";
import { Field, areaCls, inputCls } from "../../../../components/production";
import { PlatformIcon } from "../../../../components/platform";
import { TikTokPanel } from "../../../../components/TikTokPanel";
import { CAPTION_MAX } from "../../../../../src/publishing/queue";
import { createPostAction, updatePostAction } from "../actions";

export const metadata = { title: "New post" };
type SP = Promise<Record<string, string | undefined>>;

const EDITABLE = ["awaiting_approval", "approved", "queued", "failed"];

/** An instant as "YYYY-MM-DDTHH:mm" in New York time, for a datetime-local field. */
function nyInput(d: Date): string {
  const p = Object.fromEntries(new Intl.DateTimeFormat("en-US", { timeZone: "America/New_York", hourCycle: "h23", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit" })
    .formatToParts(d).map((x) => [x.type, x.value]));
  return `${p.year}-${p.month}-${p.day}T${p.hour}:${p.minute}`;
}

export default async function ComposePage({ searchParams }: { searchParams: SP }) {
  const [, sp] = await Promise.all([requireUser("admin"), searchParams]);
  const editing = sp.id ? await post(sp.id) : null;
  if (sp.id && !editing) notFound();
  const code = editing?.code ?? sp.code ?? "";
  const ctx = code ? await composeContext(code) : null;
  if (!ctx) notFound();

  const accounts = await postingAccounts();
  const accountId = editing?.accountId ?? sp.account ?? "";
  const account = accounts.find((a) => a.id === accountId) ?? null;
  const back = `/production/${ctx.code}`;
  const crumbs = [{ href: "/publishing", label: "Publishing Queue" }, { href: back, label: ctx.code }];
  const title = editing ? "Edit post" : "New post";
  const subtitle = `${ctx.code}${ctx.title ? ` · ${ctx.title}` : ""}`;

  if (editing && !EDITABLE.includes(editing.status)) {
    return (<div className="space-y-4"><PageHeader title={title} subtitle={subtitle} crumbs={crumbs} />
      <Notice tone="warn">This post can&apos;t be edited any more (it is {editing.status.replace(/_/g, " ")}).</Notice></div>);
  }
  if (!editing && !ctx.finalEdit) {
    return (<div className="space-y-4"><PageHeader title={title} subtitle={subtitle} crumbs={crumbs} />
      <Notice tone="warn">Approve the finished edit of this video first. A post always sends the exact file you approved.</Notice>
      <Link href={`${back}#final-edit`} className={buttonCls("primary")}>Go to the finished edit</Link></div>);
  }

  // Step 1: pick the account.
  if (!account) {
    return (
      <div className="space-y-4">
        <PageHeader title={title} subtitle={subtitle} crumbs={crumbs} />
        {sp.error && <Notice tone="warn">{sp.error}</Notice>}
        <Card>
          <CardHeader title="Where should it go?" subtitle={`Finished edit v${ctx.finalEdit!.version} (${ctx.finalEdit!.sha256.slice(0, 8)})`} />
          {accounts.length === 0 ? <p className="text-sm text-muted">No accounts of yours are connected. Connect them in Integrations.</p> : (
            <ul className="divide-y divide-line">
              {accounts.map((a) => (
                <li key={a.id} className="flex flex-wrap items-center gap-3 py-2.5">
                  <PlatformIcon platform={a.platform} />
                  <span className="text-sm font-medium">{PLATFORM_LABEL[a.platform]} @{a.handle.replace(/^@/, "")}</span>
                  {a.canPost ? <Badge tone="good">Can post</Badge> : <Badge tone="warn">{a.why}</Badge>}
                  <span className="flex-1" />
                  {a.canPost
                    ? <Link href={`/publishing/new?code=${encodeURIComponent(ctx.code)}&account=${a.id}`} className={buttonCls("secondary")}>Write the post</Link>
                    : <Link href="/integrations" className={buttonCls("ghost")}>Integrations</Link>}
                </li>
              ))}
            </ul>
          )}
        </Card>
      </div>
    );
  }

  const platform = account.platform;
  const o: Record<string, unknown> = editing?.options ?? {};
  const tt = platform === "tiktok" ? await tiktokCreator(account.id) : null;
  const ttInfo = tt && "info" in tt ? tt.info : null;
  const now = new Date();
  const later = editing && new Date(editing.scheduledFor).getTime() > now.getTime() + 60_000;
  const defaultAt = nyInput(later ? new Date(editing!.scheduledFor) : new Date(now.getTime() + 60 * 60_000));
  const assetLine = editing ? `finished edit v${editing.assetVersion}` : `finished edit v${ctx.finalEdit!.version} (${ctx.finalEdit!.sha256.slice(0, 8)})`;

  return (
    <div className="space-y-4">
      <PageHeader title={title} subtitle={subtitle} crumbs={crumbs} />
      {sp.error && <Notice tone="warn">{sp.error}</Notice>}
      {!account.canPost && <Notice tone="warn">{PLATFORM_LABEL[platform]} @{account.handle.replace(/^@/, "")} can&apos;t post right now: {account.why}. You can still write the post; it waits until that is fixed.</Notice>}
      {platform === "youtube" && <Notice tone="info">YouTube uploads wait for Google&apos;s API audit. Until then this post is held in the queue, so it isn&apos;t locked private for good.</Notice>}
      {!editing && ctx.finalEdit && !ctx.finalEdit.inStorage && <Notice tone="warn">This finished edit isn&apos;t in storage yet, so it can&apos;t be sent. Upload it on the video&apos;s page.</Notice>}

      <form action={editing ? updatePostAction : createPostAction}>
        {editing ? <input type="hidden" name="id" value={editing.id} /> : <><input type="hidden" name="code" value={ctx.code} /><input type="hidden" name="account" value={account.id} /></>}
        <div className="grid gap-4 lg:grid-cols-[1fr_22rem]">
          <Card>
            <CardHeader title={<span className="flex items-center gap-2"><PlatformIcon platform={platform} /> {PLATFORM_LABEL[platform]} @{account.handle.replace(/^@/, "")}</span>} subtitle={`Sends ${assetLine}`} />
            <div className="space-y-4">
              {platform === "youtube" && (
                <Field label="Title" hint="Up to 100 characters. YouTube doesn't allow < or >.">
                  <input name="yt_title" required maxLength={100} defaultValue={String(o.title ?? ctx.title ?? "")} className={inputCls} />
                </Field>
              )}
              <Field label={platform === "youtube" ? "Description" : "Caption"} hint={`Up to ${CAPTION_MAX[platform].toLocaleString()} characters.`}>
                <textarea name="caption" rows={platform === "youtube" ? 8 : 6} maxLength={CAPTION_MAX[platform]} defaultValue={editing?.caption ?? ""} className={areaCls} />
              </Field>

              {platform === "instagram" && (
                <div className="grid gap-3 md:grid-cols-2">
                  <Field label="Post as" hint="A Trial Reel is shown to non-followers first and stays off your grid unless it graduates.">
                    <select name="ig_trial" defaultValue={String(o.trial ?? "")} className={inputCls}>
                      <option value="">Reel</option>
                      <option value="MANUAL">Trial Reel, you decide whether it graduates</option>
                      <option value="SS_PERFORMANCE">Trial Reel, graduates automatically if it performs</option>
                    </select>
                  </Field>
                  <label className="flex items-center gap-2 self-end pb-2 text-sm">
                    <input type="checkbox" name="ig_share" defaultChecked={o.shareToFeed !== false} className="size-4 accent-accent" /> Also show it in the feed
                  </label>
                </div>
              )}

              {platform === "tiktok" && ("info" in (tt ?? {})
                ? <TikTokPanel {...(tt as { info: import("../../../../../src/publishing/platforms").CreatorInfo }).info} initial={o} />
                : <Notice tone="warn">TikTok didn&apos;t answer the posting check: {(tt as { error: string }).error}. TikTok requires this check before a post can be written.</Notice>)}

              {platform === "youtube" && (
                <div className="grid gap-3 md:grid-cols-2">
                  <Field label="Visibility">
                    <select name="yt_privacy" defaultValue={String(o.privacy ?? "private")} className={inputCls}>
                      <option value="private">Private</option><option value="unlisted">Unlisted</option><option value="public">Public</option>
                    </select>
                  </Field>
                  <fieldset>
                    <legend className="mb-1 text-xs font-medium text-muted">Made for kids?</legend>
                    <div className="flex gap-4 pt-1.5 text-sm">
                      <label className="flex items-center gap-2"><input type="radio" name="yt_kids" value="no" required defaultChecked={editing ? !o.madeForKids : false} className="accent-accent" /> No</label>
                      <label className="flex items-center gap-2"><input type="radio" name="yt_kids" value="yes" defaultChecked={!!o.madeForKids} className="accent-accent" /> Yes</label>
                    </div>
                  </fieldset>
                  <label className="flex items-center gap-2 text-sm md:col-span-2">
                    <input type="checkbox" name="yt_synthetic" defaultChecked={!!o.syntheticMedia} className="size-4 accent-accent" /> Contains realistic altered or synthetic content
                  </label>
                </div>
              )}
            </div>
          </Card>

          <Card>
            <CardHeader title="When" />
            <fieldset className="space-y-2 text-sm">
              <label className="flex items-center gap-2"><input type="radio" name="when" value="now" defaultChecked={!later} className="accent-accent" /> As soon as you approve it</label>
              <label className="flex items-center gap-2"><input type="radio" name="when" value="later" defaultChecked={!!later} className="accent-accent" /> At a set time (New York time)</label>
              <input type="datetime-local" name="at" defaultValue={defaultAt} aria-label="Time, New York" className={inputCls} />
            </fieldset>
            <div className="mt-4 space-y-2 border-t border-line pt-3 text-xs text-muted">
              <p>Saving puts the post in the queue as <span className="text-ink">waiting for approval</span>. Nothing goes out until the owner approves this exact file, text, time and settings.</p>
              {editing && ["approved", "queued"].includes(editing.status) && <p className="text-warn">This post is approved. Saving a change withdraws that approval.</p>}
            </div>
            <div className="mt-3 flex flex-wrap gap-2">
              <button className={buttonCls("primary")} disabled={platform === "tiktok" && !ttInfo}>{editing ? "Save changes" : "Add to the queue"}</button>
              <Link href={editing ? `/publishing#post-${editing.id}` : back} className={buttonCls("ghost")}>Cancel</Link>
            </div>
          </Card>
        </div>
      </form>
    </div>
  );
}
