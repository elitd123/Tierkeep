import type { Database } from "bun:sqlite";
import { randomUUID } from "node:crypto";
import { escapeLike } from "../db/store";
import { TierkeepError } from "./errors";

/**
 * Same-store links between memories (migration 006).
 *
 * DECISION — history: `memory_history` (migration 005) keeps memory-body ops
 * only. Its `kind`/`body` columns are NOT NULL and its ops are
 * create/update/delete of a memory, so link add/remove is deliberately NOT
 * recorded there; links live and die with the `links` table in their store.
 *
 * Same-store only: every store is a separate SQLite file, so a cross-store
 * foreign key is impossible. addLink resolves both ids inside the one store
 * it is given and rejects loudly (naming both ids) when either is missing —
 * that is the cross-store rejection, enforced in code rather than in SQL.
 */

export const LINK_TYPES = ["see_also", "associated"] as const;
export type LinkType = (typeof LINK_TYPES)[number];

export interface LinkRow {
  id: string;
  fromId: string | null;
  toId: string | null;
  type: string;
  createdAt: string;
  provenance: string;
}

const SELECT_LINKS = `SELECT id, from_id, to_id, type, created_at, provenance FROM links`;

function toLinkRow(r: {
  id: string;
  from_id: string | null;
  to_id: string | null;
  type: string;
  created_at: string;
  provenance: string;
}): LinkRow {
  return {
    id: r.id,
    fromId: r.from_id,
    toId: r.to_id,
    type: r.type,
    createdAt: r.created_at,
    provenance: r.provenance,
  };
}

/**
 * Every memory id in this store matching `idOrPrefix` (exact hit first, then
 * unique-prefix candidates — LIKE is only a coarse filter, startsWith decides).
 * Zero or many is the caller's problem to report; this just collects.
 */
export function matchMemoryIdsInStore(
  db: Database,
  idOrPrefix: string,
): string[] {
  const exact = db
    .query("SELECT id FROM memories WHERE id = ?")
    .get(idOrPrefix) as { id: string } | null;
  if (exact) return [exact.id];
  if (idOrPrefix.length < 4) return [];
  return (
    db
      .query("SELECT id FROM memories WHERE id LIKE ? ESCAPE '\\'")
      .all(`${escapeLike(idOrPrefix)}%`) as { id: string }[]
  )
    .map((r) => r.id)
    .filter((id) => id.startsWith(idOrPrefix));
}

/** Every link id in this store matching the prefix (same rule as memories). */
export function matchLinkIdsInStore(
  db: Database,
  idOrPrefix: string,
): string[] {
  const exact = db
    .query("SELECT id FROM links WHERE id = ?")
    .get(idOrPrefix) as { id: string } | null;
  if (exact) return [exact.id];
  if (idOrPrefix.length < 4) return [];
  return (
    db
      .query("SELECT id FROM links WHERE id LIKE ? ESCAPE '\\'")
      .all(`${escapeLike(idOrPrefix)}%`) as { id: string }[]
  )
    .map((r) => r.id)
    .filter((id) => id.startsWith(idOrPrefix));
}

/** Resolve one id or unique prefix to a full memory id in this store, loudly. */
export function resolveMemoryIdInStore(
  db: Database,
  idOrPrefix: string,
): string {
  const matches = matchMemoryIdsInStore(db, idOrPrefix);
  if (matches.length === 1) return matches[0];
  if (matches.length > 1) {
    throw new TierkeepError(
      `ambiguous id prefix '${idOrPrefix}' — matches ${matches.length}: ${matches.join(", ")}`,
      2,
    );
  }
  throw new TierkeepError(`no memory ${idOrPrefix} in this store`);
}

function resolveLinkIdInStore(db: Database, idOrPrefix: string): string {
  const matches = matchLinkIdsInStore(db, idOrPrefix);
  if (matches.length === 1) return matches[0];
  if (matches.length > 1) {
    throw new TierkeepError(
      `ambiguous link id prefix '${idOrPrefix}' — matches ${matches.length}: ${matches.join(", ")}`,
      2,
    );
  }
  throw new TierkeepError(`no link ${idOrPrefix} in this store`);
}

/**
 * Add one directed link inside a single store. Both ids must resolve within
 * that store (cross-store pair -> loud error naming both ids); self-links and
 * exact duplicate (from, to, type) pairs are rejected.
 */
export function addLink(
  store: Database,
  fromId: string,
  toId: string,
  type: LinkType = "see_also",
  provenance: Record<string, unknown> = {},
): { id: string } {
  if (!LINK_TYPES.includes(type)) {
    throw new TierkeepError(
      `invalid link type '${type}' — types: ${LINK_TYPES.join(" | ")}`,
      2,
    );
  }
  const fromMatches = matchMemoryIdsInStore(store, fromId);
  const toMatches = matchMemoryIdsInStore(store, toId);
  if (fromMatches.length === 0 || toMatches.length === 0) {
    const missing = [fromId, toId].filter(
      (_, i) => (i === 0 ? fromMatches : toMatches).length === 0,
    );
    throw new TierkeepError(
      `link rejected — '${fromId}' -> '${toId}' is not a same-store pair: both ids must exist in one store (stores are separate SQLite files); not found in this store: ${missing.join(", ")} (both ids: ${fromId}, ${toId})`,
    );
  }
  const from = resolveMemoryIdInStore(store, fromId);
  const to = resolveMemoryIdInStore(store, toId);
  if (from === to) {
    throw new TierkeepError(
      `self-link rejected: ${from} -> ${from} (a memory cannot link to itself)`,
      2,
    );
  }
  const dup = store
    .query("SELECT id FROM links WHERE from_id = ? AND to_id = ? AND type = ?")
    .get(from, to, type) as { id: string } | null;
  if (dup) {
    throw new TierkeepError(
      `duplicate link: ${from} -> ${to} (${type}) already exists as ${dup.id}`,
      2,
    );
  }
  const id = randomUUID();
  store
    .query(
      "INSERT INTO links (id, from_id, to_id, type, created_at, provenance) VALUES (?, ?, ?, ?, ?, ?)",
    )
    .run(
      id,
      from,
      to,
      type,
      new Date().toISOString(),
      JSON.stringify(provenance),
    );
  return { id };
}

/** Remove one link by id or unique prefix, within one store. */
export function removeLink(
  store: Database,
  linkIdOrPrefix: string,
): { id: string } {
  const fullId = resolveLinkIdInStore(store, linkIdOrPrefix);
  store.query("DELETE FROM links WHERE id = ?").run(fullId);
  return { id: fullId };
}

/** Outbound and inbound links of one memory (id or unique prefix), in one store. */
export function listLinks(
  store: Database,
  memoryId: string,
): { outbound: LinkRow[]; inbound: LinkRow[] } {
  const id = resolveMemoryIdInStore(store, memoryId);
  const outbound = (
    store
      .query(
        `${SELECT_LINKS} WHERE from_id = ? ORDER BY created_at ASC, id ASC`,
      )
      .all(id) as Parameters<typeof toLinkRow>[0][]
  ).map(toLinkRow);
  const inbound = (
    store
      .query(`${SELECT_LINKS} WHERE to_id = ? ORDER BY created_at ASC, id ASC`)
      .all(id) as Parameters<typeof toLinkRow>[0][]
  ).map(toLinkRow);
  return { outbound, inbound };
}
