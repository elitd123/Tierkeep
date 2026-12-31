import type { Database } from "bun:sqlite";
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { findNearDuplicates, normalizeText } from "../db/dedupe";
import { openHomeStore, openStore } from "../db/store";
import { TierkeepError } from "./errors";
import {
  DEFAULT_GLOBAL_CONFIG,
  globalConfigPath,
  writeGlobalConfig,
} from "./globalConfig";
import { recordHistory } from "./history";
import { probeWritable, resolveHome } from "./home";
import { scopedWriteTarget } from "./root";

/** The six memory kinds. */
export const MEMORY_KINDS = [
  "decision",
  "question",
  "interest",
  "fact",
  "solution",
  "preference",
] as const;

export type MemoryKind = (typeof MEMORY_KINDS)[number];

export type Tier = "repo" | "tree" | "user";

/** The three tiers in cascade order — the single definition, imported everywhere. */
export const TIERS: readonly Tier[] = ["repo", "tree", "user"];

/** Kinds counted by tier-placement diagnostics, not scope routing. */
export const USER_KINDS: ReadonlySet<string> = new Set(["fact", "preference"]);

export interface RememberOptions {
  /** Directory scope resolution starts from (CLI/MCP process cwd). */
  cwd: string;
  kind: string;
  body: string;
  /**
   * Scope the caller asked for. Null = CLI repo default — a default is
   * not a placement decision, so it persists as `requested_tier` NULL.
   */
  requestedTier: Tier | null;
  origin: "cli" | "mcp";
  /** Explicit initialized root (CLI --root); nearest root discovery otherwise. */
  root?: string;
  /** Single source reference, appended to the sources JSON array. */
  source?: string;
  /** Arbitrary provenance object, stored as-is. */
  provenance?: Record<string, unknown>;
}

export interface NearDupHint {
  id: string;
  jaccard: number;
}

/** the capture response, exactly these fields, nothing more. */
export interface RememberResult {
  id: string;
  tier: Tier;
  requested_tier: Tier | null;
  downgraded: boolean;
  near_dup_hint: NearDupHint[];
}

function assertArgs(
  kind: string,
  body: string,
  requestedTier: Tier | null,
): void {
  if (!MEMORY_KINDS.includes(kind as MemoryKind)) {
    throw new TierkeepError(
      `invalid kind '${kind}' — kinds: ${MEMORY_KINDS.join(" | ")}`,
      2,
    );
  }
  if (typeof body !== "string" || body.trim().length === 0) {
    throw new TierkeepError("body must not be empty", 2);
  }
  if (requestedTier !== null && !TIERS.includes(requestedTier)) {
    throw new TierkeepError(
      `invalid scope '${requestedTier}' — scopes: ${TIERS.join(" | ")}`,
      2,
    );
  }
}

/**
 * Capture one memory into the store its scope resolves to and return the
 * response. Unavailable scopes fail loud, never silently drop: repo/tree
 * without a root, user without a resolvable writable home is an error.
 *
 * `downgraded` reports only the tree-to-repo fallback.
 */
export function remember(opts: RememberOptions): RememberResult {
  assertArgs(opts.kind, opts.body, opts.requestedTier);

  const requestedTier = opts.requestedTier;
  const scope = requestedTier ?? "repo";
  let db: Database;
  let tier: Tier;
  let storeDir: string;
  let downgraded = false;
  if (scope === "user") {
    const home = resolveHome();
    if (!home) {
      throw new TierkeepError(
        "user scope unavailable: dev runtime without TIERKEEP_HOME — set TIERKEEP_HOME",
      );
    }
    if (!probeWritable(home)) {
      throw new TierkeepError(`user scope home is not writable: ${home}`);
    }
    // A user capture may create a home store on first use. A missing
    // repository store has to be recovered or reinitialized explicitly.
    if (!existsSync(globalConfigPath(home))) {
      writeGlobalConfig(home, DEFAULT_GLOBAL_CONFIG);
    }
    db = openHomeStore(home, { create: true });
    tier = "user";
    storeDir = home;
  } else {
    const target = scopedWriteTarget(opts.cwd, scope, opts.root);
    db = openStore(target.dir);
    tier = target.tier;
    storeDir = target.dir;
    downgraded = target.downgraded;
  }

  try {
    // Capture-side near-dup check, target store only:
    // cross-tier dupes are placement data, not noise — hint, never merge.
    const near_dup_hint: NearDupHint[] = findNearDuplicates(db, opts.body)
      .slice(0, 3)
      .map(({ id, jaccard }) => ({ id, jaccard }));
    const id = randomUUID();
    db.query(
      "INSERT INTO memories (id, kind, body, body_norm, requested_tier, origin, provenance, sources) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
    ).run(
      id,
      opts.kind,
      opts.body,
      // The indexed copy, folded exactly like the query tokenizer.
      normalizeText(opts.body),
      requestedTier,
      opts.origin,
      JSON.stringify(opts.provenance ?? {}),
      JSON.stringify(opts.source ? [opts.source] : []),
    );
    recordHistory({
      memoryId: id,
      repo: storeDir,
      tier,
      op: "create",
      body: opts.body,
      kind: opts.kind,
      requestedTier,
    });
    return {
      id,
      tier,
      requested_tier: requestedTier,
      downgraded,
      near_dup_hint,
    };
  } finally {
    db.close();
  }
}
