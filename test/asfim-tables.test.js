// Tests for scripts/asfim-tables.mjs: reading ASFIM's published performance
// tables (.xlsx) to refresh OPCVM NAVs. ASFIM's Fundshare API started
// requiring authentication in December 2026; these tables are the public
// replacement, so the parser is covered end to end with a real zip container.
import { describe, it, expect } from "vitest";
import { deflateRawSync } from "node:zlib";
import {
  readZipEntry,
  parsePerformanceSheet,
  parsePerformanceXlsx,
  pickLatestTables,
  navsFromTables,
} from "../scripts/asfim-tables.mjs";

// Build a zip archive (stored or deflated entries) the way an .xlsx is laid out.
function makeZip(entries) {
  const locals = [];
  const centrals = [];
  let offset = 0;
  for (const [name, content, method = 8] of entries) {
    const raw = Buffer.from(content);
    const data = method === 8 ? deflateRawSync(raw) : raw;
    const nameBuf = Buffer.from(name);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(method, 8);
    local.writeUInt32LE(data.length, 18);
    local.writeUInt32LE(raw.length, 22);
    local.writeUInt16LE(nameBuf.length, 26);
    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(method, 10);
    central.writeUInt32LE(data.length, 20);
    central.writeUInt32LE(raw.length, 24);
    central.writeUInt16LE(nameBuf.length, 28);
    central.writeUInt32LE(offset, 42);
    locals.push(local, nameBuf, data);
    centrals.push(central, nameBuf);
    offset += local.length + nameBuf.length + data.length;
  }
  const centralBuf = Buffer.concat(centrals);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(entries.length, 8);
  end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(centralBuf.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, centralBuf, end]);
}

const str = (ref, text) =>
  `<c r="${ref}" s="1" t="inlineStr"><is><t>${text}</t></is></c>`;
const num = (ref, n) => `<c r="${ref}" s="2" t="n"><v>${n}</v></c>`;
// Same shape as the real file: a title row, a header row, then one row per fund.
function sheet(title, rows) {
  const body = rows
    .map(
      ([isin, name, vl], i) =>
        `<row r="${i + 3}">${str(`A${i + 3}`, isin)}${str(`C${i + 3}`, name)}` +
        (vl === "-" ? str(`R${i + 3}`, "-") : num(`R${i + 3}`, vl)) +
        `</row>`,
    )
    .join("");
  return (
    `<worksheet><sheetData><row r="1">${str("A1", title)}</row>` +
    `<row r="2">${str("A2", "CODE ISIN")}${str("C2", "OPCVM")}` +
    `${str("R2", "VL")}</row>${body}</sheetData></worksheet>`
  );
}

const DAILY = sheet("Tableau des performances quotidiennes au 14-12-2026", [
  ["MA0000036063", "ATTIJARI ACTIONS", 830.86],
  ["MA0000041709", "HORIZON &amp; EPARGNE", 222.29],
  ["MA0000030132", "BMCI TRESORERIE", 124015.63],
]);

describe("readZipEntry", () => {
  it("reads deflated and stored entries, and returns null when absent", () => {
    const zip = makeZip([
      ["a/deflated.txt", "hello deflate hello deflate", 8],
      ["b.txt", "stored", 0],
    ]);
    expect(readZipEntry(zip, "a/deflated.txt").toString()).toBe(
      "hello deflate hello deflate",
    );
    expect(readZipEntry(zip, "b.txt").toString()).toBe("stored");
    expect(readZipEntry(zip, "missing.txt")).toBeNull();
  });
  it("returns null for something that is not a zip", () => {
    const html = Buffer.from("<html>error page</html>");
    expect(readZipEntry(html, "x")).toBeNull();
  });
});

describe("parsePerformanceSheet", () => {
  it("reads title date, kind and ISIN -> VL, finding columns by header", () => {
    const t = parsePerformanceSheet(DAILY);
    expect(t.date).toBe("2026-12-14");
    expect(t.kind).toBe("daily");
    expect(t.navs).toEqual({
      MA0000036063: 830.86,
      MA0000041709: 222.29,
      MA0000030132: 124015.63,
    });
  });
  it("recognises the weekly table and skips rows without a usable VL", () => {
    const t = parsePerformanceSheet(
      sheet("Tableau des performances hebdomadaires au 11-12-2026", [
        ["MA0000041477", "ATTIJARI DIVIDEND FUND", 976.33],
        ["MA0000042137", "NO VL", "-"],
      ]),
    );
    expect(t.kind).toBe("weekly");
    expect(t.date).toBe("2026-12-11");
    expect(t.navs).toEqual({ MA0000041477: 976.33 });
  });
  it("ignores rows whose first cell is not an ISIN", () => {
    const t = parsePerformanceSheet(
      sheet("Tableau des performances quotidiennes au 14-12-2026", [
        ["TOTAL", "Total", 1],
      ]),
    );
    expect(t.navs).toEqual({});
  });
});

describe("parsePerformanceXlsx", () => {
  it("parses a whole .xlsx container", () => {
    const xlsx = makeZip([
      ["[Content_Types].xml", "<Types/>"],
      ["xl/worksheets/sheet1.xml", DAILY],
    ]);
    const t = parsePerformanceXlsx(xlsx);
    expect(t.date).toBe("2026-12-14");
    expect(t.navs.MA0000036063).toBe(830.86);
  });
  it("returns null when the file has no sheet", () => {
    expect(parsePerformanceXlsx(makeZip([["x.txt", "nope"]]))).toBeNull();
    expect(parsePerformanceXlsx(Buffer.from("not a zip"))).toBeNull();
  });
});

describe("pickLatestTables", () => {
  it("picks the newest published daily and weekly dates", () => {
    const results = [
      { date: "2026-12-14", is_hebdo: false, is_published: true },
      { date: "2026-12-11", is_hebdo: true, is_published: true },
      { date: "2026-12-10", is_hebdo: false, is_published: true },
      { date: "2026-12-04", is_hebdo: true, is_published: true },
    ];
    expect(pickLatestTables(results)).toEqual({
      daily: "2026-12-14",
      weekly: "2026-12-11",
    });
  });
  it("skips unpublished and malformed entries, tolerates empty input", () => {
    expect(
      pickLatestTables([
        { date: "2026-12-15", is_hebdo: false, is_published: false },
        { date: "soon", is_hebdo: true, is_published: true },
        null,
      ]),
    ).toEqual({ daily: null, weekly: null });
    expect(pickLatestTables(undefined)).toEqual({ daily: null, weekly: null });
  });
});

describe("navsFromTables", () => {
  const funds = { "ATJ ACT": "MA0000036063", "ATJ DIV": "MA0000041477" };
  const tables = [
    { date: "2026-12-14", navs: { MA0000036063: 830.86 } }, // daily
    {
      date: "2026-12-11",
      navs: { MA0000036063: 820.29, MA0000041477: 976.33 },
    }, // weekly
  ];
  it("takes each fund's NAV from the newest table that lists it", () => {
    expect(navsFromTables(tables, funds, "2026-12-01")).toEqual({
      "ATJ ACT": { vl: 830.86, date: "2026-12-14" },
      "ATJ DIV": { vl: 976.33, date: "2026-12-11" },
    });
  });
  it("drops NAVs older than the cutoff and funds no table lists", () => {
    expect(navsFromTables(tables, funds, "2026-12-12")).toEqual({
      "ATJ ACT": { vl: 830.86, date: "2026-12-14" },
    });
    const unknown = { X: "MA0000000000" };
    expect(navsFromTables(tables, unknown, "2026-01-01")).toEqual({});
  });
  it("rounds to 4 decimals", () => {
    const t = [{ date: "2026-12-14", navs: { MA0000036063: 830.123456 } }];
    expect(navsFromTables(t, funds, "2026-01-01")["ATJ ACT"].vl).toBe(830.1235);
  });
});
