/** Trial Reel evaluation rules shared by the Trial Lab page and the MCP analytics tools. Pure: no database access. */

export const AGE_BUCKETS = [
  { key: "0-2d", label: "Under 2 days", max: 48 }, { key: "2-7d", label: "2–7 days", max: 168 },
  { key: "7-30d", label: "7–30 days", max: 720 }, { key: "30d+", label: "30+ days", max: Infinity },
];

export interface VariantObs { code: string; views: number | null; obsAgeH: number | null }

/** Evidence rule for a winner: all variants observed at similar ages (within 25%, at least 24 h old) and the leader
 *  has ≥20% more views than the runner-up. Otherwise no winner is declared. */
export function recommend(e: { variations: VariantObs[] }): { verdict: string; tone: "good" | "warn" | "neutral"; winner: string | null } {
  const v = e.variations.filter((x) => x.views !== null && x.obsAgeH !== null);
  if (v.length < 2) return { verdict: "Needs at least two variants with view data.", tone: "neutral", winner: null };
  const ages = v.map((x) => x.obsAgeH as number);
  if (Math.min(...ages) < 24) return { verdict: "Too early: wait until every variant is at least 24 hours old.", tone: "neutral", winner: null };
  if (Math.max(...ages) > Math.min(...ages) * 1.25) return { verdict: "Variants were last observed at different ages, so totals aren't comparable yet.", tone: "warn", winner: null };
  const s = [...v].sort((a, b) => (b.views as number) - (a.views as number));
  const [a, b] = [s[0]!, s[1]!];
  const lift = (a.views as number) / Math.max(1, b.views as number);
  if (lift < 1.2) return { verdict: `No clear winner: ${a.code} leads by only ${((lift - 1) * 100).toFixed(0)}% (needs 20%).`, tone: "neutral", winner: null };
  return { verdict: `${a.code} leads with ${((lift - 1) * 100).toFixed(0)}% more views than ${b.code} at a similar age. Consider graduating it (manual approval).`, tone: "good", winner: a.code };
}
