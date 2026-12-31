import { describe, expect, test } from "bun:test";
import {
  displayWidth,
  padEnd,
  padStart,
  sliceAnsi,
  stripAnsi,
  truncate,
  wrap,
} from "../src/ui/text";

describe("displayWidth", () => {
  test("ascii counts one cell per character", () => {
    expect(displayWidth("tierkeep")).toBe(8);
    expect(displayWidth("")).toBe(0);
  });

  test("CJK counts two cells", () => {
    expect(displayWidth("記憶")).toBe(4);
    expect(displayWidth("a記b")).toBe(4);
  });

  test("emoji counts two cells", () => {
    expect(displayWidth("🧠")).toBe(2);
  });

  test("escape sequences are not counted", () => {
    expect(displayWidth("\x1b[31mred\x1b[0m")).toBe(3);
    expect(stripAnsi("\x1b[1;32mgreen\x1b[0m")).toBe("green");
  });
});

describe("sliceAnsi", () => {
  test("cuts by display cells and keeps the escape codes", () => {
    const line = "A\x1b[36mB\x1b[0mCD";
    expect(sliceAnsi(line, 1, 2)).toBe("\x1b[36mB");
    expect(stripAnsi(sliceAnsi(line, 1, 2))).toBe("B");
  });

  test("does not drag along codes whose glyph fell outside the range", () => {
    const line = "\x1b[36m│\x1b[0mab";
    expect(sliceAnsi(line, 1, 3)).toBe("\x1b[0mab");
  });

  test("never splits a wide character at the boundary", () => {
    expect(stripAnsi(sliceAnsi("a記b", 1, 2))).toBe("");
    expect(stripAnsi(sliceAnsi("a記b", 1, 3))).toBe("記");
  });

  test("empty range returns empty", () => {
    expect(sliceAnsi("abc", 2, 2)).toBe("");
  });
});

describe("truncate", () => {
  test("short text is returned unchanged", () => {
    expect(truncate("hello", 10)).toBe("hello");
  });

  test("long text is cut and marked with an ellipsis", () => {
    expect(truncate("hello world", 6)).toBe("hello…");
    expect(displayWidth(truncate("hello world", 6))).toBe(6);
  });

  test("never splits a wide character", () => {
    const out = truncate("記憶記憶記憶", 5);
    expect(displayWidth(out)).toBeLessThanOrEqual(5);
    expect(out.endsWith("…")).toBe(true);
  });

  test("zero or negative width yields nothing", () => {
    expect(truncate("hello", 0)).toBe("");
    expect(truncate("hello", -3)).toBe("");
  });
});

describe("padding", () => {
  test("padEnd reaches the requested width in cells, not characters", () => {
    expect(displayWidth(padEnd("記憶", 10))).toBe(10);
    expect(padEnd("ab", 4)).toBe("ab  ");
  });

  test("padStart right-aligns", () => {
    expect(padStart("42", 5)).toBe("   42");
    expect(displayWidth(padStart("記憶", 6))).toBe(6);
  });

  test("padding never exceeds the width — it truncates instead", () => {
    expect(displayWidth(padEnd("abcdefgh", 4))).toBe(4);
  });
});

describe("wrap", () => {
  test("wraps on word boundaries", () => {
    expect(wrap("the quick brown fox", 10)).toEqual(["the quick", "brown fox"]);
  });

  test("keeps blank lines", () => {
    expect(wrap("a\n\nb", 10)).toEqual(["a", "", "b"]);
  });

  test("a word longer than the width is truncated, not split mid-cell", () => {
    const lines = wrap("supercalifragilistic", 8);
    expect(lines).toHaveLength(1);
    expect(displayWidth(lines[0])).toBeLessThanOrEqual(8);
  });

  test("every produced line fits the width", () => {
    const text = "記憶 記憶 記憶 記憶 記憶 記憶 記憶";
    for (const line of wrap(text, 9)) {
      expect(displayWidth(line)).toBeLessThanOrEqual(9);
    }
  });
});
