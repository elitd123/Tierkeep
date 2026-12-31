import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { TierkeepError } from "../src/core/errors";
import { findMemory } from "../src/core/lookup";
import { initRoot } from "../src/core/root";
import { dbPath, homeDbPath, openHomeStore, openStore } from "../src/db/store";

let tmp: string;
let repo: string;
let home: string;
let previousHome: string | undefined;

beforeEach(() => {
  tmp = realpathSync(
    mkdtempSync(path.join(tmpdir(), "tierkeep-lookup-prefix-")),
  );
  repo = path.join(tmp, "repo");
  home = path.join(tmp, "home");
  mkdirSync(home);
  previousHome = process.env.TIERKEEP_HOME;
  process.env.TIERKEEP_HOME = home;
  initRoot(tmp);
  initRoot(repo);
  openStore(tmp, { create: true }).close();
  openStore(repo, { create: true }).close();
  openHomeStore(home, { create: true }).close();
});

afterEach(() => {
  if (previousHome === undefined) delete process.env.TIERKEEP_HOME;
  else process.env.TIERKEEP_HOME = previousHome;
  rmSync(tmp, { recursive: true, force: true });
});

function seed(id: string, root = repo): void {
  const db = openStore(root);
  try {
    db.query(
      "INSERT INTO memories (id, kind, body) VALUES (?, 'fact', 'fixture')",
    ).run(id);
  } finally {
    db.close();
  }
}

function lookupError(id: string): TierkeepError {
  try {
    findMemory(repo, id);
  } catch (error) {
    expect(error).toBeInstanceOf(TierkeepError);
    return error as TierkeepError;
  }
  throw new Error(`Expected lookup of ${id} to fail`);
}

describe("findMemory id prefixes", () => {
  test("resolves an exact full id", () => {
    const id = "12345678-0000-4000-8000-000000000001";
    seed(id);
    expect(findMemory(repo, id).row.id).toBe(id);
  });

  test("resolves a unique 8-character prefix to the same memory", () => {
    const id = "12345678-0000-4000-8000-000000000001";
    seed(id);
    expect(findMemory(repo, id.slice(0, 8))).toEqual(findMemory(repo, id));
  });

  test("does not resolve a prefix shorter than 4 characters", () => {
    seed("12345678-0000-4000-8000-000000000001");
    expect(lookupError("123").message).toContain(
      "no memory 123 in the read cascade",
    );
  });

  test("reports both ids for an ambiguous prefix across stores", () => {
    const first = "abcd1234-0000-4000-8000-000000000001";
    const second = "abcd1234-0000-4000-8000-000000000002";
    seed(first);
    seed(second, tmp);
    const error = lookupError("abcd1234");
    expect(error.message).toContain("ambiguous");
    expect(error.message).toContain(first);
    expect(error.message).toContain(second);
  });

  test("LIKE wildcards do not match unrelated ids", () => {
    seed("abcd1234-0000-4000-8000-000000000001");
    for (const prefix of ["abcd%", "abcd_"]) {
      expect(lookupError(prefix).message).toContain(
        `no memory ${prefix} in the read cascade`,
      );
    }
  });

  test("unknown id reports the stores searched", () => {
    const error = lookupError("no-such-memory");
    expect(error.message).toContain("no memory no-such-memory");
    expect(error.message).toContain(
      `(searched: repo ${dbPath(repo)}, tree ${dbPath(tmp)}, user ${homeDbPath(home)})`,
    );
  });
});
