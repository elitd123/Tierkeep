import { mkdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { TierkeepError } from "./errors";
import { assertPlainFile, writePrivateFile } from "./privateFiles";

/**
 * The home config file name. Deliberately NOT the bare `config.json` the repo
 * root uses: the home directory is the directory the binary sits in, and a
 * generic name there collides with any other tool's config that shares it.
 */
export const HOME_CONFIG_FILE = "tierkeep.config.json";

/**
 * The home config.json: global knobs, not per-root ones. Owns the
 * decay half-life shared by every store's ranking and the home store's
 * own usageTracking.
 */
export interface GlobalConfig {
  /** Decay half-life in days for ranking across all stores. Default 30. */
  decayHalfLifeDays: number;
  /** False stops last_used_at/use_count bumps on the home store's reads. Default true. */
  usageTracking: boolean;
}

export const DEFAULT_GLOBAL_CONFIG: GlobalConfig = {
  decayHalfLifeDays: 30,
  usageTracking: true,
};

/**
 * Upper bound for decayHalfLifeDays. The usage-bump cutoff is
 * `now - halfLife days` as a Date; past ~1e8 days that arithmetic leaves the
 * representable Date range and toISOString throws. 1e6 days (~2740 years) is
 * far beyond any real half-life and safely inside it.
 */
export const MAX_HALF_LIFE_DAYS = 1_000_000;

export function globalConfigPath(homeDir: string): string {
  return path.join(homeDir, HOME_CONFIG_FILE);
}

/**
 * Absent home, config, or field = the default plus a stderr warn — a read
 * never fails loud over decay. Present-but-invalid is a loud TierkeepError.
 */
export function loadGlobalConfig(homeDir: string): GlobalConfig {
  const p = globalConfigPath(homeDir);
  let { decayHalfLifeDays, usageTracking } = DEFAULT_GLOBAL_CONFIG;
  if (!assertPlainFile(p)) {
    console.error(
      `warn: ${p} not found — using defaults (decayHalfLifeDays ${decayHalfLifeDays}, usageTracking ${usageTracking})`,
    );
    return { decayHalfLifeDays, usageTracking };
  }
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(p, "utf8"));
  } catch {
    throw new TierkeepError(`invalid home config JSON: ${p}`);
  }
  const c = raw as Partial<GlobalConfig>;
  if (typeof c !== "object" || c === null) {
    throw new TierkeepError(`invalid home config shape: ${p}`);
  }
  if (c.decayHalfLifeDays === undefined) {
    console.error(
      `warn: ${p} missing decayHalfLifeDays — using default ${decayHalfLifeDays}`,
    );
  } else if (
    typeof c.decayHalfLifeDays !== "number" ||
    !Number.isFinite(c.decayHalfLifeDays) ||
    !(c.decayHalfLifeDays > 0) ||
    c.decayHalfLifeDays > MAX_HALF_LIFE_DAYS
  ) {
    throw new TierkeepError(
      `invalid decayHalfLifeDays (finite positive number ≤ ${MAX_HALF_LIFE_DAYS} expected): ${p}`,
    );
  } else {
    decayHalfLifeDays = c.decayHalfLifeDays;
  }
  if (c.usageTracking === undefined) {
    console.error(
      `warn: ${p} missing usageTracking — defaulting to ${usageTracking}`,
    );
  } else if (typeof c.usageTracking !== "boolean") {
    throw new TierkeepError(`invalid usageTracking (boolean expected): ${p}`);
  } else {
    usageTracking = c.usageTracking;
  }
  return { decayHalfLifeDays, usageTracking };
}

export function writeGlobalConfig(homeDir: string, config: GlobalConfig): void {
  mkdirSync(homeDir, { recursive: true, mode: 0o700 });
  writePrivateFile(
    globalConfigPath(homeDir),
    `${JSON.stringify(config, null, 2)}\n`,
  );
}
