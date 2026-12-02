// TradingView chart-history client (scripts/tv-chart-history.mjs): the pure
// protocol helpers. The network call itself is best-effort and not run in CI.
import { describe, it, expect } from "vitest";
import {
  encodeMessage,
  splitMessages,
  readFrame,
  buildFrame,
  barsToCloses,
} from "../scripts/tv-chart-history.mjs";

describe("TradingView message framing", () => {
  it("wraps a message as ~m~<len>~m~<json> and splits it back", () => {
    const a = encodeMessage("set_auth_token", ["unauthorized_user_token"]);
    const json = '{"m":"set_auth_token","p":["unauthorized_user_token"]}';
    expect(a).toBe(`~m~${json.length}~m~${json}`);
    const b = encodeMessage("chart_create_session", ["cs_1", ""]);
    expect(splitMessages(a + b + "~m~4~m~~h~7")).toEqual([
      JSON.stringify({ m: "set_auth_token", p: ["unauthorized_user_token"] }),
      JSON.stringify({ m: "chart_create_session", p: ["cs_1", ""] }),
      "~h~7", // heartbeat, echoed back by the client
    ]);
  });
});

describe("websocket frames", () => {
  // server -> client frames are unmasked
  const serverFrame = (text) => {
    const p = Buffer.from(text);
    const head =
      p.length < 126
        ? Buffer.from([0x81, p.length])
        : Buffer.from([0x81, 126, p.length >> 8, p.length & 0xff]);
    return Buffer.concat([head, p]);
  };

  it("reads short and 16-bit-length frames, and waits for incomplete ones", () => {
    const big = "x".repeat(300);
    const buf = Buffer.concat([serverFrame("hi"), serverFrame(big)]);
    const f1 = readFrame(buf);
    expect(f1.opcode).toBe(1);
    expect(f1.payload.toString()).toBe("hi");
    const f2 = readFrame(f1.rest);
    expect(f2.payload.toString()).toBe(big);
    expect(f2.rest.length).toBe(0);
    expect(readFrame(serverFrame(big).subarray(0, 50))).toBeNull();
  });

  it("builds masked client frames the server can decode", () => {
    for (const text of ["ok", "y".repeat(200)]) {
      const f = readFrame(buildFrame(text));
      expect(f.opcode).toBe(1);
      expect(f.payload.toString()).toBe(text); // readFrame unmasks
    }
    expect(buildFrame("ok")[1] & 0x80).toBe(0x80); // mask bit set
  });
});

describe("barsToCloses", () => {
  it("maps chart bars to { day, close } on the bar's UTC date, skipping junk", () => {
    const t = (iso) => Date.parse(iso) / 1000;
    expect(
      barsToCloses([
        { i: 0, v: [t("2026-11-27T09:30:00Z"), 670, 676, 668, 675, 1200] },
        { i: 1, v: [t("2026-11-30T09:30:00Z"), 675, 676, 671, 673, 900] },
        { i: 2, v: [t("2026-12-01T09:30:00Z"), 673, 674, 669, null, 0] },
        { i: 3 },
      ]),
    ).toEqual([
      { day: "2026-11-27", close: 675 },
      { day: "2026-11-30", close: 673 },
    ]);
  });
});
