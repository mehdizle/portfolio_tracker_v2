// @vitest-environment jsdom
//
// UI SMOKE TESTS - the first automated coverage of the UI layer.
//
// Everything else under test/ exercises the pure src/core modules. The UI
// (js/*.js, concatenated into one shared-scope IIFE) had ZERO automated tests,
// so a refactor there could white-screen the app and CI wouldn't notice. These
// smoke tests close that gap at the highest-value level: they load the REAL
// index.html body + the REAL concatenated bundle into jsdom (with __core wired
// exactly like production via core-bridge.js) and assert the app boots, wires
// its handlers, and survives real + corrupt data without throwing.
//
// Lenient by design (boot-doesn't-throw + handler wiring), not snapshot
// assertions - robust to harmless output changes, but still catches the real
// regression class: "something broke the boot path".
import { describe, it, expect, beforeEach } from "vitest";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const __dirname = dirname(fileURLToPath(import.meta.url));
const root = join(__dirname, "..");

// core-bridge sets globalThis.__core. Import it ONCE at module load (ES module
// imports are cached/singleton), so __core is populated for every test. We must
// NOT delete it between tests - the cached import won't re-run to recreate it.
await import("../src/core-bridge.js");

// Build the concatenated UI bundle source the same way scripts/concat.mjs does
// - including the EXPOSE block it appends INSIDE the IIFE to publish bare
// inline-handler functions to window. Mirroring that block is what makes the
// "handlers published to window" assertion meaningful.
function buildBundleSource() {
  const concat = readFileSync(join(root, "scripts", "concat.mjs"), "utf8");
  // The numbered js/*.js entries from the `files` array.
  const filesBlock = concat.match(/const files = \[(.*?)\];/s)[1];
  const files = [...filesBlock.matchAll(/"([^"]+\.js)"/g)].map((m) => m[1]);
  const parts = files.map((f) => readFileSync(join(root, "js", f), "utf8"));
  // The EXPOSE list -> the same `if (typeof X === "function") window.X = X;`
  // block concat.mjs emits inside the IIFE.
  const exposeBlock = concat.match(/const EXPOSE = \[(.*?)\];/s)[1];
  const expose = [...exposeBlock.matchAll(/"([^"]+)"/g)].map((m) => m[1]);
  const exposeSrc = expose
    .map((n) => `if (typeof ${n} === "function") window.${n} = ${n};`)
    .join("\n");
  // __APP_VERSION__ is a build-time define; __core is a global the bundle reads
  // as a BARE identifier, so alias it from globalThis at the top of the eval'd
  // scope. Wrap in the same IIFE the real build uses, with the expose block
  // appended inside it exactly like scripts/concat.mjs.
  return (
    "const __APP_VERSION__ = 'test';\n" +
    "const __core = globalThis.__core;\n" +
    "(function(){\n" +
    parts.join("\n") +
    "\n" +
    exposeSrc +
    "\n})();\n"
  );
}

// Use the REAL <body> from index.html so every element the (defensive but
// element-touching) boot path looks up actually exists. We strip <script> tags
// (Highcharts CDN etc. - not needed; the bundle only calls Highcharts lazily).
// Strip via proper DOM PARSING, not a regex: a regex HTML filter is both
// defeatable and flagged by CodeQL (js/bad-tag-filter) - parsing the document
// and removing <script> nodes is correct and alert-free.
function realBodyHtml() {
  const html = readFileSync(join(root, "index.html"), "utf8");
  const doc = new DOMParser().parseFromString(html, "text/html");
  doc.querySelectorAll("script").forEach((s) => s.remove());
  return doc.body ? doc.body.innerHTML : "";
}

const BODY_HTML = realBodyHtml();

// Highcharts.chart(id, options) calls made by the app since the last loadApp().
const HC_CALLS = [];
function loadApp() {
  document.body.innerHTML = BODY_HTML;
  // Production gets the real Highcharts from src/vendor-highcharts.js; jsdom
  // doesn't need to draw charts, only for chart() calls not to throw (and we
  // record them so tests can inspect the chart options).
  HC_CALLS.length = 0;
  globalThis.Highcharts = {
    chart: (id, opts) => {
      HC_CALLS.push([id, opts]);
      return { reflow() {} };
    },
  };
  const src = buildBundleSource();
  // Indirect eval runs the bundle in global scope, mirroring how the real
  // <script> bundle executes against window/document/localStorage.
  (0, eval)(src);
}

describe("UI smoke: boot resilience", () => {
  beforeEach(() => {
    localStorage.clear();
    document.body.innerHTML = "";
    // NOTE: deliberately do NOT delete globalThis.__core (see import note above).
  });

  it("evaluates the concatenated bundle without throwing (app boots)", () => {
    expect(() => loadApp()).not.toThrow();
  });

  it("publishes inline-handler targets to window (data-act dispatch)", () => {
    loadApp();
    // A representative sample of the EXPOSE list from concat.mjs.
    expect(typeof window.gotoTab).toBe("function");
    expect(typeof window.editCashRow).toBe("function");
  });

  it("boots with a SEEDED portfolio without throwing (load + restore + wiring)", () => {
    localStorage.setItem(
      "casa_portfolio_txns_v1",
      JSON.stringify([
        {
          date: "2026-01-05",
          ticker: "ATW",
          action: "BUY",
          qty: 10,
          price: 500,
          pea: false,
          broker: "saham",
        },
      ]),
    );
    localStorage.setItem(
      "casa_master_v1",
      JSON.stringify({
        ATW: {
          name: "Attijariwafa Bank",
          cat: "Banking",
          cycle: "Cyclical",
          style: "Compounder",
          price: 520,
        },
      }),
    );
    expect(() => loadApp()).not.toThrow();
    // __core must be wired for the UI to delegate its math.
    expect(globalThis.__core).toBeTruthy();
    expect(typeof globalThis.__core.fifo.runFIFO).toBe("function");
  });

  it("Data tab category editor lists a stock with missing categories and saves dropdown picks", () => {
    localStorage.setItem(
      "casa_portfolio_txns_v1",
      JSON.stringify([
        {
          date: "2026-11-16",
          ticker: "NRJ",
          action: "BUY",
          qty: 5,
          price: 171.55,
          pea: false,
          broker: "saham",
        },
        {
          date: "2026-01-05",
          ticker: "ATW",
          action: "BUY",
          qty: 10,
          price: 500,
          pea: false,
          broker: "saham",
        },
      ]),
    );
    localStorage.setItem(
      "casa_master_v1",
      JSON.stringify({
        NRJ: {
          name: "JET ENERGY",
          cat: null,
          cycle: null,
          style: null,
          price: 171.55,
          tvSector: "Utilities",
        },
        ATW: {
          name: "Attijariwafa Bank",
          cat: "Banking",
          cycle: "Cyclical",
          style: "Compounder",
          price: 520,
        },
      }),
    );
    loadApp();
    const ed = document.getElementById("catEditor");
    const sel = (field) =>
      ed.querySelector(
        'select.cat-ed[data-tk="NRJ"][data-field="' + field + '"]',
      );
    // Only the incomplete stock is listed (ATW is fully categorized).
    expect(sel("cat")).toBeTruthy();
    expect(ed.querySelector('select.cat-ed[data-tk="ATW"]')).toBeNull();
    // Options include the standard vocabulary and values already in use.
    const catOpts = [...sel("cat").options].map((o) => o.value);
    expect(catOpts).toContain("Energy");
    expect(catOpts).toContain("Banking");
    expect(catOpts).toContain("__other__");
    // Picking a value and then "— choose —" leaves nothing pending (no
    // phantom "Save (1)" that would silently do nothing).
    for (const value of ["Energy", ""]) {
      const s = sel("cat");
      s.value = value;
      s.dispatchEvent(new Event("change"));
    }
    expect(ed.querySelector("#catEdSave").disabled).toBe(true);
    // Pick values (each change repaints, so re-query the select every time).
    for (const [field, value] of [
      ["cat", "Energy"],
      ["cycle", "Cyclical"],
      ["style", "Growth"],
    ]) {
      const s = sel(field);
      s.value = value;
      s.dispatchEvent(new Event("change"));
    }
    const save = ed.querySelector("#catEdSave");
    expect(save.disabled).toBe(false);
    save.click();
    // Persisted to the master list AND the saved set replayed on boot.
    const M = JSON.parse(localStorage.getItem("casa_master_v1"));
    expect(M.NRJ).toMatchObject({
      cat: "Energy",
      cycle: "Cyclical",
      style: "Growth",
    });
    const saved = JSON.parse(localStorage.getItem("casa_categories_v1"));
    expect(saved.NRJ).toMatchObject({
      cat: "Energy",
      cycle: "Cyclical",
      style: "Growth",
    });
    // Nothing missing anymore -> the editor shows the all-set message.
    expect(
      document.querySelector('#catEditor select.cat-ed[data-tk="NRJ"]'),
    ).toBeNull();
    expect(document.getElementById("catEditor").textContent).toMatch(
      /Every stock has a category/,
    );
  });

  it("dashboard Cash Available adds the initial balance and skips trades before it", () => {
    localStorage.setItem(
      "casa_portfolio_txns_v1",
      JSON.stringify([
        {
          date: "2025-12-01",
          ticker: "ATW",
          action: "BUY",
          qty: 10,
          price: 500,
          pea: false,
          broker: "attijari",
        },
      ]),
    );
    localStorage.setItem(
      "casa_master_v1",
      JSON.stringify({
        ATW: {
          name: "Attijariwafa Bank",
          cat: "Banking",
          cycle: "Cyclical",
          style: "Compounder",
          price: 520,
        },
      }),
    );
    localStorage.setItem(
      "casa_cash_v1",
      JSON.stringify([
        {
          date: "2026-01-01",
          type: "initial",
          amount: 10000,
          broker: "attijari",
        },
        {
          date: "2026-01-02",
          type: "withdrawal",
          amount: 1000,
          broker: "attijari",
        },
      ]),
    );
    loadApp();
    const cards = [...document.querySelectorAll("#kpiRow .card")];
    const cash = cards.find((c) => /Cash Available/.test(c.textContent));
    expect(cash).toBeTruthy();
    expect(cash.querySelector(".value").textContent).toBe("9,000 MAD");
  });
  it("hero totals keep cash committed to a pending buy (IPO) in the total", () => {
    localStorage.setItem(
      "casa_portfolio_txns_v1",
      JSON.stringify([
        {
          date: "2025-12-01",
          ticker: "ATW",
          action: "BUY",
          qty: 10,
          price: 500,
          pea: false,
          broker: "attijari",
        },
      ]),
    );
    localStorage.setItem(
      "casa_master_v1",
      JSON.stringify({
        ATW: {
          name: "Attijariwafa Bank",
          cat: "Banking",
          cycle: "Cyclical",
          style: "Compounder",
          price: 520,
        },
      }),
    );
    localStorage.setItem(
      "casa_cash_v1",
      JSON.stringify([
        {
          date: "2026-01-01",
          type: "initial",
          amount: 10000,
          broker: "attijari",
        },
        {
          date: "2026-01-02",
          type: "withdrawal",
          amount: 1000,
          broker: "attijari",
        },
      ]),
    );
    localStorage.setItem(
      "casa_pending_v1",
      JSON.stringify([
        {
          date: "2026-01-03",
          ticker: "WAT",
          action: "BUY",
          qty: 10,
          price: 255,
          pea: false,
          broker: "attijari",
          ipo: true,
        },
      ]),
    );
    loadApp();
    const total = (label, sel) => {
      const box = [...document.querySelectorAll("#dashHero .hero-total")].find(
        (e) => e.textContent.includes(label),
      );
      return box && box.querySelector(sel).textContent.replace(/\s+/g, " ");
    };
    // 10 ATW x 520 = 5,200 held + 9,000 cash-before-pending = 14,200, whatever
    // the pending order costs (it moves from cash to "pending", not out).
    expect(total("Total Portfolio", ".v")).toMatch(/^14,200 MAD/);
    expect(total("Total Portfolio", ".mini")).toMatch(
      /incl\. cash .* \+ pending 2,575/,
    );
    // Cash Available still shows the reserved cost leaving the cash.
    const cash = [...document.querySelectorAll("#kpiRow .card")].find((c) =>
      /Cash Available/.test(c.textContent),
    );
    expect(cash.querySelector(".value").textContent).toBe("6,425 MAD");
  });
  it("draws the value-history chart from stored snapshots", () => {
    localStorage.setItem(
      "casa_snapshots_v1",
      JSON.stringify([
        { date: "2026-12-01", value: 10000, lifetime: 100 },
        { date: "2026-12-02", value: 10250, lifetime: 350 },
      ]),
    );
    loadApp();
    const hist = HC_CALLS.find((c) => c[0] === "historyChart");
    expect(hist).toBeTruthy();
    const opts = hist[1];
    expect(opts.xAxis.type).toBe("datetime");
    expect(opts.series[0].data).toEqual([
      [Date.UTC(2026, 11, 1), 10000],
      [Date.UTC(2026, 11, 2), 10250],
    ]);
    expect(opts.tooltip.useHTML).toBe(true);
    expect(opts.yAxis.labels.formatter.call({ value: 10250 })).toBe("10,250");
  });
  it("Expected Income by Month only has columns for months with dividends", () => {
    const iso = (y, m, d) =>
      y + "-" + String(m).padStart(2, "0") + "-" + String(d).padStart(2, "0");
    const now = new Date();
    // One announced dividend a couple of months out, on shares held long ago.
    const pay = new Date(now.getFullYear(), now.getMonth() + 2, 15);
    const ex = new Date(now.getFullYear(), now.getMonth() + 1, 10);
    localStorage.setItem(
      "casa_portfolio_txns_v1",
      JSON.stringify([
        {
          date: "2020-01-02",
          ticker: "ATW",
          action: "BUY",
          qty: 100,
          price: 400,
          pea: false,
          broker: "attijari",
        },
      ]),
    );
    localStorage.setItem(
      "casa_master_v1",
      JSON.stringify({
        ATW: { name: "Attijariwafa Bank", cat: "Banking", price: 520 },
      }),
    );
    localStorage.setItem(
      "casa_divcal_v1",
      JSON.stringify([
        {
          ticker: "ATW",
          issuer: "Attijariwafa Bank",
          amount: 15,
          ex_date: iso(ex.getFullYear(), ex.getMonth() + 1, ex.getDate()),
          pay_date: iso(pay.getFullYear(), pay.getMonth() + 1, pay.getDate()),
          div_type: "Ordinary",
        },
      ]),
    );
    loadApp();
    const call = HC_CALLS.find((c) => c[0] === "divIncomeChart");
    expect(call).toBeTruthy();
    const opts = call[1];
    const data = opts.series[0].data;
    expect(data.length).toBeGreaterThan(0);
    expect(data.length).toBeLessThan(12); // not one column per month
    expect(data.every((v) => v > 0)).toBe(true);
    expect(opts.xAxis.categories).toHaveLength(data.length);
  });
  // Lets pending promise callbacks (dialog results) run.
  const flush = () => new Promise((r) => setTimeout(r, 0));
  const twoBuys = () => [
    {
      date: "2026-01-05",
      ticker: "ATW",
      action: "BUY",
      qty: 10,
      price: 500,
      pea: false,
      broker: "attijari",
      ipo: true,
      _ord: 7,
    },
    {
      date: "2026-01-06",
      ticker: "IAM",
      action: "BUY",
      qty: 4,
      price: 100,
      pea: false,
      broker: "attijari",
    },
  ];
  it("Enter on a focused Cancel button cancels the confirm dialog", async () => {
    localStorage.setItem("casa_portfolio_txns_v1", JSON.stringify(twoBuys()));
    loadApp();
    window.delTxn(0);
    const cancel = document.querySelector(".qwmodal-back .qw-cancel");
    cancel.focus();
    cancel.dispatchEvent(
      new KeyboardEvent("keydown", { key: "Enter", bubbles: true }),
    );
    // Enter must not have confirmed the delete; the browser would then click
    // the focused Cancel button, which we do explicitly here.
    cancel.click();
    await flush();
    const txns = JSON.parse(localStorage.getItem("casa_portfolio_txns_v1"));
    expect(txns).toHaveLength(2);
  });
  it("moving a transaction to Pending keeps its IPO flag and order id", async () => {
    localStorage.setItem("casa_portfolio_txns_v1", JSON.stringify(twoBuys()));
    loadApp();
    const chk = document.querySelector('.txnChk[data-idx="0"]');
    expect(chk).toBeTruthy();
    chk.checked = true;
    document.getElementById("txnToPending").click();
    document.querySelector(".qwmodal-back .qw-ok").click();
    await flush();
    const pend = JSON.parse(localStorage.getItem("casa_pending_v1"));
    expect(pend).toHaveLength(1);
    expect(pend[0]).toMatchObject({ ticker: "ATW", ipo: true, _ord: 7 });
    const txns = JSON.parse(localStorage.getItem("casa_portfolio_txns_v1"));
    expect(txns.map((t) => t.ticker)).toEqual(["IAM"]);
  });
  it("bulk Validate opens one fill dialog at a time and records each order", async () => {
    localStorage.setItem(
      "casa_pending_v1",
      JSON.stringify(twoBuys().map(({ ipo: _i, _ord: _o, ...o }) => o)),
    );
    loadApp();
    document.querySelectorAll(".pendChk").forEach((c) => (c.checked = true));
    document.getElementById("pendValSel").click();
    document.querySelector(".qwmodal-back .qw-ok").click(); // bulk confirm
    await flush();
    for (let n = 0; n < 2; n++) {
      const dialogs = document.querySelectorAll(".qwmodal-back");
      expect(dialogs).toHaveLength(1);
      dialogs[0].querySelector(".qw-ok").click(); // accept prefilled fill
      await flush();
    }
    expect(document.querySelectorAll(".qwmodal-back")).toHaveLength(0);
    const txns = JSON.parse(localStorage.getItem("casa_portfolio_txns_v1"));
    expect(txns.map((t) => t.ticker).sort()).toEqual(["ATW", "IAM"]);
    expect(JSON.parse(localStorage.getItem("casa_pending_v1"))).toEqual([]);
  });
  it("survives corrupt localStorage without throwing (resilience)", () => {
    // The app's loaders are corruption-safe (safeParseLS quarantines bad data),
    // so boot should NOT throw even on garbage. (It logs a corruption warning;
    // that's expected and not a failure.)
    localStorage.setItem("casa_portfolio_txns_v1", "{ not valid json ]");
    localStorage.setItem("casa_master_v1", "garbage");
    expect(() => loadApp()).not.toThrow();
  });
});
