// fetch-prices.mjs - fetch latest Casablanca (CSE) prices + fundamentals from
// TradingView's public scanner endpoint and write public/prices.json, and
// append a daily row (stock closes + MASI/MSI20 index levels + OPCVM fund NAVs
// from ASFIM's published tables) to public/price-history.json for the
// value-over-time curve.
//
// Runs in GitHub Actions (Node >= 22), NOT in the browser: the browser can't
// call TradingView directly (CORS), but a server/CI request has no such limit.
// This is the same JSON POST the `tradingview-screener` Python library makes -
// no library, no auth, no scraping.
//
// Output shape is exactly what the app's TradingView importer consumes
// (src/core/master-schema.js -> applyTvRec / TV_METRICS): a list of records with
// keys price, low, high, pe, pb, peg, divy, ev, netdebt, roe, eps, bvps, dps,
// fcf, revenue, epsGrowth. divy/roe/epsGrowth are stored as DECIMALS (%/100),
// matching how the paste parser scales them. CATEGORY IS DELIBERATELY OMITTED so
// the app's manual categories are never overwritten.
//
// The app never trusts this file blindly: the "Fetch latest" button imports it
// through the SAME applyTvRec pipeline as a manual paste (null/NaN skipped), and
// falls back to manual paste if the file is missing/stale/unreadable.

import { writeFileSync, mkdirSync, readFileSync, existsSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { fetchDailyHistory } from "./tv-chart-history.mjs";
import {
  navsFromTables,
  parsePerformanceXlsx,
  pickLatestTables,
} from "./asfim-tables.mjs";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const OUT = join(ROOT, "public", "prices.json");
const HISTORY_OUT = join(ROOT, "public", "price-history.json");
const ENDPOINT = "https://scanner.tradingview.com/morocco/scan";

// Casablanca indices for the benchmark line (validated: CSEMA:MASI, CSEMA:MSI20).
const INDEX_SYMBOLS = { masi: "CSEMA:MASI", msi20: "CSEMA:MSI20" };
// Keep ~3 years of daily rows in the history file (weekdays only ~= 260/yr).
const HISTORY_MAX_ROWS = 820;

// ---- OPCVM funds (ASFIM) ----
// TradingView only lists exchange-traded equities, NOT OPCVM mutual funds, so
// fund NAVs come from ASFIM's published performance tables instead - the
// authoritative source (Moroccan fund-managers' association). We read each
// fund's latest NAV (`vl`) by its ISIN and merge it into the same daily history
// row as the stock closes, so the value-over-time curve prices held funds too.
//
// This is PUBLIC fund data (ISINs + published NAVs), nothing personal. The map
// is app-ticker -> ISIN; add a fund here to have its NAV tracked. NOTE: many
// funds are WEEKLY-priced (periodicite HEBDOMADAIRE), so their NAV only changes
// once a week - the app carries the last NAV forward between pricing days.
// ASFIM's own Fundshare API (fundshare.asfim.ma/api) answers 401 since early
// December 2026, so NAVs come from the public "Tableaux des performances" that
// asfim.ma publishes and serves through its own proxy (see asfim-tables.mjs).
const ASFIM_PROXY = "https://asfim.ma/api/fundshare.php";
const FUND_ISINS_FILE = join(ROOT, "public", "fund-isins.json");

// ---- Dividend calendar (Bourse de Casablanca) ----
// The official financial-calendar page embeds the FULL dividend calendar in its
// HTML as drupalSettings.boursenova.dividendesData (keyed by year). We fetch the
// page, parse that JSON, map each issuer NAME to an app ticker via the committed
// public/issuer-map.json, normalize, and write public/dividends.json. The app
// then upserts those rows into its dividend calendar (never deleting manual
// entries). Public data only; issuers we can't map are skipped (listed for the
// in-app matcher). All best-effort - a failure never blocks the price refresh.
const CAL_URL =
  "https://www.casablanca-bourse.com/en/emetteurs/calendrier-financier";
const ISSUER_MAP_FILE = join(ROOT, "public", "issuer-map.json");
const DIVIDENDS_OUT = join(ROOT, "public", "dividends.json");

// Built-in fallback fund list (app-ticker -> ISIN). This is a SAFETY DEFAULT:
// the source of truth is public/fund-isins.json, which the app's "Match Funds
// to ASFIM" UI generates for you to commit. If that file is present it REPLACES
// this map (so newly-matched funds are tracked hands-off); if it's missing or
// unreadable, we fall back to this list so the workflow never breaks.
const FUND_ISINS_DEFAULT = {
  "ATJ ACT": "MA0000036063",
  "ATJ DIV": "MA0000041477",
  "ATJ MOU": "MA0000040156",
  "ATJ VAL": "MA0000042137",
  "FCP A": "MA0000042590",
  "FCP B": "MA0000041568",
  "FCP C": "MA0000041956",
  "SG E": "MA0000041709",
};

// Load the committed fund map (public/fund-isins.json = { ticker: isin }); fall
// back to the built-in default. Ignores non-string/empty ISINs defensively.
function loadFundIsins() {
  if (existsSync(FUND_ISINS_FILE)) {
    try {
      const parsed = JSON.parse(readFileSync(FUND_ISINS_FILE, "utf8"));
      const clean = {};
      for (const [tk, isin] of Object.entries(parsed || {})) {
        if (tk && typeof isin === "string" && isin.trim())
          clean[tk] = isin.trim();
      }
      if (Object.keys(clean).length) {
        console.log(
          `fetch-prices: fund list from public/fund-isins.json (${Object.keys(clean).length} funds).`,
        );
        return clean;
      }
    } catch (_e) {
      console.warn(
        "fetch-prices: public/fund-isins.json unreadable - using built-in fund list.",
      );
    }
  }
  return FUND_ISINS_DEFAULT;
}

// TradingView symbol -> app master ticker, when they differ. Mirrors
// TV_TICKER_ALIAS in js/06k-price-import.js. On TradingView, SSOT is listed as SOT.
const TV_TICKER_ALIAS = { SOT: "SSOT" };

// app record key -> TradingView scanner field (validated against the Morocco
// screener). `scale100: true` converts a percentage to a decimal (3% -> 0.03).
const FIELD_MAP = [
  { key: "price", tv: "close" },
  // 52-WEEK range. NOT "Low.All"/"High.All" - on the scanner those are the
  // ALL-TIME low/high (e.g. IAM: all-time 75.55-162.50 vs 52-wk 83.00-119.50),
  // which silently skewed range-position, the mid52 fair-value anchor and the
  // 52-wk-high sell-target cap.
  { key: "low", tv: "price_52_week_low" },
  { key: "high", tv: "price_52_week_high" },
  { key: "pe", tv: "price_earnings_ttm" },
  // P/B on the SAME (latest-quarter) book value as bvps below, so P/B and the
  // Graham anchor (eps x bvps) agree. price_book_ratio uses the older
  // fiscal-year book and drifted >10% from price/bvps on 12 of 73 tickers
  // (e.g. VCN 0.49 vs 2.38). Falls back to it only when the fq value is absent.
  { key: "pb", tv: "price_book_fq", fallback: "price_book_ratio" },
  { key: "peg", tv: "price_earnings_growth_ttm" },
  { key: "divy", tv: "dividends_yield_current", scale100: true },
  { key: "ev", tv: "enterprise_value_ebitda_ttm" },
  // netdebt is DERIVED in toRecords (net_debt / ebitda) - see DERIVED_COLUMNS.
  { key: "roe", tv: "return_on_equity", scale100: true },
  { key: "eps", tv: "earnings_per_share_basic_ttm" },
  { key: "bvps", tv: "book_value_per_share_fq" },
  { key: "dps", tv: "dps_common_stock_prim_issue_fy" },
  // FCF per share: TTM when the scanner has it (34/75 tickers - many Casablanca
  // names report semi-annually and get no TTM figure), else the last FISCAL
  // YEAR (62/75; same vintage as dps). No better TTM source exists: operating
  // cash flow / capex TTM cover the same 36 names, the quarterly field is
  // empty. fcfFy (set in toRecords) tells the UI which period it is.
  {
    key: "fcf",
    tv: "free_cash_flow_per_share_ttm",
    fallback: "free_cash_flow_per_share_fy",
  },
  // TTM revenue, matching the app's "Revenue (TTM)" label and the TTM P/E/EPS.
  // total_revenue is the last FISCAL YEAR; used only when TTM is absent.
  { key: "revenue", tv: "total_revenue_ttm", fallback: "total_revenue" },
  // Shares outstanding - needed to turn the TOTAL revenue above into a per-share
  // figure in the UI (Revenue/Sh). total_shares_outstanding has full coverage on
  // the Morocco screener (revenue_per_share_ttm is spotty), so we store shares
  // and divide app-side.
  { key: "shares", tv: "total_shares_outstanding" },
  {
    key: "epsGrowth",
    tv: "earnings_per_share_diluted_yoy_growth_ttm",
    scale100: true,
  },
];

// Raw inputs for derived metrics (fetched, not stored as-is).
// netdebt = NET debt / EBITDA (x), what every label, flag and the quality gate
// assume ("total debt minus cash"). The scanner has no net ratio field, and
// total_debt_to_ebitda_fq is GROSS debt / EBITDA (verified == total_debt /
// ebitda on all 50 covered tickers), which overstated leverage for cash-rich
// names (e.g. MSA 0.47 gross vs -0.32 net). Only computed when EBITDA > 0 - a
// leverage multiple on negative earnings is meaningless.
const DERIVED_COLUMNS = ["net_debt", "ebitda"];
// Identity strings used ONLY to onboard a ticker the app has never seen (e.g.
// a new IPO): `company` names the new master record, `tvSector` is shown as a
// hint when the user is asked to categorize it. Never applied to existing
// records' categories (TradingView's sector taxonomy differs from the app's).
const IDENTITY_COLUMNS = ["description", "sector"];
// Session columns, used ONLY to date the price-history row (never stored on
// records): `time` = open time of the daily bar the close belongs to (unix s),
// `current_session` = whether the market is trading right now.
const SESSION_COLUMNS = ["time", "current_session"];
// The scanner also keeps the two PREVIOUS daily bars (`close[k]` + its bar
// open time `time[k]`; k=3+ is always null on this market). Used only to
// BACKFILL missing history days, so a day whose own runs were all delayed
// past the next open is still recorded by a later run (up to 2 trading days
// later, e.g. a Saturday run recovers Wed-Fri). Never stored on records.
const PREV_BARS = 2;
const PREV_BAR_COLUMNS = Array.from({ length: PREV_BARS }, (_, i) => [
  `close[${i + 1}]`,
  `time[${i + 1}]`,
]).flat();

// `name` first (the symbol/company), then every mapped TV field (+ fallbacks)
// and the derived-metric inputs, de-duplicated.
const COLUMNS = [
  ...new Set([
    "name",
    ...FIELD_MAP.flatMap((f) => (f.fallback ? [f.tv, f.fallback] : [f.tv])),
    ...DERIVED_COLUMNS,
    ...IDENTITY_COLUMNS,
    ...SESSION_COLUMNS,
    ...PREV_BAR_COLUMNS,
  ]),
];

const usable = (v) => v != null && !(typeof v === "number" && !isFinite(v));

async function fetchScan() {
  const body = {
    columns: COLUMNS,
    range: [0, 500],
    markets: ["morocco"],
    sort: { sortBy: "name", sortOrder: "asc" },
  };
  const res = await fetch(ENDPOINT, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Accept: "application/json",
      "User-Agent": "portfolio-tracker-v2 (github actions price refresh)",
    },
    body: JSON.stringify(body),
  });
  if (!res.ok) {
    throw new Error(`scanner HTTP ${res.status} ${res.statusText}`);
  }
  return res.json();
}

function toRecords(payload) {
  const rows = (payload && payload.data) || [];
  const idx = {};
  COLUMNS.forEach((c, i) => (idx[c] = i));
  const out = [];
  for (const row of rows) {
    const sym = String(row.s || "")
      .split(":")
      .pop()
      .toUpperCase(); // "CSEMA:ATW" -> "ATW"
    if (!sym) continue;
    const ticker = TV_TICKER_ALIAS[sym] || sym;
    const d = row.d || [];
    const rec = { ticker };
    for (const f of FIELD_MAP) {
      let v = d[idx[f.tv]];
      if (!usable(v) && f.fallback) v = d[idx[f.fallback]];
      if (!usable(v)) continue; // skip null/NaN
      if (typeof v === "number" && f.scale100) v = v / 100;
      rec[f.key] = v;
    }
    // Period of the fcf value: 1 = last-FY fallback, 0 = TTM. Always written
    // alongside fcf (as a number, so applyTvRec's NaN guard keeps it) so a
    // stale "FY" tag can't outlive the day TTM becomes available.
    if (rec.fcf != null)
      rec.fcfFy = usable(d[idx.free_cash_flow_per_share_ttm]) ? 0 : 1;
    const desc = d[idx.description],
      sector = d[idx.sector];
    if (typeof desc === "string" && desc.trim()) rec.company = desc.trim();
    if (typeof sector === "string" && sector.trim())
      rec.tvSector = sector.trim();
    const netDebt = d[idx.net_debt],
      ebitda = d[idx.ebitda];
    // Explicit null (not "absent") when it can't be computed: netdebt is a
    // `clearable` metric, so applyTvRec then REMOVES a stale stored value (e.g.
    // a gross ratio from before the net-debt fix) instead of keeping it forever.
    rec.netdebt =
      typeof netDebt === "number" && isFinite(netDebt) && ebitda > 0
        ? netDebt / ebitda
        : null;
    // Only keep a record if it has at least a price (nothing else is useful
    // without it, and it keeps the file tight).
    if (rec.price != null) out.push(rec);
  }
  return out;
}

/**
 * Previous daily closes from a scanner payload (pure): for k = 1..PREV_BARS,
 * close[k] keyed by the UTC date of its bar (time[k]) and by master ticker.
 * `cols` = the column list the payload was requested with (default COLUMNS).
 * Returns { "YYYY-MM-DD": { TICKER: close } }.
 */
function previousBars(payload, cols = COLUMNS) {
  const out = {};
  for (const row of (payload && payload.data) || []) {
    const sym = String(row.s || "")
      .split(":")
      .pop()
      .toUpperCase();
    if (!sym) continue;
    const ticker = TV_TICKER_ALIAS[sym] || sym;
    const d = row.d || [];
    for (let k = 1; k <= PREV_BARS; k++) {
      const c = d[cols.indexOf(`close[${k}]`)],
        t = d[cols.indexOf(`time[${k}]`)];
      if (!(typeof c === "number" && isFinite(c) && c > 0)) continue;
      if (!(typeof t === "number" && isFinite(t) && t > 0)) continue;
      const day = isoDay(new Date(t * 1000));
      (out[day] = out[day] || {})[ticker] = c;
    }
  }
  return out;
}

// Fetch the two index levels (MASI, MSI20) via the explicit-symbols scan.
// Returns { masi, msi20 } with numbers or null. Never throws - a failed index
// fetch just yields nulls (the value curve still works; benchmark point skipped).
async function fetchIndices() {
  // prev: { "YYYY-MM-DD": { masi, msi20 } } from the previous daily bars, so
  // backfilled history days get their benchmark levels too.
  const out = { masi: null, msi20: null, prev: {} };
  const cols = ["close", ...PREV_BAR_COLUMNS];
  try {
    const body = {
      symbols: { tickers: Object.values(INDEX_SYMBOLS) },
      columns: cols,
    };
    const res = await fetch(ENDPOINT, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json",
        "User-Agent": "portfolio-tracker-v2 (github actions price refresh)",
      },
      body: JSON.stringify(body),
    });
    if (!res.ok) return out;
    const payload = await res.json();
    for (const row of payload.data || []) {
      const close = (row.d || [])[0];
      if (row.s === INDEX_SYMBOLS.masi && typeof close === "number")
        out.masi = close;
      if (row.s === INDEX_SYMBOLS.msi20 && typeof close === "number")
        out.msi20 = close;
    }
    const byDay = previousBars(payload, cols); // { day: { MASI: x, MSI20: y } }
    for (const [day, v] of Object.entries(byDay))
      out.prev[day] = {
        masi: v.MASI != null ? v.MASI : null,
        msi20: v.MSI20 != null ? v.MSI20 : null,
      };
  } catch (_e) {
    /* leave nulls */
  }
  return out;
}

// GET one ASFIM proxy endpoint (counter list or table export). Throws on a
// non-2xx answer so the caller can isolate the failure.
async function asfimGet(params) {
  const url = `${ASFIM_PROXY}?${new URLSearchParams(params)}`;
  const res = await fetch(url, {
    headers: {
      Accept: "*/*",
      "User-Agent": "portfolio-tracker-v2 (github actions fund refresh)",
    },
    signal: AbortSignal.timeout(30000),
  });
  if (!res.ok) throw new Error(`HTTP ${res.status} for ${params.endpoint}`);
  return res;
}
// Fetch the latest NAV for each configured OPCVM fund from ASFIM's published
// performance tables: the newest daily table (daily funds) and the newest
// weekly table (every fund, priced on Fridays). Returns
// { "ATJ ACT": { vl: 830.86, date: "2026-12-14" }, ... }. Best-effort and
// isolated: a failure never throws and never blocks the stock closes, a fund
// that is missing is simply omitted (the app carries its previous NAV forward,
// and main() raises a loud warning/failure so it can't go unnoticed). Only
// NAVs dated within the last few days are accepted, so a stale/dormant fund
// can't inject an old number.
async function fetchFundNavs() {
  const MAX_STALE_DAYS = 10; // reject a "latest" NAV older than this
  const cutoff = new Date(Date.now() - MAX_STALE_DAYS * 86400000)
    .toISOString()
    .slice(0, 10);
  const isins = loadFundIsins();
  if (!Object.keys(isins).length) return {};
  try {
    const list = await (
      await asfimGet({ endpoint: "counter", ordering: "-date", page_size: 20 })
    ).json();
    const latest = pickLatestTables(list && list.results);
    const dates = [...new Set([latest.daily, latest.weekly].filter(Boolean))];
    const tables = [];
    for (const date of dates) {
      try {
        const res = await asfimGet({ endpoint: "performances/export", date });
        const bytes = Buffer.from(await res.arrayBuffer());
        const table = parsePerformanceXlsx(bytes);
        // The table must be the one we asked for (its title carries the date).
        if (table && table.date === date) {
          tables.push({ date, navs: table.navs });
        } else {
          console.warn(`fetch-prices: ASFIM table ${date} unreadable.`);
        }
      } catch (e) {
        console.warn(`fetch-prices: ASFIM ${date} failed -`, e && e.message);
      }
    }
    return navsFromTables(tables, isins, cutoff);
  } catch (e) {
    console.warn("fetch-prices: ASFIM table list failed -", e && e.message);
    return {};
  }
}
// Loudly flag an OPCVM feed that stopped working. The fund NAVs used to freeze
// silently for two weeks (the API started requiring authentication and every
// request was swallowed as "carry the last NAV forward"). Returns the tickers
// that got no fresh NAV this run; sets a failing exit code when NONE did, so
// the workflow run goes red and GitHub notifies the owner.
function reportFundFeed(fundNavs, configured) {
  const missing = configured.filter((tk) => !(fundNavs && fundNavs[tk]));
  if (configured.length && missing.length === configured.length) {
    console.error(
      "::error title=OPCVM NAVs not updated::No fund NAV could be fetched " +
        "from ASFIM - fund prices are being carried forward from the last run.",
    );
    process.exitCode = 1;
  } else if (missing.length) {
    console.warn(
      `::warning title=Some OPCVM NAVs missing::${missing.join(", ")} ` +
        "got no fresh NAV from ASFIM this run (carried forward).",
    );
  }
  return missing;
}
// Matching key for an issuer name: uppercase, accents stripped, whitespace
// collapsed, and trailing legal-form suffixes (SA, S.A, S.A., SCA, SARL, SAS)
// removed. The Bourse site renames issuers this way over time (e.g. "AFMA SA"
// -> "AFMA", "CASH PLUS S.A" -> "CASH PLUS"); an exact-string match silently
// dropped every dividend of such a name. Applied to BOTH the map keys and the
// site's names, so either spelling matches.
function issuerKey(name) {
  let s = String(name || "")
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toUpperCase()
    .replace(/\s+/g, " ")
    .trim();
  let prev;
  do {
    prev = s;
    s = s
      .replace(
        /[\s,]+(S\.?\s?A\.?|S\.?C\.?A\.?|S\.?A\.?R\.?L\.?|S\.?A\.?S\.?)$/,
        "",
      )
      .trim();
  } while (s !== prev);
  return s;
}

// Load the committed issuer-name -> ticker map (public/issuer-map.json), keyed
// by issuerKey (case/suffix-insensitive). Returns {} if missing/unreadable.
function loadIssuerMap() {
  if (!existsSync(ISSUER_MAP_FILE)) return {};
  try {
    const parsed = JSON.parse(readFileSync(ISSUER_MAP_FILE, "utf8"));
    const out = {};
    for (const [name, tk] of Object.entries(parsed || {})) {
      if (name && typeof tk === "string" && tk.trim())
        out[issuerKey(name)] = tk.trim().toUpperCase();
    }
    return out;
  } catch (_e) {
    console.warn(
      "fetch-prices: issuer-map.json unreadable - dividends skipped.",
    );
    return {};
  }
}

// Parse "1 234,50 MAD" / "14,00 MAD" -> 14.0 (French decimal comma, spaces as
// thousands sep). Returns null if not a positive finite number.
function parseAmount(s) {
  const t = String(s == null ? "" : s)
    .replace(/mad/i, "")
    .replace(/\u00a0/g, " ")
    .replace(/\s/g, "")
    .replace(",", ".");
  const n = parseFloat(t);
  return isFinite(n) && n > 0 ? n : null;
}

// Fetch the Bourse de Casablanca dividend calendar and return app-shaped rows:
//   [{ ticker, issuer, amount, ex_date, pay_date, div_type }]
// Issuers absent from issuer-map.json are skipped and returned in `unmapped`.
// Best-effort: returns { rows: [], unmapped: [] } on any failure.
async function fetchDividends() {
  const empty = { rows: [], unmapped: [] };
  // Every early exit says WHY, so a silent "no mapped dividends" in the CI log
  // can be diagnosed (blocked request, page layout change, ...).
  const skip = (why) => {
    console.warn("fetch-prices: dividend calendar skipped - " + why);
    return empty;
  };
  const map = loadIssuerMap();
  if (!Object.keys(map).length) return skip("issuer-map.json empty/missing");
  let html;
  try {
    const res = await fetch(CAL_URL, {
      headers: {
        Accept: "text/html",
        "User-Agent":
          "portfolio-tracker-v2 (github actions dividend calendar refresh)",
      },
    });
    if (!res.ok) return skip("HTTP " + res.status + " " + res.statusText);
    html = await res.text();
  } catch (e) {
    return skip("request failed: " + (e && (e.cause || e.message || e)));
  }
  // The calendar lives in the Drupal settings JSON island.
  const m = html.match(
    /data-drupal-selector="drupal-settings-json"[^>]*>([\s\S]*?)<\/script>/,
  );
  if (!m)
    return skip(
      "settings JSON not found in page (" +
        html.length +
        " bytes, starts: " +
        JSON.stringify(html.slice(0, 120)) +
        ")",
    );
  let data;
  try {
    data = JSON.parse(m[1]);
  } catch (e) {
    return skip("settings JSON unparseable: " + (e && e.message));
  }
  const byYear =
    (data && data.boursenova && data.boursenova.dividendesData) || {};
  if (!Object.keys(byYear).length)
    return skip("no boursenova.dividendesData in settings JSON");
  const rows = [];
  const unmapped = new Set();
  const iso = (s) => String(s == null ? "" : s).slice(0, 10); // "...T00:00:00" -> date
  for (const yr of Object.keys(byYear)) {
    for (const r of byYear[yr] || []) {
      const issuer = String((r && r.emetteur) || "").trim();
      if (!issuer) continue;
      const ticker = map[issuerKey(issuer)];
      if (!ticker) {
        unmapped.add(issuer);
        continue;
      }
      const amount = parseAmount(r.dividende);
      const ex_date = iso(r.dateDetachement);
      const pay_date = iso(r.datePaiement);
      // Default a blank/missing type to "Ordinary" (older calendar rows sometimes
      // omit it). Trim FIRST so "  " also defaults, not just "".
      const div_type =
        String((r && r.typeDividende) || "").trim() || "Ordinary";
      if (!ex_date && !pay_date) continue; // need at least one date
      if (amount == null) continue; // skip 0,00 / unparseable amounts (not a real payout)
      rows.push({ ticker, issuer, amount, ex_date, pay_date, div_type });
    }
  }
  return { rows, unmapped: [...unmapped].sort() };
}

// Write public/dividends.json from the fetched rows. Skips writing when the
// row set is unchanged (avoids empty-diff commits). Returns true if written.
// The calendar only grows or drifts slowly; losing more than half of it in one
// run means the source page came back partial.
function dividendsShrank(count, prevCount) {
  return prevCount >= 10 && count < prevCount * 0.5;
}
function writeDividends(result) {
  if (!result || !result.rows.length) {
    console.log("fetch-prices: no mapped dividends parsed - leaving as-is.");
    return false;
  }
  const doc = {
    _kind: "casa_dividends",
    _source: "casablanca-bourse:calendrier-financier",
    _updated: new Date().toISOString(),
    _count: result.rows.length,
    _unmapped: result.unmapped, // issuers with no ticker (for the in-app matcher)
    rows: result.rows,
  };
  const json = JSON.stringify(doc) + "\n";
  if (existsSync(DIVIDENDS_OUT)) {
    try {
      const prev = JSON.parse(readFileSync(DIVIDENDS_OUT, "utf8"));
      const prevN = Array.isArray(prev.rows) ? prev.rows.length : 0;
      if (dividendsShrank(result.rows.length, prevN)) {
        console.warn(
          `fetch-prices: only ${result.rows.length} dividends vs ${prevN} before - ` +
            "looks like a partial page, leaving dividends.json as-is.",
        );
        return false;
      }
      if (
        JSON.stringify(prev.rows) === JSON.stringify(result.rows) &&
        JSON.stringify(prev._unmapped || []) === JSON.stringify(result.unmapped)
      ) {
        console.log(
          `fetch-prices: dividends unchanged (${result.rows.length} rows) - not rewriting.`,
        );
        return false;
      }
    } catch (_e) {
      /* unreadable -> overwrite */
    }
  }
  mkdirSync(dirname(DIVIDENDS_OUT), { recursive: true });
  writeFileSync(DIVIDENDS_OUT, json, "utf8");
  console.log(
    `fetch-prices: wrote ${result.rows.length} dividends (${result.unmapped.length} unmapped issuers) to public/dividends.json`,
  );
  return true;
}

// ---- Which trading day do these closes belong to? ----
// The history row must be dated by the TRADING DAY of the prices, not by the
// moment the job happens to run: GitHub starts scheduled workflows hours late
// (the 18:17 UTC run routinely starts after midnight, sometimes during the
// next session), which stamped every close with the next day, silently dropped
// Friday's close when the late run fell on a Saturday, and recorded intraday
// prices as a "close" when it ran during the session.
//
// Source of truth: each scanner row's `time` (open time of the daily bar the
// price belongs to) -> the most common UTC date across rows. `current_session`
// tells whether the market is trading right now (then the prices aren't a
// close). If the scanner omits the bar time, fall back to the clock. The CSE
// trades 09:30-15:40 Casablanca time (src/core/market-session.js), i.e.
// 08:30-14:40 UTC at UTC+1 and 09:30-15:40 UTC during Ramadan (UTC+0), and
// TradingView is 15 min delayed. So the window treated as "intraday" is a
// deliberately wide 08:30-15:50 UTC (safe in both offsets): before it the
// latest close is the previous weekday's, after it it's today's.
const SESSION_OPEN_UTC_MIN = 8 * 60 + 30;
const SESSION_CLOSED_UTC_MIN = 15 * 60 + 50;

function isoDay(d) {
  return d.toISOString().slice(0, 10);
}
/** Previous weekday (Mon -> Fri) of a Date, as YYYY-MM-DD (UTC). */
function previousWeekday(d) {
  const x = new Date(
    Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()),
  );
  do x.setUTCDate(x.getUTCDate() - 1);
  while (x.getUTCDay() === 0 || x.getUTCDay() === 6);
  return isoDay(x);
}

/**
 * Trading-session facts from a scanner payload (pure; `now` injectable).
 * Returns { day: "YYYY-MM-DD" | null, inSession: bool, source: string }.
 */
function sessionInfo(payload, now = new Date()) {
  const rows = (payload && payload.data) || [];
  const iT = COLUMNS.indexOf("time"),
    iS = COLUMNS.indexOf("current_session");
  const days = {};
  let open = 0,
    known = 0;
  for (const r of rows) {
    const d = r.d || [];
    const t = d[iT];
    if (typeof t === "number" && isFinite(t) && t > 0) {
      const k = isoDay(new Date(t * 1000));
      days[k] = (days[k] || 0) + 1;
    }
    const s = d[iS];
    if (typeof s === "string" && s) {
      known++;
      if (s === "market") open++;
    }
  }
  const best = Object.keys(days).sort(
    (a, b) => days[b] - days[a] || (a < b ? 1 : -1),
  )[0];
  const mins = now.getUTCHours() * 60 + now.getUTCMinutes();
  const weekday = now.getUTCDay() !== 0 && now.getUTCDay() !== 6;
  const clockInSession =
    weekday && mins >= SESSION_OPEN_UTC_MIN && mins < SESSION_CLOSED_UTC_MIN;
  const inSession = known ? open > known / 2 : clockInSession;
  if (best) return { day: best, inSession, source: "bar time" };
  // Clock fallback: after the close (weekday) it's today; otherwise the latest
  // close is the previous weekday's (covers pre-open, weekends). Between the
  // open and the settled close the clock can't tell which day the prices
  // belong to (closed early? not open yet?), so treat it as in session and
  // skip the row rather than risk overwriting the previous day's close.
  const day =
    weekday && mins >= SESSION_CLOSED_UTC_MIN
      ? isoDay(now)
      : previousWeekday(now);
  return { day, inSession: inSession || clockInSession, source: "clock" };
}

/**
 * Fill missing history days from previous daily bars (pure).
 *   rows       existing history rows (not mutated)
 *   prevBars   { day: { TICKER: close } }   (previousBars)
 *   idxPrev    { day: { masi, msi20 } }     (fetchIndices().prev)
 *   fundTks    Set of fund tickers (their cells are NAVs, not stock closes)
 * A day is filled when it has no row, or a row with no stock closes (e.g. one
 * that only holds a fund NAV - those cells are kept). A day that already has
 * stock closes is NEVER touched: a close recorded on the day wins.
 * Returns { rows, filled: [day] }.
 */
/**
 * Merge two { day: { TICKER: close } } backfill sources PER DAY (pure). `b`
 * wins on a ticker present in both; a ticker only one source has is kept. A
 * plain object spread would replace a whole day and drop those tickers.
 */
function mergeBars(a, b) {
  const out = {};
  for (const src of [a, b])
    for (const [day, cells] of Object.entries(src || {}))
      out[day] = { ...(out[day] || {}), ...(cells || {}) };
  return out;
}
function backfillRows(rows, prevBars, idxPrev, fundTks) {
  let out = rows.slice();
  const filled = [];
  for (const [day, closesK] of Object.entries(prevBars || {})) {
    if (!closesK || !Object.keys(closesK).length) continue;
    const existing = out.find((r) => r && r.date === day);
    const cells = (existing && existing.closes) || {};
    if (Object.keys(cells).some((tk) => !fundTks.has(tk))) continue;
    const keepFunds = {};
    for (const [tk, v] of Object.entries(cells))
      if (fundTks.has(tk)) keepFunds[tk] = v;
    const idx = (idxPrev && idxPrev[day]) || {};
    if (existing) out = out.filter((r) => r !== existing);
    out.push({
      date: day,
      masi: idx.masi ?? (existing && existing.masi) ?? null,
      msi20: idx.msi20 ?? (existing && existing.msi20) ?? null,
      closes: { ...closesK, ...keepFunds },
      backfilled: true, // reconstructed from a later run's previous bars
    });
    filled.push(day);
  }
  out.sort((a, b) => (a.date < b.date ? -1 : 1));
  return { rows: out, filled: filled.sort() };
}

/**
 * Fill null MASI / MSI20 levels on EXISTING rows from index history (pure,
 * fill-only: a recorded level is never replaced). Returns { rows, filled }.
 */
function fillIndexGaps(rows, idxByDay) {
  const filled = [];
  const out = rows.map((r) => {
    const v = r && idxByDay && idxByDay[r.date];
    if (!v) return r;
    const masi = r.masi == null && v.masi != null ? v.masi : r.masi;
    const msi20 = r.msi20 == null && v.msi20 != null ? v.msi20 : r.msi20;
    if (masi === r.masi && msi20 === r.msi20) return r;
    filled.push(r.date);
    return { ...r, masi, msi20 };
  });
  return { rows: out, filled };
}

/**
 * Which of the given trading days need the chart history (pure)?
 *   stockDays: no row, or a row with no stock closes (fund NAVs only)
 *   indexDays: a row with stock closes but a missing MASI or MSI20 level
 */
function chartGapDays(rows, tradingDays, fundTks) {
  const by = new Map((rows || []).map((r) => [r && r.date, r]));
  const stockDays = [],
    indexDays = [];
  for (const day of tradingDays) {
    const r = by.get(day);
    const hasStock =
      r && r.closes && Object.keys(r.closes).some((tk) => !fundTks.has(tk));
    if (!hasStock) stockDays.push(day);
    else if (r.masi == null || r.msi20 == null) indexDays.push(day);
  }
  return { stockDays, indexDays };
}

// How far back the chart-history backfill looks (trading days, ~4 weeks).
const CHART_LOOKBACK_BARS = 20;

/**
 * Best-effort backfill source with FULL depth: TradingView's chart history
 * (tv-chart-history.mjs). One cheap request first (the two indices) tells us
 * the real trading days of the last ~4 weeks; the full stock list is only
 * fetched if one of those days is missing from the history. Days on or after
 * the current trading day are excluded (handled by the normal path; today's
 * bar is unfinished during the session). Never throws.
 * Returns { stocks: { day: { TICKER: close } }, idx: { day: { masi, msi20 } } }.
 */
async function chartHistoryBackfill(payload, session) {
  const res = { stocks: {}, idx: {} };
  try {
    let rows = [];
    if (existsSync(HISTORY_OUT))
      rows = JSON.parse(readFileSync(HISTORY_OUT, "utf8")).rows || [];
    const fundTks = new Set(Object.keys(loadFundIsins()));
    const ref = await fetchDailyHistory(
      [INDEX_SYMBOLS.masi, INDEX_SYMBOLS.msi20],
      { bars: CHART_LOOKBACK_BARS, timeoutMs: 20000 },
    );
    if (ref.error)
      console.warn("fetch-prices: chart history (indices) -", ref.error);
    const masi = ref.bars[INDEX_SYMBOLS.masi] || [],
      msi = ref.bars[INDEX_SYMBOLS.msi20] || [];
    for (const b of masi)
      (res.idx[b.day] = res.idx[b.day] || {}).masi = b.close;
    for (const b of msi)
      (res.idx[b.day] = res.idx[b.day] || {}).msi20 = b.close;
    const days = masi.map((b) => b.day).filter((d) => d < session.day);
    if (!days.length) return res;
    const gaps = chartGapDays(rows, days, fundTks);
    if (!gaps.stockDays.length && !gaps.indexDays.length) {
      console.log(
        `fetch-prices: chart history - no gaps in the last ${days.length} trading days.`,
      );
      return res;
    }
    if (gaps.indexDays.length)
      console.log(
        "fetch-prices: chart history - index levels missing on",
        gaps.indexDays.join(", "),
      );
    if (!gaps.stockDays.length) return res;
    console.log(
      "fetch-prices: chart history - missing days",
      gaps.stockDays.join(", "),
    );
    const want = new Set(gaps.stockDays);
    const syms = ((payload && payload.data) || [])
      .map((r) => r.s)
      .filter(Boolean);
    const all = await fetchDailyHistory(syms, { bars: CHART_LOOKBACK_BARS });
    if (all.error)
      console.warn("fetch-prices: chart history (stocks) -", all.error);
    for (const [sym, list] of Object.entries(all.bars)) {
      const s = String(sym).split(":").pop().toUpperCase();
      const tk = TV_TICKER_ALIAS[s] || s;
      for (const b of list)
        if (want.has(b.day))
          (res.stocks[b.day] = res.stocks[b.day] || {})[tk] = b.close;
    }
  } catch (e) {
    console.warn("fetch-prices: chart history skipped -", e && e.message);
  }
  return res;
}

// Append the trading day's closes + index levels to public/price-history.json
// as ONE row per date (latest wins), pruned to HISTORY_MAX_ROWS. Public data
// only - no transactions, nothing personal. This is what the app replays
// against the (local) transaction ledger to draw the value-over-time curve.
function appendHistory(records, indices, fundNavs, session) {
  const info = session || sessionInfo(null);
  // Prices taken while the market is open aren't a close: don't record them
  // (a later post-close run writes the real one). Fund NAVs below still apply.
  const skipStocks = info.inSession;
  if (skipStocks)
    console.log(
      "fetch-prices: market in session - not recording intraday prices as a close.",
    );
  const today = info.day; // the TRADING day of these prices
  if (!skipStocks)
    console.log(
      `fetch-prices: history row dated ${today} (from ${info.source}).`,
    );
  const closes = {};
  for (const r of records) if (r.price != null) closes[r.ticker] = r.price;

  let hist = { _kind: "casa_price_history", rows: [] };
  if (existsSync(HISTORY_OUT)) {
    try {
      const prev = JSON.parse(readFileSync(HISTORY_OUT, "utf8"));
      if (prev && Array.isArray(prev.rows)) hist = prev;
    } catch (_e) {
      /* unreadable -> start fresh */
    }
  }
  const rowsBefore = JSON.stringify(hist.rows); // to skip no-op rewrites below
  // One row per date: drop any existing same-day row, then append the fresh one
  // (today's stock closes + index levels). Fund NAVs are placed separately, on
  // their OWN pricing date, below.
  if (!skipStocks) {
    // Keep any fund NAVs already placed on this date (they're dated by ASFIM,
    // independently), then replace the stock closes + index levels.
    const prevRow = hist.rows.find((r) => r && r.date === today);
    const fundTks = new Set(Object.keys(loadFundIsins()));
    const keep = {};
    if (prevRow && prevRow.closes)
      for (const [tk, v] of Object.entries(prevRow.closes))
        if (!(tk in closes) && fundTks.has(tk)) keep[tk] = v;
    hist.rows = hist.rows.filter((r) => r && r.date !== today);
    // A failed index fetch gives null: keep a level an earlier run already
    // recorded for this day instead of blanking it.
    hist.rows.push({
      date: today,
      masi: indices.masi ?? (prevRow && prevRow.masi) ?? null,
      msi20: indices.msi20 ?? (prevRow && prevRow.msi20) ?? null,
      // stocks first, then kept fund cells: same key order as a row written
      // the usual way, so an unchanged row serializes identically
      closes: { ...closes, ...keep },
    });
  }

  // Place each OPCVM fund NAV on ITS OWN date (from ASFIM), not on `today`.
  // Weekly funds (HEBDOMADAIRE) price ~once/week, so the latest NAV belongs on
  // its real pricing day - stamping it on `today` mis-dated it (a Mon NAV would
  // land on Thu) and made the curve look frozen. We find-or-create the row for
  // the NAV's date and set the close there; the app carries it forward to the
  // days in between. Only writes if the value actually changed for that date.
  let fundApplied = 0;
  for (const [tk, info] of Object.entries(fundNavs || {})) {
    const vl = info && info.vl;
    const navDate = info && info.date;
    if (!(typeof vl === "number" && isFinite(vl) && vl > 0) || !navDate)
      continue;
    let row = hist.rows.find((r) => r && r.date === navDate);
    if (!row) {
      // NAV date has no row yet (e.g. a Fri pricing day the workflow didn't run):
      // create a minimal row so the fund value is recorded on the correct day.
      row = { date: navDate, masi: null, msi20: null, closes: {} };
      hist.rows.push(row);
    }
    if (!row.closes) row.closes = {};
    if (row.closes[tk] !== vl) {
      row.closes[tk] = vl;
      fundApplied++;
    }
  }

  // BACKFILL from the previous daily bars: if an earlier trading day has no
  // row (or a row with no stock closes - e.g. one that only holds a fund NAV),
  // reconstruct it from close[k]. Fills gaps a long run of delayed jobs left
  // behind; never overwrites a day that already has stock closes.
  if (session && (session.prevBars || session.idxHist)) {
    // Index levels: scanner previous bars win over chart history (both are
    // TradingView's closes; the scanner is the documented source).
    const idxAll = {
      ...(session.idxHist || {}),
      ...((indices && indices.prev) || {}),
    };
    const r = backfillRows(
      hist.rows,
      session.prevBars || {},
      idxAll,
      new Set(Object.keys(loadFundIsins())),
    );
    hist.rows = r.rows;
    for (const day of r.filled)
      console.log(`fetch-prices: backfilled missing history day ${day}.`);
    const g = fillIndexGaps(hist.rows, idxAll);
    hist.rows = g.rows;
    if (g.filled.length)
      console.log(
        "fetch-prices: filled missing index levels on",
        g.filled.join(", "),
      );
  }

  hist.rows.sort((a, b) => (a.date < b.date ? -1 : 1));
  if (hist.rows.length > HISTORY_MAX_ROWS)
    hist.rows = hist.rows.slice(hist.rows.length - HISTORY_MAX_ROWS);
  // Only rewrite the file when a row actually changed. Bumping _updated on an
  // otherwise identical file made every extra cron slot (and every in-session
  // run) commit + redeploy for nothing.
  if (JSON.stringify(hist.rows) === rowsBefore) {
    console.log("fetch-prices: history unchanged - not rewriting.");
    return;
  }
  hist._updated = new Date().toISOString();
  hist._count = hist.rows.length;

  mkdirSync(dirname(HISTORY_OUT), { recursive: true });
  writeFileSync(HISTORY_OUT, JSON.stringify(hist) + "\n", "utf8");
  const fundCount = Object.keys(fundNavs || {}).length;
  console.log(
    `fetch-prices: history now ${hist.rows.length} daily rows ` +
      `(masi=${indices.masi}, msi20=${indices.msi20}, ` +
      `${fundCount} funds seen, ${fundApplied} NAV cells set).`,
  );
}

// A scan returning far fewer stocks than the last run is a partial response,
// not a wave of delistings: writing it would drop those stocks' prices and
// their history row. Below this share of the previous count, abort.
const MIN_SCAN_SHARE = 0.8;
function scanLooksTruncated(count, prevCount) {
  return prevCount > 0 && count < prevCount * MIN_SCAN_SHARE;
}
// Stock records in the previous prices.json (fund NAV records excluded).
function previousStockCount() {
  try {
    if (!existsSync(OUT)) return 0;
    const prev = JSON.parse(readFileSync(OUT, "utf8"));
    const funds = new Set(Object.keys(loadFundIsins()));
    let n = 0;
    for (const r of prev.records || []) if (r && !funds.has(r.ticker)) n++;
    return n;
  } catch (_e) {
    return 0;
  }
}
async function main() {
  let payload;
  try {
    payload = await fetchScan();
  } catch (e) {
    console.error("fetch-prices: request failed -", e.message);
    process.exit(1); // fail the CI step; the app keeps its previous prices.json
  }
  const records = toRecords(payload);
  if (!records.length) {
    console.error(
      "fetch-prices: no records parsed - aborting (not overwriting)",
    );
    process.exit(1);
  }
  const prevStocks = previousStockCount();
  if (scanLooksTruncated(records.length, prevStocks)) {
    console.error(
      `fetch-prices: only ${records.length} stocks vs ${prevStocks} last run - ` +
        "looks like a truncated scan, aborting (not overwriting)",
    );
    process.exit(1);
  }

  // Always append today's daily history row (stock closes + index levels +
  // OPCVM fund NAVs). Runs even when prices.json is unchanged, since a new DATE
  // is a new curve point. Index and fund fetches are best-effort (a failure
  // just omits those values; the value curve still works and carries forward).
  const [indices, fundNavs, dividends] = await Promise.all([
    fetchIndices(),
    fetchFundNavs(),
    fetchDividends(),
  ]);
  reportFundFeed(fundNavs, Object.keys(loadFundIsins()));
  const sess = sessionInfo(payload);
  // Full-depth backfill source (best-effort, see chartHistoryBackfill); the
  // scanner's own two previous bars still work if the chart feed is down.
  const chart = await chartHistoryBackfill(payload, sess);
  appendHistory(records, indices, fundNavs, {
    ...sess,
    // scanner previous bars win on overlap (documented source; equal anyway)
    prevBars: mergeBars(chart.stocks, previousBars(payload)),
    idxHist: chart.idx,
  });
  // Refresh the dividend calendar (public/dividends.json) in the same run. The
  // app upserts it into its calendar on load; best-effort, never blocks prices.
  try {
    writeDividends(dividends);
  } catch (e) {
    console.warn("fetch-prices: writeDividends failed -", e && e.message);
  }

  // Add OPCVM fund NAVs to prices.json as {ticker, price} records, so the app's
  // "Fetch latest" button updates fund prices in POSITIONS (M[ticker].price) the
  // same way it does stocks. Without this, funds only reached price-history.json
  // (the value curve) and the Funds table kept showing a stale NAV. applyTvRec
  // writes price for any ticker already in the master (our funds are), and omits
  // category, so manual fund categorisation is preserved.
  //
  // CARRY-FORWARD: if ASFIM is briefly unreachable, fetchFundNavs returns fewer
  // (or no) funds. We MUST NOT drop the funds from prices.json in that case -
  // that would blank out fund positions until ASFIM recovers. So for any
  // configured fund missing from this run, reuse its price from the PREVIOUS
  // prices.json. This keeps every configured fund present every run.
  let prevFundPrice = {};
  if (existsSync(OUT)) {
    try {
      const prev = JSON.parse(readFileSync(OUT, "utf8"));
      for (const r of prev.records || [])
        if (r && r.ticker) prevFundPrice[r.ticker] = r.price;
    } catch (_e) {
      /* ignore */
    }
  }
  const fundTickers = Object.keys(loadFundIsins());
  const fundRecords = [];
  for (const ticker of fundTickers) {
    const info = (fundNavs || {})[ticker];
    let price = info && info.vl;
    if (!(typeof price === "number" && isFinite(price) && price > 0)) {
      // No fresh NAV this run -> carry forward the last known price.
      price = prevFundPrice[ticker];
    }
    if (typeof price === "number" && isFinite(price) && price > 0)
      fundRecords.push({ ticker, price });
  }
  const allRecords = records.concat(fundRecords);

  const doc = {
    _source: "tradingview:morocco + asfim:opcvm",
    _fetched: new Date().toISOString(),
    _count: allRecords.length,
    records: allRecords,
  };
  const json = JSON.stringify(doc, null, 1) + "\n";

  // Skip writing when only the timestamp would change, so CI doesn't create an
  // empty-diff commit. Compare the full `records` payload (stocks + funds).
  if (existsSync(OUT)) {
    try {
      const prev = JSON.parse(readFileSync(OUT, "utf8"));
      const same = JSON.stringify(prev.records) === JSON.stringify(allRecords);
      if (same) {
        console.log(
          `fetch-prices: ${allRecords.length} records, unchanged - not rewriting.`,
        );
        return;
      }
    } catch (_e) {
      /* unreadable previous file -> just overwrite */
    }
  }
  mkdirSync(dirname(OUT), { recursive: true });
  writeFileSync(OUT, json, "utf8");
  console.log(
    `fetch-prices: wrote ${allRecords.length} records ` +
      `(${records.length} stocks + ${fundRecords.length} funds) to public/prices.json`,
  );
}

// Exported for tests (test/fetch-prices.test.js) - pure, no network.
export {
  FIELD_MAP,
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
};

// Run only when executed directly (`node scripts/fetch-prices.mjs`, as the
// workflow does) - importing the module from a test must not hit the network.
if (
  process.argv[1] &&
  resolve(process.argv[1]) === fileURLToPath(import.meta.url)
)
  main();
