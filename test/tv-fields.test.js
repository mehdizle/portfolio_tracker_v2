// Locks the meaning + units of every TradingView metric the app ingests, on
// BOTH paths: the daily CI fetch (scripts/fetch-prices.mjs -> prices.json) and
// the manual screener paste (js/06k-price-import.js). Each assertion here maps
// to a real mismatch found in an audit against the live scanner:
//   - low/high were ALL-TIME extremes (Low.All/High.All), not 52-week
//   - netdebt was GROSS debt/EBITDA under a "net debt" label
//   - pb used fiscal-year book while bvps used latest-quarter book
//   - revenue was fiscal-year under a "TTM" label
//   - the paste parser read "47.70 B" as 47.7
import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import {
  COLUMNS,
  toRecords,
  issuerKey,
  sessionInfo,
  previousWeekday,
  previousBars,
  backfillRows,
  fillIndexGaps,
  chartGapDays,
  mergeBars,
  scanLooksTruncated,
  dividendsShrank,
} from "../scripts/fetch-prices.mjs";
import { unsafeSvgReason } from "../scripts/fetch-logos.mjs";

// Build a scanner payload row from {tvField: value}; missing fields -> null.
const row = (sym, fields) => ({
  s: "CSEMA:" + sym,
  d: COLUMNS.map((c) => (c === "name" ? sym : (fields[c] ?? null))),
});
const one = (fields, sym = "AAA") =>
  toRecords({ data: [row(sym, { close: 100, ...fields })] })[0];

describe("fetch-prices: field mapping", () => {
  it("requests 52-week low/high, never the all-time Low.All/High.All", () => {
    expect(COLUMNS).toContain("price_52_week_low");
    expect(COLUMNS).toContain("price_52_week_high");
    expect(COLUMNS).not.toContain("Low.All");
    expect(COLUMNS).not.toContain("High.All");
    const r = one({ price_52_week_low: 80, price_52_week_high: 120 });
    expect(r.low).toBe(80);
    expect(r.high).toBe(120);
  });

  it("derives NET debt / EBITDA from net_debt and ebitda (not the gross ratio)", () => {
    expect(COLUMNS).not.toContain("total_debt_to_ebitda_fq");
    expect(one({ net_debt: 300, ebitda: 200 }).netdebt).toBeCloseTo(1.5, 10);
  });

  it("keeps net cash as a negative multiple", () => {
    expect(one({ net_debt: -50, ebitda: 100 }).netdebt).toBeCloseTo(-0.5, 10);
  });

  it("sets netdebt to an explicit null when EBITDA is zero/negative or an input is missing", () => {
    // null (not absent) so applyTvRec clears a stale stored value.
    expect(one({ net_debt: 300, ebitda: 0 }).netdebt).toBeNull();
    expect(one({ net_debt: 300, ebitda: -10 }).netdebt).toBeNull();
    expect(one({ net_debt: 300 }).netdebt).toBeNull();
    expect(one({ ebitda: 100 }).netdebt).toBeNull();
  });

  it("takes P/B on latest-quarter book (consistent with bvps), falling back to FY", () => {
    expect(one({ price_book_fq: 2.38, price_book_ratio: 0.49 }).pb).toBe(2.38);
    expect(one({ price_book_ratio: 0.49 }).pb).toBe(0.49);
  });

  it("takes TTM revenue (matches the 'Revenue (TTM)' label), falling back to FY", () => {
    expect(
      one({ total_revenue_ttm: 48.8e9, total_revenue: 47.7e9 }).revenue,
    ).toBe(48.8e9);
    expect(one({ total_revenue: 47.7e9 }).revenue).toBe(47.7e9);
  });

  it("stores divy / roe / epsGrowth as decimals and the rest raw", () => {
    const r = one({
      dividends_yield_current: 3.3,
      return_on_equity: 15.9,
      earnings_per_share_diluted_yoy_growth_ttm: -24.5,
      price_earnings_ttm: 12.58,
      enterprise_value_ebitda_ttm: 4.96,
    });
    expect(r.divy).toBeCloseTo(0.033, 10);
    expect(r.roe).toBeCloseTo(0.159, 10);
    expect(r.epsGrowth).toBeCloseTo(-0.245, 10);
    expect(r.pe).toBe(12.58);
    expect(r.ev).toBe(4.96);
  });

  it("takes TTM FCF/share when present, else the last fiscal year, and tags the period", () => {
    const ttm = one({
      free_cash_flow_per_share_ttm: 2.0,
      free_cash_flow_per_share_fy: 5.0,
    });
    expect(ttm.fcf).toBe(2.0);
    expect(ttm.fcfFy).toBe(0);
    const fy = one({ free_cash_flow_per_share_fy: 5.0 });
    expect(fy.fcf).toBe(5.0);
    expect(fy.fcfFy).toBe(1);
    // No FCF at all -> neither key (so a stored value isn't clobbered).
    const none = one({});
    expect(none.fcf).toBeUndefined();
    expect(none.fcfFy).toBeUndefined();
  });

  it("carries the company name and TradingView sector for onboarding new tickers", () => {
    expect(COLUMNS).toContain("description");
    expect(COLUMNS).toContain("sector");
    const r = one({ description: "  JET ENERGY ", sector: "Utilities" });
    expect(r.company).toBe("JET ENERGY");
    expect(r.tvSector).toBe("Utilities");
    const bare = one({ description: "", sector: null });
    expect(bare.company).toBeUndefined();
    expect(bare.tvSector).toBeUndefined();
  });

  it("maps the SOT listing to the SSOT master ticker and drops price-less rows", () => {
    expect(one({}, "SOT").ticker).toBe("SSOT");
    expect(
      toRecords({ data: [row("NOP", { price_earnings_ttm: 10 })] }),
    ).toHaveLength(0);
  });
});

// cleanNum lives in the shared-scope UI layer (not a module), so evaluate its
// source in isolation - it has no outbound dependencies.
const PASTE_SRC = readFileSync(
  new URL("../js/06k-price-import.js", import.meta.url),
  "utf8",
);
const cleanNum = (() => {
  const m = /function cleanNum\(s\) \{[\s\S]*?\n\}/.exec(PASTE_SRC);
  if (!m) throw new Error("cleanNum not found in 06k-price-import.js");
  return new Function(m[0] + "\nreturn cleanNum;")();
})();

describe("manual paste: number parsing + field parity", () => {
  it("expands TradingView K/M/B/T abbreviations", () => {
    expect(cleanNum("47.70 B")).toBeCloseTo(47.7e9, 0);
    expect(cleanNum("850.2 M MAD")).toBeCloseTo(850.2e6, 0);
    expect(cleanNum("12K")).toBe(12000);
    expect(cleanNum("1.5T")).toBeCloseTo(1.5e12, 0);
    expect(cleanNum("\u22123.2 B")).toBeCloseTo(-3.2e9, 0); // unicode minus
  });

  it("still parses plain prices, percents and thousands separators", () => {
    expect(cleanNum("668.30 MAD")).toBe(668.3);
    expect(cleanNum("+75.70%")).toBe(75.7);
    expect(cleanNum("1,260")).toBe(1260);
    expect(cleanNum("22,00")).toBe(22);
    expect(cleanNum("Buy")).toBeNull();
    expect(cleanNum("")).toBeNull();
  });

  it("never writes the screener's GROSS Debt/EBITDA column into netdebt", () => {
    expect(/rec\.netdebt\s*=/.test(PASTE_SRC)).toBe(false);
  });
});

// earningsQuality + sectorProfile + SECTOR_PROFILES are self-contained in the
// shared-scope signals file; lift them out by brace-matching and evaluate them
// together (no other dependencies).
const SIGNALS_SRC = readFileSync(
  new URL("../js/03-signals.js", import.meta.url),
  "utf8",
);
function grab(src, marker) {
  const at = src.indexOf(marker);
  if (at < 0) throw new Error(marker + " not found in 03-signals.js");
  let depth = 0;
  for (let i = src.indexOf("{", at); i < src.length; i++) {
    if (src[i] === "{") depth++;
    else if (src[i] === "}" && --depth === 0) return src.slice(at, i + 1);
  }
  throw new Error("unbalanced braces after " + marker);
}
const earningsQuality = new Function(
  grab(SIGNALS_SRC, "const SECTOR_PROFILES = {") +
    ";\n" +
    grab(SIGNALS_SRC, "function sectorProfile(") +
    "\n" +
    grab(SIGNALS_SRC, "function earningsQuality(") +
    "\nreturn earningsQuality;",
)();
const fcfFlag = (m) => earningsQuality(m).flags.some((f) => /FCF/.test(f));

describe("FCF earnings-quality flag is sector-gated", () => {
  // Weak cash conversion: FCF/EPS = 10% (would flag for an industrial).
  const weak = { fcf: 1, eps: 10 };

  it("flags weak FCF conversion for an operating company", () => {
    expect(fcfFlag({ ...weak, cat: "Building Materials" })).toBe(true);
    expect(fcfFlag({ fcf: -1, eps: 10, cat: "Telecom" })).toBe(true);
  });

  it("never flags banks, insurers or REITs (FCF isn't meaningful there)", () => {
    expect(fcfFlag({ ...weak, cat: "Banks" })).toBe(false);
    expect(fcfFlag({ fcf: -1.15, eps: 30.6, cat: "Banks" })).toBe(false); // CIH-like
    expect(fcfFlag({ ...weak, cat: "Insurance" })).toBe(false);
    expect(fcfFlag({ ...weak, cat: "Real Estate" })).toBe(false);
  });

  it("does not flag healthy conversion", () => {
    expect(fcfFlag({ fcf: 9, eps: 10, cat: "Building Materials" })).toBe(false);
  });
});

describe("dividend calendar: issuer matching survives renames", () => {
  it("ignores legal-form suffixes, case, accents and repeated spaces", () => {
    // Real renames on the Bourse site that silently dropped 42 dividend rows.
    expect(issuerKey("AFMA SA")).toBe(issuerKey("AFMA"));
    expect(issuerKey("CASH PLUS S.A")).toBe(issuerKey("CASH PLUS"));
    expect(
      issuerKey("SOCIETE DE PROMOTION PHARMACEUTIQUE DU MAGHREB S.A"),
    ).toBe(issuerKey("SOCIETE DE PROMOTION PHARMACEUTIQUE DU MAGHREB"));
    expect(issuerKey("Zellidja S.A.")).toBe("ZELLIDJA");
    expect(issuerKey("MUTANDIS SCA")).toBe("MUTANDIS");
    expect(issuerKey("NEXANS  MAROC")).toBe("NEXANS MAROC");
    expect(issuerKey("Société Générale")).toBe("SOCIETE GENERALE");
  });

  it("does not strip letters that are part of the name", () => {
    expect(issuerKey("SANLAM MAROC")).toBe("SANLAM MAROC");
    expect(issuerKey("SALAFIN")).toBe("SALAFIN");
    expect(issuerKey("SAMIR")).toBe("SAMIR");
  });
});

describe("price history is dated by the trading day, not the run time", () => {
  // GitHub started the 18:17 UTC job 6-15 h late, so every close was stamped
  // with the next day, Friday closes were dropped (late run on a Saturday) and
  // a run during the next session recorded intraday prices as a close.
  const bar = (iso) => Date.parse(iso) / 1000; // daily bar open time (unix s)
  const payload = (time, session, n = 3) => ({
    data: Array.from({ length: n }, (_, i) =>
      row("T" + i, { close: 1, time, current_session: session }),
    ),
  });
  const at = (iso) => new Date(iso);

  it("requests the bar time and session from the scanner", () => {
    expect(COLUMNS).toContain("time");
    expect(COLUMNS).toContain("current_session");
  });

  it("uses the bar's date even when the job runs the next morning", () => {
    const s = sessionInfo(
      payload(bar("2026-12-01T09:30:00Z"), "out_of_session"),
      at("2026-12-02T03:00:00Z"),
    );
    expect(s).toEqual({
      day: "2026-12-01",
      inSession: false,
      source: "bar time",
    });
  });

  it("keeps Friday's close when the late run lands on Saturday", () => {
    const s = sessionInfo(
      payload(bar("2026-11-27T09:30:00Z"), "out_of_session"),
      at("2026-11-28T01:28:00Z"),
    );
    expect(s.day).toBe("2026-11-27");
    expect(s.inSession).toBe(false);
  });

  it("flags a run during the session so intraday prices aren't saved as a close", () => {
    const s = sessionInfo(
      payload(bar("2026-12-01T09:30:00Z"), "market"),
      at("2026-12-01T09:21:00Z"),
    );
    expect(s.inSession).toBe(true);
  });

  it("falls back to the clock when the scanner omits the bar time", () => {
    const none = { data: [row("X", { close: 1 })] };
    expect(sessionInfo(none, at("2026-12-01T17:00:00Z"))).toMatchObject({
      day: "2026-12-01",
      inSession: false,
      source: "clock",
    });
    expect(sessionInfo(none, at("2026-12-01T03:00:00Z")).day).toBe(
      "2026-11-30",
    ); // pre-open -> yesterday
    expect(sessionInfo(none, at("2026-11-30T05:00:00Z")).day).toBe(
      "2026-11-27",
    ); // Monday pre-open -> Friday
    expect(sessionInfo(none, at("2026-11-28T02:00:00Z")).day).toBe(
      "2026-11-27",
    ); // Saturday -> Friday
    expect(sessionInfo(none, at("2026-12-01T10:00:00Z")).inSession).toBe(true);
  });

  it("without a bar time, never trusts the clock during trading hours", () => {
    // Scanner says the market is closed but omits the bar time: the clock
    // alone can't tell which day it is, so skip rather than overwrite
    // Friday's close with Monday's prices.
    const closedNoTime = {
      data: [row("X", { close: 1, current_session: "out_of_session" })],
    };
    expect(
      sessionInfo(closedNoTime, at("2026-11-30T15:00:00Z")).inSession,
    ).toBe(true);
    // ...but after the settled close it records today
    expect(sessionInfo(closedNoTime, at("2026-11-30T17:00:00Z"))).toMatchObject(
      { day: "2026-11-30", inSession: false },
    );
  });

  it("requests the two previous daily bars", () => {
    for (const c of ["close[1]", "time[1]", "close[2]", "time[2]"])
      expect(COLUMNS).toContain(c);
  });

  it("previousBars keys each previous close by its bar's date (SOT -> SSOT)", () => {
    const p = {
      data: [
        row("ATW", {
          close: 670,
          "close[1]": 670.5,
          "time[1]": bar("2026-12-01T09:30:00Z"),
          "close[2]": 673,
          "time[2]": bar("2026-11-30T09:30:00Z"),
        }),
        row("SOT", {
          close: 1,
          "close[1]": 2,
          "time[1]": bar("2026-12-01T09:30:00Z"),
          "close[2]": null,
          "time[2]": null,
        }),
      ],
    };
    expect(previousBars(p)).toEqual({
      "2026-12-01": { ATW: 670.5, SSOT: 2 },
      "2026-11-30": { ATW: 673 },
    });
  });

  it("backfillRows fills missing or fund-only days and never overwrites a recorded close", () => {
    const funds = new Set(["FCP A"]);
    const rows = [
      { date: "2026-11-26", masi: 1, msi20: 1, closes: { ATW: 665 } }, // recorded
      { date: "2026-11-27", masi: null, msi20: null, closes: { "FCP A": 900 } }, // fund NAV only
    ];
    const prev = {
      "2026-11-26": { ATW: 999 }, // must NOT replace the recorded close
      "2026-11-27": { ATW: 675 },
      "2026-11-25": { ATW: 660 }, // missing entirely
    };
    const idx = { "2026-11-25": { masi: 16571, msi20: 1250 } };
    const r = backfillRows(rows, prev, idx, funds);
    expect(r.filled).toEqual(["2026-11-25", "2026-11-27"]);
    const by = Object.fromEntries(r.rows.map((x) => [x.date, x]));
    expect(by["2026-11-26"].closes.ATW).toBe(665);
    expect(by["2026-11-27"].closes).toEqual({ ATW: 675, "FCP A": 900 });
    expect(by["2026-11-25"]).toMatchObject({
      masi: 16571,
      msi20: 1250,
      closes: { ATW: 660 },
      backfilled: true,
    });
    expect(r.rows.map((x) => x.date)).toEqual([
      "2026-11-25",
      "2026-11-26",
      "2026-11-27",
    ]);
    expect(rows).toHaveLength(2); // input not mutated
  });

  it("chartGapDays finds days missing stock closes or index levels", () => {
    const funds = new Set(["FCP A"]);
    const rows = [
      { date: "2026-11-20", masi: null, msi20: null, closes: { ATW: 678.5 } }, // index gap
      { date: "2026-11-23", masi: 1, msi20: 1, closes: { ATW: 677 } }, // complete
      { date: "2026-11-24", masi: null, msi20: null, closes: { "FCP A": 900 } }, // fund only
    ];
    expect(
      chartGapDays(
        rows,
        ["2026-11-20", "2026-11-23", "2026-11-24", "2026-11-25"],
        funds,
      ),
    ).toEqual({
      stockDays: ["2026-11-24", "2026-11-25"],
      indexDays: ["2026-11-20"],
    });
  });

  it("fillIndexGaps fills only missing MASI / MSI20 levels", () => {
    const rows = [
      { date: "2026-11-20", masi: null, msi20: null, closes: {} },
      { date: "2026-11-23", masi: 16700, msi20: null, closes: {} },
      { date: "2026-11-24", masi: 16764.82, msi20: 1251, closes: {} },
    ];
    const idx = {
      "2026-11-20": { masi: 16650, msi20: 1249 },
      "2026-11-23": { masi: 99999, msi20: 1250 }, // recorded masi must win
      "2026-11-24": { masi: 1, msi20: 1 },
    };
    const r = fillIndexGaps(rows, idx);
    expect(r.filled).toEqual(["2026-11-20", "2026-11-23"]);
    expect(r.rows[0]).toMatchObject({ masi: 16650, msi20: 1249 });
    expect(r.rows[1]).toMatchObject({ masi: 16700, msi20: 1250 });
    expect(r.rows[2]).toBe(rows[2]); // untouched
  });

  it("previousWeekday skips weekends", () => {
    expect(previousWeekday(at("2026-11-30T12:00:00Z"))).toBe("2026-11-27"); // Mon -> Fri
    expect(previousWeekday(at("2026-12-02T12:00:00Z"))).toBe("2026-12-01");
  });
});
describe("fetch-prices: pipeline guards", () => {
  it("merges backfill sources per day without dropping tickers", () => {
    const chart = { "2026-11-20": { ATW: 500, IAM: 100 } };
    const scan = { "2026-11-20": { ATW: 501 }, "2026-11-21": { BCP: 300 } };
    expect(mergeBars(chart, scan)).toEqual({
      "2026-11-20": { ATW: 501, IAM: 100 },
      "2026-11-21": { BCP: 300 },
    });
  });
  it("flags a scan with far fewer stocks than the last run", () => {
    expect(scanLooksTruncated(40, 85)).toBe(true);
    expect(scanLooksTruncated(84, 85)).toBe(false);
    expect(scanLooksTruncated(10, 0)).toBe(false); // first run
  });
  it("flags a dividend calendar that lost more than half its rows", () => {
    expect(dividendsShrank(20, 120)).toBe(true);
    expect(dividendsShrank(110, 120)).toBe(false);
    expect(dividendsShrank(1, 5)).toBe(false); // too small to judge
  });
});
describe("fetch-logos: only static SVG artwork is accepted", () => {
  it("accepts plain shapes, gradients and internal url(#id) references", () => {
    const ok =
      '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 18 18">' +
      '<defs><linearGradient id="g"><stop offset="0"/></linearGradient></defs>' +
      '<path fill="url(#g)" d="M0 0h18v18H0z"/>' +
      '<path style="fill:url(\'#g\')" d="M0 0h1v1H0z"/></svg>';
    expect(unsafeSvgReason(ok)).toBeNull();
  });
  it("rejects scripts, handlers, links, external refs and embedded HTML", () => {
    for (const bad of [
      "<svg><script>alert(1)</script></svg>",
      '<svg onload="alert(1)"></svg>',
      '<svg><a href="https://x"><path/></a></svg>',
      '<svg><image xlink:href="https://x/y.png"/></svg>',
      "<svg><foreignObject><div>x</div></foreignObject></svg>",
      '<svg><path fill="url(https://x/p.svg#a)"/></svg>',
      '<svg><path style="fill:url(javascript:alert(1))"/></svg>',
      '<!DOCTYPE svg [<!ENTITY x "y">]><svg></svg>',
      "<svg><use href='#a'/></svg>",
    ])
      expect(unsafeSvgReason(bad)).not.toBeNull();
  });
});
