import { describe, expect, test } from "bun:test";
import { doctorPanelResults } from "../src/cli/commands/doctor";

describe("doctorPanelResults", () => {
  test("formats passing checks and omits the separator without detail", () => {
    const result = doctorPanelResults([
      { label: "root discovered", ok: true, detail: "/repo" },
      { label: ".tierkeep not tracked by git", ok: true, detail: "" },
    ]);
    // The mark is the first segment of the value, not a label column: a
    // one-cell label beside an eight-cell "home dir" label misaligned the list.
    expect(result.rows).toEqual([
      {
        value: [
          { text: "✓ ", style: "ok" },
          { text: "root discovered — /repo", style: "plain" },
        ],
      },
      {
        value: [
          { text: "✓ ", style: "ok" },
          { text: ".tierkeep not tracked by git", style: "plain" },
        ],
      },
    ]);
    expect(result.footer).toBe("2 checks · all ok");
  });

  test("marks failures and counts them in the footer", () => {
    const result = doctorPanelResults([
      { label: "root discovered", ok: true, detail: "/repo" },
      { label: "store exists", ok: false, detail: "missing" },
    ]);
    expect(result.rows[1]).toEqual({
      value: [
        { text: "✗ ", style: "danger" },
        { text: "store exists — missing", style: "danger" },
      ],
    });
    expect(result.footer).toBe("2 checks · 1 failed");
  });
});
