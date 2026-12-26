# Portfolio Tracker v2 (Casablanca / MAD)

A client-side Casablanca Stock Exchange portfolio tracker: positions with FIFO
cost basis, broker fees, capital-gains & dividend tax, a valuation/signal engine,
a fee-aware rebalance helper, a multi-year dividend calendar **and forecast**,
monthly expenses with savings pots, and a Moroccan salary calculator. It runs
**entirely in the browser** on `localStorage` — no server, no accounts. Your
transactions never leave the device. The only network calls are fetching two
**same-origin, public-data** files the site publishes (`prices.json`, `price-history.json`); price data is refreshed
by a scheduled GitHub Action, not by the browser.

Live site: https://mehdizle.github.io/portfolio_tracker_v2/

---

## Highlights

- **Tested, modular financial core** — all fee/tax/FIFO/forecast math lives in
  pure ES modules under `src/core/`, unit-tested with Vitest and gated in CI.
- **Integer-cents precision** — money is rounded to whole centimes at defined
  boundaries, eliminating floating-point drift.
- **CI: tests + lint + security scan** — every PR runs the full Vitest suite
  (`ci.yml`), ESLint + Prettier (`lint.yml`), and CodeQL; the push-to-main
  `deploy.yml` runs tests **before** build/deploy, so a financial-core regression
  can't reach production. (`main` is intentionally **not** a protected branch:
  on a personal repo the scheduled data bots must push to `main`, which a
  required-check gate would block — so the gate is advisory via visible PR
  checks rather than enforced.)
- **Lint + format** — ESLint (flat config, scope-aware: `src/core` strict as ES
  modules, the shared-scope `js/*.js` UI linted with `no-undef` off) and Prettier,
  both wired into CI. The first-pass warning backlog has been cleared to **zero**,
  so every rule is now **error-level** — CI's lint job fails on any new violation.
  `npm run lint` / `npm run format`.
- **Content-Security-Policy** — a strict CSP meta tag (`script-src 'self'` only:
  no third-party script origin, no `unsafe-inline` for scripts; Highcharts is
  bundled from npm) hardens the many `innerHTML` sinks;
  works because the app uses `data-act` delegation, not inline handlers.
- **Optional encrypted backups** — AES-GCM (WebCrypto) with a password;
  plaintext stays the default.
- **Delegated event handling** — no inline `onclick`/`onerror`. Elements declare
  `data-act="fnName"` / `data-args="..."` and one document-level listener in
  `09-boot.js` dispatches them (CSP-friendly, CodeQL-clean).
- **Schema registries + consistency guards** — transaction / pending / master
  fields are declared once (`src/core/*-schema.js`) and drive CSV export/import,
  the forms, and the master-import mapping. A connection manifest
  (`src/core/connection-manifest.js`) + `test/connections.test.js` fail CI if a
  field loses its HTML input, a price-view isn't refreshed by `render()`, or a
  data-save doesn't refresh the KPI row — catching "added X but forgot to wire Y".
- **Signal engine** — a sector-weighted, missing-data-resilient composite score
  (valuation, quality, growth-blend, FCF yield, dividend, timing, peer-relative)
  with per-sector fair-value anchors and buy/sell targets, plus signal-outcome
  tracking that scores past Buy/Hold/Sell calls vs a same-date benchmark.
- **Signal Scorecard (rolling)** — grades every call on every call date, not
  one start date: each call is judged on its own window, from the call date to
  the horizon you pick after it (1 month, 3 months, 6 months or 1 year), against the
  average name called the same day, with a hit rate per bucket and per ticker,
  and an optional call-date range. Calls come from the trail this browser
  records and, for dates before it starts, **estimated calls** rebuilt every 5th
  trading day from the daily price history (`src/core/signal-scorecard.js`):
  that day's close goes into today's metrics (P/E, P/B, PEG, EV/EBITDA and
  yield rescaled to the old price, 52-week range rebuilt from the history) and
  runs through the real engine. They use today's fundamentals, so they know
  about earnings published later; the tab labels them and they can be switched
  off. Settings persist in `casa_scorecard_opts_v1`.
- **Automated daily prices (hands-off)** — a scheduled GitHub Action
  (`fetch-prices.yml` → `scripts/fetch-prices.mjs`) pulls Casablanca prices +
  fundamentals from TradingView's public scanner each weekday after close and
  commits two public files: `public/prices.json` (latest snapshot the "Fetch
  latest" button imports) and `public/price-history.json` (one dated row per
  trading day: every ticker's close + the MASI and MASI-20 index levels). No
  browser CORS wall (the fetch runs server-side in CI), no auth, no scraping.
- **Value-over-time curve + benchmark** — the "Portfolio Value Over Time" chart
  is **recomputed** in the browser from your LOCAL transaction ledger × the
  public daily price history (`src/core/value-history.js`), rebased to a 0%
  return axis so you can compare it against **MASI or MASI-20** (selectable). The
  curve is dense and gap-free regardless of when you last opened the app, and it
  needs no stored snapshots. Transactions stay local; only public prices live in
  the repo. The chart uses a real date axis, a green/red area that fades toward
  the zero line, a dot on the latest point, a crosshair and a hover card (date,
  portfolio and benchmark return), all colored from the theme.
- **Target-weight rebalance engine** — a model-portfolio approach
  (`src/core/portfolio-model.js`, tested): each eligible name gets a target
  weight from its **attractiveness** (factor score × discount-to-fair-value ×
  conviction, **risk-adjusted by volatility** computed from the daily price
  history), clamped by hard sector + single-name caps via capped water-filling.
  It then compares those targets to your actual holdings and emits the concrete
  **buys and sells** that close the gap — whole-share, fee/tax-aware, sharing the
  execution cost engine. Sells are triggered by Sell-rating, trading above fair
  value, or (optionally) drifting past target; buys close positive drift and can
  **average down** into a sound holding below your cost. Caps are hard and a
  **minimum-attractiveness bar** means it will deliberately **hold cash** rather
  than deploy into something unattractive. A persisted slider still tilts between
  value and diversification, plus controls for cash reserve, risk-adjust on/off,
  and trim-winners tolerance. The tab also shows a **projected-portfolio readout**
  (invested / cash% / weighted attractiveness / weighted vol), **sector / cycle /
  style mix bars**, a **model-vs-actual** table where each name is clickable
  (full detail) and **pinnable** to a manual target weight, a **"wanted but not
  bought"** list explaining why a targeted name got no buy, and **tax-lot-aware
  trims** (sell PEA lots first, then highest-cost Regular lots, to minimise the
  capital-gains hit).
- **Per-order broker fees (split-aware)** — Attijari-style courtage has a
  per-order minimum. When one order fills in several executions, each fill is a
  separate transaction sharing an **Order ID**; the fee engine charges the
  courtage minimum once per order. Order ID is a real, persisted, CSV-round-tripped
  field (auto-assigned at pending creation).
- **IPO subscription fees** — tick **IPO?** on a buy (transaction or pending
  order) and the offering's commissions replace the broker's normal fees,
  whatever the broker. The default is 0.6% intermediation + 0.2% settlement +
  0.1% exchange, plus VAT on each line, with no minimum and no fixed fee; it
  matches real 2026 IPO statements (LPH, NRJ) to the centime. The rates are
  editable in **Data → Fees → IPO subscription fees** in case an offering
  differs. IPO buys are tagged **IPO** in the ledger, and their fee tooltip
  shows the IPO lines. The flag is ignored on sells, dividends and funds, and
  round-trips through CSV as `ipo`. A manual Total TTC still overrides it.
- **Casablanca session tracker** — a "Market" button opens a live popup showing
  the current CSE phase (Group 1 continuous vs Group 3 fixing), what's passed and
  what's next, in Africa/Casablanca time regardless of the viewer's timezone.
- **Ticker logos (auto-fetched, SVG + PNG, offline)** — every ticker shows a
  deterministic colored monogram, upgraded to a real logo when one is present. A
  **weekly** GitHub Action (`fetch-logos.yml` → `scripts/fetch-logos.mjs`)
  auto-downloads each Casablanca equity's vector logo from TradingView's public
  CDN into `public/logos/CSEMA/` (overwrite-if-changed, server-side in CI); you
  can still drop your own file in to override. The **browser** makes no external
  logo calls.
- **Positions: group by sector + sector pie** — a Group/Ungroup toggle (sector
  header rows with per-sector totals) that persists, and a Dashboard sector pie.
  Clicking a stock's ticker opens the full company detail (the same view as
  clicking a name in the Signals tab).

---

## Dividends: calendar, smart import & forecast

The Dividends tab is the most feature-rich area.

- **Dividend calendar** (`casa_divcal_v1`) — per-event records:
  `ticker, issuer, amount (per share), ex_date, pay_date, div_type`.
- **Automatic calendar feed** — the daily price job publishes
  `public/dividends.json` (the Bourse de Casablanca calendar, all years). On
  load the app merges it into your calendar with the same upsert as a manual
  import, so new and updated dividends appear without pasting. Issuers that
  don't map to a ticker are listed in the Data tab's issuer matcher.
- **Smart-merge import (upsert)** — importing the calendar **adds** new events,
  **updates** ones whose amount/date changed, and **never deletes** prior years.
  Identity is `ticker + ex-date + type`, so an **Ordinary and an Exceptional
  dividend on the same date are kept as two distinct events** (a common
  Casablanca pattern that the old identity silently dropped). Re-importing a
  corrected year is safe and idempotent — no duplicates. This replaced the old
  Replace/Append modes.
- **Multi-year forecast** (`src/core/dividend-forecast.js`) — a **reference
  estimate**, built per ticker from calendar history:
  - **Payment slots**: events are grouped by their ordinal position in the year
    (1st, 2nd, … payment), so a quarterly/semi-annual payer keeps each payment
    at its own month instead of collapsing into one blob.
  - **Level + gentle trend**: each slot projects a recency-weighted average of
    up to 5 recent years (the newest year counts the most, decaying linearly
    further back — a 5-year-old data point barely moves the number) nudged by
    a trend clamped to ±10%/yr — robust to a one-off spike or dip on thin data,
    while a deep calendar smooths noise without lagging behind a real,
    recent step-change.
  - **Only Ordinary dividends** feed the forecast (Exceptional = one-off).
  - **Lapsed payers are dropped**: a ticker that paid nothing this year or last
    year is treated as having stopped and is not forecast.
  - **Current-year gap-fill**: for a past-paying ticker with no announced payment
    yet this year, the still-upcoming payments are forecast; already-passed or
    already-recorded payments are not re-injected.
  - **Split-inconsistency flag**: a ticker whose Ordinary/Exceptional split
    changes year-to-year (e.g. SALAFIN) gets a `⚠ split` badge, because its
    ordinary-only projection may look like a jump — an informational data hint.
  - The reference table shows history (recent years inline, older in a tooltip),
    projected per-share (with a per-slot calculation tooltip), method, a
    consistency chip, expected month(s), and **Est. Income net of dividend tax**
    on held shares (with a gross → fees → tax → net tooltip).
- **Dashboard KPIs** — "Income · next year" (next calendar year's total),
  "Received this year" (dynamic), "YTD Yield", and "Next-year Yield" feed off the
  same forecast. The Dashboard "Upcoming Dividends" card, the Dashboard Income
  outlook (next 90 days / 12 months) and the Dividends-tab "Income · next 90d"
  share one computation: announced payments plus forecast fill-ins on shares
  eligible at the ex-date, including payments from the last 30 days that aren't
  recorded yet, so they always agree. Each recorded dividend counts once:
  "Received" covers dividends dated today or earlier; a recorded one dated in
  the future counts as expected, through its calendar entry, until its date.
  A dividend you validate from Pending becomes a normal transaction (it is not
  flagged "auto", so "Clear auto-added dividends" leaves it alone).
- **Adding a calendar dividend goes to Pending** — the ticker **＋** link and
  the **+ Add** button (Dividends tab and the Dashboard "Upcoming Dividends"
  card) stage the dividend in **Pending**, one item per account holding shares
  before the ex-date, with the ex-date and eligible shares kept. It becomes a
  transaction when you validate it there once it's paid. A dividend already
  recorded or pending is skipped and shows **⏳ pending** / **⏳ In Pending**.
  With no eligible shares, the Pending form opens prefilled (action **DIV**)
  so you can set the quantity. Editing a pending dividend keeps its ex-date.
- **Dashboard hero totals** - "Total Portfolio" = held market value + cash
  available + the cash reserved for **pending buy orders** (counted at their
  fee-inclusive cost until they fill, so an IPO subscription doesn't vanish from
  your total while its shares aren't held yet); "Total if sold" adds the same
  reserved cash to net-if-sold. Cash Available still shows the reduced cash.

---

## Architecture

```
index.html                 HTML shell. Loads the Vite entry (CSP: scripts from self only).
styles.css                 All styles (imported by the entry, fingerprinted by Vite).
public/                    Static files copied verbatim to the site root by Vite.
  logos/                   Per-ticker logos (SVG/PNG), by exchange or flat.
    CSEMA/                 Casablanca logos (auto-fetched weekly), e.g. CSEMA/ATW.svg.
  prices.json              Latest TradingView snapshot (public; committed by CI).
  price-history.json       Daily closes + MASI/MSI20 levels, one row/date (public; CI).
src/
  main.js                  Vite entry: imports css, Highcharts, core-bridge, then the UI bundle.
  vendor-highcharts.js     Bundles Highcharts (+ more, accessibility) from npm; sets the global.
                           Vite emits it as its own chunk (cached across app updates).
  core-bridge.js           Sets globalThis.__core BEFORE the UI bundle evaluates.
  core/                    *** PURE, TESTED CORE (ES modules, via __core) ***
    money.js               integer-cents rounding helpers
    fees.js                brokerage / PEA / OPCVM / VAT fee engine
    tax.js                 capital-gains + dividend tax, divRate
    fifo.js                computeRow + FIFO engine (uses money/fees/tax)
    config.js              fee/broker/tax default parameters (incl. IPO subscription fees)
    backup-crypto.js       AES-GCM backup encryption (WebCrypto)
    txn-schema.js          transaction/pending field registry + CSV helpers
    master-schema.js       master-list import registry (TV + OPCVM) + calendar shape
    plan-apply.js          savings-pots recurring-cost -> log recompute (pure)
    connection-manifest.js declared field/render/save connections (CI-checked)
    sector-icon.js         sector -> icon mapping (distinct, tested)
    market-session.js      CSE trading-phase schedule/classify (pure logic)
    divcal-merge.js        dividend-calendar smart-merge (upsert) logic
    dividend-forecast.js   multi-year, slot-based dividend forecast
    value-history.js       recompute the value-over-time curve (ledger x price history)
    signal-math.js         signal-engine scoring primitives (soft/num/growth/fcfy)
    signal-scorecard.js    Signal Scorecard: rolling forward-horizon grading, same-day
                           benchmark, as-of metrics for estimated past calls
    portfolio-model.js     target-weight rebalance engine (vol, attractiveness,
                           capped weights + pins, trade planner, tax-lot trims,
                           skipped-reasons, portfolio readout)
  app-core.generated.js    UI bundle (git-ignored; produced by scripts/concat.mjs)
scripts/concat.mjs         Concatenates the js/ UI files into the UI bundle.
scripts/fetch-prices.mjs   CI price fetcher: TradingView -> prices.json + price-history.json
scripts/fetch-logos.mjs    CI logo fetcher (weekly): TradingView CDN -> public/logos/CSEMA/*.svg
scripts/tv-chart-history.mjs  full daily-close history via TradingView's chart websocket (backfill source)
scripts/asfim-tables.mjs   reads ASFIM's published daily/weekly performance tables (.xlsx) for OPCVM NAVs
scripts/certs/             public intermediate CA cert the price job needs for the dividend-calendar site
js/                        UI layer (rendering, forms, tabs). Delegates all
                           fee/tax/FIFO/forecast math to src/core via __core.
                           Each file owns one concern; shared cross-cutting
                           pieces (tooltips, modals/ticker-badge, fee config,
                           signals presentation) have their own module instead
                           of living inside whichever feature needed them first.
  01-core.js               globals, persistence, escapeHtml, SEED/master data,
                           money/pct/cls/pctOf formatters, isOpcvm/isOpcvmTxn,
                           saved-indicator, date utils
  01b-tooltip.js           the whole tooltip system: trusted-content registry
                           (tipRef/__TIP), the hover engine (#__qtip, sanitizer),
                           and the shared tipHead/tipRow/tipNote/tipRule builders
  01c-ui-kit.js            shared widgets: in-app modal dialogs (appConfirm/
                           appPrompt/appFillDialog) and the ticker-badge widget
                           (monogram + logo fallback, LOGO_DIRS/LOGO_EXTS)
  02b-fees.js              fee/broker/dividend-tax CONFIG (FP/FP_PEA/BROKERS/
                           DIVTAX), defaults sourced from __core.defaults so
                           there is one copy of each default, not two
  02-compute.js            computeRow/runFIFO bridge to the core (cached),
                           heldSharesOf, sumValueByField (shared aggregation)
  03-signals.js            valuation & signal engine (scores, fair value, targets)
  03b-signals-ui.js        Signals-tab presentation: factor tooltips, Top Buys /
                           Top Sector / Top Headroom widgets, renderSignals(),
                           and the Signal Scorecard (daily snapshot, estimated
                           past calls, rolling-horizon grading UI)
  04-render.js             dashboard KPIs/hero, positions (group-by-sector,
                           badges), charts, sector pie, tax/concentration summary
  05-rebalance.js          rebalance engine UI (gathers candidates+vol, calls
                           portfolio-model, "why" tooltips, pins) + stock detail
  06-transactions.js       the transactions ledger table + its fee/tax tooltips,
                           and the shared Add-Transaction/Add-Pending form logic
                           (live total calc, OPCVM kind-badge detection)
  06b-import.js            fee-tax (DIVTAX) year editor, txn-edit state, downloadable templates
  06c-backup.js            backup/restore (APP_LS_KEYS), auto-dividends, value-over-time chart
  06d-pending.js           pending orders (Order IDs), indicators, range bar,
                           draft-selected-buys flow
  06e-dividends.js         dividend feature: estimate math, income dashboard,
                           calendar grid, multi-year forecast table
  06f-theme.js             light/dark theme tokens + #themeToggle (extracted from 06b-import)
  06g-opcvm-import.js      OPCVM performance-file import (native xlsx reader; extracted from 06b-import)
  06h-fund-match.js        ASFIM fund-to-ISIN matching + live NAV (extracted from 06b-import; ASFIM's API now needs a login, so it reports 'unavailable')
  06i-fee-panel.js         editable broker-fee + dividend-tax (TPCVM) panel (extracted from 06b-import)
  06j-positions-edit.js    positions edit: price/hide-closed/group-by-sector + window handlers (extracted from 06b-import)
  06k-price-import.js      TradingView paste + "Fetch latest" prices.json import (extracted from 06b-import)
  06l-csv-import.js        transaction CSV import/export (schema-driven; extracted from 06b-import)
  06m-divcal-import.js     dividend-calendar smart-merge import + issuer matcher/resolver (extracted from 06b-import)
  06n-data-health.js       auto-onboarding of new tickers (IPOs) from prices.json + the holdings data check
  07-expenses.js           monthly expenses + savings pots (car/other planners)
  08-salary.js             salary calc, stock categories (import/export + in-app dropdown editor), cash ledger
  09b-market-session.js    Casablanca Stock Exchange live session-phase widget
  09c-debug.js             diagnostics export (#debugExport): read-only state snapshot + self-audit health checks
  09-boot.js               a11y tab-list nav + the data-act delegated dispatcher
test/                      Vitest suite (see "Tests" below)
  fixtures/synthetic.json  synthetic transactions/master/config for tests
.github/
  workflows/deploy.yml                push to main: test -> build -> deploy to Pages (self-healing lockfile)
  workflows/ci.yml                    PR verification: test + build (no deploy)
  workflows/lint.yml                  PR: ESLint (all rules error-level, fail on any) + Prettier check (report-only)
  workflows/dependabot-auto-merge.yml auto-merges green patch/minor + GitHub-Actions-major Dependabot PRs
  workflows/fetch-prices.yml          weekday cron (+ 2 Saturday backfill runs): fetch prices + dividend calendar -> commit public JSON -> trigger deploy
  workflows/fetch-logos.yml           weekly cron: fetch ticker logos -> commit SVGs -> trigger deploy
  dependabot.yml                      grouped weekly dependency PRs (npm + GitHub Actions)
eslint.config.js             ESLint flat config (scope-aware: core strict, UI shared-scope)
.prettierrc.json             Prettier formatting rules
.editorconfig / .gitattributes  editor defaults + LF normalization
```

### The core vs. UI split (why it's safe)

The financial math is implemented **once**, in `src/core/`, as pure functions
with no globals — so it is unit-testable. The large UI layer (`js/`) keeps its
original shared-scope structure, but its fee/tax/FIFO/forecast functions are thin
wrappers that call the core via `globalThis.__core` (populated by `core-bridge.js`
before the UI bundle runs). This gives a tested, single-source engine without
rewriting the UI's hundreds of call sites.

The `js/` files are concatenated into `src/app-core.generated.js` (git-ignored)
by `scripts/concat.mjs`, in the fixed order declared by its `files` array
(currently 28 files: the numbered `01`–`09` modules plus their lettered splits -
`01b`/`01c`, `02b`, `03b`, `06b`–`06n`, `09b`/`09c` - each one a single, cohesive
concern). **Edit the numbered source files, never the generated bundle**, and
if you add/rename/remove a `js/*.js` file, update `concat.mjs`'s `files` array
and `test/connections.test.js`'s file lists to match.

---

## Automated price data (how it works)

Prices and the value-over-time curve are **hands-off** — you don't need to keep
the app open or paste anything.

1. **Fetch (server-side, weekdays).** `.github/workflows/fetch-prices.yml` runs
   on a cron with several slots after the CSE close (15:47, 18:17, 20:17 and
   23:17 UTC Mon–Fri, plus 02:17 UTC the next morning), because GitHub often
   starts scheduled runs hours late; the extra slots are no-ops once the day's
   close is recorded. Two weekly **Saturday** runs (15:47 and 20:17 UTC, the
   second a backup) are a safety net (see "backfill" below). It also runs on demand from the
   Actions tab. It runs `scripts/fetch-prices.mjs`, which POSTs to TradingView's
   public scanner — the same request the `tradingview-screener` library makes,
   no auth, no scraping, and no browser CORS wall because it runs in CI.
   **OPCVM fund NAVs** come from ASFIM's published "Tableaux des performances"
   (`scripts/asfim-tables.mjs`): the newest daily table (daily funds) and the
   newest weekly table (every fund, priced on Fridays), matched by the ISINs in
   `public/fund-isins.json`. They are the public downloads on asfim.ma, read
   through its own `/api/fundshare.php` proxy; ASFIM's Fundshare API itself
   needs a login since December 2026 (the app used to call it and silently kept
   old prices for two weeks). If no fund NAV can be fetched, the run still
   commits the stock data, then **turns red** so GitHub notifies you; if only
   some funds are missing it logs a warning. The browser's "Match Funds"
   search still points at the Fundshare API, so it shows an "unavailable"
   message; track a new fund by adding its ISIN to `public/fund-isins.json`.
   Field choices are deliberate (and locked by `test/tv-fields.test.js`): the
   **52-week** low/high (`price_52_week_*`, not the all-time `Low.All`/`High.All`),
   **net** debt/EBITDA derived as `net_debt / ebitda` (the scanner's
   `total_debt_to_ebitda_fq` is gross debt; when EBITDA ≤ 0 it's sent as an
   explicit null that clears any stale stored value),
   P/B on **latest-quarter** book so it agrees with BVPS, and **TTM** revenue.
   FCF per share is **TTM when published, else the last fiscal year** (many
   Casablanca names report semi-annually and get no TTM figure); FY values are
   tagged and shown as "(last FY)". FCF is ignored for banks, insurers and REITs,
   where it isn't a meaningful measure.
   Yield, ROE and EPS growth are stored as decimals.
2. **Commit the public files.** The script writes `public/prices.json` (the
   latest snapshot) and appends one dated row to `public/price-history.json`
   (every ticker's close + the MASI and MASI-20 levels, one row per trading day,
   capped at ~3 years). It also refreshes `public/dividends.json` from the
   Bourse de Casablanca dividend calendar, mapping issuer names to tickers via
   `public/issuer-map.json`. That site omits an intermediate TLS certificate, so
   the step passes the public intermediate in `scripts/certs/` to Node
   (`NODE_EXTRA_CA_CERTS`). Certificate checks stay on; see
   `scripts/certs/README.md`. If the calendar step fails, the log says why.
   The workflow commits whichever files changed and then dispatches
   `deploy.yml` (a `GITHUB_TOKEN` commit doesn't trigger other workflows'
   `push` events, so the deploy is triggered explicitly).
3. **The browser reads them.** The "Fetch latest" button in the Data tab imports
   `prices.json` through the **same** `applyTvRec` pipeline as a manual paste
   (so nulls are skipped and categories are never touched: neither the file nor
   a paste sets them, TradingView's sector is kept only as a hint); manual
   paste remains the fallback if the file is missing/stale. The "Portfolio Value
   Over Time" chart reads `price-history.json` and recomputes your curve locally.
4. **New tickers onboard themselves.** The fetch covers the whole Casablanca
   market, so a new listing (IPO) is in `prices.json` from its first trading
   day. On every page load, and whenever you add a transaction or pending order,
   `js/06n-data-health.js` matches your stock tickers against it with no click
   needed. A ticker with no record gets one, using the TradingView company name
   and **no category** (TradingView's sectors don't map cleanly onto yours).
   A ticker with no market price, or still valued at the trade price the add
   form used as a stand-in, gets the full record. Complete tickers are only
   **gap-filled**, so missing fields are added and nothing is overwritten.
   **Names fill themselves too:** on every page load, and whenever the feed or a
   paste is applied, every stock in the master list with no real name (missing,
   or just the ticker, e.g. a listing whose first feed rows had no company)
   takes the TradingView company name. This covers all stocks, not only the
   ones you trade, and a name you typed is never replaced. The add-transaction and add-pending forms also fill the
   **Name** box from the same file when you type a ticker the app doesn't know
   yet. A
   **Data check** box under the dashboard warning lists held stocks that are
   still incomplete: trade-price valuation, category/cycle/style not set, no
   52-week range or fundamentals yet, missing from today's feed, or no logo
   file yet. The diagnostics export includes the same check
   (`held_stocks_data_complete`).

Because the curve is recomputed from the public daily history × your local
ledger, it is complete and gap-free no matter when you open the app, and it
starts collecting from the first day the fetch workflow ran (there is no
back-fill of dates before that). The benchmark line (MASI / MASI-20) needs **two
or more** dated rows before it can draw. Each row is dated by the **trading day**
the prices belong to (TradingView's daily-bar time), not by when the job ran,
so a late run can't mis-date or drop a close, and a run that lands during the
next session doesn't record intraday prices as a close. Every run also
**backfills** missed days: each run compares the last ~4 weeks of real trading
days against TradingView's **chart history** (`scripts/tv-chart-history.mjs`, an
undocumented websocket feed, best-effort) and fills any day with no row or a
missing MASI/MSI20 level (rows marked `backfilled: true`), never overwriting a
recorded close. So the weekly Saturday runs rebuild any part of the week that
delayed jobs missed. If the chart feed is unavailable, the scanner's two
previous daily bars still cover the last three trading days. A run whose scan
returns under 80% of the last run's stocks aborts without writing (a partial
response), a failed index fetch keeps a MASI/MSI20 level already recorded for
that day, and a dividend calendar that lost more than half its rows is left
as-is. GitHub pauses scheduled workflows after
~60 days of no repo activity, so a very long absence can stop collection until
the next push or manual run.

---

## Tests

Run with `npm test` (Vitest). A failing test blocks deploy.

```
core.test.js                 money, fees, tax, FIFO scenarios
reference.test.js            runs a backup through the core: consistency + totals snapshot
consistency.test.js          cross-path number locks (rebalance == execution, projected == recorded)
txn-roundtrip.test.js        transaction CSV export -> import preserves every field
pending-roundtrip.test.js    pending -> transaction carries every field (incl. the IPO flag); a validated
                             pending dividend is a normal (not "auto") transaction
master-import.test.js        TradingView/OPCVM import field coverage
engine-improvements.test.js  FCF factor, growth blend, signal-outcome aggregation
plan-apply.test.js           savings-pots recurring-cost recompute (live core)
connections.test.js          connection-manifest checker + no-hardcoded-CSV-column guard
sector-icon.test.js          every sector maps to a distinct, non-default icon
market-session.test.js       CSE trading-phase boundary classification
divcal-merge.test.js         calendar upsert: add / update / keep old years / Ord+Exc same date
dividend-forecast.test.js    slots, level+trend, current-year gap-fill, lapsed payers, split flag, tax-net income
signal-scorecard.test.js     rolling horizon grading (each call on its own window), same-day
                             benchmark + hit rate, waiting/date filter, as-of metric rescaling
                             for estimated calls, weekly thinning, per-ticker summary
value-history.test.js        holdings/cost-basis-as-of-date, value curve, carry-forward,
                             lifetime-return line (== dashboard KPI), benchmark rebasing
portfolio-model.test.js      rebalance engine: volatility (weekly-fund spacing),
                             capped target weights, pinned overrides, trade
                             planning, DCA, cash-idle, tax-lot trim order,
                             skipped-reasons, projected-portfolio readout (incl. trim
                             proceeds left as cash)
asfim-tables.test.js         OPCVM NAV tables: zip + xlsx reader, ISIN/VL parsing, newest-table and
                             stale-NAV rules
backup-crypto.test.js        encrypted-backup round-trip, wrong-password, tamper, 600k
                             iterations, old 250k backups still restore, bounded count
ipo-fees.test.js             IPO subscription fees match real statements to the centime (LPH, NRJ),
                             any broker; ignored on sells/funds; manual total wins; CSV round-trip
tv-fields.test.js            TradingView metric meaning/units on both paths: 52-wk (not all-time)
                             range, NET debt/EBITDA (derived), latest-quarter P/B, TTM revenue,
                             %->decimal scaling, paste K/M/B suffixes, TTM->FY FCF fallback,
                             FCF red flag skipped for banks/insurers/REITs, dividend-calendar
                             issuer matching that ignores legal suffixes (SA, S.A., SCA...),
                             history rows dated by the trading day (late runs, weekends, in-session),
                             backfill of missed days + index gaps (previous bars / chart history),
                             per-day merge of backfill sources, truncated-scan and shrinking
                             dividend-calendar guards, logo SVGs rejected if not static artwork
tv-chart-history.test.js     TradingView chart websocket protocol: message framing, ws frames, bars->closes
onboarding.test.js           new-ticker (IPO) onboarding: record creation, trade-price stand-in
                             replaced by any real price, fill-only refresh, missing or ticker-only
                             name filled from the company on every apply (typed names kept), clearable stale
                             net-debt, data-completeness issue codes
ui-smoke.test.js             loads the real concatenated UI bundle in jsdom: boots without
                             throwing, publishes data-act handlers to window, survives
                             seeded + corrupt localStorage (first automated UI-layer coverage),
                             drives the Data-tab category dropdown editor end to end, and
                             checks the dashboard Cash Available adds an "initial" balance
                             and skips trades dated before it; Enter on a focused Cancel
                             cancels, move-to-Pending keeps IPO/order-id, bulk Validate
                             opens one fill dialog at a time; the hero's Total Portfolio keeps
                             cash reserved for a pending (IPO) buy in the total; the value
                             history chart draws from snapshot data; the Expected Income by
                             Month chart only has columns for months with dividends
```

---

## Editing and deploying

You do **not** need Node locally — GitHub Actions builds and tests everything.

1. Edit a `js/0X-*.js` (UI) or `src/core/*.js` (math) file.
2. If you changed a `js/` file, regenerate the bundle (`npm run concat`) — or
   just let CI do it; the `build` step runs `concat` before Vite.
3. Commit / push to `main` (or open a PR — `ci.yml` + `lint.yml` + CodeQL run on
   PRs so you can see green before merging).
4. On push to `main`, Actions runs **tests first**; if they pass it builds and
   deploys to Pages. Watch the Actions tab, then hard-refresh (Ctrl+Shift+R).

### Dependencies & the self-healing lockfile

Dependencies are minimal: the app's only runtime npm dependency is **Highcharts**
(bundled by Vite, so Dependabot tracks it); the rest is vanilla JS. Dev tooling: **Vite** (build) and **Vitest** (tests).

- The CI install step runs `npm install --legacy-peer-deps --ignore-scripts`
  (`--legacy-peer-deps` works around a current npm/arborist peer-resolution
  crash on Vite's optional peers; `--ignore-scripts` means dependency install
  scripts never run in CI, and none of the dependencies needs one)
  and, if that regenerated `package-lock.json`, **commits the refreshed lockfile
  back to `main`**. So a version bump self-heals instead of failing the build.
  CI itself never depends on the committed lockfile being fresh — it regenerates
  each run; the committed copy exists mainly so Dependabot's npm updater works.
- Dev tooling now also includes **ESLint**, **Prettier**, and **jsdom** (for the
  UI smoke tests), alongside Vite and Vitest.
- **Dependabot** opens one grouped PR per week for npm and one for GitHub Actions.
  `dependabot-auto-merge.yml` auto-merges them once CI is green — patch/minor for
  any ecosystem, and **major** bumps for GitHub Actions only (npm majors wait for
  manual review). The job itself waits for the PR's `verify` and `lint` checks
  to pass on the PR's head commit and then merges; GitHub's own `--auto` merge
  isn't used because `main` has no required checks, so it would merge before
  CI ran. It triggers on `pull_request` (the explicit `permissions` give a
  Dependabot PR a write token): GitHub blocks `pull_request_target` by default
  in public repos since 2026-12-02. After merging it dispatches `deploy.yml`,
  because a merge made with the workflow's own token doesn't trigger it.

### Pinned versions

- Highcharts **13.1.1** (`package.json` dependency, bundled by Vite; Dependabot
  updates it with the other npm packages, majors left for manual review)
- Vite **8.x**, Vitest **5.x** (`package.json` devDependencies; exact versions
  move weekly via Dependabot)
- Node **≥ 22.12.0** (required by Vitest 5; CI runs Node 22)

### One-time repo setup

- **Settings → Pages → Source = "GitHub Actions"**.
- If the web uploader hides the `.github/` dotfolder, use **Add file → Create new
  file** and type the full path (e.g. `.github/workflows/deploy.yml`).

---

## Local development (optional, needs Node ≥ 22.12)

```
npm install
npm test           # run the test suite (Vitest): core + UI smoke
npm run test:watch
npm run lint       # ESLint (all rules error-level; any violation fails CI)
npm run format     # Prettier --write (or format:check to report only)
npm run dev        # concat + Vite dev server
npm run build      # concat + production build into dist/
```

---

## Encrypted backups

On **Backup**, leaving the password blank (or cancelling the prompt) produces a
normal unencrypted JSON backup. Entering a password produces an AES-GCM-encrypted
envelope (key derived with PBKDF2-SHA256 at **600,000 iterations**, OWASP's
current minimum; backups made with the earlier 250,000 still restore, since the
count is stored in the file); **restore** auto-detects it and asks for the password. There is no
password recovery — if you forget it, that backup cannot be restored. Encrypted
v2 backups are not readable by v1.

**What a backup contains (and doesn't).** A backup is deliberately kept to your
**private, non-reconstructable data**: transactions, pending orders, master list
(names/categories/ISIN and the _latest_ per-ticker price/fundamentals), dividend
calendar, fees/tax config (incl. IPO fees), brokers, expenses, salary, cash, issuer aliases, and
theme. Two large, repo-derivable caches are **excluded** so the file stays small
and private-only:

- `casa_snapshots_v1` — the old value-over-time snapshot series. The value curve
  is now recomputed from the public daily price history, so it's redundant.
- `casa_signal_hist_v1` — the signal-call trail: one row per tracked ticker per
  day (engine rating + that day's public price), up to ~20k rows / a few MB. It's
  a computed cache of public data, so it doesn't belong in a personal backup.

Both stay in `localStorage` on your device (so on-device charts and signal
outcomes are unaffected); they're just not written into the export. On a fresh
device, the value curve rebuilds from the repo price history. The recorded
signal trail does not (only this browser knew what the engine said each day):
it starts again from the first day you open the app, and until then the Signal
Scorecard fills older dates with **estimated** calls rebuilt from the price
history (see "Signal Scorecard" above).
Restoring an **older** backup that still contains these keys simply repopulates
the caches — nothing breaks across versions.
**Restore replaces** your current data: app data the backup doesn't contain is
cleared (the theme is kept), and only the app's own `casa_` keys are written. If
writing fails part-way (e.g. the browser's storage quota), everything is rolled
back to how it was before the restore.

---

## Ticker logos

Every ticker shows a small badge. By default it's a deterministic colored
monogram (initials on a stable per-ticker color) — always available, offline,
private. Real logos are **kept up to date automatically**, and you can also drop
your own in. See `public/logos/README.md` for the full details.

- **Auto-fetched weekly.** `.github/workflows/fetch-logos.yml` runs
  `scripts/fetch-logos.mjs` on a weekly cron (so a new listing gets its logo
  within a week of TradingView publishing one): it reads each Casablanca ticker's
  `logoid` from TradingView's public scanner and downloads the matching vector
  logo from `s3-symbol-logo.tradingview.com/<logoid>.svg` into
  `public/logos/CSEMA/<KEY>.svg`. It **overwrites only when the SVG changed** (so
  a brand refresh or a wrong logo self-corrects, with no commit churn) and
  **never deletes** a logo it couldn't refresh. An SVG containing anything but
  static artwork (scripts, event handlers, links, external references, embedded
  HTML) is **rejected**, because files under `logos/` are served from the app's
  own origin. This is the same server-side/CI
  posture as the price fetcher — the **browser** never calls TradingView.
- **Manual override / funds.** Drop an **SVG (preferred) or PNG** into
  `public/logos/`. For each ticker the badge tries, in order, the exchange
  subfolders in `LOGO_DIRS` (currently `CSEMA`) then the flat `logos/` root,
  **`.svg` before `.png`**; first match wins, else the monogram stays. The
  fetcher only writes `CSEMA/<KEY>.svg`, so OPCVM **funds** (not on TradingView)
  and any flat/`.png` drop-in are yours to hand-maintain.
- File name = the ticker, uppercased, non-alphanumerics → `_`. Examples:
  `CSEMA/ATW.svg`, `CSEMA/ATJ_ACT.svg`, or flat `NKL.png`.
- Vite copies `public/` to the site root; served at
  `/portfolio_tracker_v2/logos/...`. There are **no external logo requests from
  the browser**.
- To add another market, add its folder name to `LOGO_DIRS` in `js/01c-ui-kit.js`.

The fallback is delegated and CodeQL-safe: the `<img>` src is rebuilt from a
sanitized key + constant dir/extension tables (never from raw DOM text), and an
`error` listener walks the candidate list before revealing the monogram.

---

## Stock categories

Categories (sector / economic cycle / asset style) are entered manually, not from
TradingView, and feed the signal engine's peer sets and the rebalance
diversification. In **Data → Import Stock Categories** you can:

- **Set categories (in-app)** — below the import buttons, every stock with a
  missing category, economic cycle or asset style is listed automatically
  (held names first, with the TradingView sector as a hint), each with three
  dropdowns. The options are the standard values plus every value you already
  use; _Other…_ adds a new one. **Show all stocks** lets you change any stock.
  **Save** goes through the same path as an import, so edits persist across
  reloads and are included in backups. A newly onboarded ticker (e.g. an IPO)
  appears here on its own.
- **Export categories** — download your current categories as a CSV
  (`Ticker,Company Name,Category,Economic Cycle,Asset Style`), edit, and re-import.
  This doubles as the template.
- **Import** — a row updates that ticker's category/cycle/style; tickers not in
  the file keep their existing category.
- **Clear categories** — after a confirmation, removes the category, cycle and
  style of every ticker you imported or set (there is no built-in default set;
  export first to keep a copy).

---

## Data and privacy

All data is stored in the browser's `localStorage`. Unencrypted backups are plain
JSON — use encrypted backups if the file may leave your device.

**Nothing you enter is sent anywhere.** The app's only network calls are
outbound _reads_: two **same-origin, public** files
the site itself publishes (`prices.json`, `price-history.json`). It makes no
outbound request that carries your data. Those price files are produced by a
scheduled GitHub Action running server-side (`scripts/fetch-prices.mjs`) — the
browser only fetches the already-published result. The price history in the repo
is **public market data only** (closes + MASI/MSI20 index levels); it contains
no transactions and nothing personal. Your transactions exist solely in
`localStorage` and in backup files you download yourself.
