// 06c-backup.js - split from 06-features.js (backup/restore, auto-dividends, snapshots/history, txn multi-select). Shared scope.
// ---------- full-state backup / restore ----------
const APP_LS_KEYS = [
  "casa_portfolio_txns_v1",
  "casa_fees_v1",
  "casa_fees_pea_v1",
  "casa_fees_ipo_v1",
  "casa_divtax_v1",
  "casa_master_v1",
  "casa_divcal_v1",
  "casa_theme_v1",
  // casa_snapshots_v1 intentionally NOT backed up: the value-over-time curve is
  // now recomputed from the repo-hosted daily price history x your (local)
  // transactions, so stored snapshots are redundant and needn't travel in the
  // backup. (The backup loop below also excludes it explicitly.)
  "casa_pending_v1",
  "casa_salary_v1",
  "casa_expenses_v1",
  "casa_categories_v1",
  "casa_opcvm_isin_map_v1",
  "casa_opcvm_updated_v1",
  "casa_opcvm_updated_kind_v1",
  "casa_rebalance_v1",
  "casa_issuer_aliases_v1",
  "casa_cash_v1",
  "casa_brokers_v1",
  // casa_signal_hist_v1 intentionally NOT backed up: it's a per-ticker-per-day
  // cache of engine ratings + public prices (up to 20k rows, ~MBs), all
  // reconstructable from the repo's daily price history going forward. Keeping
  // it out of the backup keeps the file small and limited to private data.
  // (The backup loop above also excludes it explicitly.)
  "casa_order_seq_v1",
  "casa_group_sector_v1",
];
let _backupBusy = false;
document.getElementById("backupAll").onclick = async () => {
  // Guard against a double-click starting two backups. It is reset in the
  // finally below - ONLY when this run actually finishes (success, error, or
  // cancelled prompt) - so it can never get stuck true and it never resets
  // early on a blind timer while the password prompt is still open (the old
  // 1.5s timer caused intermittent "nothing happens" behaviour).
  if (_backupBusy) return;
  _backupBusy = true;
  try {
    takeSnapshot(true);
    const dump = {
      _app: "casa_portfolio_tracker",
      _version: 2,
      _exported: new Date().toISOString(),
      data: {},
    };
    for (let n = 0; n < localStorage.length; n++) {
      const k = localStorage.key(n);
      if (
        k &&
        k.indexOf("casa_") === 0 &&
        k !== "casa_last_backup_v1" &&
        k !== "casa_snapshots_v1" && // redundant: recomputed from repo history
        k !== "casa_signal_hist_v1" && // computed cache (engine ratings/day) +
        // public daily prices - all reconstructable from the repo price history
        // going forward, so it's excluded to keep backups small & private-only.
        k !== "casa_carPlanCollapsed_v1" &&
        k !== "casa_incCollapsed_v1" &&
        k !== "casa_last_tab_v1" &&
        k !== "casa_last_app_v1"
      ) {
        const v = localStorage.getItem(k);
        if (v != null) dump.data[k] = v;
      }
    }
    APP_LS_KEYS.forEach((k) => {
      if (dump.data[k] == null) {
        const v = localStorage.getItem(k);
        if (v != null) dump.data[k] = v;
      }
    });
    // v2: optional password encryption is OPT-IN via the "Encrypt" checkbox next
    // to the Backup button. Unchecked (default) = plain, one-click backup with
    // NO prompt. Checked = prompt for a password and produce an AES-GCM envelope
    // that restore auto-detects. Cancelling/blanking the prompt when checked
    // falls back to a plaintext backup rather than doing nothing.
    let payloadObj = dump;
    let suffix = "";
    const wantEncrypt = !!(document.getElementById("backupEncrypt") || {})
      .checked;
    if (wantEncrypt) {
      const pass = await appPrompt(
        "Enter a password to ENCRYPT this backup (leave blank to save it unencrypted).",
        "",
        { inputType: "password", title: "Encrypt backup" },
      );
      if (pass && String(pass).length > 0) {
        payloadObj = await __core.backupCrypto.encryptBackup(
          dump,
          String(pass),
        );
        suffix = "_encrypted";
      }
    }
    // Encrypted envelope -> compact; plaintext -> lightly indented for readability.
    const blob = new Blob([JSON.stringify(payloadObj, null, suffix ? 0 : 1)], {
        type: "application/json",
      }),
      url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download =
      "portfolio_backup_" +
      (() => {
        const d = new Date();
        const pad = (n) => String(n).padStart(2, "0");
        return (
          d.getFullYear() +
          "-" +
          pad(d.getMonth() + 1) +
          "-" +
          pad(d.getDate()) +
          "_" +
          pad(d.getHours()) +
          pad(d.getMinutes())
        );
      })() +
      suffix +
      ".json";
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    URL.revokeObjectURL(url);
    try {
      localStorage.setItem("casa_last_backup_v1", new Date().toISOString());
    } catch (e) {}
    showBackupAge();
  } catch (err) {
    toast("Backup failed: " + (err && err.message ? err.message : err), "err");
  } finally {
    _backupBusy = false;
  }
};
document.getElementById("restoreAll").onchange = (e) => {
  const f = e.target.files[0];
  if (!f) return;
  const rd = new FileReader();
  rd.onload = async () => {
    try {
      let dump = JSON.parse(rd.result);
      // v2: if this is an encrypted backup envelope, prompt for the password
      // and decrypt before proceeding. Plaintext backups skip this untouched.
      if (__core.backupCrypto.isEncryptedBackup(dump)) {
        const pass = await appPrompt(
          "This backup is encrypted. Enter its password to restore.",
          "",
          { inputType: "password", title: "Encrypted backup" },
        );
        if (pass == null || pass === "")
          throw new Error("Restore cancelled (no password).");
        dump = await __core.backupCrypto.decryptBackup(dump, String(pass));
      }
      if (!dump || dump._app !== "casa_portfolio_tracker" || !dump.data)
        throw new Error("Not a valid backup file.");
      var APP_SCHEMA = 2;
      var fileV = typeof dump._version === "number" ? dump._version : 1;
      if (
        fileV > APP_SCHEMA &&
        !(await appConfirm(
          "This backup was made by a NEWER version of the app (schema v" +
            fileV +
            " > v" +
            APP_SCHEMA +
            "). Some fields may not import correctly. Continue anyway?",
        ))
      )
        return;
      if (
        !(await appConfirm(
          "Restore this backup? It REPLACES current data, but portfolio-value snapshots are MERGED so no history is lost.",
        ))
      )
        return;
      // Merge snapshots (union by date) so switching browsers/files never loses value history.
      let mergedSnaps = null;
      try {
        const local = JSON.parse(
          localStorage.getItem("casa_snapshots_v1") || "[]",
        );
        const incoming = JSON.parse(dump.data["casa_snapshots_v1"] || "[]");
        const byDate = {};
        [...local, ...incoming].forEach((s) => {
          if (s && s.date) byDate[s.date] = s;
        });
        mergedSnaps = Object.values(byDate).sort((a, b) =>
          a.date < b.date ? -1 : 1,
        );
      } catch (e) {}
      // Restore EVERY app key present in the backup (future-proof), not just a
      // fixed list; only this app's "casa_" keys are written. App keys the
      // backup doesn't have are cleared, so the result really REPLACES the
      // current data (the theme is a display preference and is kept).
      const incomingKeys = Object.keys(dump.data).filter(
        (k) =>
          k.startsWith("casa_") &&
          (typeof dump.data[k] === "string" || dump.data[k] == null),
      );
      const toClear = APP_LS_KEYS.filter(
        (k) => k !== "casa_theme_v1" && dump.data[k] == null,
      );
      // Remember the current values so a failure part-way (e.g. storage quota)
      // rolls back to the state before the restore instead of a mix of both.
      const touched = [...new Set([...incomingKeys, ...toClear])];
      if (mergedSnaps) touched.push("casa_snapshots_v1");
      const before = {};
      touched.forEach((k) => (before[k] = localStorage.getItem(k)));
      try {
        incomingKeys.forEach((k) => {
          if (dump.data[k] != null) localStorage.setItem(k, dump.data[k]);
        });
        toClear.forEach((k) => localStorage.removeItem(k));
        if (mergedSnaps)
          localStorage.setItem(
            "casa_snapshots_v1",
            JSON.stringify(mergedSnaps),
          );
      } catch (writeErr) {
        touched.forEach((k) => {
          try {
            if (before[k] == null) localStorage.removeItem(k);
            else localStorage.setItem(k, before[k]);
          } catch (_e) {}
        });
        throw new Error(
          "could not write the backup (" +
            (writeErr && writeErr.message) +
            "); your previous data was kept.",
          { cause: writeErr },
        );
      }
      toast("Backup restored (value history merged). Reloading.", "ok");
      setTimeout(() => location.reload(), 200);
    } catch (err) {
      toast("Restore failed: " + err.message, "err");
    }
  };
  rd.readAsText(f);
  // Reset so picking the same file again (e.g. after a wrong password) fires
  // the change event.
  e.target.value = "";
};

// (removed redundant tipBox engine \u2014 unified #__qtip handles all data-tip)

// ---------- auto-add dividends from calendar (ex-date aware) ----------
// Eligibility: net shares held STRICTLY BEFORE the ex-date. Sell on/before ex-date => not eligible.
// Eligibility per user's rule: you receive the dividend on shares held through the day
// BEFORE the ex-date. So a BUY counts only if strictly before ex-date; a SELL removes
// shares if it happens ON or BEFORE the ex-date (selling on ex-date = NOT eligible).
function heldBefore(ticker, pea, exDateISO) {
  let q = 0;
  for (const t of TXNS) {
    if (t.ticker !== ticker) continue;
    if (!!t.pea !== !!pea) continue;
    if (t.action === "BUY") {
      if (t.date < exDateISO) q += t.qty; // bought before ex-date -> eligible
    } else if (t.action === "SELL") {
      if (t.date <= exDateISO) q -= t.qty; // sold on/before ex-date -> not eligible
    }
  }
  return q > 1e-9 ? q : 0; // never negative
}
const DIV_MATCH_WINDOW_DAYS = 14; // same dividend won't recur at same amount within ~2 weeks
function daysBetween(a, b) {
  return Math.abs((new Date(a) - new Date(b)) / 86400000);
}
document.getElementById("autoDiv").onclick = () => {
  const cal = DIVCAL.filter((d) => d.pay_date && (d.ex_date || d.pay_date));
  const accounts = [false, true]; // Regular, PEA
  let added = 0,
    matched = 0,
    exact = 0,
    pended = 0;
  const matchNotes = [];
  for (const d of cal) {
    const exd = d.ex_date || d.pay_date;
    for (const pea of accounts) {
      const sh = heldBefore(d.ticker, pea, exd);
      if (sh <= 1e-9) continue;
      // Look for an EXISTING DIV of same ticker + same amount + same account within a \u00B1window.
      // This catches a manual entry whose date differs slightly from the official pay date.
      const amt = +(+d.amount).toFixed(4);
      let hit = null;
      for (const t of TXNS) {
        if (t.action !== "DIV") continue;
        if (t.ticker !== d.ticker) continue;
        if (!!t.pea !== !!pea) continue;
        if (+(+t.price).toFixed(4) !== amt) continue;
        if (daysBetween(t.date, d.pay_date) <= DIV_MATCH_WINDOW_DAYS) {
          hit = t;
          break;
        }
      }
      if (hit) {
        // Already recorded (possibly with a slightly-off date) -> correct the date, don't duplicate.
        if (hit.date !== d.pay_date) {
          matchNotes.push(
            d.ticker +
              " " +
              (pea ? "(PEA) " : "") +
              hit.date +
              " \u2192 " +
              d.pay_date,
          );
          hit.date = d.pay_date;
          matched++;
        } else {
          exact++;
        }
        // enrich with ex-date/eligibility for the tooltip, and mark reconciled
        hit.exDate = exd;
        if (hit.eligBasis == null) hit.eligBasis = sh;
        hit.reconciled = true;
        continue;
      }
      // Also check PENDING for an already-staged matching dividend (avoid dup there too)
      const pendHit = PENDING.some(
        (o) =>
          o.action === "DIV" &&
          o.ticker === d.ticker &&
          !!o.pea === pea &&
          +(+o.price).toFixed(4) === amt &&
          daysBetween(o.date, d.pay_date) <= DIV_MATCH_WINDOW_DAYS,
      );
      if (pendHit) continue;
      // Only act once the EX-DATE has PASSED (you've actually qualified). A future ex-date
      // means you haven't locked in the dividend yet (could still buy/sell) -> skip for now.
      if (daysUntil(exd) > 0) continue;
      if (daysUntil(d.pay_date) > 0) {
        // Ex-date passed but pay date still future -> owed but not received -> stage in PENDING.
        PENDING.push({
          date: d.pay_date,
          ticker: d.ticker,
          action: "DIV",
          qty: +sh.toFixed(4),
          price: d.amount,
          pea: pea,
          broker: pea ? "attijari" : "saham",
          auto: true,
          exDate: exd,
          eligBasis: sh,
        });
        pended++;
      } else {
        // Pay date reached/passed -> record as a real transaction.
        TXNS.push({
          date: d.pay_date,
          ticker: d.ticker,
          action: "DIV",
          qty: +sh.toFixed(4),
          price: d.amount,
          pea: pea,
          broker: pea ? "attijari" : "saham",
          auto: true,
          exDate: exd,
          eligBasis: sh,
        });
        added++;
      }
    }
  }
  saveTxns(TXNS);
  savePending();
  let msg = "";
  if (added) msg += "\u2705 Recorded <b>" + added + "</b> paid dividend(s). ";
  if (pended)
    msg +=
      "\u23F3 Staged <b>" +
      pended +
      "</b> not-yet-paid dividend(s) in Pending. ";
  if (matched)
    msg += "\uD83D\uDD01 Corrected date on <b>" + matched + "</b> existing. ";
  if (exact) msg += exact + " already matched. ";
  if (!added && !pended && !matched && !exact)
    msg = "No eligible dividends found for your holdings.";
  document.getElementById("editHint").innerHTML = msg;
  render();
  renderPending();
};

document.getElementById("clearAutoDiv").onclick = async () => {
  const n = TXNS.filter((t) => t.auto).length;
  if (n === 0) {
    document.getElementById("editHint").textContent =
      "No auto-added dividends to clear.";
    return;
  }
  if (
    !(await appConfirm(
      "Remove all " +
        n +
        " auto-added dividend row(s)? Your manually-entered transactions are kept.",
    ))
  )
    return;
  TXNS = TXNS.filter((t) => !t.auto);
  saveTxns(TXNS);
  document.getElementById("editHint").innerHTML =
    "\u2705 Cleared <b>" + n + "</b> auto-added dividend(s).";
  render();
};

// ---------- portfolio value history (snapshots) ----------
let CH_history = null;
function loadSnapshots() {
  const s = localStorage.getItem("casa_snapshots_v1");
  if (s == null) return [];
  const parsed = safeParseLS("casa_snapshots_v1", s, null, "Value history");
  return Array.isArray(parsed.value) ? parsed.value : [];
}
function saveSnapshots(a) {
  if (safeSetItem("casa_snapshots_v1", JSON.stringify(a))) markSaved();
}
function currentTotals() {
  const { pos } = runFIFO();
  const arr = Object.values(pos);
  return arr.reduce(
    (a, p) => ({
      val: a.val + p.value,
      real: a.real + p.realized,
      div: a.div + p.divs,
      life: a.life + p.lifetime,
      inv: a.inv + (p.held > 0 ? p.invested : 0),
    }),
    { val: 0, real: 0, div: 0, life: 0, inv: 0 },
  );
}
function takeSnapshot(auto) {
  const t = currentTotals();
  const today = new Date().toISOString().slice(0, 10);
  let snaps = loadSnapshots();
  // one snapshot per day \u2014 overwrite same-day
  snaps = snaps.filter((s) => s.date !== today);
  let bankedTot = 0,
    netXfer = 0;
  try {
    if (typeof eLoad === "function") {
      eLoad();
      const bk = eBucketTotals().banked;
      bankedTot = Object.values(bk).reduce((a, b) => a + b, 0);
      netXfer = eCompute().netMDtoBT;
    }
  } catch (e) {}
  snaps.push({
    date: today,
    value: +t.val.toFixed(2),
    invested: +t.inv.toFixed(2),
    realized: +t.real.toFixed(2),
    dividends: +t.div.toFixed(2),
    lifetime: +t.life.toFixed(2),
    banked: +bankedTot.toFixed(2),
    netXfer: +netXfer.toFixed(2),
  });
  snaps.sort((a, b) => (a.date < b.date ? -1 : 1));
  saveSnapshots(snaps);
  if (!auto) {
    document.getElementById("snapNote").textContent =
      "Snapshot saved for " + today + ".";
    renderHistory();
  }
  return snaps;
}
// Cached daily price+index history (public/price-history.json). Loaded once,
// lazily; a re-render after it arrives redraws the recomputed curve. null =
// not yet loaded; false = load failed/absent (fall back to snapshot chart).
let PRICE_HISTORY = null;
let _priceHistLoading = false;
function loadPriceHistory() {
  if (PRICE_HISTORY !== null || _priceHistLoading) return;
  _priceHistLoading = true;
  fetch("price-history.json", { cache: "no-store" })
    .then((r) => (r.ok ? r.json() : null))
    .then((doc) => {
      PRICE_HISTORY =
        doc && Array.isArray(doc.rows) && doc.rows.length ? doc : false;
      _priceHistLoading = false;
      try {
        renderHistory();
      } catch (_e) {}
      // The Signal Scorecard grades calls from this history: redraw it if it
      // was opened before the file arrived.
      try {
        const scv = document.getElementById("signalOutcomes");
        if (scv && scv.classList.contains("active")) renderSignalOutcomes();
      } catch (_e) {}
    })
    .catch(() => {
      PRICE_HISTORY = false;
      _priceHistLoading = false;
    });
}
// Shared accessor so other modules (e.g. the Signals outcome panel) can use the
// loaded daily price history. Returns the doc, or null if not (yet) loaded.
function getPriceHistory() {
  return PRICE_HISTORY && PRICE_HISTORY.rows ? PRICE_HISTORY : null;
}

function renderHistory() {
  loadPriceHistory();
  // Prefer the RECOMPUTED curve (dense, gap-free, benchmarked) when the daily
  // price history is available; otherwise fall back to the sparse snapshot chart.
  if (
    PRICE_HISTORY &&
    typeof __core !== "undefined" &&
    __core.valueHistory &&
    typeof TXNS !== "undefined"
  ) {
    if (renderHistoryRecomputed()) return;
  }
  renderHistorySnapshots();
}

// ---------- shared look for the value-over-time chart ----------
// "#rrggbb" -> "rgba(r,g,b,a)" (theme colors are hex). Pure string work, so it
// needs no Highcharts API at build time.
function _rgba(hex, a) {
  const m = /^#([0-9a-f]{3}|[0-9a-f]{6})$/i.exec(String(hex).trim());
  if (!m) return hex;
  const n = parseInt(m[1].length === 3 ? m[1].replace(/./g, "$&$&") : m[1], 16);
  return "rgba(" + [n >> 16, (n >> 8) & 255, n & 255, a].join(",") + ")";
}
// Vertical fade used under the line: strong at the line, almost clear at 0.
function _histFade(color, lineAlpha, baseAlpha, lineAtTop) {
  const a = lineAtTop ? [lineAlpha, baseAlpha] : [baseAlpha, lineAlpha];
  return {
    linearGradient: { x1: 0, y1: 0, x2: 0, y2: 1 },
    stops: [
      [0, _rgba(color, a[0])],
      [1, _rgba(color, a[1])],
    ],
  };
}
// "YYYY-MM-DD" -> UTC timestamp (the chart uses a real time axis).
function _histTs(iso) {
  const p = String(iso).split("-");
  return Date.UTC(+p[0], +p[1] - 1, +p[2]);
}
// Hover card: date header, then one row per series (colored dot, name, value).
// signColors: color area-series values green/red by sign (the portfolio line).
function _histTooltip(fmt, signColors) {
  const posC = themeColor("success");
  const negC = themeColor("error");
  return {
    shared: true,
    useHTML: true,
    backgroundColor: "transparent",
    borderWidth: 0,
    shadow: false,
    padding: 0,
    formatter() {
      const rows = this.points
        .filter((p) => p.y != null)
        .map((p) => {
          const bySign = signColors && p.series.type === "area";
          const col = bySign ? (p.y >= 0 ? posC : negC) : p.color;
          return (
            '<div style="display:flex;justify-content:space-between;' +
            'align-items:center;gap:16px;margin-top:4px">' +
            '<span style="color:var(--text2)">' +
            '<span style="display:inline-block;width:8px;height:8px;' +
            "border-radius:50%;margin-right:6px;background:" +
            col +
            '"></span>' +
            escapeHtml(p.series.name) +
            '</span><b style="color:' +
            col +
            '">' +
            fmt(p.y) +
            "</b></div>"
          );
        })
        .join("");
      return (
        '<div style="background:var(--panel2);border:1px solid var(--border);' +
        "border-radius:10px;padding:8px 12px;min-width:170px;font-size:12px;" +
        'box-shadow:0 8px 22px rgba(0,0,0,.35)">' +
        '<div style="color:var(--text);font-weight:700">' +
        Highcharts.dateFormat("%a %e %b %Y", this.x) +
        "</div>" +
        rows +
        "</div>"
      );
    },
  };
}
// Options shared by the recomputed curve and the snapshot fallback.
function historyChartBase() {
  const tx2 = themeColor("text2");
  const grid = themeColor("border");
  return {
    chart: {
      backgroundColor: "transparent",
      spacing: [10, 12, 6, 6],
      style: { fontFamily: "inherit" },
    },
    title: { text: null },
    credits: { enabled: false },
    legend: {
      align: "right",
      verticalAlign: "top",
      symbolRadius: 4,
      itemStyle: { color: tx2, fontWeight: "500", fontSize: "12px" },
      itemHoverStyle: { color: themeColor("text") },
    },
    xAxis: {
      type: "datetime",
      lineColor: grid,
      tickColor: grid,
      tickLength: 4,
      crosshair: { width: 1, color: tx2, dashStyle: "ShortDot" },
      labels: { style: { color: tx2, fontSize: "11px" } },
      dateTimeLabelFormats: {
        day: "%e %b",
        week: "%e %b",
        month: "%b %Y",
        year: "%Y",
      },
    },
    yAxis: {
      title: { text: null },
      gridLineColor: grid,
      gridLineDashStyle: "Dot",
      labels: { style: { color: tx2, fontSize: "11px" } },
    },
  };
}
// Recomputed curve: portfolio %-return vs the selected benchmark index, from
// the local transaction ledger x the committed daily price history. Returns
// true if it rendered, false if there was nothing to show (caller falls back).
function renderHistoryRecomputed() {
  const benchSel =
    (document.getElementById("histBenchmark") || {}).value || "masi";
  // Portfolio LINE = lifetime return over time (unrealized + realized + divs
  // over lifetime cost) - the SAME definition as the dashboard "Lifetime return"
  // KPI, so the chart's endpoint agrees with that number (it used to show a
  // cost-basis-on-current-holdings figure that could read negative while you
  // were overall in profit). Benchmark comes from the value/benchmark helper.
  const life = __core.valueHistory.buildLifetimeSeries(TXNS, PRICE_HISTORY);
  // Benchmark lines only: benchmarkSeries walks the price history once and skips
  // the per-day holdings/cost replay that valueVsBenchmark would run (we draw
  // the portfolio line from buildLifetimeSeries above, and re-baseline the
  // benchmark to the window start below, so its portfolio anchor is unused).
  const r = __core.valueHistory.benchmarkSeries(PRICE_HISTORY);
  if (!life.points.length) return false;

  // Anchor the (fee-agnostic) lifetime series to the LIVE, fee/tax-accurate
  // lifetime return so today's point equals the dashboard KPI exactly. We shift
  // the whole series by the small gap between the two (fees/tax drag), keeping
  // the historical shape. currentTotals() is the same source the KPI uses.
  let anchorPct = null;
  // Compute the KPI lifetime % directly from runFIFO totals (net of fees/tax).
  try {
    const { pos } = runFIFO();
    let life$ = 0,
      cost$ = 0;
    for (const k in pos) {
      life$ += pos[k].lifetime || 0;
      cost$ += pos[k].costBasis || 0;
    }
    if (cost$ > 1e-9) anchorPct = (life$ / cost$) * 100;
  } catch (_e) {}
  const grossToday = life.points[life.points.length - 1].pct;
  // Multiplicative scale so the endpoint matches the KPI while preserving the
  // "starts near 0%, ends at KPI" shape (an additive shift would push early
  // points negative). The gross series omits fees/tax; scaling by the ratio of
  // the net KPI to the gross endpoint applies that drag proportionally over
  // time - a faithful approximation, and the endpoint is exact.
  const scale =
    anchorPct != null && isFinite(anchorPct) && Math.abs(grossToday) > 1e-6
      ? anchorPct / grossToday
      : 1;
  const lifeAdj = life.points.map((p) => ({
    date: p.date,
    pct: p.pct == null ? null : +(p.pct * scale).toFixed(2),
  }));

  // ---- range filter (1M/3M/6M/1Y/YTD/ALL): zoom the x-window (no rebasing) ----
  const rangeBtn = document.querySelector("#histRange .histRangeBtn.active");
  const range = (rangeBtn && rangeBtn.dataset.range) || "ALL";
  const lastDate = lifeAdj[lifeAdj.length - 1].date;
  const cutFor = (rg) => {
    const d = new Date(lastDate);
    if (rg === "1M") return (d.setMonth(d.getMonth() - 1), d.getTime());
    if (rg === "3M") return (d.setMonth(d.getMonth() - 3), d.getTime());
    if (rg === "6M") return (d.setMonth(d.getMonth() - 6), d.getTime());
    if (rg === "1Y") return (d.setFullYear(d.getFullYear() - 1), d.getTime());
    if (rg === "YTD")
      return new Date(new Date(lastDate).getFullYear(), 0, 1).getTime();
    return -Infinity; // ALL
  };
  const cut = cutFor(range);
  const keepDates = new Set(
    lifeAdj.filter((p) => new Date(p.date).getTime() >= cut).map((p) => p.date),
  );
  if (!keepDates.size) keepDates.add(lastDate);
  const winLife = lifeAdj.filter((p) => keepDates.has(p.date));
  const cats = winLife.map((p) => p.date);
  // For ALL, show the ABSOLUTE lifetime return (ends at the dashboard KPI). For
  // a sub-range (YTD/1Y/...), rebase the portfolio to 0% at the window start so
  // it reads "my return OVER this window" - directly comparable with the MASI
  // line, which is likewise rebased to 0% at the window start. This is what the
  // range buttons imply (both lines meet at 0 on the left edge) and fixes MASI
  // appearing to "start at +20%".
  const isAll = range === "ALL";
  let pfBase = null;
  const valData = winLife.map((p) => {
    if (p.pct == null) return null;
    if (isAll) return p.pct; // absolute lifetime return
    if (pfBase == null) pfBase = p.pct; // window-start baseline
    return +(p.pct - pfBase).toFixed(2); // return since window start
  });

  // headline = the portfolio return at the last plotted point: absolute
  // lifetime return for ALL (== dashboard KPI), or the windowed return for a
  // sub-range.
  let headline = null;
  for (let k = valData.length - 1; k >= 0; k--)
    if (valData[k] != null) {
      headline = valData[k];
      break;
    }
  const up = headline != null && headline >= 0;
  const posC = themeColor("success");
  const negC = themeColor("error");
  const hl = document.getElementById("histHeadlineLabel");
  if (hl) hl.textContent = isAll ? "Lifetime return" : range + " return";
  const hv = document.getElementById("histHeadlineVal");
  if (hv) {
    if (headline == null) {
      hv.textContent = "\u2014";
      hv.style.color = themeColor("text2");
    } else {
      hv.textContent =
        (up ? "\u25B2 +" : "\u25BC ") + headline.toFixed(2) + "%";
      hv.style.color = up ? posC : negC;
    }
  }

  // Benchmark: the index's OWN return over the selected window, rebased to 0%
  // at the window's first date. So on YTD the MASI line starts at 0% and shows
  // its actual year-to-date move - NOT lifted to sit on the portfolio line
  // (which previously made MASI look like it "started at +20%"). The portfolio
  // line stays as absolute lifetime return; the two answer different questions
  // (your total return vs the index's move over the window) and are labeled so.
  const benchByDate = {};
  const benchArr = benchSel === "msi20" ? r.msi20Pct : r.masiPct;
  r.points.forEach((p, i) => {
    if (benchArr[i]) benchByDate[p.date] = benchArr[i].pct;
  });
  let benchBase = null;
  const benchData = cats.map((d) => {
    const raw = benchByDate[d];
    if (raw == null) return null;
    if (benchBase == null) benchBase = raw; // window-start baseline
    return +(raw - benchBase).toFixed(2); // index return since window start
  });

  const note = document.getElementById("snapNote");
  if (note)
    note.textContent =
      cats.length +
      " daily points \u00B7 " +
      cats[0] +
      " \u2192 " +
      cats[cats.length - 1] +
      " \u00B7 " +
      (isAll ? "lifetime return" : range + " return") +
      (benchSel === "none"
        ? ""
        : " vs " + (benchSel === "msi20" ? "MASI 20" : "MASI")) +
      " (auto-updated daily)";

  const tx2 = themeColor("text2");
  // The latest point gets a dot so the eye lands on "where I am now".
  const lastIx = valData.reduce((a, v, i) => (v != null ? i : a), -1);
  const pfData = cats.map((d, i) => {
    const pt = { x: _histTs(d), y: valData[i] };
    if (i === lastIx)
      pt.marker = {
        enabled: true,
        radius: 4.5,
        fillColor: up ? posC : negC,
        lineColor: themeColor("text"),
        lineWidth: 2,
      };
    return pt;
  });
  // Portfolio area: GREEN above 0%, RED below 0% (split at the zero line) via
  // Highcharts zones at threshold 0, each fading toward the zero line.
  const series = [
    {
      name: "Portfolio",
      type: "area",
      threshold: 0,
      lineWidth: 2.5,
      marker: { enabled: false, states: { hover: { enabled: true } } },
      // Bridge the rare missing point (e.g. a bank holiday with no quote) so the
      // line stays continuous instead of breaking into segments.
      connectNulls: true,
      zones: [
        { value: 0, color: negC, fillColor: _histFade(negC, 0.4, 0.03, false) },
        { color: posC, fillColor: _histFade(posC, 0.4, 0.03, true) },
      ],
      data: pfData,
    },
  ];
  if (benchSel !== "none") {
    series.push({
      name: benchSel === "msi20" ? "MASI 20" : "MASI",
      type: "line",
      color: themeColor("primary"),
      lineWidth: 1.5,
      dashStyle: "ShortDash",
      marker: { enabled: false, states: { hover: { enabled: true } } },
      connectNulls: true, // bridge index gaps (holidays) so MASI line is unbroken
      data: cats.map((d, i) => [_histTs(d), benchData[i]]),
    });
  }
  const base = historyChartBase();
  CH_history = Highcharts.chart("historyChart", {
    ...base,
    yAxis: {
      ...base.yAxis,
      plotLines: [
        { value: 0, color: tx2, width: 1, dashStyle: "Dash", zIndex: 2 },
      ],
      labels: {
        ...base.yAxis.labels,
        formatter() {
          return (this.value > 0 ? "+" : "") + this.value.toFixed(1) + "%";
        },
      },
    },
    tooltip: _histTooltip(
      (v) => (v >= 0 ? "+" : "") + v.toFixed(2) + "%",
      true,
    ),
    series,
  });
  return true;
}

// Legacy fallback: the sparse, snapshot-based Current Value / Lifetime chart.
function renderHistorySnapshots() {
  let snaps = loadSnapshots();
  const note = document.getElementById("snapNote");
  if (snaps.length < 2) {
    if (note)
      note.textContent = snaps.length
        ? "A value-over-time trend appears after 2+ snapshots. Each backup adds one automatically; you can also click \u201CSave snapshot\u201D anytime."
        : "No snapshots yet. Each time you back up (or click \u201CSave snapshot\u201D) a point is recorded \u2014 the chart builds from there and travels with your backup file.";
  } else if (note) {
    note.textContent =
      snaps.length +
      " snapshots \u00B7 " +
      snaps[0].date +
      " \u2192 " +
      snaps[snaps.length - 1].date;
  }
  const base = historyChartBase();
  const primary = themeColor("primary");
  CH_history = Highcharts.chart("historyChart", {
    ...base,
    yAxis: {
      ...base.yAxis,
      labels: {
        ...base.yAxis.labels,
        formatter() {
          return money(this.value, 0);
        },
      },
    },
    tooltip: _histTooltip((v) => money(v, 0) + " MAD", false),
    series: [
      {
        name: "Current Value",
        type: "area",
        color: primary,
        fillColor: _histFade(primary, 0.35, 0.03, true),
        lineWidth: 2.5,
        marker: { enabled: false, states: { hover: { enabled: true } } },
        data: snaps.map((s) => [_histTs(s.date), s.value]),
      },
      {
        name: "Lifetime Return",
        type: "line",
        color: themeColor("success"),
        lineWidth: 1.5,
        marker: { enabled: false, states: { hover: { enabled: true } } },
        data: snaps.map((s) => [_histTs(s.date), s.lifetime]),
      },
    ],
  });
}
// The manual "Save snapshot" button was removed: the value curve is now
// recomputed automatically from the daily price history, so no manual capture
// is needed. takeSnapshot() still runs on price-apply/backup as a fallback data
// source. Guard kept in case the button is ever re-added.
{
  const _sb = document.getElementById("snapBtn");
  if (_sb) _sb.onclick = () => takeSnapshot(false);
}
// Benchmark selector re-renders the recomputed curve with the chosen index.
{
  const _hb = document.getElementById("histBenchmark");
  if (_hb)
    _hb.onchange = () => {
      try {
        renderHistory();
      } catch (_e) {}
    };
}
// Range buttons (1M/3M/6M/1Y/YTD/ALL): set the active chip and re-render the
// window. Delegated so it works regardless of when the buttons are created.
{
  const _rg = document.getElementById("histRange");
  if (_rg)
    _rg.addEventListener("click", (e) => {
      const btn = e.target.closest(".histRangeBtn");
      if (!btn) return;
      _rg
        .querySelectorAll(".histRangeBtn")
        .forEach((b) => b.classList.remove("active"));
      btn.classList.add("active");
      try {
        renderHistory();
      } catch (_e) {}
    });
}
// Snapshots are captured on BACKUP (reliable & travels with the file), not daily-on-open.

// ---------- Transactions multi-select (bulk delete) ----------
function updateTxnBulkBar() {
  const sel = [...document.querySelectorAll(".txnChk:checked")];
  const bar = document.getElementById("txnBulkBar");
  if (!bar) return;
  if (sel.length) {
    bar.style.display = "flex";
    document.getElementById("txnSelCount").textContent =
      sel.length + " selected";
  } else bar.style.display = "none";
}
document.addEventListener("change", (e) => {
  if (e.target && e.target.classList && e.target.classList.contains("txnChk"))
    updateTxnBulkBar();
  if (e.target && e.target.id === "txnSelectAll") {
    const on = e.target.checked;
    document.querySelectorAll(".txnChk").forEach((c) => (c.checked = on));
    updateTxnBulkBar();
  }
});
document.getElementById("txnClearSel").onclick = () => {
  document
    .querySelectorAll(".txnChk,#txnSelectAll")
    .forEach((c) => (c.checked = false));
  updateTxnBulkBar();
};
document.getElementById("txnDelSel").onclick = async () => {
  const idxs = [...document.querySelectorAll(".txnChk:checked")].map(
    (c) => +c.dataset.idx,
  );
  if (!idxs.length) return;
  // Capture the rows now; delete by identity after the dialog closes.
  const drop = new Set(idxs.map((i) => TXNS[i]).filter(Boolean));
  if (
    !(await appConfirm(
      "Delete " +
        idxs.length +
        " selected transaction(s)? This cannot be undone (except via a backup).",
    ))
  )
    return;
  TXNS = TXNS.filter((t) => !drop.has(t));
  saveTxns(TXNS);
  render();
};
document.getElementById("txnToPending").onclick = async () => {
  const idxs = [...document.querySelectorAll(".txnChk:checked")].map(
    (c) => +c.dataset.idx,
  );
  if (!idxs.length) return;
  const sel = idxs.map((i) => TXNS[i]).filter(Boolean);
  const divs = sel.filter((t) => t.action === "DIV").length;
  const movable = sel.filter((t) => t.action !== "DIV");
  if (!movable.length) {
    toast(
      "Dividends cannot be moved to pending. Select BUY/SELL transactions.",
      "warn",
    );
    return;
  }
  if (
    !(await appConfirm(
      "Move " +
        movable.length +
        " transaction(s) to Pending" +
        (divs ? " (" + divs + " dividend(s) skipped)" : "") +
        "? They will be removed from Transactions until re-validated.",
    ))
  )
    return;
  movable.forEach((t) => {
    const o = {
      date: t.date,
      ticker: t.ticker,
      action: t.action,
      qty: t.qty,
      price: t.price,
      pea: !!t.pea,
      broker: t.broker || txnBroker(t),
    };
    if (typeof t.total === "number" && t.total > 0) o.total = t.total;
    // Keep the fund / IPO flags and the split-order id, so re-validating the
    // order gives the same fees as before the move.
    if (t.opcvm === true) o.opcvm = true;
    if (t.ipo === true) o.ipo = true;
    if (t._ord != null) o._ord = t._ord;
    PENDING.push(o);
  });
  // Remove by identity: the indexes were read before the confirm dialog and
  // could point at different rows by now.
  const moved = new Set(movable);
  TXNS = TXNS.filter((t) => !moved.has(t));
  saveTxns(TXNS);
  savePending();
  render();
  renderPending();
  toast("Moved " + movable.length + " transaction(s) to Pending.", "ok");
};

// \u2500\u2500 "Apply to all rows" bar for bulk-edit modals (Transactions + Pending) \u2500\u2500
// Lets you set Action / Account / Broker / OPCVM once and stamp it onto every row
// currently shown in the modal, instead of editing each row individually.
function beBulkBarHTML() {
  const brokerOpts = Object.keys(BROKERS)
    .map(
      (id) =>
        `<option value="${escapeHtml(id)}">${escapeHtml(BROKERS[id].name)}</option>`,
    )
    .join("");
  return `<div style="display:flex;flex-wrap:wrap;align-items:center;gap:8px;padding:9px 11px;margin-bottom:12px;background:var(--panel2);border:1px solid var(--border);border-radius:9px">
      <span class="mini" style="font-weight:700;color:var(--text)">Apply to all rows:</span>
      <select id="beAllAction" class="mini"><option value="">Action\u2026</option><option>BUY</option><option>SELL</option><option>DIV</option></select>
      <select id="beAllAccount" class="mini"><option value="">Account\u2026</option><option value="reg">Regular</option><option value="pea">PEA</option></select>
      <select id="beAllBroker" class="mini"><option value="">Broker\u2026</option>${brokerOpts}</select>
      <select id="beAllOpcvm" class="mini"><option value="">OPCVM\u2026</option><option value="1">Fund</option><option value="0">Not fund</option></select>
      <button class="btn sec2" id="beApplyAll" style="font-size:12px">Apply to all</button>
    </div>`;
}
function wireBeBulkBar() {
  const btn = document.getElementById("beApplyAll");
  if (!btn) return;
  btn.onclick = () => {
    const act = document.getElementById("beAllAction").value;
    const acct = document.getElementById("beAllAccount").value;
    const brk = document.getElementById("beAllBroker").value;
    const opc = document.getElementById("beAllOpcvm").value;
    document.querySelectorAll("#bulkEditBody .behdr").forEach((row) => {
      if (act) {
        const el = row.querySelector(".beAction");
        if (el) el.value = act;
      }
      if (acct) {
        const el = row.querySelector(".beAccount");
        if (el) el.value = acct;
      }
      if (brk) {
        const el = row.querySelector(".beBroker");
        if (el) el.value = brk;
      }
      if (opc !== "") {
        const el = row.querySelector(".beOpcvm");
        if (el) el.checked = opc === "1";
      }
    });
  };
}

document.getElementById("txnEditSel").onclick = () => {
  const idxs = [...document.querySelectorAll(".txnChk:checked")].map(
    (c) => +c.dataset.idx,
  );
  if (!idxs.length) return;
  const m = document.getElementById("bulkEditModal"),
    body = document.getElementById("bulkEditBody");
  const tickerOpts = Object.keys(M)
    .sort()
    .map((t) => `<option value="${escapeHtml(t)}">`)
    .join("");
  const brokerOpts = (cur) =>
    Object.keys(BROKERS)
      .map(
        (id) =>
          `<option value="${escapeHtml(id)}"${(cur || "") === id ? " selected" : ""}>${escapeHtml(BROKERS[id].name)}</option>`,
      )
      .join("");
  const GRID =
    "display:grid;grid-template-columns:118px 110px 78px 68px 82px 88px 92px 100px 54px;gap:7px;align-items:center;margin-bottom:6px;min-width:940px";
  const rows = idxs
    .map((i) => {
      const t = TXNS[i];
      const curBroker = txnBroker(t);
      const isOpc = isOpcvmTxn(t);
      return `<div class="behdr" data-idx="${i}" style="${GRID}">
      <input type="date" class="beDate" value="${escapeHtml(t.date)}" style="width:100%;box-sizing:border-box">
      <input list="beTickersTxn" class="beTicker" value="${escapeHtml(t.ticker)}" placeholder="ticker" style="width:100%;box-sizing:border-box">
      <select class="beAction" style="width:100%;box-sizing:border-box"><option${t.action === "BUY" ? " selected" : ""}>BUY</option><option${t.action === "SELL" ? " selected" : ""}>SELL</option><option${t.action === "DIV" ? " selected" : ""}>DIV</option></select>
      <input type="number" step="any" class="beQty" value="${t.qty}" placeholder="qty" style="width:100%;box-sizing:border-box">
      <input type="number" step="any" class="bePrice" value="${t.price}" placeholder="price" style="width:100%;box-sizing:border-box">
      <input type="number" step="any" class="beTotal" value="${typeof t.total === "number" && t.total > 0 ? t.total : ""}" placeholder="auto" data-tip="Manual total (OPCVM) \u2014 blank = auto" style="width:100%;box-sizing:border-box">
      <select class="beAccount" style="width:100%;box-sizing:border-box"><option value="reg"${!t.pea ? " selected" : ""}>Regular</option><option value="pea"${t.pea ? " selected" : ""}>PEA</option></select>
      <select class="beBroker" style="width:100%;box-sizing:border-box" data-tip="Broker (fee model)">${brokerOpts(curBroker)}</select>
      <label class="mini" style="display:flex;align-items:center;justify-content:center;gap:4px" data-tip="OPCVM fund?"><input type="checkbox" class="beOpcvm"${isOpc ? " checked" : ""}>Fund</label>
    </div>`;
    })
    .join("");
  body.innerHTML = `<h3 style="margin:0 0 4px">Edit ${idxs.length} transaction(s)</h3>
    <div class="mini" style="margin-bottom:10px">Adjust date, ticker, action, quantity, price, account, broker or OPCVM flag.</div>
    <datalist id="beTickersTxn">${tickerOpts}</datalist>
    ${beBulkBarHTML("Txn")}
    <div style="${GRID};font-size:11px;color:var(--text2);font-weight:600;margin-bottom:4px"><span>Date</span><span>Ticker</span><span>Action</span><span>Qty</span><span>Price</span><span>Total</span><span>Account</span><span>Broker</span><span>OPCVM</span></div>
    ${rows}
    <div class="form-row" style="margin-top:14px"><button class="btn" id="beSave">Save changes</button><button class="btn sec2" id="beCancel">Cancel</button></div>`;
  m.style.display = "flex";
  wireBeBulkBar();
  document.getElementById("beCancel").onclick = () => {
    m.style.display = "none";
  };
  document.getElementById("beSave").onclick = () => {
    document.querySelectorAll("#bulkEditBody .behdr").forEach((row) => {
      const i = +row.dataset.idx;
      const t = TXNS[i];
      if (!t) return;
      const date = row.querySelector(".beDate").value;
      const ticker = row.querySelector(".beTicker").value.trim().toUpperCase();
      const action = row.querySelector(".beAction").value;
      const qty = parseFloat(row.querySelector(".beQty").value);
      const price = parseFloat(row.querySelector(".bePrice").value);
      const acct = row.querySelector(".beAccount")
        ? row.querySelector(".beAccount").value
        : null;
      const brEl = row.querySelector(".beBroker");
      const opcEl = row.querySelector(".beOpcvm");
      const totEl = row.querySelector(".beTotal");
      const totV = totEl ? parseFloat(totEl.value) : NaN;
      if (date) t.date = date;
      if (ticker) t.ticker = ticker;
      if (action) t.action = action;
      if (!isNaN(qty)) t.qty = qty;
      if (!isNaN(price)) t.price = price;
      if (acct) t.pea = acct === "pea";
      if (brEl && brEl.value) t.broker = brEl.value;
      if (opcEl) t.opcvm = opcEl.checked;
      if (totEl) {
        if (!isNaN(totV) && totV > 0) t.total = totV;
        else delete t.total;
      }
      if (t.auto) delete t.auto; // manual edit -> no longer auto
      // The IPO flag only belongs on a stock BUY: drop it if the edit turned
      // the row into a sell/dividend or a fund (else it would silently come
      // back if the row were later edited back to a stock BUY).
      if (t.ipo && (t.action !== "BUY" || t.opcvm)) delete t.ipo;
    });
    saveTxns(TXNS);
    m.style.display = "none";
    render();
  };
};

// ---------- ledger search ----------
(function () {
  const el = document.getElementById("txnSearch");
  if (!el) return;
  el.addEventListener("input", () => {
    const { enriched } = runFIFO();
    renderTxns(enriched);
  });
})();

// fee panel collapse toggle
(function () {
  const h = document.getElementById("feeToggle");
  if (!h) return;
  h.onclick = () => {
    const b = document.getElementById("feeBody"),
      ch = document.getElementById("feeChevron");
    const open = b.style.display !== "none";
    b.style.display = open ? "none" : "block";
    if (ch) ch.textContent = open ? "\u25b8 Show" : "\u25be Hide";
  };
})();

// ---------- generic collapsible sections ----------
document.addEventListener("click", function (e) {
  const h = e.target.closest && e.target.closest("h2.collap");
  if (!h) return;
  const body = h.nextElementSibling;
  if (!body || !body.classList.contains("collap-body")) return;
  const open = body.style.display !== "none";
  body.style.display = open ? "none" : "block";
  const ch = h.querySelector(".collap-ch");
  if (ch) ch.textContent = open ? "\u25B8 Show" : "\u25BE Hide";
});
