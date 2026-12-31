import { displayWidth, padEnd } from "./text";

export const TIERS_RGB = {
  repo: [110, 168, 254],
  tree: [94, 234, 212],
  user: [196, 181, 253],
} as const;

/**
 * ANSI-shadow block glyphs, six rows each. The wordmark is laid out from the
 * glyph map rather than pasted as a fixed block, so the box width follows the
 * art instead of the art having to be squeezed into a guessed width.
 */
const GLYPHS: Record<string, string[]> = {
  T: [
    "████████╗",
    "╚══██╔══╝",
    "   ██║   ",
    "   ██║   ",
    "   ██║   ",
    "   ╚═╝   ",
  ],
  I: ["██╗", "██║", "██║", "██║", "██║", "╚═╝"],
  E: ["███████╗", "██╔════╝", "█████╗  ", "██╔══╝  ", "███████╗", "╚══════╝"],
  R: ["██████╗ ", "██╔══██╗", "██████╔╝", "██╔══██╗", "██║  ██║", "╚═╝  ╚═╝"],
  K: ["██╗  ██╗", "██║ ██╔╝", "█████╔╝ ", "██╔═██╗ ", "██║  ██╗", "╚═╝  ╚═╝"],
  P: ["██████╗ ", "██╔══██╗", "██████╔╝", "██╔═══╝ ", "██║     ", "╚═╝     "],
};

const WORD = "TIERKEEP";
const ROWS = 6;

/** Each glyph padded to its own widest row, so the six rows line up. */
function glyphRows(ch: string): string[] {
  const g = GLYPHS[ch];
  if (!g) throw new Error(`no glyph for ${ch}`);
  const w = Math.max(...g.map(displayWidth));
  return g.map((line) => padEnd(line, w));
}

export const GREETING_ART: readonly string[] = Array.from(
  { length: ROWS },
  (_, row) => [...WORD].map((ch) => glyphRows(ch)[row]).join(" "),
);
