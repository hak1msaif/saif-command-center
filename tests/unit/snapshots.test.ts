import { describe, expect, it } from "vitest";
import {
  acceleration, engagementRate, intervalDeltas, median, per1000, percentileRank, valueAtAge, wilsonInterval,
} from "../../src/metrics/snapshots.ts";

const t0 = new Date("2026-12-15T12:00:00Z");
const at = (min: number) => new Date(t0.getTime() + min * 60_000);

describe("intervalDeltas", () => {
  it("computes growth only between real observations, labelled as averages", () => {
    const { deltas, flags } = intervalDeltas([
      { observedAt: at(10), value: 100 },
      { observedAt: at(0), value: 0 },
      { observedAt: at(40), value: 400 },
    ]);
    expect(flags).toEqual([]);
    expect(deltas).toHaveLength(2);
    expect(deltas[0]).toMatchObject({ delta: 100, minutes: 10, avgPerMinute: 10, avgPerHour: 600, basis: "average_over_interval" });
    expect(deltas[1]).toMatchObject({ delta: 300, minutes: 30, avgPerMinute: 10 });
  });

  it("never fabricates an interval before tracking began", () => {
    const { deltas } = intervalDeltas([{ observedAt: at(90), value: 5000 }]);
    expect(deltas).toEqual([]);
  });

  it("flags decreasing counters and gaps instead of hiding them", () => {
    const { deltas, flags } = intervalDeltas(
      [{ observedAt: at(0), value: 500 }, { observedAt: at(5), value: 480 }, { observedAt: at(200), value: 900 }],
      { gapMinutes: 60 },
    );
    expect(deltas[0]!.counterDecreased).toBe(true);
    expect(flags.map((f) => f.kind)).toEqual(["counter_decreased", "gap"]);
  });

  it("collapses duplicate timestamps and flags conflicting values", () => {
    const { deltas, flags } = intervalDeltas([
      { observedAt: at(0), value: 10 }, { observedAt: at(0), value: 12 }, { observedAt: at(10), value: 20 },
    ]);
    expect(deltas).toHaveLength(1);
    expect(deltas[0]!.startValue).toBe(12);
    expect(flags[0]!.kind).toBe("duplicate_timestamp");
  });
});

describe("acceleration", () => {
  it("is positive when growth speeds up", () => {
    const { deltas } = intervalDeltas([
      { observedAt: at(0), value: 0 }, { observedAt: at(60), value: 100 }, { observedAt: at(120), value: 400 },
    ]);
    const acc = acceleration(deltas);
    expect(acc).toHaveLength(1);
    expect(acc[0]!.perHourPerHour).toBeCloseTo(200);
  });
});

describe("valueAtAge", () => {
  const obs = [{ observedAt: at(30), value: 300 }, { observedAt: at(90), value: 900 }];
  it("returns observed values within tolerance", () => {
    expect(valueAtAge(obs, t0, 31, 2)).toMatchObject({ value: 300, method: "observed" });
  });
  it("interpolates only between bracketing real observations", () => {
    expect(valueAtAge(obs, t0, 60)).toMatchObject({ value: 600, method: "interpolated" });
  });
  it("refuses to extrapolate before tracking began or past the latest observation", () => {
    expect(valueAtAge(obs, t0, 10)).toMatchObject({ value: null, method: "unavailable" });
    expect(valueAtAge(obs, t0, 120)).toMatchObject({ value: null, method: "unavailable" });
  });
});

describe("ratios", () => {
  it("per1000 uses explicit denominators and returns null on zero", () => {
    expect(per1000(25, 10_000)).toBe(2.5);
    expect(per1000(5, 0)).toBeNull();
    expect(per1000(null, 100)).toBeNull();
  });
  it("engagementRate carries its definition and is null when a part is missing", () => {
    const r = engagementRate({ likes: 80, comments: 10, shares: 10 }, { name: "views", value: 1000 });
    expect(r).toEqual({ value: 0.1, numerator: "comments + likes + shares", denominator: "views" });
    expect(engagementRate({ likes: 80, saves: null }, { name: "reach", value: 1000 }).value).toBeNull();
  });
  it("median and percentile rank", () => {
    expect(median([5, 1, 3])).toBe(3);
    expect(median([4, 1, 3, 2])).toBe(2.5);
    expect(median([])).toBeNull();
    const p = percentileRank(50, [10, 20, 30, 40, 60]);
    expect(p).toEqual({ percentile: 80, n: 5, lowConfidence: true });
  });
  it("wilson interval narrows with more data", () => {
    const small = wilsonInterval(5, 100)!;
    const big = wilsonInterval(500, 10_000)!;
    expect(small.point).toBe(0.05);
    expect(big.high - big.low).toBeLessThan(small.high - small.low);
    expect(wilsonInterval(5, 0)).toBeNull();
  });
});
