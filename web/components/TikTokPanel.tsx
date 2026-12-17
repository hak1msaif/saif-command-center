"use client";
import { useState } from "react";

const inputCls = "h-9 w-full rounded-lg border border-line bg-sidebar px-2.5 text-sm text-ink outline-none focus:border-accent disabled:opacity-60";

const LABEL: Record<string, string> = {
  PUBLIC_TO_EVERYONE: "Everyone", MUTUAL_FOLLOW_FRIENDS: "Friends", FOLLOWER_OF_CREATOR: "Followers", SELF_ONLY: "Only me",
};

export interface TikTokPanelProps {
  nickname: string;
  username: string;
  privacyOptions: string[];
  commentDisabled: boolean;
  duetDisabled: boolean;
  stitchDisabled: boolean;
  maxDurationSec: number | null;
  initial: Record<string, unknown>;
}

/**
 * TikTok's posting panel, laid out the way TikTok's content sharing guidelines ask: the creator's name, who can watch
 * (no default, only the creator's own choices), interactions off unless ticked and greyed out when the creator turned
 * them off, the commercial content disclosure, and the declaration that changes with it.
 */
export function TikTokPanel(p: TikTokPanelProps) {
  const i = p.initial;
  const [privacy, setPrivacy] = useState<string>(typeof i.privacy === "string" && p.privacyOptions.includes(i.privacy) ? i.privacy : "");
  const [commercial, setCommercial] = useState(!!i.commercial);
  const [yourBrand, setYourBrand] = useState(!!i.yourBrand);
  const [branded, setBranded] = useState(!!i.brandedContent);
  const box = "size-4 accent-accent disabled:opacity-40";

  const label = branded ? "Paid partnership" : yourBrand ? "Promotional content" : null;
  const policy = branded
    ? <>By posting, you agree to TikTok&apos;s <a className="underline" href="https://www.tiktok.com/legal/page/global/bc-policy/en" target="_blank" rel="noreferrer">Branded Content Policy</a> and <a className="underline" href="https://www.tiktok.com/legal/page/global/music-usage-confirmation/en" target="_blank" rel="noreferrer">Music Usage Confirmation</a>.</>
    : <>By posting, you agree to TikTok&apos;s <a className="underline" href="https://www.tiktok.com/legal/page/global/music-usage-confirmation/en" target="_blank" rel="noreferrer">Music Usage Confirmation</a>.</>;

  return (
    <div className="space-y-3">
      <p className="text-sm">Posting to TikTok as <span className="font-medium">{p.nickname || p.username}</span>{p.username ? <span className="text-muted"> (@{p.username})</span> : null}</p>
      {p.maxDurationSec ? <p className="text-xs text-muted">TikTok lets this account post videos up to {[Math.floor(p.maxDurationSec / 60) ? `${Math.floor(p.maxDurationSec / 60)} min` : null, p.maxDurationSec % 60 ? `${p.maxDurationSec % 60} s` : null].filter(Boolean).join(" ")}. Longer files are refused by TikTok.</p> : null}

      <label className="block text-xs text-muted">
        Who can watch this video
        <select name="tt_privacy" required value={privacy} onChange={(e) => setPrivacy(e.target.value)} className={`${inputCls} mt-1`}>
          <option value="" disabled>Choose…</option>
          {p.privacyOptions.map((o) => (
            <option key={o} value={o} disabled={branded && o === "SELF_ONLY"} title={branded && o === "SELF_ONLY" ? "Branded content can't be private" : undefined}>
              {LABEL[o] ?? o}{branded && o === "SELF_ONLY" ? " (not allowed for branded content)" : ""}
            </option>
          ))}
        </select>
      </label>

      <fieldset className="space-y-1.5">
        <legend className="text-xs text-muted">Allow viewers to</legend>
        <div className="flex flex-wrap gap-4 text-sm">
          {([["tt_comment", "Comment", p.commentDisabled, i.allowComment], ["tt_duet", "Duet", p.duetDisabled, i.allowDuet], ["tt_stitch", "Stitch", p.stitchDisabled, i.allowStitch]] as const).map(([name, text, off, init]) => (
            <label key={name} className={`flex items-center gap-2 ${off ? "text-faint" : ""}`} title={off ? "Turned off in this account's TikTok settings" : undefined}>
              <input type="checkbox" name={name} defaultChecked={!off && !!init} disabled={off} className={box} /> {text}
            </label>
          ))}
        </div>
      </fieldset>

      <fieldset className="space-y-2 rounded-lg border border-line p-3">
        <label className="flex items-center justify-between gap-3 text-sm">
          <span>Disclose commercial content<span className="block text-xs text-muted">Turn on if this video promotes yourself, a brand, product or service.</span></span>
          <input type="checkbox" name="tt_commercial" checked={commercial} onChange={(e) => { setCommercial(e.target.checked); if (!e.target.checked) { setYourBrand(false); setBranded(false); } }} className={box} />
        </label>
        {commercial && (
          <div className="space-y-2 border-t border-line pt-2 text-sm">
            <label className="flex items-start gap-2">
              <input type="checkbox" name="tt_your_brand" checked={yourBrand} onChange={(e) => setYourBrand(e.target.checked)} className={`${box} mt-0.5`} />
              <span>Your brand<span className="block text-xs text-muted">You are promoting yourself or your own business. The video is labelled &quot;Promotional content&quot;.</span></span>
            </label>
            <label className="flex items-start gap-2">
              <input type="checkbox" name="tt_branded" checked={branded} onChange={(e) => { setBranded(e.target.checked); if (e.target.checked && privacy === "SELF_ONLY") setPrivacy(""); }} className={`${box} mt-0.5`} />
              <span>Branded content<span className="block text-xs text-muted">You are promoting another brand or a third party. The video is labelled &quot;Paid partnership&quot;.</span></span>
            </label>
            {!yourBrand && !branded
              ? <p className="text-xs text-warn">Choose Your brand, Branded content, or both before this post can be approved.</p>
              : <p className="text-xs text-muted">Your video will be labelled &quot;{label}&quot;. This can&apos;t be changed once the video is posted.</p>}
          </div>
        )}
      </fieldset>

      <label className="flex items-center gap-2 text-sm">
        <input type="checkbox" name="tt_aigc" defaultChecked={!!i.aigc} className={box} /> Label as AI-generated content
      </label>

      <label className="flex items-start gap-2 text-sm">
        <input type="checkbox" name="tt_music" required defaultChecked={!!i.musicConsent} className={`${box} mt-0.5`} />
        <span className="text-xs leading-relaxed text-muted">{policy}</span>
      </label>
      <p className="text-2xs text-faint">After it is posted, TikTok can take a few minutes to process the video before it shows on the profile. Until TikTok&apos;s audit of this app passes, TikTok shows it only to you whatever you choose here.</p>
    </div>
  );
}
