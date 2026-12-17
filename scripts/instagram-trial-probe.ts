/**
 * Read-only probe (correction directive §1): what does Meta's API say about our Reels' Trial status?
 * Lists the newest N media with is_shared_to_feed / media_product_type, tries reading trial_params, and checks
 * whether a video file URL comes back (for video intelligence). Prints counts and a sample; publishes nothing.
 * Env: INSTAGRAM_ACCESS_TOKEN, INSTAGRAM_USER_ID. Arg: how many media (default 200, max 1500).
 */
const token = process.env.INSTAGRAM_ACCESS_TOKEN!, user = process.env.INSTAGRAM_USER_ID!;
const n = Math.min(1500, Number(process.argv[2] ?? 200));
const base = token.startsWith("IG") ? "https://graph.instagram.com/v26.0" : "https://graph.facebook.com/v26.0";
async function get(path: string, params: Record<string, string>) {
  const u = new URL(`${base}/${path}`);
  for (const [k, v] of Object.entries(params)) u.searchParams.set(k, v);
  u.searchParams.set("access_token", token);
  const r = await fetch(u);
  const j = await r.json() as any;
  return { ok: r.ok, j };
}
const fields = "id,timestamp,media_type,media_product_type,is_shared_to_feed,permalink,media_url";
const items: any[] = [];
let after: string | undefined;
while (items.length < n) {
  const { ok, j } = await get(`${user}/media`, { fields, limit: "100", ...(after ? { after } : {}) });
  if (!ok) { console.log("list error:", JSON.stringify(j.error ?? j).slice(0, 300)); break; }
  items.push(...j.data);
  after = j.paging?.cursors?.after;
  if (!j.paging?.next) break;
}
const reels = items.filter((m) => m.media_product_type === "REELS");
const count = (f: (m: any) => boolean) => reels.filter(f).length;
console.log(`media read: ${items.length}  reels: ${reels.length}  (newest ${items[0]?.timestamp} .. oldest ${items.at(-1)?.timestamp})`);
console.log(`is_shared_to_feed true: ${count((m) => m.is_shared_to_feed === true)}  false: ${count((m) => m.is_shared_to_feed === false)}  missing: ${count((m) => m.is_shared_to_feed === undefined)}`);
console.log(`media_url present on reels: ${count((m) => !!m.media_url)} of ${reels.length}`);
const byMonth: Record<string, [number, number]> = {};
for (const m of reels) { const k = m.timestamp.slice(0, 7); byMonth[k] ??= [0, 0]; byMonth[k][m.is_shared_to_feed ? 0 : 1]++; }
console.log("by month (shared_to_feed / not):", Object.entries(byMonth).sort().map(([k, [a, b]]) => `${k} ${a}/${b}`).join("  "));
// Can trial status be read back? Try the publishing field name on a few reels, and on the list edge.
for (const m of reels.slice(0, 3)) {
  const r = await get(m.id, { fields: "id,trial_params" });
  console.log(`GET ${m.id}?fields=trial_params ->`, r.ok ? JSON.stringify(r.j) : `error ${JSON.stringify(r.j.error?.message ?? r.j).slice(0, 200)}`);
}
const unshared = reels.filter((m) => m.is_shared_to_feed === false).slice(0, 3);
for (const m of unshared) {
  const r = await get(m.id, { fields: "id,trial_params" });
  console.log(`(not shared to feed) GET ${m.id} trial_params ->`, r.ok ? JSON.stringify(r.j) : `error ${JSON.stringify(r.j.error?.message ?? r.j).slice(0, 200)}`);
}
console.log("sample:", JSON.stringify(reels.slice(0, 5).map((m) => ({ t: m.timestamp, shared: m.is_shared_to_feed, link: m.permalink }))));
