import { db } from "../../../lib/db";
import { requireUser } from "../../../lib/session";
import { aiCost } from "../../../lib/data/aiCost";
import { Badge, Card, CardHeader, Notice, PageHeader, buttonCls } from "../../../components/ui";
import { getCostSettings } from "../../../../src/notify/center";
import { saveCostsAction } from "./actions";

export const metadata = { title: "Costs" };

const NAME: Record<string, string> = { openai: "ChatGPT (OpenAI)", anthropic: "Claude (Anthropic)", xai: "Grok (xAI)" };
const usd = (n: number) => `$${n.toFixed(2)}`;

export default async function CostsPage({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const user = await requireUser("admin");
  const sp = await searchParams;
  const isOwner = user.role === "owner";
  const [cost, settings, week] = await Promise.all([
    aiCost(), getCostSettings(db()),
    db().query(`SELECT a.provider::text AS provider, coalesce(sum(r.cost_usd), 0)::float AS usd
                  FROM agent_runs r JOIN ai_agents a ON a.id = r.agent_id WHERE r.created_at > now() - interval '7 days' GROUP BY 1`).then((r) => r.rows as Array<{ provider: string; usd: number }>),
  ]);
  const now = new Date();
  const daysInMonth = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 0)).getUTCDate();
  const daysLeft = daysInMonth - now.getUTCDate();
  const rows = cost.byProvider.map((p) => {
    const perDay = (week.find((w) => w.provider === p.provider)?.usd ?? 0) / 7;
    const projected = p.month + perDay * daysLeft;
    return { ...p, perDay, projected, pct: p.month / cost.capPerProvider };
  });
  const aiProjected = rows.reduce((s, r) => s + r.projected, 0);
  const fixedTotal = settings.fixed.reduce((s, f) => s + f.usdPerMonth, 0);
  const today = now.toISOString().slice(0, 10);
  const creditRows = [...settings.credits, { label: "", provider: "", amountUsd: null, expiresOn: "", verified: false }];
  const fixedRows = [...settings.fixed, { label: "", usdPerMonth: NaN }];
  const input = "w-full rounded-md border border-line bg-transparent px-2 py-1 text-xs";

  return (
    <div className="space-y-4">
      <PageHeader title="Costs" subtitle="AI spend from our own records of every model call, projected from the last 7 days. Fixed costs and credits are what you enter here." />
      {sp.saved && <Notice tone="good">Saved.</Notice>}

      <div className="grid gap-3 sm:grid-cols-3">
        <Card><p className="text-2xs uppercase tracking-wide text-faint">AI this month</p><p className="mt-1 text-2xl font-semibold">{usd(cost.month)}</p><p className="text-xs text-muted">{usd(cost.today)} today (UTC)</p></Card>
        <Card><p className="text-2xs uppercase tracking-wide text-faint">AI projected for the month</p><p className="mt-1 text-2xl font-semibold">{usd(aiProjected)}</p><p className="text-xs text-muted">At the last 7 days' pace, {daysLeft} days left</p></Card>
        <Card><p className="text-2xs uppercase tracking-wide text-faint">Fixed per month</p><p className="mt-1 text-2xl font-semibold">{fixedTotal ? usd(fixedTotal) : "Not entered"}</p><p className="text-xs text-muted">Hosting, storage, plans you list below</p></Card>
      </div>

      <Card>
        <CardHeader title="AI providers" subtitle={`Each has a ${usd(cost.capPerProvider)} monthly cap; the worker stops new tasks for a provider at its cap.`} />
        <table className="w-full text-sm">
          <thead className="text-left text-2xs uppercase tracking-wide text-faint"><tr><th className="py-1">Provider</th><th>Calls</th><th>Today</th><th>This month</th><th>Cap used</th><th>Per day (7 days)</th><th>Projected</th></tr></thead>
          <tbody className="divide-y divide-line">
            {rows.map((r) => (
              <tr key={r.provider}>
                <td className="py-1.5">{NAME[r.provider] ?? r.provider}</td><td className="num">{r.calls}</td><td className="num">{usd(r.today)}</td><td className="num">{usd(r.month)}</td>
                <td><Badge tone={r.pct >= 1 ? "bad" : r.pct >= 0.8 ? "warn" : "good"}>{Math.round(r.pct * 100)}%</Badge></td>
                <td className="num">{usd(r.perDay)}</td><td className="num">{usd(r.projected)}{r.projected > cost.capPerProvider ? <span className="ml-1 text-2xs text-warn">over cap</span> : null}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </Card>

      <form action={saveCostsAction} className="space-y-4">
        <Card>
          <CardHeader title="Credits and expiry" subtitle="Prepaid provider credits. Alerts warn 10 days and 2 days before they expire." />
          {!settings.saved && <Notice tone="warn">Not saved yet. The OpenAI credit below was reported on Dec 16 ($33.98, expiring Dec 26, 2026) but hasn't been checked on OpenAI's billing page. Tick "Checked" once you've confirmed it.</Notice>}
          <fieldset disabled={!isOwner} className="mt-2 space-y-2">
            <div className="grid grid-cols-[2fr_1fr_1fr_1.2fr_auto] gap-2 text-2xs uppercase tracking-wide text-faint"><span>Credit</span><span>Provider</span><span>Amount (USD)</span><span>Expires</span><span>Checked</span></div>
            {creditRows.map((c, i) => {
              const days = c.expiresOn ? Math.round((Date.parse(c.expiresOn) - Date.parse(today)) / 86_400_000) : null;
              return (
                <div key={i} className="grid grid-cols-[2fr_1fr_1fr_1.2fr_auto] items-center gap-2">
                  <input name={`c${i}_label`} defaultValue={c.label} placeholder={i === settings.credits.length ? "Add a credit" : ""} className={input} />
                  <select name={`c${i}_provider`} defaultValue={c.provider} className={input}><option value="">Other</option><option value="openai">OpenAI</option><option value="anthropic">Anthropic</option><option value="xai">xAI</option></select>
                  <input name={`c${i}_amount`} defaultValue={c.amountUsd ?? ""} inputMode="decimal" className={input} />
                  <span className="flex items-center gap-1"><input type="date" name={`c${i}_expires`} defaultValue={c.expiresOn} className={input} />
                    {days !== null && <Badge tone={days < 0 ? "neutral" : days <= 2 ? "bad" : days <= 10 ? "warn" : "good"}>{days < 0 ? "expired" : `${days} d`}</Badge>}</span>
                  <input type="checkbox" name={`c${i}_verified`} value="1" defaultChecked={c.verified} aria-label="Checked on the billing page" />
                </div>
              );
            })}
          </fieldset>
        </Card>
        <Card>
          <CardHeader title="Fixed monthly costs" subtitle="For example the server, media storage, the domain, plans. Only what you enter is shown." />
          <fieldset disabled={!isOwner} className="space-y-2">
            {fixedRows.map((f, i) => (
              <div key={i} className="grid grid-cols-[2fr_1fr] gap-2">
                <input name={`f${i}_label`} defaultValue={f.label} placeholder={i === settings.fixed.length ? "Add a cost" : ""} className={input} />
                <input name={`f${i}_usd`} defaultValue={Number.isFinite(f.usdPerMonth) ? f.usdPerMonth : ""} inputMode="decimal" placeholder="USD per month" className={input} />
              </div>
            ))}
          </fieldset>
        </Card>
        {isOwner && <button className={buttonCls("primary")}>Save costs</button>}
      </form>
    </div>
  );
}
