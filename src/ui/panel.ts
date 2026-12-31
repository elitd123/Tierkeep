import { ACCENT, BOLD, DANGER, DIM, OK, paint, TIER_COLOR } from "./color";
import { charWidth, displayWidth, padEnd, stripAnsi, truncate } from "./text";

/**
 * The one boxed panel. `init`, `doctor`, `stats` and `show` all report the same
 * way: a wordmark, a label/value grid, and an optional dim footer. One renderer
 * means the boxes cannot drift apart, and every caller gets the same two
 * guarantees for free — width is measured in terminal cells, and values are
 * sanitised so a path or a memory body cannot inject escapes or break the box.
 */

export type RowStyle =
  | "plain"
  | "bold"
  | "dim"
  | "accent"
  | "ok"
  | "danger"
  | "tier-repo"
  | "tier-tree"
  | "tier-user";

/** A run of text with one style, so a single row can colour part of itself. */
export interface PanelSegment {
  text: string;
  style?: RowStyle;
}

export interface PanelRow {
  /** Left column, e.g. "root" or "✓". Omit it and the row has no label column. */
  label?: string;
  /**
   * A plain string, or segments when one row needs more than one colour —
   * `by tier` colours each tier name differently. A string takes the row style.
   */
  value: string | PanelSegment[];
  style?: RowStyle;
}

export interface PanelOptions {
  /** Sits right of the wordmark: "doctor", "stats", "memory". */
  title: string;
  rows: PanelRow[];
  /** Dim line at the bottom, after a blank row. */
  footer?: string;
  /** Terminal width; the box never grows past it. */
  columns?: number;
  color?: boolean;
}

/** Narrowest box that still reads as a panel rather than a squeezed column. */
export const PANEL_MIN_WIDTH = 56;

/** Labels are a heading, not data: past this they are truncated, not wrapped. */
const LABEL_MAX = 24;

const WORDMARK = "TIERKEEP";

/** Gutters: two cells inside each border, and two between label and value. */
const PAD = 2;
const GUTTER = 2;

export function panelFits(columns: number): boolean {
  return columns >= PANEL_MIN_WIDTH;
}

// biome-ignore lint/suspicious/noControlCharactersInRegex: terminal control characters must not reach the panel
const CONTROLS = /[\x00-\x1f\x7f]/g;

/** Escape sequences and control characters out, single spaces in. */
export function sanitize(value: string): string {
  return stripAnsi(value).replace(CONTROLS, " ");
}

/** Hard-wrap to `width` cells; never splits a wide character. */
export function wrapValue(value: string, width: number): string[] {
  const lines: string[] = [];
  let line = "";
  let cells = 0;
  for (const ch of value) {
    const size = charWidth(ch);
    if (cells + size > width) {
      lines.push(line);
      line = "";
      cells = 0;
    }
    line += ch;
    cells += size;
  }
  lines.push(line);
  return lines;
}

const STYLE_CODE: Record<RowStyle, string> = {
  plain: "",
  bold: BOLD,
  dim: DIM,
  accent: ACCENT,
  ok: OK,
  danger: DANGER,
  "tier-repo": TIER_COLOR.repo,
  "tier-tree": TIER_COLOR.tree,
  "tier-user": TIER_COLOR.user,
};

function styled(value: string, style: RowStyle, color: boolean): string {
  const code = STYLE_CODE[style];
  return code === "" ? value : paint(code, value, color);
}

interface Cell {
  ch: string;
  style: RowStyle;
}

/** Flatten segments to per-character cells, keeping each character's style. */
function toCells(value: string | PanelSegment[], base: RowStyle): Cell[] {
  const segments: PanelSegment[] =
    typeof value === "string" ? [{ text: value, style: base }] : value;
  const cells: Cell[] = [];
  for (const segment of segments) {
    const style = segment.style ?? base;
    for (const ch of sanitize(segment.text)) cells.push({ ch, style });
  }
  return cells;
}

/** Split cells into lines of at most `width` cells, preserving styles. */
function chunk(cells: Cell[], width: number): Cell[][] {
  const lines: Cell[][] = [];
  let line: Cell[] = [];
  let used = 0;
  for (const cell of cells) {
    const size = charWidth(cell.ch);
    if (used + size > width && line.length > 0) {
      lines.push(line);
      line = [];
      used = 0;
    }
    line.push(cell);
    used += size;
  }
  lines.push(line);
  return lines;
}

/** One line of cells, painted run by run so a row can hold several colours. */
function paintCells(cells: Cell[], color: boolean): string {
  let out = "";
  let run = "";
  let runStyle: RowStyle | null = null;
  for (const cell of cells) {
    if (cell.style !== runStyle) {
      if (runStyle !== null) out += styled(run, runStyle, color);
      run = "";
      runStyle = cell.style;
    }
    run += cell.ch;
  }
  if (runStyle !== null) out += styled(run, runStyle, color);
  return out;
}

/**
 * Render the panel. Every line is exactly the same display width, and that
 * width never exceeds `columns` — a value too long for the clamped box wraps
 * onto continuation rows rather than being truncated, because a truncated path
 * or memory body is a diagnostic the user cannot act on.
 *
 * Two things are truncated rather than wrapped, because neither is data the
 * user acts on: the title, and a label past LABEL_MAX. `columns` below
 * PANEL_MIN_WIDTH is floored to it — a narrower box cannot hold the wordmark.
 */
export function renderPanel(opts: PanelOptions): string {
  const color = opts.color === true;
  const columns = Math.max(PANEL_MIN_WIDTH, opts.columns ?? 80);
  const rows = opts.rows.map((r) => ({
    label: r.label === undefined ? "" : sanitize(r.label),
    cells: toCells(r.value, r.style ?? "plain"),
  }));

  const labelW = Math.min(
    LABEL_MAX,
    rows.reduce(
      (w, r) => (r.label === "" ? w : Math.max(w, displayWidth(r.label))),
      0,
    ),
  );
  const labelCol = labelW === 0 ? 0 : labelW + GUTTER;
  const titleText = `TIERKEEP  ${sanitize(opts.title)}`;

  const widestValue = rows.reduce(
    (w, r) =>
      Math.max(
        w,
        labelCol + r.cells.reduce((sum, c) => sum + charWidth(c.ch), 0),
      ),
    0,
  );
  const widestFooter = opts.footer ? displayWidth(sanitize(opts.footer)) : 0;
  const content = Math.max(
    PANEL_MIN_WIDTH - (PAD * 2 + 2),
    Math.min(
      Math.max(displayWidth(titleText), widestValue, widestFooter),
      columns - (PAD * 2 + 2),
    ),
  );
  const width = content + PAD * 2 + 2;
  const valueW = Math.max(1, content - labelCol);

  const lines: string[] = [`┌${"─".repeat(width - 2)}┐`];
  const titleRest = truncate(
    sanitize(opts.title),
    Math.max(0, content - WORDMARK.length - GUTTER),
  );
  const titleLine = `${paint(ACCENT, WORDMARK, color)}${" ".repeat(GUTTER)}${titleRest}`;
  lines.push(
    `│${" ".repeat(PAD)}${titleLine}${" ".repeat(
      Math.max(0, content - displayWidth(titleLine)),
    )}${" ".repeat(PAD)}│`,
  );

  for (const row of rows) {
    const parts = chunk(row.cells, valueW);
    parts.forEach((part, i) => {
      const label = i === 0 ? row.label : "";
      const labelCell =
        labelCol === 0
          ? ""
          : paint(DIM, padEnd(truncate(label, labelW), labelW), color) +
            " ".repeat(GUTTER);
      const used = part.reduce((sum, c) => sum + charWidth(c.ch), 0);
      lines.push(
        `│${" ".repeat(PAD)}${labelCell}${paintCells(part, color)}${" ".repeat(
          Math.max(0, valueW - used),
        )}${" ".repeat(PAD)}│`,
      );
    });
  }

  if (opts.footer) {
    lines.push(`│${" ".repeat(width - 2)}│`);
    for (const part of wrapValue(sanitize(opts.footer), content)) {
      lines.push(
        `│${" ".repeat(PAD)}${paint(DIM, padEnd(part, content), color)}${" ".repeat(PAD)}│`,
      );
    }
  }

  lines.push(`└${"─".repeat(width - 2)}┘`);
  return lines.join("\n");
}
