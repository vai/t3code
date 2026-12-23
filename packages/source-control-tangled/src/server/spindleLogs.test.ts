import { describe, expect, it } from "vite-plus/test";

import { hex, REAL_FRAMES } from "./spindleLogFrames.fixture.ts";
import { decodeCbor, parseLogFrame, renderLogFrame } from "./spindleLogs.ts";

describe("spindle log frames", () => {
  it("reads a real control frame's header and body, its step a negative integer", () => {
    const frame = REAL_FRAMES[0]!;
    const [header, at] = decodeCbor(frame);
    expect(header).toEqual({ t: "#control", op: 1 });
    expect(decodeCbor(frame, at)).toEqual([
      {
        kind: "system",
        step: -1,
        time: "2026-12-23T13:05:46+02:00",
        status: "start",
        content: "microVM setup",
        workflow: "check.yml",
      },
      frame.length,
    ]);
    expect(parseLogFrame(REAL_FRAMES[1]!)).toEqual({
      type: "data",
      content: "starting microVM image nixos\n",
    });
  });

  it("reads the rest of CBOR that a frame may hold", () => {
    // [h'0102', 1.5 (half), 100000.0 (single), -1000, null, true, tag 42("x"), 2^32]
    const [value, end] = decodeCbor(
      hex(
        "88" +
          "420102" +
          "f93e00" +
          "fa47c35000" +
          "3903e7" +
          "f6" +
          "f5" +
          "d82a6178" +
          "1b0000000100000000",
      ),
    );
    expect(value).toEqual([
      Uint8Array.from([1, 2]),
      1.5,
      100000,
      -1000,
      null,
      true,
      "x",
      4294967296,
    ]);
    expect(end).toBe(30);
    // Cut short, or indefinite: not a frame.
    expect(parseLogFrame(REAL_FRAMES[0]!.subarray(0, 40))).toBeNull();
    expect(parseLogFrame(hex("bf61746523646174616f7001ff"))).toBeNull();
    // An error frame is told apart, by its name.
    expect(parseLogFrame(hex("a1626f7020a1656572726f72684e6f74466f756e64"))).toEqual({
      type: "error",
      error: "NotFound",
    });
  });

  it("renders the log in steps: output as written, a heading where each step starts", () => {
    let text = "";
    for (const frame of REAL_FRAMES) {
      const parsed = parseLogFrame(frame);
      expect(parsed).not.toBeNull();
      text += renderLogFrame(parsed!, text === "" || text.endsWith("\n")) ?? "";
    }
    expect(text).toBe(
      [
        "==> microVM setup",
        "starting microVM image nixos",
        "agent connected; serial log: /tmp/spindle-microvm-3n5dgdavrdy22-check.yml-3041955990/serial.log",
        "==> import",
        "l10n-drafts: ar, ja",
        "ERROR: Error loading GDExtension configuration file: 'res://addons/zatproto/zatproto.gdextension'.",
        "",
      ].join("\n"),
    );
    expect(
      renderLogFrame(
        { type: "control", content: "", command: "make\ncheck", status: "end", outcome: "failed" },
        false,
      ),
    ).toBe("\n==> make failed\n");
  });
});
