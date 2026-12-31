import { describe, expect, test } from "bun:test";
import { formatListRow } from "../src/cli/commands/list";
import { formatSearchRow } from "../src/cli/commands/search";
import { sanitizeText } from "../src/ui/text";
import {
  initialState,
  modalLines,
  renderFrame,
  type TuiRow,
} from "../src/ui/tui";

/**
 * Security pins: a memory body is
 * untrusted text — it arrives over MCP from any harness and may carry
 * terminal escape sequences (OSC 52 clipboard write, OSC 8 hyperlinks, CSI
 * screen clears). Every human-readable render of a stored body must strip
 * them, or browsing `tierkeep list` executes them in the user's terminal.
 */

const EVIL_BODY =
  "hello \x1b]52;c;YWdlbnQ=\x07 clipboard-write \x1b]8;;https://evil.example\x07link\x1b]8;;\x07 \x1b[2J clear \x00 bell\x07 end";

function evilRow(body = EVIL_BODY): TuiRow {
  return {
    tier: "repo",
    row: {
      id: "a1b2c3d4e5f60718",
      kind: "fact",
      body,
      review_state: "captured",
      origin: "mcp",
      provenance: "{}",
      question_status: null,
      answer_ref: null,
      supersedes: null,
      requested_tier: null,
      sources: "[]",
      created_at: "2026-11-16T10:00:00.000Z",
      updated_at: "2026-11-16T10:00:00.000Z",
      last_used_at: null,
      use_count: 0,
    },
  };
}

/** No escape sequence and no control character except \n may survive. */
function expectClean(rendered: string): void {
  expect(rendered).not.toContain("\x1b");
  // biome-ignore lint/suspicious/noControlCharactersInRegex: asserting their absence needs them in the regex
  expect(rendered.replace(/\n/g, "")).toMatch(/^[^\x00-\x08\x0b-\x1f\x7f]*$/);
}

describe("sanitizeText", () => {
  test("strips OSC/CSI escapes and control chars, keeps text and newlines", () => {
    const out = sanitizeText(`a\x1b]52;c;x\x07b\x1b[2Jc\x00d\te\nf`);
    expect(out).toBe("abc d e\nf");
  });
});

describe("terminal-escape injection from stored bodies", () => {
  test("TUI frame (list row + detail popup) emits no escapes with color off", () => {
    const state = initialState();
    state.detailFor = "a1b2c3d4e5f60718";
    const frame = renderFrame(state, [evilRow()], 100, 24, { color: false });
    expectClean(frame.join("\n"));
    expect(frame.join("\n")).toContain("hello");
  });

  test("TUI frame with color on carries app paint codes but never the payload", () => {
    const state = initialState();
    state.detailFor = "a1b2c3d4e5f60718";
    const frame = renderFrame(state, [evilRow()], 100, 24, { color: true });
    const raw = frame.join("\n");
    expect(raw).toContain("\x1b["); // app's own paint codes are fine
    expect(raw).not.toContain("\x1b]"); // no OSC survives
    expect(raw).not.toContain("\x1b[2J"); // payload CSI stripped (paint never emits 2J)
    expect(raw).not.toContain("\x00");
  });

  test("delete modal strips the body excerpt", () => {
    expectClean(modalLines(evilRow(), 78, false).join("\n"));
  });

  test("editor popup strips the draft", () => {
    const state = initialState();
    state.mode = "edit";
    state.editTarget = evilRow();
    state.editDraft = EVIL_BODY;
    const frame = renderFrame(state, [evilRow()], 100, 24, { color: false });
    expectClean(frame.join("\n"));
  });

  test("search keybar strips the search draft", () => {
    const state = initialState();
    state.mode = "search";
    state.searchDraft = EVIL_BODY;
    const frame = renderFrame(state, [evilRow()], 100, 24, { color: false });
    expectClean(frame.join("\n"));
  });

  test("list --plain row strips the body", () => {
    expectClean(formatListRow("repo", evilRow().row, false));
  });

  test("search CLI row strips the excerpt", () => {
    expectClean(
      formatSearchRow(
        {
          id: "a1b2c3d4e5f60718",
          kind: "fact",
          tier: "repo",
          rank: 0.5,
          excerpt: EVIL_BODY,
          provenance: {},
        },
        false,
      ),
    );
  });

  test("plain bodies render byte-identical to before (sanitize is identity)", () => {
    const plain = evilRow("just a normal body\nwith two lines");
    const state = initialState();
    state.detailFor = plain.row.id;
    const frame = renderFrame(state, [plain], 100, 24, { color: false });
    const raw = frame.join("\n");
    expect(raw).toContain("just a normal body");
    expect(raw).toContain("with two lines");
    expect(raw).not.toContain("\x1b");
  });
});

test("C1 and bidirectional overrides cannot change the terminal display", async () => {
  const { sanitizeText } = await import("../src/ui/text");
  expect(sanitizeText("a\u009bb\u009dc\u202ed\u2066e")).toBe("a b c d e");
});
