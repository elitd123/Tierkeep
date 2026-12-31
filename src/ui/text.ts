/**
 * Terminal text measurement. Memory bodies are arbitrary user text, so a
 * naive `str.length` breaks every box and column the moment someone writes a
 * CJK sentence or an emoji. Width is measured in terminal cells, not bytes or
 * code points.
 */

/** Ranges that occupy two cells in a terminal. Approximate on purpose. */
const WIDE =
  /[\u1100-\u115F\u2E80-\uA4CF\uAC00-\uD7A3\uF900-\uFAFF\uFE30-\uFE6F\uFF00-\uFF60\uFFE0-\uFFE6]|[\u{1F300}-\u{1FAFF}\u{1F000}-\u{1F02F}]/u;

/**
 * CSI / OSC escape sequences — stripped before measuring. Matching them
 * requires literal control characters; there is no way to express this
 * without them.
 */
// biome-ignore lint/suspicious/noControlCharactersInRegex: ANSI escapes are control characters
const ANSI = /\x1b\[[0-9;?]*[ -/]*[@-~]|\x1b\][^\x07]*\x07/g;

export function stripAnsi(s: string): string {
  return s.replace(ANSI, "");
}

const CONTROLS_KEEP_NL =
  // biome-ignore lint/suspicious/noControlCharactersInRegex: terminal control characters must not reach the terminal
  /[\x00-\x09\x0b-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]/g;

/**
 * Stored text before it is rendered to a terminal: escape sequences and
 * control characters out, single spaces in — except `\n`, which the detail
 * card, the editor and `log` render as real line breaks. A memory body
 * captured over MCP is untrusted text: without this, an OSC 52
 * sequence in a body would write to the user's clipboard the moment the row
 * is drawn. Verified by tests/security.test.ts.
 */
export function sanitizeText(s: string): string {
  return stripAnsi(s).replace(CONTROLS_KEEP_NL, " ");
}

// biome-ignore lint/suspicious/noControlCharactersInRegex: ANSI escapes are control characters
const ANSI_ONE = /^\x1b\[[0-9;?]*[ -/]*[@-~]|^\x1b\][^\x07]*\x07/;

/**
 * Slice by display cells, keeping escape sequences — a painted line stays
 * painted when cut. Escapes count only inside [from, to), so a cut never
 * drags along codes whose glyph fell outside the range.
 */
export function sliceAnsi(s: string, from: number, to: number): string {
  if (to <= from) return "";
  let out = "";
  let cell = 0;
  let i = 0;
  while (i < s.length) {
    const esc = ANSI_ONE.exec(s.slice(i));
    if (esc) {
      if (cell >= from && cell < to) out += esc[0];
      i += esc[0].length;
      continue;
    }
    const ch = String.fromCodePoint(s.codePointAt(i) ?? 0);
    const cw = charWidth(ch);
    if (cell >= from && cell + cw <= to) out += ch;
    cell += cw;
    i += ch.length;
  }
  return out;
}

export function charWidth(ch: string): number {
  return WIDE.test(ch) ? 2 : 1;
}

export function displayWidth(s: string): number {
  let w = 0;
  for (const ch of stripAnsi(s)) w += charWidth(ch);
  return w;
}

/**
 * Cut to `width` cells, appending `…` when anything was dropped. Text that
 * already fits is returned untouched — including its escape codes, which is
 * what keeps a coloured box coloured.
 */
export function truncate(s: string, width: number): string {
  if (width <= 0) return "";
  if (displayWidth(s) <= width) return s;
  const text = stripAnsi(s);
  if (width === 1) return "…";
  let out = "";
  let w = 0;
  for (const ch of text) {
    const cw = charWidth(ch);
    if (w + cw > width - 1) break;
    out += ch;
    w += cw;
  }
  return `${out}…`;
}

export function padEnd(s: string, width: number): string {
  const t = truncate(s, width);
  return t + " ".repeat(Math.max(0, width - displayWidth(t)));
}

export function padStart(s: string, width: number): string {
  const t = truncate(s, width);
  return " ".repeat(Math.max(0, width - displayWidth(t))) + t;
}

/** Greedy word wrap to `width` cells. Never splits a wide character. */
export function wrap(s: string, width: number): string[] {
  if (width <= 0) return [];
  const lines: string[] = [];
  for (const paragraph of s.split(/\r?\n/)) {
    if (paragraph === "") {
      lines.push("");
      continue;
    }
    let line = "";
    for (const word of paragraph.split(/\s+/)) {
      const candidate = line === "" ? word : `${line} ${word}`;
      if (displayWidth(candidate) <= width) {
        line = candidate;
        continue;
      }
      if (line !== "") lines.push(line);
      line = truncate(word, width);
    }
    lines.push(line);
  }
  return lines;
}
