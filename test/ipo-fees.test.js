// IPO subscription fees: a stock BUY flagged `ipo` gets the offering's
// commissions (src/core/config.js IPO_DEFAULT) instead of the broker's normal
// fees. Locked against two REAL Attijari statements (Casablanca IPOs, 2026).
import { describe, it, expect } from "vitest";
import { ipoFees, ipoFeeLines } from "../src/core/fees.js";
import {
  computeRow,
  runFIFO,
  annotateOrderCourtage,
  isIpoBuy,
} from "../src/core/fifo.js";
import {
  FP_DEFAULT,
  FP_PEA_DEFAULT,
  BROKER_DEFAULTS,
  DIVTAX_DEFAULT,
  IPO_DEFAULT,
} from "../src/core/config.js";
import {
  TXN_FIELDS,
  csvHeader,
  txnToCsvRow,
  buildCsvIx,
  csvRowToTxn,
} from "../src/core/txn-schema.js";

const CTX = {
  master: {},
  brokers: BROKER_DEFAULTS,
  fp: FP_DEFAULT,
  fpPea: FP_PEA_DEFAULT,
  divtax: DIVTAX_DEFAULT,
  ipo: IPO_DEFAULT,
};
const buy = (extra) => ({
  date: "2026-11-25",
  ticker: "LPH",
  action: "BUY",
  qty: 8,
  price: 341,
  pea: true,
  broker: "attijari",
  ...extra,
});

describe("ipoFees: matches real broker statements to the centime", () => {
  it("LPH 8 x 341 -> fees 27.02, total 2 755.02", () => {
    expect(ipoFees(2728, IPO_DEFAULT, 0.1)).toBe(27.02);
  });
  it("NRJ 20 x 143 -> fees 28.32, total 2 888.32", () => {
    // A single rounding at the end would give 28.31; per-line rounding
    // (commission and its VAT each rounded) is what the statement shows.
    expect(ipoFees(2860, IPO_DEFAULT, 0.1)).toBe(28.32);
  });
  it("breaks down into three commissions, VAT on each, no minimum or fixed fee", () => {
    const lines = ipoFeeLines(2860, IPO_DEFAULT, 0.1);
    expect(lines.map((l) => l.key)).toEqual(["interm", "regl", "bourse"]);
    expect(lines.map((l) => l.ht)).toEqual([17.16, 5.72, 2.86]);
    expect(lines.map((l) => l.vat)).toEqual([1.72, 0.57, 0.29]);
    // tiny subscription: no 10 MAD courtage floor, no courier fee
    expect(ipoFees(100, IPO_DEFAULT, 0.1)).toBe(0.99); // 0.60+0.20+0.10 + VAT 0.06+0.02+0.01
  });
});

describe("computeRow with the IPO flag", () => {
  it("applies IPO fees at Attijari (not 1% courtage + regl + bourse)", () => {
    const r = computeRow(buy({ ipo: true }), 0, CTX);
    expect(r.fees).toBe(27.02);
    expect(r.net).toBe(-2755.02);
    expect(r.ipo).toBe(true);
    // without the flag it's the normal (higher) Attijari fee
    expect(computeRow(buy(), 0, CTX).fees).toBeGreaterThan(38);
  });

  it("applies the same IPO fees at Saham (no fixed courier fee)", () => {
    const r = computeRow(
      buy({
        ticker: "NRJ",
        qty: 20,
        price: 143,
        broker: "saham",
        pea: false,
        ipo: true,
      }),
      0,
      CTX,
    );
    expect(r.fees).toBe(28.32);
    expect(r.net).toBe(-2888.32);
  });

  it("uses edited IPO rates from the context", () => {
    const r = computeRow(buy({ ipo: true }), 0, {
      ...CTX,
      ipo: { interm: 0.01, regl: 0, bourse: 0 },
    });
    expect(r.fees).toBe(30.01); // 27.28 + VAT 2.73
  });

  it("is ignored on sells, dividends and funds", () => {
    const sell = buy({ action: "SELL", ipo: true });
    expect(isIpoBuy(sell, false)).toBe(false);
    expect(computeRow(sell, 300, CTX).ipo).toBeUndefined();
    expect(computeRow(sell, 300, CTX).fees).toBe(
      computeRow(buy({ action: "SELL" }), 300, CTX).fees,
    );
    expect(isIpoBuy(buy({ ipo: true, opcvm: true }), true)).toBe(false);
    // through the full engine: a fund BUY flagged ipo keeps the fund fee path
    const fund = computeRow(
      buy({ ticker: "FCP X", ipo: true, opcvm: true }),
      0,
      CTX,
    );
    expect(fund.ipo).toBeUndefined();
    expect(fund.fees).toBe(
      computeRow(buy({ ticker: "FCP X", opcvm: true }), 0, CTX).fees,
    );
  });

  it("a manual Total TTC still wins over the IPO formula", () => {
    const r = computeRow(buy({ ipo: true, total: 2760 }), 0, CTX);
    expect(r.manual).toBe(true);
    expect(r.net).toBe(-2760);
  });
});

describe("IPO buys in the FIFO engine", () => {
  it("cost basis uses the IPO total, and the ledger row is marked ipo", () => {
    const { pos, enriched } = runFIFO([buy({ ipo: true })], CTX);
    const p = pos["LPH||PEA"];
    expect(p.held).toBe(8);
    expect(p.avg * 8).toBeCloseTo(2755.02, 6);
    expect(enriched[0].ipo).toBe(true);
  });

  it("a stray ipo flag on a SELL row is not reported as an IPO row", () => {
    const { enriched } = runFIFO(
      [
        buy({ ipo: true }),
        buy({
          action: "SELL",
          qty: 2,
          price: 350,
          date: "2026-12-01",
          ipo: true,
        }),
      ],
      CTX,
    );
    expect(enriched.find((e) => e.action === "SELL").ipo).toBe(false);
  });

  it("IPO fills never join the per-order courtage-minimum grouping", () => {
    const rows = annotateOrderCourtage(
      [
        buy({ ipo: true, qty: 1, _ord: "ID9" }),
        buy({ ipo: true, qty: 1, _ord: "ID9" }),
      ],
      CTX,
    );
    expect(rows.every((r) => r._courtageOverride === undefined)).toBe(true);
  });
});

describe("ipo field in the transaction schema", () => {
  it("is a form checkbox (tIpo) that round-trips through CSV as 'ipo'", () => {
    const f = TXN_FIELDS.find((x) => x.key === "ipo");
    expect(f).toMatchObject({ csv: "ipo", form: "tIpo", kind: "checkbox" });
    const header = csvHeader();
    const ix = buildCsvIx(header);
    const ctx = { brokers: BROKER_DEFAULTS, resolveBroker: (t) => t.broker };
    const back = csvRowToTxn(txnToCsvRow(buy({ ipo: true }), ctx), ix, ctx);
    expect(back.ipo).toBe(true);
    const plain = csvRowToTxn(txnToCsvRow(buy(), ctx), ix, ctx);
    expect("ipo" in plain).toBe(false); // ordinary rows stay unchanged
  });
});
