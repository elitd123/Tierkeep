import type { Database } from "bun:sqlite";
import {
  dbPath,
  homeDbPath,
  openHomeStore,
  openStore,
  type StoreOptions,
} from "../db/store";
import type { RootRef } from "./root";

export function storeFileFor(ref: RootRef): string {
  return ref.tier === "user" ? homeDbPath(ref.dir) : dbPath(ref.dir);
}

export function openRootStore(ref: RootRef, opts: StoreOptions = {}): Database {
  return ref.tier === "user"
    ? openHomeStore(ref.dir, opts)
    : openStore(ref.dir, opts);
}

/** Column list of every cascade-wide read — one order, everywhere. */
export const SELECT_COLUMNS = `id, kind, body, review_state, origin, provenance,
         question_status, answer_ref, supersedes, requested_tier, sources,
         created_at, updated_at, last_used_at, use_count`;
