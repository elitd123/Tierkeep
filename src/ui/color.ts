/**
 * ANSI colour, in one place.
 *
 * The greeting and the interactive list must not disagree about what a
 * "coloured terminal" is, and a second palette would drift. Width is safe by
 * construction: `text.ts` measures with `stripAnsi`, so painting a cell never
 * moves a border.
 */

import type { Tier } from "../core/remember";

import { TIERS_RGB } from "./brand";

function foreground(rgb: readonly number[]): string {
  return `\x1b[38;2;${rgb.join(";")}m`;
}

export const RESET = "\x1b[0m";
/** The one accent — greeting wordmark, panels and the focused pane share it. */
export const ACCENT = foreground(TIERS_RGB.repo);
export const DIM = "\x1b[2m";
export const BOLD = "\x1b[1m";
export const UNDERLINE = "\x1b[4m";
/** A check that passed. */
export const OK = "\x1b[38;2;134;239;172m";
/** A check that failed, or a destructive result. */
export const DANGER = "\x1b[38;2;248;113;113m";

/**
 * One colour per tier, used wherever a tier is named. The cascade is the
 * product's central idea, so the three tiers are the only things that get a
 * colour of their own — everything else is accent, dim or plain.
 */
export const TIER_COLOR: Record<Tier, string> = {
  repo: ACCENT,
  tree: foreground(TIERS_RGB.tree),
  user: foreground(TIERS_RGB.user),
};

/**
 * Wrap `s` in `code`. Disabled or empty text is returned untouched — an empty
 * string wrapped in escapes would still occupy zero cells but pollute output
 * that is compared as text.
 */
export function paint(code: string, s: string, enabled: boolean): string {
  return enabled && s !== "" ? `${code}${s}${RESET}` : s;
}

/**
 * True when escape codes are safe and wanted. `NO_COLOR` wins over everything
 * (the user's explicit opt-out), `FORCE_COLOR` overrides `TERM=dumb` and the
 * TTY check, `TERM=dumb` disables colour, and a piped stream never gets colour.
 */
export function wantsColor(
  stream: { isTTY?: boolean },
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  if (env.NO_COLOR) return false;
  if (env.FORCE_COLOR) return true;
  if (env.TERM === "dumb") return false;
  return stream.isTTY === true;
}
