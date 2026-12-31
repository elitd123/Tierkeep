import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { initRoot, readRoots } from "../src/core/root";
import { openHomeStore } from "../src/db/store";

let tmp: string;
let home: string;
let savedHome: string | undefined;

beforeEach(() => {
  savedHome = process.env.TIERKEEP_HOME;
  tmp = mkdtempSync(path.join(tmpdir(), "tierkeep-roots-"));
  home = path.join(tmp, "home");
  // The home dir must exist: init reports skipped-unwritable otherwise.
  mkdirSync(home);
  process.env.TIERKEEP_HOME = home;
});

afterEach(() => {
  rmSync(tmp, { recursive: true, force: true });
  if (savedHome === undefined) delete process.env.TIERKEEP_HOME;
  else process.env.TIERKEEP_HOME = savedHome;
});

describe("root registry", () => {
  test("init registers the root, re-init keeps one row", () => {
    const a = path.join(tmp, "a");
    initRoot(a);
    initRoot(a);
    expect(readRoots().map((r) => r.path)).toEqual([path.resolve(a)]);
  });

  test("several repos are all listed, newest first", () => {
    const a = path.join(tmp, "a");
    const b = path.join(tmp, "b");
    initRoot(a);
    initRoot(b);
    // Backdate a so last_seen cannot tie at ms resolution: readRoots orders by
    // last_seen DESC, and dropping or inverting that ORDER BY must fail here.
    const db = openHomeStore(home);
    try {
      db.query("UPDATE roots SET last_seen = ? WHERE path = ?").run(
        "2020-01-01T00:00:00.000Z",
        path.resolve(a),
      );
    } finally {
      db.close();
    }
    expect(readRoots().map((r) => r.path)).toEqual([
      path.resolve(b),
      path.resolve(a),
    ]);
  });

  test("no home means no registry, and init still succeeds", () => {
    delete process.env.TIERKEEP_HOME;
    // Under bun test the dev-runtime guard makes the home unresolvable.
    const res = initRoot(path.join(tmp, "c"));
    expect(res.homeBootstrap).toBe("skipped-no-home");
    expect(readRoots()).toEqual([]);
  });
});
