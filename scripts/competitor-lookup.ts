/**
 * Read-only check of Instagram handles through Business Discovery, the same official call the daily competitor read uses.
 * Prints a Markdown table (name, followers, posts, bio start) so handles can be confirmed before they are tracked.
 * Nothing is stored. Usage: tsx scripts/competitor-lookup.ts handle1 handle2 ...  (or a file via --file path)
 */
import { readFileSync } from "node:fs";
import { InstagramClient } from "../src/connectors/instagram.ts";

const args = process.argv.slice(2);
const fileAt = args.indexOf("--file");
const raw: string[] = fileAt >= 0 ? readFileSync(String(args[fileAt + 1]), "utf8").split(/[\s,]+/) : args;
const handles = [...new Set(raw.map((h) => h.trim().replace(/^@/, "").toLowerCase()).filter((h) => /^[a-z0-9._]{1,30}$/.test(h)))];
const token = process.env.INSTAGRAM_ACCESS_TOKEN;
if (!token) { console.error("INSTAGRAM_ACCESS_TOKEN is not set"); process.exit(1); }
const ig = new InstagramClient({
  token, igUserId: process.env.INSTAGRAM_USER_ID || "17841404198468552",
  appId: process.env.META_APP_ID || undefined, appSecret: process.env.META_APP_SECRET || undefined,
});
const cell = (s: unknown) => String(s ?? "").replace(/[|\n\r]+/g, " ").slice(0, 110);

console.log("| Handle | Found | Name | Followers | Posts | Bio (start) | Website |\n|---|---|---|---|---|---|---|");
for (const h of handles) {
  try {
    const r = await ig.get<{ business_discovery?: { username?: string; name?: string; followers_count?: number; media_count?: number; biography?: string; website?: string } }>(
      ig.igUserId, { fields: `business_discovery.username(${h}){username,name,followers_count,media_count,biography,website}` });
    const b = r.business_discovery;
    console.log(b ? `| ${h} | yes | ${cell(b.name)} | ${b.followers_count ?? ""} | ${b.media_count ?? ""} | ${cell(b.biography)} | ${cell(b.website)} |` : `| ${h} | no data | | | | | |`);
  } catch (e) {
    console.log(`| ${h} | no | ${cell((e as Error).message).slice(0, 80)} | | | | |`);
  }
}
