import { describe, expect, test } from "bun:test";
import {
  ACCENT,
  BOLD,
  DIM,
  paint,
  RESET,
  UNDERLINE,
  wantsColor,
} from "../src/ui/color";

describe("paint", () => {
  test("wraps enabled text and leaves disabled text untouched", () => {
    expect(paint(BOLD, "hello", true)).toBe(`${BOLD}hello${RESET}`);
    expect(paint(BOLD, "hello", false)).toBe("hello");
  });

  test("leaves empty text untouched", () => {
    expect(paint(BOLD, "", true)).toBe("");
    expect(paint(BOLD, "", false)).toBe("");
  });
});

describe("wantsColor", () => {
  test("NO_COLOR wins over FORCE_COLOR and a TTY", () => {
    expect(
      wantsColor({ isTTY: true }, { NO_COLOR: "1", FORCE_COLOR: "1" }),
    ).toBe(false);
  });

  test("FORCE_COLOR enables colour without a TTY", () => {
    expect(wantsColor({ isTTY: false }, { FORCE_COLOR: "1" })).toBe(true);
  });

  test("TERM=dumb disables colour on a TTY", () => {
    expect(wantsColor({ isTTY: true }, { TERM: "dumb" })).toBe(false);
  });

  test("FORCE_COLOR overrides TERM=dumb", () => {
    expect(
      wantsColor({ isTTY: false }, { TERM: "dumb", FORCE_COLOR: "1" }),
    ).toBe(true);
  });

  test("NO_COLOR wins over TERM=dumb and FORCE_COLOR", () => {
    expect(
      wantsColor(
        { isTTY: true },
        { NO_COLOR: "1", FORCE_COLOR: "1", TERM: "dumb" },
      ),
    ).toBe(false);
  });

  test("TERM=xterm-256color enables colour on a TTY", () => {
    expect(wantsColor({ isTTY: true }, { TERM: "xterm-256color" })).toBe(true);
  });

  test("a TTY enables colour", () => {
    expect(wantsColor({ isTTY: true }, {})).toBe(true);
  });

  test("an undefined isTTY disables colour", () => {
    expect(wantsColor({}, {})).toBe(false);
  });
});

describe("colour constants", () => {
  test("exact ANSI literals", () => {
    expect(RESET).toBe("\x1b[0m");
    expect(ACCENT).toBe("\x1b[38;2;110;168;254m");
    expect(DIM).toBe("\x1b[2m");
    expect(BOLD).toBe("\x1b[1m");
    expect(UNDERLINE).toBe("\x1b[4m");
  });
});
