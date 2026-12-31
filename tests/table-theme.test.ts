import { describe, expect, test } from "bun:test";
import { formatContextItem } from "../src/cli/commands/context";
import { formatForgetLine } from "../src/cli/commands/forget";
import { formatListRow } from "../src/cli/commands/list";
import { formatSearchRow } from "../src/cli/commands/search";
import type { Tier } from "../src/core/remember";
import { BOLD, DANGER, DIM, RESET, TIER_COLOR } from "../src/ui/color";
import { displayWidth, stripAnsi } from "../src/ui/text";

describe("table theme formatters", () => {
  for (const tier of [
    "repo",
    "tree",
    "user",
  ] as const satisfies readonly Tier[]) {
    test(`${tier}: styles preserve text and alignment`, () => {
      const row = {
        id: "abcdef012345",
        kind: "fact",
        created_at: "2026-01-02T03:04:05Z",
        use_count: 2,
        body: "some\n body",
      };
      const hit = {
        id: row.id,
        tier,
        kind: row.kind,
        rank: 0.5,
        excerpt: row.body,
        provenance: {},
      };
      const item = {
        id: row.id,
        tier,
        kind: row.kind,
        excerpt: row.body,
        provenance: { tier: "repo" },
      };
      const formats = [
        (color: boolean) => formatListRow(tier, row, color),
        (color: boolean) => formatForgetLine(row.id, tier, "/store", color),
        (color: boolean) => formatSearchRow(hit, color),
        (color: boolean) => formatContextItem(item, color),
      ];
      for (const format of formats) {
        const plain = format(false);
        const colored = format(true);
        expect(plain).not.toContain("\x1b");
        expect(colored).toContain(`${TIER_COLOR[tier]}${tier}${RESET}`);
        expect(stripAnsi(colored)).toBe(plain);
        expect(displayWidth(colored)).toBe(displayWidth(plain));
      }
      expect(formatContextItem(item, false)).toBe(JSON.stringify(item));
      expect(formatForgetLine(row.id, tier, "/store", true)).toContain(
        `${DANGER}forgot${RESET} ${BOLD}${row.id}${RESET}`,
      );
      expect(formatListRow(tier, row, true)).toContain(
        `${DIM}abcdef01${RESET}`,
      );
      expect(formatSearchRow(hit, true)).toContain(`${DIM}0.5000${RESET}`);
    });
  }
});
