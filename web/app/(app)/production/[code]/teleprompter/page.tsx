import { notFound } from "next/navigation";
import { contentByCode } from "../../../../../lib/data/production";
import { parseScript } from "../../../../../lib/production";
import { Teleprompter } from "../../../../../components/Teleprompter";

type Params = Promise<{ code: string }>;
type SP = Promise<Record<string, string | undefined>>;
export const metadata = { title: "Teleprompter" };

/** Reads the current script version (or ?v=N). The teleprompter never changes the stored script. */
export default async function TeleprompterPage({ params, searchParams }: { params: Params; searchParams: SP }) {
  const { code } = await params;
  const sp = await searchParams;
  const data = await contentByCode(code);
  if (!data) notFound();
  const s = (sp.v ? data.scripts.find((x) => x.version === Number(sp.v)) : null) ?? data.scripts.find((x) => x.id === data.mc.current_script_id);
  if (!s) notFound();
  return <Teleprompter code={code} title={data.mc.working_title} version={s.version} approved={s.decision === "approved"} lines={parseScript(s.body)} hooks={s.hooks} />;
}
