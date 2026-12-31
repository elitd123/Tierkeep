import { describe, expect, test } from "bun:test";
import { wantsAllView, wantsTui } from "../src/cli/commands/list";
import type { MemoryRow } from "../src/core/lookup";
import {
  ACCENT,
  BOLD,
  DIM,
  RESET,
  TIER_COLOR,
  UNDERLINE,
} from "../src/ui/color";
import { renderGreeting } from "../src/ui/greeting";
import { displayWidth, stripAnsi } from "../src/ui/text";
import type { TuiRow } from "../src/ui/tui";
import {
  boxLines,
  filterRows,
  initialState,
  leftItems,
  modalLines,
  renderFrame,
  shiftFocus,
  splitKeys,
  toggleLeftItem,
} from "../src/ui/tui";

function row(over: Partial<MemoryRow> & { id: string }): MemoryRow {
  return {
    kind: "decision",
    body: "body",
    review_state: "candidate",
    origin: "cli",
    provenance: "{}",
    question_status: null,
    answer_ref: null,
    supersedes: null,
    requested_tier: null,
    sources: "[]",
    created_at: "2026-11-12T10:00:00.000Z",
    updated_at: "2026-11-12T10:00:00.000Z",
    last_used_at: null,
    use_count: 0,
    ...over,
  };
}

const rows: TuiRow[] = [
  { tier: "repo", row: row({ id: "r1", kind: "decision", body: "use bun" }) },
  {
    tier: "repo",
    row: row({
      id: "r2",
      kind: "question",
      body: "which transport",
      created_at: "2026-11-11T10:00:00.000Z",
    }),
  },
  { tier: "user", row: row({ id: "u1", kind: "fact", body: "uses drizzle" }) },
];

describe("filterRows", () => {
  test("no filter returns everything, newest first", () => {
    const out = filterRows(rows, initialState());
    expect(out.map((r) => r.row.id)).toEqual(["r1", "u1", "r2"]);
  });

  test("tier filter narrows to one tier", () => {
    const state = { ...initialState(), tier: "user" as const };
    expect(filterRows(rows, state).map((r) => r.row.id)).toEqual(["u1"]);
  });

  test("kind filter narrows to one kind", () => {
    const state = { ...initialState(), kind: "question" };
    expect(filterRows(rows, state).map((r) => r.row.id)).toEqual(["r2"]);
  });

  test("query matches body and id, case-insensitively", () => {
    expect(
      filterRows(rows, { ...initialState(), query: "BUN" }).map(
        (r) => r.row.id,
      ),
    ).toEqual(["r1"]);
    expect(
      filterRows(rows, { ...initialState(), query: "u1" }).map((r) => r.row.id),
    ).toEqual(["u1"]);
  });

  test("filters combine", () => {
    const state = {
      ...initialState(),
      tier: "repo" as const,
      kind: "question",
    };
    expect(filterRows(rows, state).map((r) => r.row.id)).toEqual(["r2"]);
  });
});

describe("leftItems", () => {
  test("lists every tier with its count, then a KINDS header and the kinds", () => {
    const items = leftItems(rows);
    expect(items.map((i) => [i.kind, i.label, i.count])).toEqual([
      ["tier", "repo", 2],
      ["tier", "tree", 0],
      ["tier", "user", 1],
      ["header", "KINDS", 0],
      ["kind", "decision", 1],
      ["kind", "question", 1],
      ["kind", "fact", 1],
    ]);
  });

  test("no TIERS header — the pane header already says it", () => {
    expect(leftItems(rows).some((i) => i.label === "TIERS")).toBe(false);
  });

  test("empty corpus still shows the three tiers", () => {
    const items = leftItems([]);
    expect(items.filter((i) => i.kind === "tier")).toHaveLength(3);
  });
});

describe("shiftFocus", () => {
  test("h/l move one pane and stop at the edges", () => {
    expect(shiftFocus(1, -1)).toBe(0);
    expect(shiftFocus(1, 1)).toBe(1);
    expect(shiftFocus(0, -1)).toBe(0);
    expect(shiftFocus(0, 1)).toBe(1);
  });
});

describe("splitKeys", () => {
  test("a held key's coalesced repeats split into one key per repeat", () => {
    expect(splitKeys("jjj")).toEqual(["j", "j", "j"]);
    expect(splitKeys("kk")).toEqual(["k", "k"]);
  });

  test("known CSI and SS3 sequences are one key each, even coalesced", () => {
    expect(splitKeys("\x1b[B\x1b[B")).toEqual(["\x1b[B", "\x1b[B"]);
    expect(splitKeys("\x1bOA\x1bOB")).toEqual(["\x1bOA", "\x1bOB"]);
    expect(splitKeys("\x1b[Z")).toEqual(["\x1b[Z"]);
  });

  test("unknown CSI/SS3 sequences are consumed whole, a lone ESC stands alone", () => {
    expect(splitKeys("\x1b[1;5A")).toEqual(["\x1b[1;5A"]);
    expect(splitKeys("\x1bOP")).toEqual(["\x1bOP"]);
    expect(splitKeys("\x1b")).toEqual(["\x1b"]);
  });

  test("plain text splits per code point and mixes with sequences", () => {
    expect(splitKeys("ab\x1b[Bc")).toEqual(["a", "b", "\x1b[B", "c"]);
    expect(splitKeys("hé")).toEqual(["h", "é"]);
    expect(splitKeys("")).toEqual([]);
  });
});

describe("toggleLeftItem", () => {
  // Enter and Space both run this — the test pins that the two keys can only
  // ever do the same thing to every left-row type.
  test("toggles a tier row on and off", () => {
    const state = initialState();
    const item = leftItems(rows)[0]; // tier repo
    toggleLeftItem(state, item);
    expect(state.tier).toBe("repo");
    toggleLeftItem(state, item);
    expect(state.tier).toBeNull();
  });

  test("toggles a kind row on and off", () => {
    const state = initialState();
    const item = leftItems(rows).find((i) => i.kind === "kind");
    expect(item).toBeDefined();
    toggleLeftItem(state, item);
    expect(state.kind).toBe("decision");
    toggleLeftItem(state, item);
    expect(state.kind).toBeNull();
  });

  test("toggles a repo row on and off", () => {
    const state = { ...initialState(), repoList: ["/x/alpha"] };
    const item = leftItems(rows, ["/x/alpha"]).find((i) => i.kind === "repo");
    expect(item).toBeDefined();
    toggleLeftItem(state, item);
    expect(state.repo).toBe("/x/alpha");
    toggleLeftItem(state, item);
    expect(state.repo).toBeNull();
  });

  test("header rows and a missing row are a no-op", () => {
    const state = initialState();
    toggleLeftItem(
      state,
      leftItems(rows).find((i) => i.kind === "header"),
    );
    toggleLeftItem(state, undefined);
    expect(state.tier).toBeNull();
    expect(state.kind).toBeNull();
    expect(state.repo).toBeNull();
  });
});

describe("renderFrame", () => {
  test("every line is exactly the terminal width", () => {
    const lines = renderFrame(initialState(), rows, 100, 30);
    expect(lines).toHaveLength(30);
    for (const line of lines) {
      expect(displayWidth(stripAnsi(line))).toBe(100);
    }
  });

  test("renders at the minimum supported size without overflowing", () => {
    const lines = renderFrame(initialState(), rows, 72, 16);
    for (const line of lines) expect(displayWidth(line)).toBe(72);
  });

  test("separator under headers aligns with the two pane widths", () => {
    const frame = renderFrame(initialState(), rows, 100, 30);
    const header = frame.find((line) => line.includes(" MEMORIES ─ all "));
    expect(header).toBe(
      `├ TIERS ${"─".repeat(12)}┼ MEMORIES ─ all ${"─".repeat(62)}┤`,
    );
    expect(frame).toHaveLength(30);
  });

  test("uses the readable install wordmark and keeps the memory count", () => {
    const frame = renderFrame(initialState(), rows, 100, 30);
    const greetingArt = renderGreeting().split("\n").slice(1, 7);
    for (const [i, line] of greetingArt.entries()) {
      expect(frame[i + 1]).toContain(line.slice(3, -3));
    }
    expect(frame[0]).toContain("3 of 3 memories");
    // The small title carries the brand; the big block art stays TIERKEEP.
    expect(renderFrame(initialState(), rows, 72, 16)[0]).toContain(
      "BY-DORA.co",
    );
    expect(renderFrame(initialState(), rows, 100, 30)[0]).toContain(
      "BY-DORA.co",
    );
  });

  test("the pinned detail renders as a centered popup box, not a pane", () => {
    const body = "Write integration tests before changing the parser.";
    const selected = [{ tier: "repo" as const, row: row({ id: "r1", body }) }];
    const frame = renderFrame(
      { ...initialState(), detailFor: "r1" },
      selected,
      80,
      24,
    );
    // The popup: labelled top border plus card rows, centered over the frame.
    const top = frame.findIndex((line) => stripAnsi(line).includes("┌"));
    expect(top).toBeGreaterThan(0);
    expect(stripAnsi(frame[top] ?? "")).toContain("DETAIL");
    const joined = frame.join("\n");
    expect(joined).toContain("DECISION");
    expect(joined).toContain("12 Nov 2026");
    expect(joined).toContain(`▎ ${body}`);
    expect(joined).toContain("id r1");
    // The UI around the box stays visible: the box never covers the title
    // row or the keybar rows.
    expect(stripAnsi(frame[0] ?? "")).toContain("BY-DORA.co");
    expect(stripAnsi(frame[frame.length - 2] ?? "")).toContain("q quit");
    expect(joined).toContain("q quit");
    // Centered within rows 1..length-4 (title and keybar stay clear): equal
    // margins above and below the box, within one row.
    const bottom = frame.findIndex((line) => stripAnsi(line).includes("└"));
    expect(Math.abs(top - 1 - (frame.length - 4 - bottom))).toBeLessThanOrEqual(
      1,
    );
    const next = renderFrame(
      { ...initialState(), midIndex: 1, detailFor: "u1" },
      rows,
      100,
      30,
    );
    expect(next.join("\n")).toContain("id u1");
    expect(next.join("\n")).toContain("uses drizzle");
  });

  test("no detail popup until a memory is pinned (detailFor)", () => {
    const unpinned = renderFrame(initialState(), rows, 100, 30).join("\n");
    expect(unpinned).not.toContain("┌");
    expect(unpinned).not.toContain("id r1");
    const pinned = renderFrame(
      { ...initialState(), detailFor: "r1" },
      rows,
      100,
      30,
    ).join("\n");
    expect(pinned).toContain("┌");
    expect(pinned).toContain("id r1");
    expect(pinned).toContain("use bun");
  });

  test("keeps the pinned card visible at the minimum size and for long bodies", () => {
    const frame = renderFrame(
      { ...initialState(), detailFor: "r1" },
      rows,
      72,
      16,
    );
    expect(frame).toHaveLength(16);
    expect(frame.join("\n")).toContain("DETAIL");
    expect(frame.join("\n")).toContain("id r1");
    const medium = [
      {
        tier: "repo" as const,
        row: row({ id: "medium", body: "Use Bun for the project" }),
      },
    ];
    expect(
      renderFrame(
        { ...initialState(), detailFor: "medium" },
        medium,
        72,
        16,
      ).join("\n"),
    ).toContain("id medium");
    const long = [
      {
        tier: "repo" as const,
        row: row({ id: "long", body: "more text ".repeat(50) }),
      },
    ];
    const longFrame = renderFrame(
      { ...initialState(), detailFor: "long" },
      long,
      72,
      16,
    );
    expect(longFrame).toHaveLength(16);
    expect(longFrame.join("\n")).toContain("DETAIL");
    expect(longFrame.join("\n")).toContain("more text");
    // The UI around the box stays visible: title row and keybar are never
    // covered (the wide box can cover the left pane at small sizes; at 72
    // cols the keybar itself is truncated, so check its first line's hint).
    expect(stripAnsi(longFrame[0] ?? "")).toContain("BY-DORA.co");
    expect(longFrame.join("\n")).toContain("filter/detail");
  });

  test("scrolls long detail popups and clamps the popup viewport", () => {
    const body = Array.from({ length: 20 }, (_, i) => `line${i}`).join("\n");
    const long: TuiRow[] = [{ tier: "repo", row: row({ id: "long", body }) }];
    const state = {
      ...initialState(),
      detailScroll: 999,
      detailFor: "long",
    };
    const frame = renderFrame(state, long, 72, 16).join("\n");
    expect(state.detailScroll).toBeGreaterThan(0);
    expect(state.detailScroll).toBeLessThan(999);
    expect(frame).toContain("line19");
    expect(frame).toContain("id long");
    expect(frame).toContain("DETAIL");
  });

  test("scrolls the list to the selection while its detail popup is pinned", () => {
    const many: TuiRow[] = Array.from({ length: 24 }, (_, i) => ({
      tier: "repo",
      row: row({
        id: `id${String(i).padStart(2, "0")}`,
        body: `evidence ${i}`,
      }),
    }));
    const state = { ...initialState(), midIndex: 20, detailFor: "id20" };
    const frame = renderFrame(state, many, 72, 16).join("\n");
    expect(state.midScroll).toBeGreaterThan(0);
    expect(frame).toContain("▸ id20");
    expect(frame).toContain("evidence 20");
    expect(frame).toContain("id id20");
  });

  test("shows the pane headers and the memory count", () => {
    const joined = renderFrame(initialState(), rows, 100, 30).join("\n");
    expect(joined).toContain("TIERS");
    expect(joined).toContain("MEMORIES");
    expect(joined).toContain("3 of 3 memories");
  });

  test("memories pane has a dim column header aligned with the rows", () => {
    for (const [cols, height] of [
      [100, 30],
      [80, 24],
      [72, 16],
    ] as const) {
      const frame = renderFrame(initialState(), rows, cols, height, {
        color: true,
      });
      const heads = frame.findIndex((l) =>
        stripAnsi(l).includes(" MEMORIES ─ all "),
      );
      const header = frame[heads + 1] ?? "";
      const plain = stripAnsi(header);
      for (const col of ["id", "kind", "date", "use", "body"]) {
        expect(plain).toContain(col);
      }
      expect(header).toContain(DIM);
      // The id column lines up: header "id" and the selected row's "r1"
      // start at the same cell.
      const selected = frame.find((l) => stripAnsi(l).includes("▸ r1")) ?? "";
      expect(plain.indexOf("id")).toBe(stripAnsi(selected).indexOf("r1"));
      expect(frame).toHaveLength(height);
      for (const line of frame)
        expect(displayWidth(stripAnsi(line))).toBe(cols);
    }
  });

  test("marks the selected row and shows its pinned detail", () => {
    // The marker lives in the list; the popup may cover it at this size, so
    // assert the marker on the unpinned frame and the card on the pinned one.
    const list = renderFrame(initialState(), rows, 100, 30).join("\n");
    expect(list).toContain("▸ r1");
    const pinned = renderFrame(
      { ...initialState(), detailFor: "r1" },
      rows,
      100,
      30,
    ).join("\n");
    expect(pinned).toContain("use bun");
    expect(pinned).toContain("DECISION");
  });

  test("empty corpus renders an empty state, not a crash", () => {
    const lines = renderFrame(initialState(), [], 100, 24);
    const joined = lines.join("\n");
    expect(joined).toContain("0 of 0 memories");
    expect(joined).toContain("no memories match");
  });

  test("search mode shows the draft in the keybar", () => {
    const state = {
      ...initialState(),
      mode: "search" as const,
      searchDraft: "bun",
    };
    expect(renderFrame(state, rows, 100, 24).join("\n")).toContain("/ bun");
  });

  test("confirm mode draws a modal naming the memory and its body", () => {
    const state = {
      ...initialState(),
      mode: "confirm" as const,
      deleteTarget: rows[0],
    };
    const lines = renderFrame(state, rows, 100, 24);
    const joined = lines.join("\n");
    expect(joined).toContain("delete this memory?");
    expect(joined).toContain("id r1  decision  repo");
    expect(joined).toContain("y delete · n cancel");
    // The box is a popup centered over the whole frame: only the frame's own
    // walls and the box walls survive on a covered line.
    const boxed = lines.filter((line) => line.includes("delete this memory?"));
    expect(boxed).toHaveLength(1);
    // frame left wall, box left, box right, frame right wall (at 100 cols the
    // 78-wide box starts at col 11, covering the pane divider at col 16).
    expect(boxed[0]?.match(/│/g)).toHaveLength(4);
    for (const line of lines) expect(displayWidth(line)).toBe(100);
    // The keybar keeps the hints: the modal carries the question.
    expect(joined).toContain("e edit");
    // The backdrop is not blanked: the UI around the box stays visible
    // (title row and keybar are never covered by the box).
    expect(stripAnsi(lines[0] ?? "")).toContain("BY-DORA.co");
    expect(joined).toContain("q quit");
  });

  test("the popup dims the backdrop when colour is on", () => {
    const state = {
      ...initialState(),
      mode: "confirm" as const,
      deleteTarget: rows[0],
    };
    const lines = renderFrame(state, rows, 100, 24, { color: true });
    // A line not covered by the box is dimmed but still readable.
    const title = lines[0] ?? "";
    expect(title.startsWith(DIM)).toBe(true);
    expect(stripAnsi(title)).toContain("BY-DORA.co");
  });

  test("the dimmed backdrop keeps accent-painted walls lit", () => {
    const state = {
      ...initialState(),
      focus: 1 as const,
      mode: "confirm" as const,
      deleteTarget: rows[0],
    };
    const lines = renderFrame(state, rows, 100, 24, { color: true });
    // No dim may sit directly in front of the accent: the walls stay lit.
    expect(lines.some((l) => l.includes(`${DIM}${ACCENT}`))).toBe(false);
    expect(lines.some((l) => l.includes(`${ACCENT}│${RESET}`))).toBe(true);
  });

  test("rows beside the popup keep their own colours, not dim white", () => {
    const state = {
      ...initialState(),
      focus: 1 as const,
      mode: "confirm" as const,
      deleteTarget: rows[0],
    };
    const lines = renderFrame(state, rows, 100, 24, { color: true });
    const line =
      lines.find((l) => stripAnsi(l).includes("delete this memory?")) ?? "";
    const idx = line.indexOf("delete this memory?");
    const head = line.slice(0, line.lastIndexOf("│", idx));
    // The covered row's own paint (tier colour in the left pane) survives
    // beside the box instead of being stripped to dim white.
    expect(Object.values(TIER_COLOR).some((c) => head.includes(c))).toBe(true);
  });

  test("the centered modal keeps the frame walls and their focus colour", () => {
    for (const focus of [0, 1] as const) {
      const state = {
        ...initialState(),
        focus,
        mode: "confirm" as const,
        deleteTarget: rows[0],
      };
      const line =
        renderFrame(state, rows, 100, 24, { color: true }).find((l) =>
          stripAnsi(l).includes("delete this memory?"),
        ) ?? "";
      const accented = line.split(`${ACCENT}│`).length - 1;
      // Exactly one frame wall is lit: the left one at focus 0, else the right.
      expect(accented).toBe(1);
      expect(stripAnsi(line).match(/│/g)).toHaveLength(4);
    }
  });

  test("the centered modal is horizontally centered in the frame", () => {
    const state = {
      ...initialState(),
      mode: "confirm" as const,
      deleteTarget: rows[0],
    };
    const lines = renderFrame(state, rows, 100, 24);
    const line = lines.find((l) => l.includes("delete this memory?")) ?? "";
    const plain = stripAnsi(line);
    // Anchor on the box content, not on a wall (the pane divider is also a │).
    const textIdx = plain.indexOf("delete this memory?");
    const boxLeft = plain.lastIndexOf("│", textIdx);
    const boxRight = plain.indexOf("│", textIdx);
    // Box centered: the margins inside the frame walls (cols 0 and 99) match
    // to within the floor() cell.
    expect(Math.abs(boxLeft - 1 - (99 - boxRight))).toBeLessThanOrEqual(1);
  });

  test("popup widths are 1.5x the old 60/52, capped at cols-4", () => {
    // Detail popup at 100 cols: 90 wide, centered -> margins (100-90)/2 = 5.
    const detail = renderFrame(
      { ...initialState(), detailFor: "r1" },
      rows,
      100,
      30,
    );
    const dLine = detail.find((l) => stripAnsi(l).includes("DETAIL")) ?? "";
    const dPlain = stripAnsi(dLine);
    const dBoxLeft = dPlain.indexOf("┌");
    const dBoxRight = dPlain.indexOf("┐");
    expect(dBoxRight - dBoxLeft + 1).toBe(90);
    expect(dBoxLeft).toBe(5);
    // Delete confirm at 100 cols: 78 wide -> margins 11.
    const modal = renderFrame(
      { ...initialState(), mode: "confirm" as const, deleteTarget: rows[0] },
      rows,
      100,
      30,
    );
    const mLine = modal.find((l) => l.includes("delete this memory?")) ?? "";
    const mPlain = stripAnsi(mLine);
    const mBoxLeft = mPlain.lastIndexOf(
      "│",
      mPlain.indexOf("delete this memory?"),
    );
    const mBoxRight = mPlain.indexOf(
      "│",
      mPlain.indexOf("delete this memory?"),
    );
    expect(mBoxRight - mBoxLeft + 1).toBe(78);
    // At 80 cols the cap kicks in: cols-4 = 76 for both.
    const small = renderFrame(
      { ...initialState(), detailFor: "r1" },
      rows,
      80,
      24,
    );
    const sLine = small.find((l) => stripAnsi(l).includes("DETAIL")) ?? "";
    const sPlain = stripAnsi(sLine);
    expect(sPlain.indexOf("┐") - sPlain.indexOf("┌") + 1).toBe(76);
  });

  test("popups have a blank padding row inside the top and bottom borders", () => {
    const blank = (l: string) => stripAnsi(l).replace(/│/g, "").trim() === "";
    const box = boxLines("DETAIL", ["hello"], 40);
    expect(box).toHaveLength(5); // border, pad, content, pad, border
    expect(blank(box[1] ?? "")).toBe(true);
    expect(blank(box[3] ?? "")).toBe(true);
    expect(stripAnsi(box[2] ?? "")).toContain("hello");
    const modal = modalLines(rows[0], 52, false);
    expect(blank(modal[1] ?? "")).toBe(true);
    expect(blank(modal[modal.length - 2] ?? "")).toBe(true);
    // Every box row is exactly the box width.
    for (const line of box) expect(displayWidth(line)).toBe(40);
    for (const line of modal) expect(displayWidth(line)).toBe(52);
  });

  test("a terminal too short for the modal falls back to the keybar prompt", () => {
    const state = {
      ...initialState(),
      mode: "confirm" as const,
      deleteTarget: rows[0],
    };
    const joined = renderFrame(state, rows, 100, 12).join("\n");
    expect(joined).toContain("delete r1 from the repo store?");
    expect(joined).toContain("y confirm");
    expect(joined).not.toContain("delete this memory?");
  });

  test("a CJK body does not break the frame", () => {
    const cjk: TuiRow[] = [
      { tier: "repo", row: row({ id: "c1", body: "記憶 記憶 記憶 記憶" }) },
    ];
    for (const line of renderFrame(initialState(), cjk, 90, 20)) {
      expect(displayWidth(line)).toBe(90);
    }
  });
});

describe("renderFrame color", () => {
  test("stripping color preserves every line and width at both sizes with CJK", () => {
    const cjk: TuiRow[] = [
      { tier: "repo", row: row({ id: "c1", body: "記憶 記憶 記憶 記憶" }) },
    ];
    for (const [cols, height] of [
      [100, 30],
      [80, 24],
      [72, 22],
      [72, 16],
    ] as const) {
      for (const corpus of [rows, cjk]) {
        for (const focus of [0, 1] as const) {
          const state = { ...initialState(), focus };
          const plain = renderFrame(state, corpus, cols, height, {
            color: false,
          });
          const colored = renderFrame(state, corpus, cols, height, {
            color: true,
          });
          expect(colored.map(stripAnsi)).toEqual(plain);
          expect(colored).toHaveLength(height);
          expect(plain).toHaveLength(height);
          for (const line of colored)
            expect(displayWidth(stripAnsi(line))).toBe(cols);
        }
      }
    }
  });

  test("tier-coloured left pane dims counts and leaves kind rows plain", () => {
    const frame = renderFrame(initialState(), rows, 100, 30, { color: true });
    const bodyStart =
      frame.findIndex((line) => stripAnsi(line).includes("MEMORIES ─ all")) + 1;
    for (const [offset, tier, count] of [
      [0, "repo", "2"],
      [1, "tree", "0"],
      [2, "user", "1"],
    ] as const) {
      expect(frame[bodyStart + offset]).toContain(`${TIER_COLOR[tier]}${tier}`);
      expect(frame[bodyStart + offset]).toContain(`${DIM}  ${count}${RESET}`);
    }
    expect(frame[bodyStart + 4]).toContain("decision");
    expect(frame[bodyStart + 4]).not.toContain(`${DIM}  1`);
  });

  test("middle columns and detail labels are dimmed while tier values are coloured", () => {
    // Unpinned frame: the selected list row (the popup can cover it when open).
    const frame = renderFrame(initialState(), rows, 100, 30, { color: true });
    const selected = frame.find((line) => stripAnsi(line).includes("▸ r1"));
    expect(selected).toContain(`${DIM}r1${RESET}`);
    expect(selected).toContain(`${DIM}decision  ${RESET}`);
    expect(selected).toContain(`${DIM}11-12${RESET}`);
    expect(selected).toContain("use bun");
    // Pinned frame: the detail popup card carries the dim footer.
    const pinned = renderFrame(
      { ...initialState(), detailFor: "r1" },
      rows,
      100,
      30,
      { color: true },
    ).join("\n");
    // The footer is one dim line: only the id is labelled, the rest reads as prose.
    expect(pinned).toContain(`${DIM}id${RESET} r1`);
    expect(pinned).toContain("candidate");
    expect(pinned).toContain("requested —");
    expect(pinned).toContain(`${TIER_COLOR.repo}repo${RESET}`);
    expect(pinned).toContain(`${BOLD}${ACCENT}DECISION${RESET}`);
  });

  test("memory columns retain dim styling at minimum width", () => {
    const longIdRows: TuiRow[] = [
      { tier: "repo", row: row({ id: "12345678-1234" }) },
    ];
    const plain = renderFrame(initialState(), longIdRows, 72, 16);
    const colored = renderFrame(initialState(), longIdRows, 72, 16, {
      color: true,
    });
    expect(colored.map(stripAnsi)).toEqual(plain);
    const selected = colored.find((line) =>
      stripAnsi(line).includes("▸ 12345678"),
    );
    expect(selected).toContain(`${DIM}12345678${RESET}`);
    expect(selected).toContain(`${DIM}decision  ${RESET}`);
  });

  test("keybar shows arrows first, vim keys in parentheses, bold keys", () => {
    const frame = renderFrame(initialState(), rows, 100, 30, { color: true });
    const bar = frame.slice(-3, -1).join("\n");
    for (const [key, label] of [
      ["↑↓(jk)", "move"],
      ["←→(hl)", "pane"],
      ["⏎/␣", "filter/detail"],
      ["/", "search"],
      ["tab", "repo filter"],
      ["tab", "pane"],
      ["e", "edit"],
      ["d", "del"],
      ["y", "copy"],
      ["r", "reload"],
      ["q", "quit"],
    ]) {
      expect(bar).toContain(`${BOLD}${key}${RESET} ${DIM}${label}${RESET}`);
    }
    expect(bar).toContain(`${DIM}·${RESET}`);
  });

  test("keybar fits one 78-cell line at 80 columns", () => {
    const frame = renderFrame(initialState(), rows, 80, 24, { color: true });
    const bar = frame.slice(-3, -1).map(stripAnsi);
    expect(bar.join("\n")).toContain("⏎/␣ filter/detail");
    expect(bar.join("\n")).toContain("tab repo filter");
    expect(bar.join("\n")).toContain("q quit");
    // No key hint was truncated off the right edge at 80 columns.
    for (const line of bar) expect(displayWidth(line)).toBe(80);
  });

  test("color is opt-in and includes accent and underline", () => {
    const colored = renderFrame(initialState(), rows, 100, 30, {
      color: true,
    }).join("\n");
    expect(colored).toContain(ACCENT);
    expect(colored).toContain(UNDERLINE);
    expect(
      renderFrame(initialState(), rows, 100, 30, { color: false }).join("\n"),
    ).not.toContain("\x1b");
    expect(renderFrame(initialState(), rows, 100, 30).join("\n")).not.toContain(
      "\x1b",
    );
  });

  test("focused pane outline and heading move with focus", () => {
    const frames = ([0, 1] as const).map((focus) =>
      renderFrame({ ...initialState(), focus }, rows, 100, 30, { color: true }),
    );
    expect(new Set(frames.map((frame) => frame.join("\n"))).size).toBe(2);
    for (const [focus, frame] of frames.entries()) {
      const selected = frame.findIndex((line) =>
        stripAnsi(line).includes("▸ r1"),
      );
      const parts = (frame[selected] ?? "").split("│");
      expect(parts).toHaveLength(4);
      // focus 0 lights the left wall + left cell; focus 1 the middle + right.
      for (let index = 0; index < 3; index++) {
        const accented = focus === 0 ? index < 2 : index > 0;
        expect(parts[index]?.endsWith(ACCENT)).toBe(accented);
        expect(parts[index + 1]?.startsWith(RESET)).toBe(accented);
      }
      expect(frame.join("\n")).toContain(
        `${BOLD}${ACCENT} ${["TIERS", "MEMORIES"][focus]}`,
      );
      // The focused pane's bottom edge is part of the frame separator.
      const sep = frame[frame.length - 4] ?? "";
      const leftLit = sep.indexOf(`${ACCENT}─`);
      expect(leftLit).toBeGreaterThan(-1);
      expect(sep.includes(`${ACCENT}─`)).toBe(true);
      const heads = frame.find((line) => stripAnsi(line).includes(" TIERS "));
      expect(heads?.includes(`${ACCENT}─`)).toBe(true);
    }
  });

  test("selected memory cell is underlined and its triangle accented", () => {
    const line =
      renderFrame(initialState(), rows, 100, 30, { color: true }).find((item) =>
        stripAnsi(item).includes("▸ r1"),
      ) ?? "";
    expect(line).toContain(`${UNDERLINE}${BOLD}${ACCENT}▸${RESET}`);
    expect(line).toContain(
      `${UNDERLINE}${BOLD} ${DIM}r1${RESET}${UNDERLINE}${BOLD}`,
    );
  });

  test("focused left row is underlined while an active bullet stays plain", () => {
    const state = {
      ...initialState(),
      focus: 0 as const,
      tier: "tree" as const,
    };
    const frame = renderFrame(state, rows, 100, 30, { color: true });
    expect(frame.join("\n")).toContain(
      `${UNDERLINE}${ACCENT}▸${RESET}${UNDERLINE} ${TIER_COLOR.repo}repo`,
    );
    expect(frame.join("\n")).toContain(`• ${TIER_COLOR.tree}tree`);
  });
});

describe("wantsTui", () => {
  test("a TTY on both ends opens the interface", () => {
    expect(wantsTui({}, { stdin: true, stdout: true })).toBe(true);
  });

  test("a pipe anywhere keeps the plain table", () => {
    expect(wantsTui({}, { stdin: false, stdout: true })).toBe(false);
    expect(wantsTui({}, { stdin: true, stdout: false })).toBe(false);
  });

  test("--json and --plain always mean the table", () => {
    expect(wantsTui({ json: true }, { stdin: true, stdout: true })).toBe(false);
    expect(wantsTui({ plain: true }, { stdin: true, stdout: true })).toBe(
      false,
    );
  });
});

describe("wantsAllView", () => {
  test("the interactive list opens on every registered repo by default", () => {
    expect(wantsAllView({})).toBe(true);
    expect(wantsAllView({ all: true })).toBe(true);
  });

  test("--cascade keeps the cwd walk reachable and wins over --all", () => {
    expect(wantsAllView({ cascade: true })).toBe(false);
    expect(wantsAllView({ cascade: true, all: true })).toBe(false);
  });
});

describe("list --all", () => {
  const allRows: TuiRow[] = [
    {
      tier: "repo",
      row: row({ id: "a1", body: "alpha memory" }),
      repo: "/x/alpha",
    },
    {
      tier: "repo",
      row: row({ id: "b1", body: "beta memory" }),
      repo: "/x/beta",
    },
  ];

  test("leftItems gains a REPOS group with every registered repo and counts", () => {
    const items = leftItems(allRows, ["/x/alpha", "/x/beta", "/x/empty"]);
    expect(items.map((i) => [i.kind, i.label, i.count])).toEqual([
      ["tier", "repo", 2],
      ["tier", "tree", 0],
      ["tier", "user", 0],
      ["header", "KINDS", 0],
      ["kind", "decision", 2],
      ["header", "REPOS", 0],
      ["repo", "alpha", 1],
      ["repo", "beta", 1],
      ["repo", "empty", 0],
    ]);
  });

  test("the cascade view never gains a REPOS group", () => {
    expect(leftItems(allRows).some((i) => i.kind === "repo")).toBe(false);
    expect(leftItems(allRows, null).some((i) => i.kind === "repo")).toBe(false);
  });

  test("filterRows narrows to the selected repo", () => {
    const state = { ...initialState(), repo: "/x/alpha" };
    expect(filterRows(allRows, state).map((r) => r.row.id)).toEqual(["a1"]);
    expect(
      filterRows(allRows, { ...initialState(), repo: "/x/empty" }),
    ).toEqual([]);
  });

  test("repos are listed at 80×24 and selecting one filters the memories", () => {
    const state = { ...initialState(), repoList: ["/x/alpha", "/x/beta"] };
    const frame = renderFrame(state, allRows, 80, 24).join("\n");
    expect(frame).toContain("REPOS");
    expect(frame).toContain("alpha");
    expect(frame).toContain("beta");
    expect(frame).toContain("2 of 2 memories");
    for (const line of renderFrame(state, allRows, 80, 24)) {
      expect(displayWidth(line)).toBe(80);
    }

    const selected = { ...state, repo: "/x/alpha" };
    const filtered = renderFrame(selected, allRows, 80, 24).join("\n");
    expect(filtered).toContain("MEMORIES ─ alpha");
    expect(filtered).toContain("1 of 2 memories");
    expect(filtered).toContain("alpha memory");
    expect(filtered).not.toContain("beta memory");
    for (const line of renderFrame(selected, allRows, 80, 24)) {
      expect(displayWidth(line)).toBe(80);
    }
  });

  test("the cascade default renders no REPOS group", () => {
    const frame = renderFrame(initialState(), allRows, 80, 24).join("\n");
    expect(frame).not.toContain("REPOS");
    expect(frame).not.toContain("MEMORIES ─ alpha");
  });

  test("the detail card carries the owning repo path", () => {
    const state = {
      ...initialState(),
      repoList: ["/x/alpha", "/x/beta"],
      detailFor: "a1",
    };
    const frame = renderFrame(state, allRows, 80, 24).join("\n");
    // Equal created_at, so the id sorts ascending: a1 selected, alpha first.
    expect(frame).toContain("repo /x/alpha");
  });
});
