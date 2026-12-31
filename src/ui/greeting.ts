import { GREETING_ART } from "./brand";
import { ACCENT, BOLD, DIM, paint } from "./color";
import { displayWidth, padEnd } from "./text";

/**
 * The install greeting. One implementation, two callers: `scripts/install.sh`
 * runs `tierkeep welcome`, and bare `tierkeep` prints it above the help.
 * Keeping it in TypeScript means the box cannot drift out of alignment in a
 * shell heredoc.
 */

export { GREETING_ART } from "./brand";

/** Box interior: the widest art row plus two cells of padding each side. */
const INNER = Math.max(...GREETING_ART.map(displayWidth)) + 4;

/** Full box width in columns, borders included. */
export const GREETING_WIDTH = INNER + 2;

const RULE = "─".repeat(INNER - 4);

export interface GreetingOptions {
  /** Where the binary was installed. Omitted by bare `tierkeep`, which is not an install. */
  installed?: string;
  /** The command to run next. */
  next?: string;
  /** ANSI colour. Callers pass false when stdout is not a TTY or NO_COLOR is set. */
  color?: boolean;
}

function row(content: string): string {
  return `│  ${padEnd(content, INNER - 4)}  │`;
}

export function renderGreeting(opts: GreetingOptions = {}): string {
  const c = opts.color === true;

  const lines: string[] = [];
  lines.push(`┌${"─".repeat(INNER)}┐`);
  for (const art of GREETING_ART) lines.push(row(paint(ACCENT, art, c)));
  lines.push(row(paint(DIM, RULE, c)));
  lines.push(
    row(
      `${paint(BOLD, "repo ─▶ tree ─▶ user", c)}    ${paint(DIM, "portfolio memory for coding agents", c)}`,
    ),
  );
  lines.push(row(""));
  if (opts.installed) {
    lines.push(row(`${paint(DIM, "installed", c)}  ${opts.installed}`));
  }
  if (opts.next) {
    lines.push(
      row(`${paint(DIM, "next", c)}       ${paint(BOLD, opts.next, c)}`),
    );
  }
  lines.push(`└${"─".repeat(INNER)}┘`);
  return lines.join("\n");
}

/** Below the box width the greeting would wrap and look broken. */
export function greetingFits(columns: number): boolean {
  return columns >= GREETING_WIDTH;
}

export { displayWidth as greetingWidth };
