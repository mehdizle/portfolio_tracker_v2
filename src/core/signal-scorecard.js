// Signal Scorecard core (pure, tested): grades the signal engine's past calls
// on a ROLLING forward horizon, and rebuilds estimated past calls from the
// public daily price history.
//
// ROLLING GRADING. Every call (date D, ticker, Buy/Hold/Sell bucket) is judged
// on the price move from D to D + horizon - not "oldest call vs today" - so the
// scorecard uses every call date, and a call is graded as soon as its horizon
// has passed. The benchmark for a call is the average forward return, over the
// same window, of every name called on the same date; "excess" is the call's
// return minus that benchmark (the part due to the signal, not the market).
//
// ESTIMATED PAST CALLS. The app only stores TODAY's fundamentals, so a past call
// is estimated by putting that date's close into today's metrics: price-based
// ratios are rescaled to the old price (P/E, P/B, PEG, EV/EBITDA, yield) and
// the 52-week range is rebuilt from the closes before that date. Per-share
// fundamentals (EPS, BVPS, DPS, FCF, ROE, growth) stay at today's values, so
// these calls know about earnings that weren't published yet - they are an
// approximation, labelled as such in the UI.

const DAY_MS = 86400000;
const isNum = (v) => typeof v === "number" && isFinite(v);

// ISO date + n calendar days -> ISO date (UTC arithmetic, no timezone drift).
export function addDays(iso, n) {
  const t = Date.parse(iso + "T00:00:00Z");
  if (!isFinite(t)) return null;
  return new Date(t + n * DAY_MS).toISOString().slice(0, 10);
}

// Buy / Hold / Sell bucket for an engine signal class (badge class).
export function sigBucket(sigC) {
  if (sigC === "b-buy") return "buy";
  if (sigC === "b-sell" || sigC === "b-trim") return "sell";
  return "neutral";
}

// Per-ticker close index over price-history.json rows, for fast lookups:
// { dates: [iso...], last: iso|null, byTk: { TK: { d: [iso], c: [close] } } }.
export function indexHistory(history) {
  const rows = (history && Array.isArray(history.rows) && history.rows) || [];
  const byTk = {};
  const dates = [];
  for (const row of rows) {
    if (!row || !row.date) continue;
    dates.push(row.date);
    const cl = row.closes || {};
    for (const tk in cl) {
      const c = +cl[tk];
      if (!isFinite(c) || c <= 0) continue;
      const s = (byTk[tk] = byTk[tk] || { d: [], c: [] });
      s.d.push(row.date);
      s.c.push(c);
    }
  }
  return { dates, last: dates.length ? dates[dates.length - 1] : null, byTk };
}

// Index of the last entry with date <= iso in a sorted date array, or -1.
function _lastAtOrBefore(arr, iso) {
  let lo = 0,
    hi = arr.length - 1,
    ans = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (arr[mid] <= iso) {
      ans = mid;
      lo = mid + 1;
    } else hi = mid - 1;
  }
  return ans;
}

// Close on `iso` or the nearest earlier trading day (carry-forward), or null.
export function closeAt(idx, tk, iso) {
  const s = idx && idx.byTk[tk];
  if (!s) return null;
  const i = _lastAtOrBefore(s.d, iso);
  return i >= 0 ? s.c[i] : null;
}

// Low/high of the closes in (iso - days, iso]. null when fewer than `minN`
// closes are available (too short to stand in for a 52-week range).
export function closeRange(idx, tk, iso, days, minN) {
  const s = idx && idx.byTk[tk];
  if (!s) return null;
  const end = _lastAtOrBefore(s.d, iso);
  if (end < 0) return null;
  const from = addDays(iso, -(days || 365));
  let low = Infinity,
    high = -Infinity,
    n = 0;
  for (let i = end; i >= 0 && s.d[i] > from; i--) {
    if (s.c[i] < low) low = s.c[i];
    if (s.c[i] > high) high = s.c[i];
    n++;
  }
  if (n < (minN || 20) || !(high > low)) return null;
  return { low, high, n };
}

// Call dates to rebuild: every `step`-th trading day of the history (oldest
// first), always including the latest day. Optionally only dates < `before`.
export function sampleDates(idx, step, before) {
  const all = (idx && idx.dates) || [];
  const out = [];
  const k = Math.max(1, step | 0 || 5);
  for (let i = 0; i < all.length; i += k) out.push(all[i]);
  if (all.length && out[out.length - 1] !== all[all.length - 1])
    out.push(all[all.length - 1]);
  return before ? out.filter((d) => d < before) : out;
}

// Today's master metrics as they would have read at an older price `pThen`.
// Price-based ratios scale with price; per-share fundamentals don't. `range`
// ({low, high}) replaces the 52-week range; without one the range is dropped
// (unknown rather than wrong). Returns a new object; `m` is not modified.
export function asOfMetrics(m, pThen, range) {
  if (!m || !isNum(m.price) || m.price <= 0 || !isNum(pThen) || pThen <= 0)
    return null;
  const r = pThen / m.price;
  const out = { ...m, price: pThen };
  if (isNum(m.pe)) out.pe = m.pe * r;
  if (isNum(m.pb)) out.pb = m.pb * r;
  if (isNum(m.peg)) out.peg = m.peg * r;
  if (isNum(m.divy)) out.divy = m.divy / r;
  // EV/EBITDA: the equity part (EV - net debt, both per EBITDA) moves with the
  // price; net debt doesn't. Without net debt, scale the whole multiple.
  if (isNum(m.ev))
    out.ev = isNum(m.netdebt) ? (m.ev - m.netdebt) * r + m.netdebt : m.ev * r;
  if (range && isNum(range.low) && isNum(range.high) && range.high > range.low) {
    out.low = Math.min(range.low, pThen);
    out.high = Math.max(range.high, pThen);
  } else {
    delete out.low;
    delete out.high;
  }
  delete out._seedPrice;
  return out;
}

// Keep at most one call per ticker per `days`-day bucket (the earliest), so a
// daily recorded trail and a weekly rebuilt one weigh the same per period.
export function thinCalls(calls, days) {
  const span = Math.max(1, days || 7);
  const seen = {};
  const out = [];
  const sorted = (calls || [])
    .filter((c) => c && c.date && c.ticker)
    .slice()
    .sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0));
  for (const c of sorted) {
    const t = Date.parse(c.date + "T00:00:00Z");
    if (!isFinite(t)) continue;
    const key = c.ticker + "|" + Math.floor(t / DAY_MS / span);
    if (seen[key]) continue;
    seen[key] = true;
    out.push(c);
  }
  return out;
}

const _emptyAgg = () => ({ n: 0, sum: 0, exSum: 0, exN: 0, hits: 0 });

/**
 * Grade calls on a rolling forward horizon.
 *   calls: [{ date, ticker, sig, label?, score?, fv?, source? }]
 *   idx:   indexHistory(priceHistory)
 *   opts:  { horizonDays (default 30), from?, to? (call-date filter, inclusive) }
 * A call is judged when date + horizon <= the last history date and both
 * closes exist. Returns:
 *   { judged: [{...call, bucket, end, then, after, ret, bench, excess, hit}],
 *     agg: { buy, neutral, sell }  // n, sum, exSum, exN, hits
 *     all: { n, sum }, waiting: count of calls whose horizon hasn't passed,
 *     horizonDays, last }
 * `hit` = the call was right vs its benchmark: a Buy beat it, a Sell/Trim
 * trailed it (null for Hold and when there's no benchmark).
 */
export function scoreCalls(calls, idx, opts) {
  const o = opts || {};
  const H = Math.max(1, o.horizonDays || 30);
  const last = idx && idx.last;
  const res = {
    judged: [],
    agg: { buy: _emptyAgg(), neutral: _emptyAgg(), sell: _emptyAgg() },
    all: { n: 0, sum: 0 },
    waiting: 0,
    horizonDays: H,
    last,
  };
  if (!last) return res;
  const cand = [];
  for (const c of calls || []) {
    if (!c || !c.date || !c.ticker) continue;
    if (o.from && c.date < o.from) continue;
    if (o.to && c.date > o.to) continue;
    const end = addDays(c.date, H);
    if (!end || end > last) {
      res.waiting++;
      continue;
    }
    const then = closeAt(idx, c.ticker, c.date);
    const after = closeAt(idx, c.ticker, end);
    if (!then || !after) continue;
    cand.push({ ...c, bucket: sigBucket(c.sig), end, then, after });
  }
  const benchBy = {};
  for (const x of cand) {
    x.ret = (x.after - x.then) / x.then;
    const b = (benchBy[x.date] = benchBy[x.date] || { sum: 0, n: 0 });
    b.sum += x.ret;
    b.n++;
  }
  for (const x of cand) {
    const b = benchBy[x.date];
    // A lone call on its date has no peers: no benchmark, no excess.
    x.bench = b && b.n > 1 ? b.sum / b.n : null;
    x.benchN = b ? b.n : 0;
    x.excess = x.bench != null ? x.ret - x.bench : null;
    x.hit =
      x.excess == null || x.bucket === "neutral"
        ? null
        : x.bucket === "buy"
          ? x.excess > 0
          : x.excess < 0;
    const a = res.agg[x.bucket];
    a.n++;
    a.sum += x.ret;
    if (x.excess != null) {
      a.exSum += x.excess;
      a.exN++;
      if (x.hit) a.hits++;
    }
    res.all.n++;
    res.all.sum += x.ret;
    res.judged.push(x);
  }
  return res;
}

// Per-ticker summary of judged calls: count per bucket, average return and
// excess, hit rate, and the latest judged call. Sorted by average excess.
export function summarizeByTicker(judged) {
  const by = {};
  for (const x of judged || []) {
    const s = (by[x.ticker] = by[x.ticker] || {
      ticker: x.ticker,
      n: 0,
      buy: 0,
      neutral: 0,
      sell: 0,
      retSum: 0,
      exSum: 0,
      exN: 0,
      hits: 0,
      graded: 0,
      estimated: 0,
      latest: null,
    });
    s.n++;
    s[x.bucket]++;
    s.retSum += x.ret;
    if (x.excess != null) {
      s.exSum += x.excess;
      s.exN++;
    }
    if (x.hit != null) {
      s.graded++;
      if (x.hit) s.hits++;
    }
    if (x.source === "estimate") s.estimated++;
    if (!s.latest || x.date > s.latest.date) s.latest = x;
  }
  return Object.values(by)
    .map((s) => ({
      ...s,
      avgRet: s.n ? s.retSum / s.n : null,
      avgEx: s.exN ? s.exSum / s.exN : null,
      hitRate: s.graded ? s.hits / s.graded : null,
    }))
    .sort((a, b) => {
      const ax = a.avgEx != null ? a.avgEx : a.avgRet;
      const bx = b.avgEx != null ? b.avgEx : b.avgRet;
      return bx - ax;
    });
}
