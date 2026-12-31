import { describe, expect, test } from "bun:test";
import { ACCENT, DIM } from "../src/ui/color";
import { PANEL_MIN_WIDTH, panelFits, renderPanel } from "../src/ui/panel";
import { displayWidth, stripAnsi } from "../src/ui/text";

describe("panel", () => {
  test("uses equal display widths within the columns limit", () => {
    const lines = renderPanel({
      title: "details",
      columns: 60,
      rows: [{ label: "path", value: "界".repeat(50) }],
    }).split("\n");
    const width = displayWidth(lines[0] ?? "");
    expect(width).toBeLessThanOrEqual(60);
    expect(lines.every((line) => displayWidth(line) === width)).toBe(true);
  });

  test("wraps long values without truncation and leaves continuation labels empty", () => {
    const value = "abcdefghijklmnopqrstuvwxyz".repeat(4);
    const lines = renderPanel({
      title: "wrap",
      columns: 56,
      rows: [{ label: "path", value }],
    }).split("\n");
    const rows = lines.slice(2, -1);
    expect(rows.length).toBeGreaterThan(1);
    expect(rows[0]).toStartWith("│  path  ");
    expect(rows.slice(1).every((line) => line.startsWith("│        "))).toBe(
      true,
    );
    expect(rows.map((line) => line.slice(9, -3).trimEnd()).join("")).toBe(
      value,
    );
  });

  test("sanitizes ANSI and newlines without adding lines", () => {
    const panel = renderPanel({
      title: "safe",
      rows: [
        { label: "ansi", value: "one\x1b[31mred\x1b[0m" },
        { label: "newline", value: "two\nlines" },
      ],
    });
    expect(panel).not.toContain("\x1b");
    expect(panel).toContain("onered");
    expect(panel).toContain("two lines");
    expect(panel.split("\n")).toHaveLength(5);
  });

  test("color is opt-in and preserves plain lines", () => {
    const options = {
      title: "color",
      rows: [{ label: "key", value: "value", style: "bold" as const }],
    };
    const plain = renderPanel(options);
    expect(plain).not.toContain("\x1b");
    expect(renderPanel({ ...options, color: false })).not.toContain("\x1b");
    const colored = renderPanel({ ...options, color: true });
    expect(colored).toContain(ACCENT);
    expect(colored.split("\n").map(stripAnsi)).toEqual(plain.split("\n"));
  });

  test("aligns labelled and unlabelled values", () => {
    const lines = renderPanel({
      title: "alignment",
      rows: [{ label: "label", value: "first" }, { value: "second" }],
    }).split("\n");
    expect(lines[2]?.indexOf("first")).toBe(lines[3]?.indexOf("second"));
  });

  test("places a dim footer after a blank row", () => {
    const lines = renderPanel({
      title: "footer",
      rows: [{ label: "key", value: "value" }],
      footer: "footer text",
      color: true,
    }).split("\n");
    expect(stripAnsi(lines[3] ?? "")).toMatch(/^│\s+│$/);
    expect(lines[4]).toContain(DIM);
    expect(stripAnsi(lines[4] ?? "")).toContain("footer text");
  });

  test("panelFits rejects 55 and accepts 56", () => {
    expect(panelFits(55)).toBe(false);
    expect(panelFits(56)).toBe(true);
  });

  test("a title or label longer than the box is truncated, never overflows", () => {
    const lines = renderPanel({
      title: "t".repeat(200),
      columns: 60,
      rows: [
        { label: "l".repeat(200), value: "value" },
        { label: "short", value: "value" },
      ],
    }).split("\n");
    const width = displayWidth(lines[0] ?? "");
    expect(width).toBeLessThanOrEqual(60);
    for (const line of lines) expect(displayWidth(line)).toBe(width);
    expect(lines[1]).toContain("…");
    expect(lines[2]).toContain("…");
  });

  test("columns below the minimum floors to PANEL_MIN_WIDTH", () => {
    const lines = renderPanel({
      title: "narrow",
      columns: 20,
      rows: [{ label: "a", value: "b" }],
    }).split("\n");
    const width = displayWidth(lines[0] ?? "");
    expect(width).toBe(PANEL_MIN_WIDTH);
    for (const line of lines) expect(displayWidth(line)).toBe(width);
  });
});
