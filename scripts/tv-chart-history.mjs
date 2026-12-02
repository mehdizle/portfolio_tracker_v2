// tv-chart-history.mjs - daily price history from TradingView's chart feed.
//
// The scanner endpoint fetch-prices.mjs uses only exposes the two previous
// daily bars. TradingView's CHARTS have the full daily history; they get it
// over a websocket (wss://data.tradingview.com) using TradingView's own
// message protocol. No login is needed for delayed CSE data. This module
// speaks just enough of it to fetch the last N daily bars for a list of
// symbols, using only Node built-ins (no dependency).
//
// It is UNDOCUMENTED (the same reverse-engineered protocol community tools
// use), so it is strictly BEST-EFFORT: every failure (network, protocol
// change, timeout) resolves with whatever arrived plus an `error`, and the
// caller just skips the backfill. It never throws and never blocks prices.
//
// Verified against the recorded history (Dec 2026): chart closes equal the
// closes recorded on the day (ATW 14/14), holidays have no bar, a new
// listing returns only its trading days, an unknown symbol -> series_error.
import tls from "node:tls";
import crypto from "node:crypto";

const HOST = "data.tradingview.com";
const PATH = "/socket.io/websocket?from=chart%2F&type=chart";

// ---- pure helpers (unit-tested) ----

/** Wrap one protocol message: ~m~<len>~m~<json>. */
export function encodeMessage(m, params) {
  const s = JSON.stringify({ m, p: params });
  return `~m~${s.length}~m~${s}`;
}
/** Split a text frame into its ~m~-framed payload strings. */
export function splitMessages(text) {
  const out = [];
  let i = 0;
  while (i < text.length) {
    const m = /^~m~(\d+)~m~/.exec(text.slice(i, i + 20));
    if (!m) break;
    const start = i + m[0].length,
      n = +m[1];
    out.push(text.slice(start, start + n));
    i = start + n;
  }
  return out;
}
/** Read ONE websocket frame from a buffer (server frames are unmasked).
 *  Returns { opcode, payload, rest } or null if the frame isn't complete. */
export function readFrame(buf) {
  if (buf.length < 2) return null;
  let len = buf[1] & 0x7f,
    off = 2;
  if (len === 126) {
    if (buf.length < 4) return null;
    len = buf.readUInt16BE(2);
    off = 4;
  } else if (len === 127) {
    if (buf.length < 10) return null;
    len = Number(buf.readBigUInt64BE(2));
    off = 10;
  }
  const masked = (buf[1] & 0x80) !== 0;
  const maskOff = off;
  if (masked) off += 4;
  if (buf.length < off + len) return null;
  let payload = buf.subarray(off, off + len);
  if (masked) {
    const mask = buf.subarray(maskOff, maskOff + 4);
    payload = Buffer.from(payload.map((b, i) => b ^ mask[i % 4]));
  }
  return { opcode: buf[0] & 0x0f, payload, rest: buf.subarray(off + len) };
}
/** Build one masked client frame (opcode 1 = text, 0xA = pong). */
export function buildFrame(data, opcode = 1) {
  const payload = Buffer.isBuffer(data) ? data : Buffer.from(String(data));
  const n = payload.length;
  const head =
    n < 126
      ? Buffer.from([0x80 | opcode, 0x80 | n])
      : n < 65536
        ? Buffer.concat([Buffer.from([0x80 | opcode, 0x80 | 126]), u16(n)])
        : Buffer.concat([Buffer.from([0x80 | opcode, 0x80 | 127]), u64(n)]);
  const mask = crypto.randomBytes(4);
  const body = Buffer.from(payload.map((b, i) => b ^ mask[i % 4]));
  return Buffer.concat([head, mask, body]);
}
function u16(n) {
  const b = Buffer.alloc(2);
  b.writeUInt16BE(n);
  return b;
}
function u64(n) {
  const b = Buffer.alloc(8);
  b.writeBigUInt64BE(BigInt(n));
  return b;
}
/** Chart bars [{ v:[time, o, h, l, c, vol] }] -> [{ day, close }] (UTC day). */
export function barsToCloses(bars) {
  const out = [];
  for (const b of bars || []) {
    const v = (b && b.v) || [];
    const t = v[0],
      c = v[4];
    if (!(typeof t === "number" && t > 0)) continue;
    if (!(typeof c === "number" && isFinite(c) && c > 0)) continue;
    out.push({ day: new Date(t * 1000).toISOString().slice(0, 10), close: c });
  }
  return out;
}

// ---- network (best-effort) ----

/**
 * Fetch the last `bars` daily bars for each symbol ("CSEMA:ATW", ...).
 * Resolves { bars: { SYMBOL: [{day, close}] }, errors: { SYMBOL: reason },
 * error?: string } - never rejects.
 */
export function fetchDailyHistory(symbols, { bars = 20, timeoutMs = 45000 } = {}) {
  return new Promise((resolve) => {
    const out = {},
      errors = {};
    const sessions = {}; // chart session id -> symbol
    let buf = Buffer.alloc(0),
      upgraded = false,
      done = false,
      sock = null;
    const finish = (error) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      try {
        sock && sock.destroy();
      } catch (_e) {
        /* ignore */
      }
      const res = { bars: out, errors };
      if (error) res.error = String(error);
      resolve(res);
    };
    const timer = setTimeout(
      () => finish(`timeout after ${timeoutMs} ms (${Object.keys(out).length}/${symbols.length} symbols)`),
      timeoutMs,
    );
    if (!symbols.length) return finish();
    const send = (m, p) => sock.write(buildFrame(encodeMessage(m, p)));
    const allIn = () => Object.keys(out).length + Object.keys(errors).length >= symbols.length;

    const start = () => {
      send("set_auth_token", ["unauthorized_user_token"]);
      symbols.forEach((sym, i) => {
        const cs = "cs_" + crypto.randomBytes(6).toString("hex") + i;
        sessions[cs] = sym;
        send("chart_create_session", [cs, ""]);
        send("resolve_symbol", [cs, "sym", "=" + JSON.stringify({ symbol: sym, adjustment: "splits" })]);
        send("create_series", [cs, "ser", "s1", "sym", "1D", bars, ""]);
      });
    };
    const onText = (text) => {
      for (const part of splitMessages(text)) {
        if (part.startsWith("~h~")) {
          sock.write(buildFrame(`~m~${part.length}~m~${part}`)); // heartbeat echo
          continue;
        }
        let j;
        try {
          j = JSON.parse(part);
        } catch (_e) {
          continue;
        }
        const p = j.p || [];
        const sym = sessions[p[0]];
        if (!sym) continue;
        if (j.m === "timescale_update") {
          const ser = (p[1] || {}).ser;
          if (ser && Array.isArray(ser.s)) out[sym] = barsToCloses(ser.s);
        } else if (j.m === "symbol_error" || j.m === "series_error") {
          errors[sym] = j.m;
        }
      }
      if (allIn()) finish();
    };

    try {
      sock = tls.connect({ host: HOST, port: 443, servername: HOST }, () => {
        const key = crypto.randomBytes(16).toString("base64");
        sock.write(
          `GET ${PATH} HTTP/1.1\r\nHost: ${HOST}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n` +
            `Sec-WebSocket-Key: ${key}\r\nSec-WebSocket-Version: 13\r\n` +
            // TradingView only serves chart data to its own origin.
            `Origin: https://www.tradingview.com\r\nUser-Agent: portfolio-tracker-v2 (github actions history backfill)\r\n\r\n`,
        );
      });
    } catch (e) {
      return finish("connect failed: " + (e && e.message));
    }
    sock.on("error", (e) => finish("socket error: " + (e && e.message)));
    sock.on("close", () => finish(allIn() ? null : "connection closed early"));
    sock.on("data", (chunk) => {
      buf = Buffer.concat([buf, chunk]);
      if (!upgraded) {
        const i = buf.indexOf("\r\n\r\n");
        if (i < 0) return;
        const head = buf.subarray(0, i).toString();
        if (!/^HTTP\/1\.1 101/.test(head)) return finish("handshake refused: " + head.split("\r\n")[0]);
        upgraded = true;
        buf = buf.subarray(i + 4);
        start();
      }
      let f;
      while (!done && (f = readFrame(buf))) {
        buf = f.rest;
        if (f.opcode === 1) onText(f.payload.toString("utf8"));
        else if (f.opcode === 9) sock.write(buildFrame(f.payload, 0xa)); // ping -> pong
        else if (f.opcode === 8) return finish(allIn() ? null : "server closed the connection");
      }
    });
  });
}
