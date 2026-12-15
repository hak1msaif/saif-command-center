import { notFound, redirect } from "next/navigation";
import { contentByCode } from "../../../../../lib/data/production";
import { requireUser } from "../../../../../lib/session";
import { STATE_LABEL, idx, type ContentState } from "../../../../../lib/production";
import { Card, Notice, PageHeader, buttonCls } from "../../../../../components/ui";
import { Field, areaCls, inputCls } from "../../../../../components/production";
import { saveScript } from "../../actions";

type Params = Promise<{ code: string }>;
type SP = Promise<Record<string, string | undefined>>;
export const metadata = { title: "Script editor" };

const TEMPLATE = `## Hook
[Look straight into the lens, no smile]
The first line that stops the scroll.

## Story
Beat one.
[Pause]
Beat two.

## CTA
Follow for part two.`;

export default async function ScriptEditorPage({ params, searchParams }: { params: Params; searchParams: SP }) {
  await requireUser("admin");
  const { code } = await params;
  const sp = await searchParams;
  const data = await contentByCode(code);
  if (!data) notFound();
  const { mc, scripts } = data;
  const state = mc.state as ContentState | null;
  if (state && idx(state) > idx("script_revisions_requested")) redirect(`/production/${code}?error=${encodeURIComponent(`The script is locked at ${STATE_LABEL[state]}; request a revision first`)}#script`);
  const base = (sp.from ? scripts.find((s) => s.version === Number(sp.from)) : null) ?? scripts.find((s) => s.id === mc.current_script_id) ?? null;
  const next = (scripts[0]?.version ?? 0) + 1;

  return (
    <div className="space-y-4">
      <PageHeader crumbs={[{ href: "/production", label: "Production" }, { href: `/production/${code}`, label: code }]}
        title={`Script version ${next}`} subtitle={`${mc.working_title}. Saving creates a new version; earlier versions stay unchanged and comparable.`} />
      {sp.error && <Notice tone="warn">{sp.error}</Notice>}
      <Card>
        <form action={saveScript} className="grid gap-4 lg:grid-cols-3">
          <input type="hidden" name="code" value={code} />
          <div className="space-y-3 lg:col-span-2">
            <Field label="Spoken script" hint="Sections start with ## Hook, ## Story or ## CTA. A line in [square brackets] is a delivery instruction and is highlighted in the teleprompter, not read aloud.">
              <textarea name="body" required rows={22} defaultValue={base?.body ?? TEMPLATE} className={`${areaCls} font-mono text-[13px]`} />
            </Field>
            <Field label="Alternative hooks" hint="One per line, e.g. A: The first car I sold paid my rent">
              <textarea name="hooks" rows={4} defaultValue={(base?.hooks ?? []).map((h) => `${h.label}: ${h.text}`).join("\n")} className={areaCls} />
            </Field>
          </div>
          <div className="space-y-3">
            <Field label="Script title"><input name="title" maxLength={140} defaultValue={base?.title ?? mc.working_title} className={inputCls} /></Field>
            <Field label="Visual hook instructions"><textarea name="visual_hook" rows={2} defaultValue={base?.visualHook ?? ""} className={areaCls} /></Field>
            <Field label="Delivery notes (pauses, emphasis)"><textarea name="delivery_notes" rows={2} defaultValue={base?.deliveryNotes ?? ""} className={areaCls} /></Field>
            <Field label="Suggested B-roll"><textarea name="broll" rows={2} defaultValue={base?.broll ?? ""} className={areaCls} /></Field>
            <Field label="On-screen text"><textarea name="on_screen_text" rows={2} defaultValue={base?.onScreenText ?? ""} className={areaCls} /></Field>
            <Field label="CTA"><textarea name="cta" rows={2} defaultValue={base?.cta ?? mc.cta ?? ""} className={areaCls} /></Field>
            <Field label="Instagram caption"><textarea name="caption_instagram" rows={2} defaultValue={base?.captions.instagram ?? ""} className={areaCls} /></Field>
            <Field label="TikTok caption"><textarea name="caption_tiktok" rows={2} defaultValue={base?.captions.tiktok ?? ""} className={areaCls} /></Field>
            <Field label="YouTube title and description"><textarea name="caption_youtube" rows={2} defaultValue={base?.captions.youtube ?? ""} className={areaCls} /></Field>
            <Field label="Trial Reel variation instructions"><textarea name="trial_instructions" rows={2} defaultValue={base?.trialInstructions ?? ""} className={areaCls} /></Field>
            <Field label="Spoken length (seconds)" hint="Leave empty to estimate at 150 words a minute"><input type="number" min={1} name="estimated_seconds" defaultValue={base?.estimatedSeconds ?? ""} className={inputCls} /></Field>
            <Field label="What changed in this version"><input name="change_note" maxLength={500} className={inputCls} placeholder={base ? `Changes from v${base.version}` : "First draft"} /></Field>
            <button className={buttonCls("primary")}>Save version {next}</button>
          </div>
        </form>
      </Card>
    </div>
  );
}
