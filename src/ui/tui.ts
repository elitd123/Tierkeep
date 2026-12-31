import { spawnSync } from "node:child_process";
import { realpathSync } from "node:fs";
import path from "node:path";
import { isInitialized } from "../core/config";
import type { MemoryRow } from "../core/lookup";
import { deleteMemory, readCascade, updateMemoryBody } from "../core/lookup";
import { TIERS, type Tier } from "../core/remember";
import { readRoots } from "../core/root";
import { openStore } from "../db/store";
import {
  ACCENT,
  BOLD,
  DANGER,
  DIM,
  paint,
  RESET,
  TIER_COLOR,
  UNDERLINE,
  wantsColor,
} from "./color";
import { GREETING_ART } from "./greeting";
import {
  displayWidth,
  padEnd,
  sanitizeText,
  sliceAnsi,
  truncate,
  wrap,
} from "./text";

/**
 * The interactive list — three panes, keyboard only, no dependencies.
 *
 * Left: tiers and kinds, doubling as filters. Right: memories above the
 * selected memory's description and metadata.
 *
 * It is a *viewer* with one destructive action (delete, behind a confirm). No
 * editing: bodies are captured text, and a TUI that rewrites them would need
 * the same provenance and dedupe care as `remember`.
 */

export interface TuiRow {
  tier: Tier;
  row: MemoryRow;
  /**
   * The registered repo whose store holds this row, present in the default
   * browse view (cascade + all repos). The pure cascade view has no repo
   * dimension — the walk from cwd already covers everything it shows. Used
   * as the delete/edit root, so a memory from another repo is corrected in
   * the store that owns it.
   */
  repo?: string;
}

export type LeftKind = "header" | "tier" | "kind" | "repo";

export interface LeftItem {
  kind: LeftKind;
  label: string;
  count: number;
  /** Set for tier and kind rows; what the filter toggles. */
  tier?: Tier;
  kindName?: string;
  /** Set for repo rows (all mode); the registered root path. */
  repoPath?: string;
}

export interface TuiState {
  /** 0 = filters (left), 1 = memories. The detail is a popup, not a pane. */
  focus: 0 | 1;
  leftIndex: number;
  midIndex: number;
  midScroll: number;
  detailScroll: number;
  tier: Tier | null;
  kind: string | null;
  repo: string | null;
  /**
   * Every registered repo that opened cleanly, `list --all` mode only. Null
   * in the cascade view, which has no REPOS group. Loaded data, not
   * interaction: `r` reload re-reads it.
   */
  repoList: string[] | null;
  query: string;
  mode: "normal" | "search" | "confirm" | "edit";
  searchDraft: string;
  editDraft: string;
  status: string;
  deleteTarget: TuiRow | null;
  editTarget: TuiRow | null;
  /**
   * The memory whose detail card is pinned open, by id — null until Enter is
   * pressed on a memory row. The detail pane does not follow the highlight;
   * it opens on demand so the bottom third is not half-empty by default.
   */
  detailFor: string | null;
}

const KIND_ORDER = [
  "decision",
  "question",
  "interest",
  "fact",
  "solution",
  "preference",
];

export function initialState(): TuiState {
  return {
    focus: 1,
    leftIndex: 0,
    midIndex: 0,
    midScroll: 0,
    detailScroll: 0,
    tier: null,
    kind: null,
    repo: null,
    repoList: null,
    query: "",
    mode: "normal",
    searchDraft: "",
    editDraft: "",
    status: "",
    deleteTarget: null,
    editTarget: null,
    detailFor: null,
  };
}

/**
 * h/l move focus one pane and stop at the edges. Tab wraps because it is a
 * cycle key; h at the left pane must not wrap to the memories pane, which is
 * what a wrap would do and what a vim user would not expect.
 */
export function shiftFocus(focus: 0 | 1, delta: -1 | 1): 0 | 1 {
  return Math.min(1, Math.max(0, focus + delta)) as 0 | 1;
}

const CSI_KEYS = ["\x1b[A", "\x1b[B", "\x1b[C", "\x1b[D", "\x1b[Z"];
const SS3_KEYS = ["\x1bOA", "\x1bOB", "\x1bOC", "\x1bOD"];

/**
 * Split a raw stdin chunk into individual keys. A held key's repeats can
 * coalesce into one read ("jjj", "\x1b[B\x1b[B") — treating the chunk as one
 * key is what made held j/k dead while arrows (one write per repeat) worked.
 * Known CSI/SS3 sequences are one key each; an unknown CSI/SS3 sequence is
 * consumed whole so it still falls to `default` instead of leaking its bytes
 * as plain keys; a lone ESC is its own key; everything else is one code
 * point per key. Pure — tested without a terminal.
 */
export function splitKeys(input: string): string[] {
  const keys: string[] = [];
  let i = 0;
  while (i < input.length) {
    if (input[i] !== "\x1b") {
      const ch = String.fromCodePoint(input.codePointAt(i) ?? 0);
      keys.push(ch);
      i += ch.length;
      continue;
    }
    const known = [...CSI_KEYS, ...SS3_KEYS].find((s) =>
      input.startsWith(s, i),
    );
    if (known) {
      keys.push(known);
      i += known.length;
      continue;
    }
    const next = input[i + 1];
    if (next === "[") {
      // CSI: ESC [ params/intermediates (<0x40) then one final byte (0x40+).
      let j = i + 2;
      while (j < input.length && input.charCodeAt(j) < 0x40) j++;
      if (j < input.length) j++;
      keys.push(input.slice(i, j));
      i = j;
    } else if (next === "O") {
      // SS3: ESC O + one byte.
      const j = Math.min(input.length, i + 3);
      keys.push(input.slice(i, j));
      i = j;
    } else {
      keys.push("\x1b");
      i++;
    }
  }
  return keys;
}

/**
 * Tiers first, then kinds. No "TIERS" header item: the pane header already
 * says TIERS, and rendering both put the word on screen twice.
 *
 * `repos` is the registered-roots list of `list --all` mode. Given, the pane
 * gains a REPOS group listing every repo (registered order, basename label) —
 * including repos with zero memories, which no rows-derived list could show.
 * Null/omitted keeps the cascade view exactly as it was.
 */
export function leftItems(
  rows: TuiRow[],
  repos: string[] | null = null,
): LeftItem[] {
  const items: LeftItem[] = [];
  for (const tier of TIERS) {
    items.push({
      kind: "tier",
      label: tier,
      count: rows.filter((r) => r.tier === tier).length,
      tier,
    });
  }
  items.push({ kind: "header", label: "KINDS", count: 0 });
  const kinds = [...new Set(rows.map((r) => r.row.kind))].sort(
    (a, b) =>
      KIND_ORDER.indexOf(a) - KIND_ORDER.indexOf(b) || a.localeCompare(b),
  );
  for (const kind of kinds) {
    items.push({
      kind: "kind",
      label: kind,
      count: rows.filter((r) => r.row.kind === kind).length,
      kindName: kind,
    });
  }
  if (repos !== null) {
    items.push({ kind: "header", label: "REPOS", count: 0 });
    for (const repoPath of repos) {
      items.push({
        kind: "repo",
        label: path.basename(repoPath),
        count: rows.filter((r) => r.repo === repoPath).length,
        repoPath,
      });
    }
  }
  return items;
}

/**
 * Toggle the filter a left row carries: tier, kind, or repo. Enter and Space
 * both run this, so the two keys can never diverge; Tab runs it for repo rows
 * only. Header rows carry no filter and are a no-op. Pure — tested without a
 * terminal.
 */
export function toggleLeftItem(
  state: TuiState,
  item: LeftItem | undefined,
): void {
  if (item?.kind === "tier") {
    state.tier = state.tier === item.tier ? null : (item.tier ?? null);
  } else if (item?.kind === "kind") {
    state.kind = state.kind === item.kindName ? null : (item.kindName ?? null);
  } else if (item?.kind === "repo") {
    state.repo = state.repo === item.repoPath ? null : (item.repoPath ?? null);
  }
}

/** Newest first, then id — a stable order the selection can survive a refresh. */
export function filterRows(rows: TuiRow[], state: TuiState): TuiRow[] {
  const q = state.query.trim().toLowerCase();
  return rows
    .filter((r) => state.tier === null || r.tier === state.tier)
    .filter((r) => state.kind === null || r.row.kind === state.kind)
    .filter((r) => state.repo === null || r.repo === state.repo)
    .filter(
      (r) =>
        q === "" ||
        r.row.body.toLowerCase().includes(q) ||
        r.row.id.toLowerCase().includes(q),
    )
    .sort(
      (a, b) =>
        b.row.created_at.localeCompare(a.row.created_at) ||
        a.row.id.localeCompare(b.row.id),
    );
}

function shortId(id: string): string {
  return id.slice(0, 8);
}

function dateOf(iso: string): string {
  return iso.slice(5, 10); // MM-DD
}

function memoryLine(r: TuiRow, width: number, color: boolean): string {
  const used = r.row.use_count > 0 ? `×${r.row.use_count}` : "  ";
  const head = `${shortId(r.row.id)}  ${r.row.kind.padEnd(10)} ${dateOf(r.row.created_at)} ${used.padStart(3)}`;
  const room = width - displayWidth(head) - 2;
  const excerpt = sanitizeText(r.row.body.replace(/\s+/g, " ").trim());
  if (displayWidth(head) > width + 1) {
    const prefix = truncate(head, width + 1).slice(0, -1);
    const parts = [
      shortId(r.row.id),
      "  ",
      r.row.kind.padEnd(10),
      " ",
      dateOf(r.row.created_at),
      " ",
      used.padStart(3),
    ];
    let remaining = prefix.length;
    const clipped = parts
      .map((part, i) => {
        const text = part.slice(0, remaining);
        remaining -= text.length;
        return i === 0 || i === 2 || i === 4 ? paint(DIM, text, color) : text;
      })
      .join("");
    return `${clipped}…`;
  }
  const styledHead = `${paint(DIM, shortId(r.row.id), color)}  ${paint(DIM, r.row.kind.padEnd(10), color)} ${paint(DIM, dateOf(r.row.created_at), color)} ${used.padStart(3)}`;
  return room > 6 ? `${styledHead}  ${truncate(excerpt, room)}` : styledHead;
}

/**
 * The memories pane's header row — the same column layout as `memoryLine`,
 * dimmed, so id/kind/date/use/body are labeled at every width. It occupies
 * row 0 of the pane and can never be selected.
 */
function columnHeader(width: number, color: boolean): string {
  const head = `${"id".padEnd(8)}  ${"kind".padEnd(10)} ${"date".padEnd(5)} ${"use".padStart(3)}`;
  // Two leading spaces: the marker column stays blank, columns align with rows.
  return paint(DIM, truncate(`  ${head}  body`, width), color);
}

const MONTHS = [
  "Jan",
  "Feb",
  "Mar",
  "Apr",
  "May",
  "Jun",
  "Jul",
  "Aug",
  "Sep",
  "Oct",
  "Nov",
  "Dec",
];

/** `2026-11-12T…` -> `12 Nov 2026`. Read off the string, so no timezone drift. */
function prettyDate(iso: string): string {
  const [year, month, day] = iso.slice(0, 10).split("-");
  const name = MONTHS[Number(month) - 1];
  return name ? `${Number(day)} ${name} ${year}` : iso.slice(0, 10);
}

/**
 * The detail card: a coloured identity line with the date pushed to the right
 * edge, the body carried by an accent bar so the text reads as the thing that
 * matters, and one dim line of provenance. The blank lines are what make it
 * read as a card instead of a paragraph.
 */
function detailLines(
  r: TuiRow | undefined,
  width: number,
  color: boolean,
  compact = false,
): string[] {
  if (!r) return [paint(DIM, "⏎ on a memory to inspect it", color)];
  const dim = (text: string) => paint(DIM, text, color);
  const left = `${paint(BOLD + ACCENT, r.row.kind.toUpperCase(), color)}  ${dim("·")}  ${paint(TIER_COLOR[r.tier], r.tier, color)}`;
  const right = dim(prettyDate(r.row.created_at));
  const gap = Math.max(2, width - displayWidth(left) - displayWidth(right));
  const header = truncate(`${left}${" ".repeat(gap)}${right}`, width);
  const uses = `${r.row.use_count} ${r.row.use_count === 1 ? "use" : "uses"}`;
  const footer = truncate(
    `${dim("id")} ${shortId(r.row.id)} ${dim("·")} ${r.row.review_state} ${dim("·")} requested ${r.row.requested_tier ?? "—"} ${dim("·")} ${uses}`,
    width,
  );
  // Under --all a memory's home repo is not on screen anywhere else in the
  // card — one dim line, so the filter state can always be reconciled.
  const repoLine = r.repo
    ? [truncate(`${dim("repo")} ${sanitizeText(r.repo)}`, width)]
    : [];
  // The bar costs two cells of width; the body wraps to what is left.
  const bar = paint(ACCENT, "▎", color);
  const body = wrap(sanitizeText(r.row.body), width - 2).map(
    (line) => `${bar} ${line}`,
  );
  // Compact drops the air when the viewport cannot hold the whole card, so the
  // id line is never the thing that falls off the bottom.
  const air = compact ? [] : [""];
  return [header, ...air, ...body, ...air, ...repoLine, footer];
}

/** The editor shows the draft the way it will be stored: wrapped, with a cursor. */
function editLines(draft: string, width: number, color: boolean): string[] {
  const text = wrap(sanitizeText(draft), width);
  const last = text.length - 1;
  text[last] = `${text[last] ?? ""}${paint(ACCENT, "▌", color)}`;
  return [paint(BOLD + ACCENT, "EDITING", color), ...text];
}

/**
 * The delete confirmation as a box that covers the panes. It names the memory
 * twice on purpose - the short id you selected and the first line of its body -
 * because "a1b2c3d4" alone is not enough to be sure you picked the right row.
 */
export function modalLines(
  target: TuiRow,
  width: number,
  color: boolean,
): string[] {
  const dim = (text: string) => paint(DIM, text, color);
  const content = width - 4;
  const excerpt = truncate(
    sanitizeText(target.row.body.replace(/\s+/g, " ").trim()),
    content - 2,
  );
  const rows = [
    paint(BOLD + DANGER, "delete this memory?", color),
    "",
    `${dim("id")} ${shortId(target.row.id)}  ${target.row.kind}  ${paint(TIER_COLOR[target.tier], target.tier, color)}`,
    excerpt,
    "",
    `${paint(BOLD, "y", color)} ${dim("delete")} · ${paint(BOLD, "n", color)} ${dim("cancel")}`,
  ];
  return [
    `┌${"─".repeat(width - 2)}┐`,
    `│ ${" ".repeat(content)} │`,
    ...rows.map((line) => `│ ${padEnd(line, content)} │`),
    `│ ${" ".repeat(content)} │`,
    `└${"─".repeat(width - 2)}┘`,
  ];
}

function border(
  left: string,
  right: string,
  width: number,
  label: string,
  tail: string,
): string {
  const fixed = displayWidth(label) + displayWidth(tail);
  const fill = Math.max(0, width - 2 - fixed);
  return `${left}${label}${"─".repeat(fill)}${tail}${right}`;
}

/** Build every terminal line for one frame. Pure — tested without a terminal. */
/**
 * A popup box: labelled top border, padded content rows, bottom border. Pure.
 */
export function boxLines(
  label: string,
  content: string[],
  width: number,
): string[] {
  const innerW = width - 4; // "│ " + content + " │"
  const pad = `│ ${" ".repeat(innerW)} │`; // blank padding row inside the box
  return [
    border("┌", "┐", width, label ? ` ${label} ` : "", ""),
    pad,
    ...content.map((line) => `│ ${padEnd(line, innerW)} │`),
    pad,
    `└${"─".repeat(width - 2)}┘`,
  ];
}

/**
 * Dim a whole frame line, re-applying the dim after each inner RESET.
 * Accent-painted chrome (frame walls, pane dividers, headings) stays lit:
 * a DIM sitting directly in front of an accent code would grey it out.
 */
function dimLine(line: string, color: boolean): string {
  if (!color) return line;
  return (DIM + line.replaceAll(RESET, RESET + DIM) + RESET)
    .replaceAll(`${DIM}${ACCENT}`, ACCENT)
    .replaceAll(`${DIM}${BOLD}${ACCENT}`, `${BOLD}${ACCENT}`)
    .replaceAll(`${DIM}${UNDERLINE}${ACCENT}`, `${UNDERLINE}${ACCENT}`)
    .replaceAll(
      `${DIM}${UNDERLINE}${BOLD}${ACCENT}`,
      `${UNDERLINE}${BOLD}${ACCENT}`,
    );
}

export function renderFrame(
  state: TuiState,
  rows: TuiRow[],
  cols: number,
  height: number,
  opts: { color?: boolean } = {},
): string[] {
  const color = opts.color === true;
  const inner = cols - 2;
  const leftW = Math.min(20, Math.max(14, Math.floor(inner * 0.2)));
  const midW = inner - leftW - 1;
  const art =
    height >= 22 &&
    GREETING_ART.every((line) => displayWidth(line) <= inner - 2)
      ? GREETING_ART
      : [];

  const visible = filterRows(rows, state);
  const items = leftItems(rows, state.repoList);
  // The detail popup shows the pinned memory (Enter/Space on a row), looked
  // up in all rows so a filter change cannot blank an open card.
  const pinned =
    state.detailFor === null
      ? undefined
      : rows.find((r) => r.row.id === state.detailFor);
  const bodyH = Math.max(3, height - 6 - art.length);
  // Two panes: the memories list takes the whole body; row 0 is the header.
  const listH = Math.max(1, bodyH - 1);

  // Keep the selection inside the window.
  if (state.midIndex < state.midScroll) state.midScroll = state.midIndex;
  if (state.midIndex >= state.midScroll + listH) {
    state.midScroll = state.midIndex - listH + 1;
  }

  const filterLabel =
    [
      state.tier,
      state.kind,
      state.repo === null ? null : path.basename(state.repo),
    ]
      .filter(Boolean)
      .join(" · ") || "all";
  const title = border(
    "╭",
    "╮",
    cols,
    ` ${paint(BOLD + ACCENT, "BY-DORA.co", color)} `,
    ` ${visible.length} of ${rows.length} memories `,
  );
  const logo = art.map(
    (line) => `│ ${padEnd(paint(ACCENT, line, color), inner - 1)}│`,
  );
  // A focused pane's rule is part of its outline, not just its label: the
  // dashes carry the accent too, or the box looks open along the top.
  const headingRule = (label: string, width: number, lit: boolean) => {
    const text = label ? truncate(` ${label} `, width) : "";
    const dashes = "─".repeat(width - displayWidth(text));
    const focused = color && lit;
    return `${paint(BOLD + ACCENT, text, focused)}${paint(ACCENT, dashes, focused)}`;
  };
  const heads = `├${headingRule("TIERS", leftW, state.focus === 0)}┼${headingRule(`MEMORIES ─ ${filterLabel}`, midW, state.focus === 1)}┤`;

  const leftLines: string[] = items.map((item, i) => {
    if (item.kind === "header") return item.label;
    const active =
      (item.kind === "tier" && state.tier === item.tier) ||
      (item.kind === "kind" && state.kind === item.kindName) ||
      (item.kind === "repo" && state.repo === item.repoPath);
    const marker =
      state.focus === 0 && state.leftIndex === i ? "▸" : active ? "•" : " ";
    const label = padEnd(item.label, leftW - 6);
    const count = String(item.count).padStart(3);
    return item.kind === "tier" && item.tier
      ? `${marker} ${paint(TIER_COLOR[item.tier], label, color)}${paint(DIM, count, color)}`
      : `${marker} ${label}${count}`;
  });

  const midLines: string[] = [columnHeader(midW - 3, color)];
  for (let i = 0; i < listH; i++) {
    const idx = state.midScroll + i;
    const r = visible[idx];
    if (!r) continue;
    const marker = idx === state.midIndex ? "▸" : " ";
    midLines.push(`${marker} ${memoryLine(r, midW - 3, color)}`);
  }
  if (visible.length === 0) {
    midLines.push(paint(DIM, "  no memories match", color));
  }

  // Restore the selection style after nested tier/column paints reset it.
  const selectedCell = (cell: string, style: string) =>
    color ? cell.replaceAll(RESET, RESET + style) : cell;

  const body: string[] = [];
  for (let i = 0; i < bodyH; i++) {
    const l = leftLines[i] ?? "";
    const m = midLines[i] ?? "";
    const focusedLeft =
      state.focus === 0 && state.leftIndex === i && i < items.length;
    const selectedMid =
      i >= 1 &&
      state.midScroll + i - 1 === state.midIndex &&
      i < midLines.length;
    const leftCell = padEnd(l, leftW);
    const midCell = padEnd(m, midW);
    const styledLeft =
      focusedLeft && l.startsWith("▸")
        ? paint(UNDERLINE + ACCENT, leftCell[0] ?? "", color) +
          paint(UNDERLINE, selectedCell(leftCell.slice(1), UNDERLINE), color)
        : paint(
            UNDERLINE,
            selectedCell(leftCell, UNDERLINE),
            color && focusedLeft,
          );
    const styledMid = selectedMid
      ? paint(UNDERLINE + BOLD + ACCENT, midCell[0] ?? "", color) +
        paint(
          UNDERLINE + BOLD,
          selectedCell(midCell.slice(1), UNDERLINE + BOLD),
          color,
        )
      : midCell;
    const leftEdge = paint(ACCENT, "│", color && state.focus === 0);
    const middleEdge = paint(ACCENT, "│", color);
    const rightEdge = paint(ACCENT, "│", color && state.focus === 1);
    body.push(`${leftEdge}${styledLeft}${middleEdge}${styledMid}${rightEdge}`);
  }

  const sep = `├${paint(ACCENT, "─".repeat(leftW), color && state.focus === 0)}┴${paint(ACCENT, "─".repeat(midW), color && state.focus === 1)}┤`;

  // The popup — delete confirm, editor, or the pinned detail card — is a box
  // centered over the whole frame. A terminal too short for the delete box
  // falls back to the keybar prompt below.
  let popup: string[] = [];
  let popupW = 0;
  if (state.mode === "confirm" && state.deleteTarget) {
    popupW = Math.min(78, cols - 4);
    popup = modalLines(state.deleteTarget, popupW, color);
    if (popup.length > bodyH || popupW < 24) popup = [];
  } else if (state.mode === "edit") {
    popupW = Math.min(90, cols - 4);
    const content = editLines(state.editDraft, popupW - 4, color);
    // The box may occupy rows 1..height-4: the title and keybar stay visible.
    const winH = Math.max(1, Math.min(content.length, height - 8)); // box = winH + 2 borders + 2 padding rows, must fit rows 1..height-4
    state.detailScroll = Math.max(
      0,
      Math.min(state.detailScroll, content.length - winH),
    );
    const window = content.slice(state.detailScroll, state.detailScroll + winH);
    while (window.length < winH) window.push("");
    popup = boxLines(
      `EDITING ${shortId(state.editTarget?.row.id ?? "")}`,
      window,
      popupW,
    );
  } else if (pinned) {
    popupW = Math.min(90, cols - 4);
    const content = detailLines(pinned, popupW - 4, color);
    const winH = Math.max(1, Math.min(content.length, height - 8)); // box = winH + 2 borders + 2 padding rows, must fit rows 1..height-4
    state.detailScroll = Math.max(
      0,
      Math.min(state.detailScroll, content.length - winH),
    );
    const label =
      content.length > winH
        ? `DETAIL ${state.detailScroll + 1}-${Math.min(state.detailScroll + winH, content.length)}/${content.length}`
        : "DETAIL";
    const window = content.slice(state.detailScroll, state.detailScroll + winH);
    while (window.length < winH) window.push("");
    popup = boxLines(label, window, popupW);
  }

  // Two rows: the arrows stay the primary hint and the vim keys ride along in
  // parentheses, which does not fit one 78-cell line.
  let keybar: string[];
  if (state.mode === "search") {
    keybar = [
      ` / ${sanitizeText(state.searchDraft)}▌   enter apply · esc cancel`,
    ];
  } else if (state.mode === "edit") {
    keybar = [
      ` editing ${shortId(state.editTarget?.row.id ?? "")} · ${state.editDraft.length} chars`,
      sanitizeText(state.status) || " ctrl+s save · esc cancel · enter newline",
    ];
  } else if (
    state.mode === "confirm" &&
    state.deleteTarget &&
    popup.length === 0
  ) {
    // Too short for the box: fall back to the keybar prompt.
    keybar = [
      ` delete ${shortId(state.deleteTarget.row.id)} from the ${state.deleteTarget.tier} store?`,
      " y confirm · n cancel",
    ];
  } else if (state.status) {
    keybar = [` ${sanitizeText(state.status)}`];
  } else {
    keybar = [
      " ↑↓(jk) move · ←→(hl) pane · ⏎/␣ filter/detail · / search",
      " tab repo filter · tab pane · e edit · d del · y copy · r reload · q quit",
    ];
  }

  if (state.mode === "normal" && !state.status && color) {
    keybar = keybar.map((line) =>
      truncate(line, inner).replace(
        /(↑↓\(jk\)|←→\(hl\)|⏎\/␣|\/|tab|e|d|y|r|q) (move|pane|filter\/detail|search|repo filter|edit|del|copy|reload|quit)|·/g,
        (match, key: string | undefined, label: string | undefined) =>
          key && label
            ? `${paint(BOLD, key, color)} ${paint(DIM, label, color)}`
            : paint(DIM, match, color),
      ),
    );
  }

  const keyRows = keybar.map((line) => `│${padEnd(line, inner)}│`);
  // A single-line bar (search, edit, confirm, status) gets a filler row so the
  // frame height stays exactly `height`.
  while (keyRows.length < 2) keyRows.push(`│${" ".repeat(inner)}│`);

  const frame = [
    title,
    ...logo,
    heads,
    ...body,
    sep,
    ...keyRows,
    `╰${"─".repeat(inner)}╯`,
  ];

  // Draw the popup: dim the whole frame so the UI stays visible, then splice
  // the box centered over it — the content left and right of the box is kept
  // (dimmed), only what is actually behind the window is covered. The frame's
  // own walls stay put, keeping the focused wall accented.
  if (popup.length > 0) {
    // Centered within rows 1..frame.length-4 so the title and the keybar
    // (status messages!) are never covered.
    const top = Math.max(
      1,
      1 + Math.floor((frame.length - 4 - popup.length) / 2),
    );
    const left = Math.floor((cols - popupW) / 2);
    for (let i = 0; i < frame.length; i++) {
      if (i >= top && i < top + popup.length) continue;
      frame[i] = dimLine(frame[i], color);
    }
    for (let i = 0; i < popup.length; i++) {
      const row = top + i;
      // Slice the line by cells, escapes intact, then dim the pieces: the
      // parts beside the box keep their original colours (accent stays lit)
      // instead of flattening to dim white.
      const raw = frame[row] ?? "";
      const before = dimLine(
        padEnd(sliceAnsi(raw, 1, left), Math.max(0, left - 1)),
        color,
      );
      const after = dimLine(
        padEnd(
          sliceAnsi(raw, left + popupW, cols - 1),
          Math.max(0, cols - 1 - left - popupW),
        ),
        color,
      );
      frame[row] =
        `${paint(ACCENT, "│", color && state.focus === 0)}${before}${color ? RESET : ""}${popup[i]}${after}${paint(ACCENT, "│", color && state.focus === 1)}`;
    }
  }

  return frame;
}

const ENTER_ALT = "\x1b[?1049h";
const EXIT_ALT = "\x1b[?1049l";
const HIDE_CURSOR = "\x1b[?25l";
const SHOW_CURSOR = "\x1b[?25h";
const HOME = "\x1b[H";

function copyToClipboard(text: string): boolean {
  // macOS only. pbcopy is part of the base system.
  const res = spawnSync("pbcopy", [], { input: text });
  return res.status === 0;
}

export interface TuiOptions {
  cwd: string;
  noHome?: boolean;
  tier?: Tier | null;
  kind?: string | null;
  /**
   * The interactive default: the cascade from cwd plus every registered
   * repo (REPOS group). `list --cascade` opts back into the plain walk.
   */
  all?: boolean;
}

/**
 * Every memory in every registered repo — the store list behind
 * `list --all`. A repo whose store failed to open (moved, purged) is
 * skipped, not fatal: one dead path must not hide the rest, the same rule
 * as the table view. Returns the rows and the cleanly-opened repo paths,
 * so the REPOS group can list even repos with zero memories.
 */
export function readAllReposRows(): { rows: TuiRow[]; repos: string[] } {
  const rows: TuiRow[] = [];
  const repos: string[] = [];
  for (const { path: rootDir } of readRoots()) {
    if (!isInitialized(rootDir)) continue;
    try {
      const db = openStore(rootDir, { readonly: true });
      try {
        const stored = db
          .query("SELECT * FROM memories ORDER BY id ASC")
          .all() as MemoryRow[];
        repos.push(rootDir);
        for (const row of stored) {
          rows.push({ tier: "repo", row, repo: rootDir });
        }
      } finally {
        db.close();
      }
    } catch {}
  }
  return { rows, repos };
}

/**
 * The interactive default: the classic cascade from cwd — true tier tags,
 * home store included — plus every registered repo's store. Deduplicated by
 * id, with the cascade copy winning, so a repo on the cascade keeps its
 * real tier instead of collapsing to `repo`. Rows held by a registered root
 * carry `repo` (the REPOS filter and the delete/edit root); home rows do
 * not. `list --cascade` skips this and shows the plain walk.
 */
export function readBrowseRows(
  cwd: string,
  noHome?: boolean,
): { rows: TuiRow[]; repos: string[] } {
  const collected = readAllReposRows();
  const registered = new Set(collected.repos);
  const seen = new Set<string>();
  const rows: TuiRow[] = [];
  for (const { ref, rows: stored } of readCascade(cwd, { noHome })) {
    // The registry stores realpaths; the walk may not have resolved symlinks
    // (macOS tmpdir is /var -> /private/var), so normalize before comparing.
    const dir = realpathSync(ref.dir);
    const repo = ref.tier !== "user" && registered.has(dir) ? dir : undefined;
    for (const row of stored) {
      seen.add(row.id);
      rows.push(
        repo === undefined
          ? { tier: ref.tier, row }
          : { tier: ref.tier, row, repo },
      );
    }
  }
  for (const r of collected.rows) {
    if (!seen.has(r.row.id)) rows.push(r);
  }
  return { rows, repos: collected.repos };
}

/** Run the interface until the user quits. Returns the process exit code. */
export async function runTui(opts: TuiOptions): Promise<number> {
  const stdin = process.stdin;
  const stdout = process.stdout;
  if (!stdin.isTTY || !stdout.isTTY) {
    throw new Error("the interactive list needs a terminal");
  }

  const state = initialState();
  state.tier = opts.tier ?? null;
  state.kind = opts.kind ?? null;

  let rows: TuiRow[] = [];
  const load = () => {
    if (opts.all) {
      const collected = readBrowseRows(opts.cwd, opts.noHome);
      rows = collected.rows;
      state.repoList = collected.repos;
      state.repo = null;
      return;
    }
    rows = readCascade(opts.cwd, { noHome: opts.noHome }).flatMap(
      ({ ref, rows: stored }) => stored.map((row) => ({ tier: ref.tier, row })),
    );
    state.repoList = null;
  };
  load();

  const draw = () => {
    // `|| 80` / `|| 24`: a pty can report 0 before answering its size query,
    // and 0 would trip the too-small guard on a terminal that is big enough.
    const cols = Math.max(40, stdout.columns || 80);
    const height = Math.max(12, stdout.rows || 24);
    if (cols < 72 || height < 16) {
      stdout.write(
        `${HOME}\x1b[2Jthe interactive list needs at least 72×16 (now ${cols}×${height}) — q to quit`,
      );
      return;
    }
    const lines = renderFrame(state, rows, cols, height, {
      color: wantsColor(stdout),
    });
    stdout.write(`${HOME}${lines.map((l) => `${l}\x1b[K`).join("\r\n")}`);
  };

  return new Promise<number>((resolve) => {
    let done = false;
    const finish = (code: number) => {
      if (done) return;
      done = true;
      stdin.off("data", onData);
      stdin.setRawMode(false);
      stdin.pause();
      stdout.off("resize", draw);
      stdout.write(SHOW_CURSOR + EXIT_ALT);
      resolve(code);
    };

    const selectedRow = () => filterRows(rows, state)[state.midIndex];

    // Delete and edit walk the cascade from a directory; under --all a row's
    // memory usually lives in another repo's store, so walk from the root that
    // owns it -- cwd would not see it and the write would miss.
    const rowRoot = (target: TuiRow | null): string => target?.repo ?? opts.cwd;

    const onData = (buf: Buffer) => {
      // One read can carry several keys — a held key repeats into a single
      // coalesced chunk ("jjj", "\x1b[B\x1b[B") — so split and handle each.
      for (const key of splitKeys(buf.toString("utf8"))) {
        if (done) return;
        handleKey(key);
      }
    };

    const handleKey = (key: string) => {
      const visible = filterRows(rows, state);
      const previousId = visible[state.midIndex]?.row.id;
      const previousTier = state.tier;
      const previousKind = state.kind;
      const previousDetailFor = state.detailFor;
      // A status is one-shot: it describes the key that just ran, so the next
      // keypress returns the bar to the key hints. Without this, "reloaded"
      // (or a delete result) stuck to the bar until another action replaced it.
      state.status = "";

      if (state.mode === "edit") {
        if (key === "\x13") {
          // Ctrl+S: the only save. Plain enter is a newline, so a body with
          // paragraphs can be written without a separate multi-line editor.
          const target = state.editTarget;
          try {
            if (target) {
              updateMemoryBody(
                rowRoot(target),
                target.row.id,
                state.editDraft,
                { noHome: opts.noHome },
              );
              state.status = `saved ${shortId(target.row.id)}`;
              load();
            }
            state.editTarget = null;
            state.mode = "normal";
            state.detailScroll = 0;
          } catch (e) {
            // Stay in the editor: leaving it would throw the draft away over a
            // fixable problem (empty body, locked store).
            state.status = `save failed: ${e instanceof Error ? e.message : String(e)}`;
          }
        } else if (key === "\x1b[A" || key === "\x1bOA") {
          // The editor is a popup: up/down scroll the draft.
          state.detailScroll = Math.max(0, state.detailScroll - 1);
        } else if (key === "\x1b[B" || key === "\x1bOB") {
          state.detailScroll++;
        } else if (key === "\x1b") {
          state.editTarget = null;
          state.mode = "normal";
        } else if (key === "\x03") {
          finish(0);
          return;
        } else if (key === "\x7f") {
          state.editDraft = state.editDraft.slice(0, -1);
        } else if (key === "\r") {
          state.editDraft += "\n";
        } else if (key >= " " && !key.startsWith("\x1b")) {
          state.editDraft += key;
        }
        draw();
        return;
      }

      if (state.mode === "search") {
        if (key === "\r") {
          state.query = state.searchDraft;
          state.mode = "normal";
          state.midIndex = 0;
          state.midScroll = 0;
          state.detailScroll = 0;
        } else if (key === "\x1b") {
          state.mode = "normal";
          state.searchDraft = state.query;
        } else if (key === "\x7f") {
          state.searchDraft = state.searchDraft.slice(0, -1);
        } else if (key === "\x03") {
          finish(0);
          return;
        } else if (key >= " " && key !== "\x1b[A" && key !== "\x1b[B") {
          state.searchDraft += key;
        }
        draw();
        return;
      }

      if (state.mode === "confirm") {
        if (key === "y" && state.deleteTarget) {
          try {
            deleteMemory(
              rowRoot(state.deleteTarget),
              state.deleteTarget.row.id,
              { noHome: opts.noHome },
            );
            state.status = `deleted ${shortId(state.deleteTarget.row.id)}`;
            state.detailScroll = 0;
            // A deleted row cannot stay pinned open.
            if (state.detailFor === state.deleteTarget.row.id) {
              state.detailFor = null;
            }
            load();
          } catch (e) {
            state.status = `delete failed: ${e instanceof Error ? e.message : String(e)}`;
          }
          state.deleteTarget = null;
          state.mode = "normal";
          const max = filterRows(rows, state).length - 1;
          state.midIndex = Math.max(0, Math.min(state.midIndex, max));
        } else {
          state.mode = "normal";
          state.deleteTarget = null;
        }
        draw();
        return;
      }

      switch (key) {
        case "q":
        case "\x03":
          finish(0);
          return;
        case "\t": {
          // On a repo row Tab unpacks it — same filter Enter toggles — and
          // stays in the left pane. Every other row keeps the cycle behaviour.
          const item =
            state.focus === 0
              ? leftItems(rows, state.repoList)[state.leftIndex]
              : undefined;
          if (item?.kind === "repo") {
            toggleLeftItem(state, item);
            state.midIndex = 0;
            state.midScroll = 0;
          } else {
            state.focus = ((state.focus + 1) % 2) as 0 | 1;
          }
          break;
        }
        case "\x1b[Z":
          state.focus = ((state.focus + 1) % 2) as 0 | 1;
          break;
        case "h":
        case "\x1b[D":
        case "\x1bOD":
          state.focus = shiftFocus(state.focus, -1);
          break;
        case "l":
        case "\x1b[C":
        case "\x1bOC":
          state.focus = shiftFocus(state.focus, 1);
          break;
        // Terminals in application cursor mode (the default once the
        // alternate screen is up) send SS3 `\x1bOA`..`\x1bOD`, not CSI
        // `\x1b[A`..`\x1b[D` — handle both or the arrows are dead.
        case "\x1b[A":
        case "\x1bOA":
        case "k":
          if (state.detailFor !== null) {
            // The detail popup is open: up/down scroll it, not the list.
            state.detailScroll = Math.max(0, state.detailScroll - 1);
          } else if (state.focus === 0) {
            state.leftIndex = Math.max(0, state.leftIndex - 1);
          } else {
            state.midIndex = Math.max(0, state.midIndex - 1);
          }
          break;
        case "\x1b[B":
        case "\x1bOB":
        case "j":
          if (state.detailFor !== null) {
            state.detailScroll++;
          } else if (state.focus === 0) {
            state.leftIndex = Math.min(
              leftItems(rows, state.repoList).length - 1,
              state.leftIndex + 1,
            );
          } else {
            state.midIndex = Math.min(
              Math.max(0, visible.length - 1),
              state.midIndex + 1,
            );
          }
          break;
        case "\r":
        case " ":
          // Enter and Space are the same key in both panes: filter toggle in
          // the left pane, detail popup toggle in the memories pane.
          if (state.focus === 0) {
            toggleLeftItem(
              state,
              leftItems(rows, state.repoList)[state.leftIndex],
            );
            state.midIndex = 0;
            state.midScroll = 0;
          } else {
            const id = visible[state.midIndex]?.row.id;
            if (id !== undefined) {
              state.detailFor = state.detailFor === id ? null : id;
              state.detailScroll = 0;
            }
          }
          break;
        case "\x1b":
          // Esc closes an open detail popup.
          if (state.detailFor !== null) {
            state.detailFor = null;
            state.detailScroll = 0;
          }
          break;
        case "/":
          state.mode = "search";
          state.searchDraft = state.query;
          break;
        case "e": {
          const target = selectedRow();
          if (target) {
            state.editTarget = target;
            state.editDraft = target.row.body;
            state.detailScroll = 0;
            state.mode = "edit";
          }
          break;
        }
        case "d": {
          const target = selectedRow();
          if (target) {
            state.deleteTarget = target;
            state.mode = "confirm";
          }
          break;
        }
        case "y": {
          const target = selectedRow();
          if (target) {
            state.status = copyToClipboard(target.row.id)
              ? `copied ${target.row.id}`
              : "copy failed: pbcopy unavailable";
          }
          break;
        }
        case "r":
          load();
          state.status = "reloaded";
          break;
        default:
          break;
      }
      if (
        filterRows(rows, state)[state.midIndex]?.row.id !== previousId ||
        state.tier !== previousTier ||
        state.kind !== previousKind ||
        state.detailFor !== previousDetailFor
      ) {
        state.detailScroll = 0;
      }
      draw();
    };

    stdout.write(`${ENTER_ALT}${HIDE_CURSOR}\x1b[2J`);
    stdin.setRawMode(true);
    stdin.resume();
    stdin.on("data", onData);
    stdout.on("resize", draw);
    draw();
  });
}
