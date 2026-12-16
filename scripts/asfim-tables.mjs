// asfim-tables.mjs - read ASFIM's published "Tableaux des performances"
// (daily and weekly OPCVM tables, .xlsx) without any dependency.
//
// Why: ASFIM's Fundshare API (fundshare.asfim.ma/api) started answering 401
// ("authentication credentials not provided") in early December 2026, which
// froze every fund NAV in the app. The same public tables that asfim.ma lets
// any visitor download carry the ISIN and the VL (net asset value) of every
// fund, and asfim.ma serves them through its own public proxy
// (https://asfim.ma/api/fundshare.php?endpoint=performances/export&date=...).
//
// Pure helpers only (no network), so they are unit-tested: a minimal zip
// reader (an .xlsx is a zip), the sheet parser, and the "which table is the
// newest" / "which NAV wins" rules.
import { inflateRawSync } from "node:zlib";

const EOCD_SIG = 0x06054b50; // end of central directory
const CEN_SIG = 0x02014b50; // central directory file header
const LOC_SIG = 0x04034b50; // local file header
const MAX_UNZIPPED = 32 * 1024 * 1024; // refuse absurd (zip-bomb) sizes

/** Read one entry of a zip archive (stored or deflated). Null if absent. */
export function readZipEntry(buf, name) {
  let eocd = -1;
  const lowest = Math.max(0, buf.length - 22 - 0xffff);
  for (let i = buf.length - 22; i >= lowest; i--) {
    if (buf.readUInt32LE(i) === EOCD_SIG) {
      eocd = i;
      break;
    }
  }
  if (eocd < 0) return null;
  const count = buf.readUInt16LE(eocd + 10);
  let p = buf.readUInt32LE(eocd + 16);
  for (let n = 0; n < count; n++) {
    if (p + 46 > buf.length || buf.readUInt32LE(p) !== CEN_SIG) return null;
    const method = buf.readUInt16LE(p + 10);
    const csize = buf.readUInt32LE(p + 20);
    const nameLen = buf.readUInt16LE(p + 28);
    const extraLen = buf.readUInt16LE(p + 30);
    const commentLen = buf.readUInt16LE(p + 32);
    const localAt = buf.readUInt32LE(p + 42);
    const fileName = buf.toString("utf8", p + 46, p + 46 + nameLen);
    if (fileName === name) {
      if (buf.readUInt32LE(localAt) !== LOC_SIG) return null;
      const localName = buf.readUInt16LE(localAt + 26);
      const localExtra = buf.readUInt16LE(localAt + 28);
      const start = localAt + 30 + localName + localExtra;
      const data = buf.subarray(start, start + csize);
      if (method === 0) return Buffer.from(data);
      if (method === 8)
        return inflateRawSync(data, { maxOutputLength: MAX_UNZIPPED });
      return null;
    }
    p += 46 + nameLen + extraLen + commentLen;
  }
  return null;
}

const fromHex = (_, h) => String.fromCodePoint(parseInt(h, 16));
const fromDec = (_, d) => String.fromCodePoint(+d);
function decodeXml(s) {
  return String(s)
    .replace(/&#x([0-9a-f]+);/gi, fromHex)
    .replace(/&#(\d+);/g, fromDec)
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, "&");
}

const ISIN = /^[A-Z]{2}[A-Z0-9]{9}[0-9]$/;
const ROW = /<row\b[^>]*>([\s\S]*?)<\/row>/g;
const CELL = /<c\b([^>]*?)(?:\/>|>([\s\S]*?)<\/c>)/g;

/**
 * Parse sheet1.xml of a performance table.
 * Returns { title, date, kind, navs } where navs is { ISIN: vl }, date is the
 * ISO date in the title ("... au 14-12-2026"), kind is "daily" | "weekly" |
 * null. Columns are found by their header text (CODE ISIN, VL), not by
 * position, so a re-ordered table still parses.
 */
export function parsePerformanceSheet(xml) {
  let title = null;
  let isinCol = null;
  let vlCol = null;
  const navs = {};
  for (const rm of String(xml).matchAll(ROW)) {
    const cells = {};
    for (const cm of rm[1].matchAll(CELL)) {
      const ref = /\br="([A-Z]+)\d+"/.exec(cm[1]);
      if (!ref) continue;
      const inner = cm[2] || "";
      const t = /<t\b[^>]*>([\s\S]*?)<\/t>/.exec(inner);
      const v = /<v>([\s\S]*?)<\/v>/.exec(inner);
      cells[ref[1]] = decodeXml(t ? t[1] : v ? v[1] : "").trim();
    }
    if (title === null) {
      const first = Object.values(cells)[0];
      if (first) title = first;
    }
    if (isinCol === null) {
      for (const [col, text] of Object.entries(cells)) {
        const up = text.toUpperCase();
        if (up === "CODE ISIN") isinCol = col;
        else if (up === "VL") vlCol = col;
      }
      continue; // header row (or a row before it)
    }
    if (vlCol === null) continue;
    const isin = (cells[isinCol] || "").toUpperCase();
    const vl = Number(cells[vlCol]);
    if (ISIN.test(isin) && Number.isFinite(vl) && vl > 0) navs[isin] = vl;
  }
  const dm = /(\d{2})-(\d{2})-(\d{4})/.exec(title || "");
  const date = dm ? `${dm[3]}-${dm[2]}-${dm[1]}` : null;
  const kind = /hebdomadaire/i.test(title || "")
    ? "weekly"
    : /quotidienne/i.test(title || "")
      ? "daily"
      : null;
  return { title, date, kind, navs };
}

/** Parse a downloaded performance .xlsx (a Buffer). Null if unreadable. */
export function parsePerformanceXlsx(buf) {
  const sheet = readZipEntry(buf, "xl/worksheets/sheet1.xml");
  return sheet ? parsePerformanceSheet(sheet.toString("utf8")) : null;
}

/**
 * From the publication list (the `counter` endpoint: [{ date, is_hebdo,
 * is_published }]) pick the newest published daily and weekly table dates.
 */
export function pickLatestTables(results) {
  let daily = null;
  let weekly = null;
  for (const r of results || []) {
    if (!r || r.is_published === false) continue;
    if (!/^\d{4}-\d{2}-\d{2}$/.test(String(r.date))) continue;
    if (r.is_hebdo) {
      if (!weekly || r.date > weekly) weekly = r.date;
    } else if (!daily || r.date > daily) daily = r.date;
  }
  return { daily, weekly };
}

/**
 * Latest NAV per configured fund from parsed tables.
 * tables: [{ date, navs: { ISIN: vl } }]; fundIsins: { ticker: isin };
 * cutoff: oldest acceptable NAV date (ISO). The newest table that lists the
 * fund wins, and a NAV older than the cutoff is ignored (a dormant fund must
 * not inject an old number). Returns { ticker: { vl, date } }.
 */
export function navsFromTables(tables, fundIsins, cutoff) {
  const out = {};
  for (const [ticker, isin] of Object.entries(fundIsins || {})) {
    let best = null;
    for (const t of tables || []) {
      const vl = t && t.navs ? t.navs[isin] : undefined;
      if (!(typeof vl === "number" && Number.isFinite(vl) && vl > 0)) continue;
      if (t.date < cutoff) continue;
      if (!best || t.date > best.date) best = { vl, date: t.date };
    }
    if (!best) continue;
    const vl = Math.round(best.vl * 10000) / 10000;
    out[ticker] = { vl, date: best.date };
  }
  return out;
}
