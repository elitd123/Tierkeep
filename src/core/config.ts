import {
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import { TierkeepError } from "./errors";
import { assertPlainFile, writePrivateFile } from "./privateFiles";

export const TIERKEEP_DIR = ".tierkeep";
export const CONFIG_FILE = "config.json";
export const DB_FILE = "tierkeep.sqlite";
export const CONFIG_VERSION = 1;

export interface TierkeepConfig {
  version: number;
  rootId: string;
  createdAt: string;
  /** False stops the tier-cascade walk at this root. Default true. */
  cascade: boolean;
  /** False stops last_used_at/use_count bumps on search hits. Default true. */
  usageTracking: boolean;
}

/**
 * Per-root decayHalfLifeDays moved to the home config (decay is
 * global). A root config that still carries the field gets one warn per
 * process per root and is then ignored — the field moved home; it is not
 * invalid.
 */
const decayWarnedRoots = new Set<string>();

function warnDecayMovedHome(rootDir: string): void {
  if (decayWarnedRoots.has(rootDir)) return;
  decayWarnedRoots.add(rootDir);
  console.error(
    `warn: ${configPath(rootDir)} sets decayHalfLifeDays — the field moved to the home tierkeep.config.json; ignoring it here`,
  );
}

export function tierkeepDir(rootDir: string): string {
  return path.join(rootDir, TIERKEEP_DIR);
}

export function configPath(rootDir: string): string {
  return path.join(tierkeepDir(rootDir), CONFIG_FILE);
}

export function isInitialized(dir: string): boolean {
  // A symlinked marker would make every read and write follow it outside the
  // root. `init` refuses to create through one; a marker planted afterwards
  // must not be followed either — treat it as not initialized.
  try {
    if (lstatSync(tierkeepDir(dir)).isSymbolicLink()) return false;
  } catch {
    return false;
  }
  return existsSync(configPath(dir));
}

export function loadConfig(rootDir: string): TierkeepConfig {
  const p = configPath(rootDir);
  if (!assertPlainFile(p)) {
    throw new TierkeepError(
      `not a tierkeep root (missing ${TIERKEEP_DIR}/${CONFIG_FILE}): ${rootDir}`,
    );
  }
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(p, "utf8"));
  } catch {
    throw new TierkeepError(`invalid config JSON: ${p}`);
  }
  const c = raw as Partial<TierkeepConfig> & Record<string, unknown>;
  if (
    typeof c !== "object" ||
    c === null ||
    typeof c.rootId !== "string" ||
    typeof c.version !== "number"
  ) {
    throw new TierkeepError(`invalid config shape: ${p}`);
  }
  if (c.version > CONFIG_VERSION) {
    throw new TierkeepError(
      `config version ${c.version} newer than supported ${CONFIG_VERSION}: ${p}`,
    );
  }
  if (c.decayHalfLifeDays !== undefined) {
    warnDecayMovedHome(rootDir);
  }
  if (c.cascade !== undefined && typeof c.cascade !== "boolean") {
    throw new TierkeepError(`invalid cascade (boolean expected): ${p}`);
  }
  if (c.usageTracking !== undefined && typeof c.usageTracking !== "boolean") {
    throw new TierkeepError(`invalid usageTracking (boolean expected): ${p}`);
  }
  return {
    version: c.version,
    rootId: c.rootId,
    createdAt: typeof c.createdAt === "string" ? c.createdAt : "",
    cascade: c.cascade ?? true,
    usageTracking: c.usageTracking ?? true,
  };
}

/**
 * `exclusive` fails with EEXIST instead of overwriting — two concurrent
 * `tierkeep init` runs on the same directory then agree on one rootId instead of
 * each writing its own and leaving config and meta.root_id disagreeing.
 */
export function writeConfig(
  rootDir: string,
  config: TierkeepConfig,
  opts: { exclusive?: boolean } = {},
): void {
  mkdirSync(tierkeepDir(rootDir), { recursive: true, mode: 0o700 });
  const text = `${JSON.stringify(config, null, 2)}\n`;
  if (!opts.exclusive) {
    writePrivateFile(configPath(rootDir), text);
    return;
  }
  writeFileSync(configPath(rootDir), text, { flag: "wx", mode: 0o600 });
}
