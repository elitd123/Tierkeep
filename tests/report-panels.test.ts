import { describe, expect, test } from "bun:test";
import { showPanel } from "../src/cli/commands/show";
import { statsPanel } from "../src/cli/commands/stats";
import type { MemoryRow } from "../src/core/lookup";
import { TIER_COLOR } from "../src/ui/color";
import { renderPanel } from "../src/ui/panel";

describe("report panels", () => {
  test("stats keeps ordered metrics, tier colors, and explicit-scope counts", () => {
    const panel = statsPanel({
      total: 4,
      byTier: { repo: 1, tree: 1, user: 2 },
      byKind: { fact: 3, decision: 1 },
      mismatched: 1,
      decided: 4,
      userKindLanded: 2,
      userKindDecided: 3,
      crossDupes: 1,
      crossPairs: 5,
      neverUsed: 2,
      questionsOpen: 1,
    });
    expect(panel.rows.map((row) => row.label)).toEqual([
      "total",
      "by tier",
      "by kind",
      "requested != landed",
      "fact/pref at user",
      "near-dupes (≥ 0.8)",
      "never retrieved",
    ]);
    expect(panel.rows[3].value).toBe("25.0% (1/4)");
    expect(panel.rows[4].value).toBe("66.7% (2/3)");
    expect(panel.footer).toBe("placement counts explicit scopes only");
    const output = renderPanel({
      title: "stats",
      ...panel,
      columns: 120,
      color: true,
    });
    for (const tier of ["repo", "tree", "user"] as const) {
      expect(output).toContain(`${TIER_COLOR[tier]}${tier}`);
    }
  });

  test("show preserves field order and long body as a single logical row", () => {
    const row: MemoryRow = {
      id: "abc",
      kind: "fact",
      body: "long body ".repeat(100),
      review_state: "new",
      origin: "cli",
      provenance: "{}",
      question_status: null,
      answer_ref: null,
      supersedes: null,
      requested_tier: null,
      sources: "[]",
      created_at: "created",
      updated_at: "updated",
      last_used_at: null,
      use_count: 0,
    };
    const panel = showPanel(row, "tree", "/store");
    expect(panel.rows.map((item) => item.label)).toEqual([
      "id",
      "kind",
      "body",
      "tier",
      "store",
      "review state",
      "origin",
      "provenance",
      "question status",
      "answer ref",
      "supersedes",
      "requested tier",
      "sources",
      "created at",
      "updated at",
      "last used",
      "use count",
    ]);
    expect(panel.rows.filter((item) => item.label === "body")).toEqual([
      { label: "body", value: row.body },
    ]);
    expect(panel.rows[3]).toEqual({
      label: "tier",
      value: "tree",
      style: "tier-tree",
    });
    expect(panel.footer).toBe(row.id);
    expect(
      renderPanel({ title: "memory", ...panel, columns: 80, color: true }),
    ).toContain(`${TIER_COLOR.tree}tree`);
  });
});
