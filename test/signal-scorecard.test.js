// Signal Scorecard core (src/core/signal-scorecard.js): rolling forward-horizon
// grading, same-day benchmark, and the price-rescaling used to estimate past
// calls from the daily price history.
import { describe, it, expect } from "vitest";
import {
  addDays,
  sigBucket,
  indexHistory,
  closeAt,
  closeRange,
  sampleDates,
  asOfMetrics,
  thinCalls,
  scoreCalls,
  summarizeByTicker,
} from "../src/core/signal-scorecard.js";

// Synthetic daily history: AAA rises, BBB falls, CCC flat; DDD lists later.
function makeHistory(days) {
  const rows = [];
  for (let i = 0; i < days; i++) {
    const date = addDays("2025-01-01", i);
    const closes = { AAA: 100 + i, BBB: 200 - i, CCC: 50 };
    if (i >= 40) closes.DDD = 10;
    rows.push({ date, masi: 1, msi20: 1, closes });
  }
  return { rows };
}

describe("history index + lookups", () => {
  const idx = indexHistory(makeHistory(100));
  it("indexes dates and per-ticker closes", () => {
    expect(idx.dates.length).toBe(100);
    expect(idx.last).toBe(addDays("2025-01-01", 99));
    expect(closeAt(idx, "AAA", "2025-01-11")).toBe(110);
  });
  it("carries the last close forward and is null before a listing", () => {
    expect(closeAt(idx, "AAA", "2030-01-01")).toBe(199);
    expect(closeAt(idx, "DDD", "2025-01-05")).toBeNull();
    expect(closeAt(idx, "NOPE", "2025-02-01")).toBeNull();
  });
  it("builds a trailing range only with enough closes", () => {
    const r = closeRange(idx, "AAA", "2025-03-01", 365, 20);
    expect(r.low).toBe(100);
    expect(r.high).toBe(159);
    expect(closeRange(idx, "AAA", "2025-01-05", 365, 20)).toBeNull();
    expect(closeRange(idx, "CCC", "2025-03-01", 365, 20)).toBeNull(); // flat
  });
  it("samples every step-th day and always keeps the latest", () => {
    const d = sampleDates(idx, 30);
    expect(d[0]).toBe("2025-01-01");
    expect(d[d.length - 1]).toBe(idx.last);
    expect(sampleDates(idx, 30, "2025-02-01").every((x) => x < "2025-02-01")).toBe(true);
  });
});

describe("asOfMetrics (estimating a past call)", () => {
  const m = {
    name: "Alpha",
    cat: "Banking",
    price: 200,
    pe: 20,
    pb: 4,
    peg: 2,
    divy: 0.03,
    ev: 12,
    netdebt: 2,
    eps: 10,
    low: 150,
    high: 210,
    _seedPrice: true,
  };
  it("rescales price-based ratios to the old price and keeps fundamentals", () => {
    const x = asOfMetrics(m, 100, { low: 90, high: 120 });
    expect(x.price).toBe(100);
    expect(x.pe).toBeCloseTo(10);
    expect(x.pb).toBeCloseTo(2);
    expect(x.peg).toBeCloseTo(1);
    expect(x.divy).toBeCloseTo(0.06);
    expect(x.ev).toBeCloseTo((12 - 2) * 0.5 + 2); // equity part halves, debt doesn't
    expect(x.eps).toBe(10);
    expect([x.low, x.high]).toEqual([90, 120]);
    expect(x._seedPrice).toBeUndefined();
    expect(m.price).toBe(200); // input untouched
  });
  it("drops the 52-week range when the history can't rebuild it", () => {
    const x = asOfMetrics(m, 100, null);
    expect(x.low).toBeUndefined();
    expect(x.high).toBeUndefined();
  });
  it("needs a current and a past price", () => {
    expect(asOfMetrics({ pe: 5 }, 10)).toBeNull();
    expect(asOfMetrics(m, 0)).toBeNull();
  });
});

describe("scoreCalls (rolling forward horizon)", () => {
  const idx = indexHistory(makeHistory(100));
  const call = (date, ticker, sig) => ({ date, ticker, sig });
  it("judges every call on its own window, not on one start date", () => {
    const calls = [
      call("2025-01-01", "AAA", "b-buy"),
      call("2025-01-01", "BBB", "b-sell"),
      call("2025-02-01", "AAA", "b-buy"),
      call("2025-02-01", "BBB", "b-sell"),
    ];
    const r = scoreCalls(calls, idx, { horizonDays: 30 });
    expect(r.judged.length).toBe(4);
    const a1 = r.judged.find((x) => x.ticker === "AAA" && x.date === "2025-01-01");
    expect(a1.end).toBe("2025-01-31");
    expect(a1.ret).toBeCloseTo(30 / 100);
    const a2 = r.judged.find((x) => x.ticker === "AAA" && x.date === "2025-02-01");
    expect(a2.ret).toBeCloseTo(30 / 131);
  });
  it("benchmarks against the same-day average and counts hits", () => {
    const r = scoreCalls(
      [call("2025-01-01", "AAA", "b-buy"), call("2025-01-01", "BBB", "b-trim")],
      idx,
      { horizonDays: 30 },
    );
    const a = r.judged.find((x) => x.ticker === "AAA");
    const b = r.judged.find((x) => x.ticker === "BBB");
    const bench = (0.3 + -30 / 200) / 2;
    expect(a.bench).toBeCloseTo(bench);
    expect(a.excess).toBeCloseTo(0.3 - bench);
    expect(a.hit).toBe(true); // Buy beat the average
    expect(b.hit).toBe(true); // Trim trailed it
    expect(r.agg.buy).toMatchObject({ n: 1, hits: 1 });
    expect(r.agg.sell).toMatchObject({ n: 1, hits: 1 });
  });
  it("waits for the horizon to pass and honours the date filter", () => {
    const calls = [
      call("2025-01-01", "AAA", "b-buy"),
      call("2025-01-01", "CCC", "b-hold"),
      call("2025-03-20", "AAA", "b-buy"), // +30d is past the last close
    ];
    const r = scoreCalls(calls, idx, { horizonDays: 30 });
    expect(r.waiting).toBe(1);
    expect(r.judged.length).toBe(2);
    expect(r.judged.find((x) => x.ticker === "CCC").hit).toBeNull(); // Hold: not graded
    const f = scoreCalls(calls, idx, { horizonDays: 30, from: "2025-02-01" });
    expect(f.judged.length).toBe(0);
  });
  it("gives a lone call no benchmark, and skips names without closes", () => {
    const r = scoreCalls(
      [call("2025-01-01", "AAA", "b-buy"), call("2025-01-01", "DDD", "b-buy")],
      idx,
      { horizonDays: 30 },
    );
    expect(r.judged.length).toBe(1); // DDD wasn't listed yet
    expect(r.judged[0].bench).toBeNull();
    expect(r.judged[0].hit).toBeNull();
  });
  it("buckets engine classes", () => {
    expect(sigBucket("b-buy")).toBe("buy");
    expect(sigBucket("b-trim")).toBe("sell");
    expect(sigBucket("b-sell")).toBe("sell");
    expect(sigBucket("b-wait")).toBe("neutral");
  });
});

describe("thinCalls + summarizeByTicker", () => {
  it("keeps one call per ticker per week so daily and weekly trails weigh the same", () => {
    const daily = [];
    for (let i = 0; i < 14; i++)
      daily.push({ date: addDays("2025-01-02", i), ticker: "AAA", sig: "b-buy" });
    const t = thinCalls(daily, 7);
    expect(t.length).toBeGreaterThanOrEqual(2);
    expect(t.length).toBeLessThanOrEqual(3);
  });
  it("summarises per ticker with hit rate and the latest call", () => {
    const idx = indexHistory(makeHistory(100));
    const calls = [
      { date: "2025-01-01", ticker: "AAA", sig: "b-buy", source: "estimate" },
      { date: "2025-01-01", ticker: "BBB", sig: "b-buy" },
      { date: "2025-02-01", ticker: "AAA", sig: "b-buy" },
      { date: "2025-02-01", ticker: "BBB", sig: "b-buy" },
    ];
    const per = summarizeByTicker(scoreCalls(calls, idx, { horizonDays: 30 }).judged);
    expect(per[0].ticker).toBe("AAA"); // best average excess first
    expect(per[0]).toMatchObject({ n: 2, buy: 2, graded: 2, hits: 2, estimated: 1 });
    expect(per[0].hitRate).toBe(1);
    expect(per[0].latest.date).toBe("2025-02-01");
    expect(per[1].hitRate).toBe(0);
  });
});
