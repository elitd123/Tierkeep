import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { isInitialized, loadConfig } from "../src/core/config";
import { TierkeepError } from "../src/core/errors";
import { loadGlobalConfig, writeGlobalConfig } from "../src/core/globalConfig";
import {
  collectRoots,
  findRootDir,
  initRoot,
  requireRoot,
  treeWriteTarget,
} from "../src/core/root";
import { MIGRATIONS } from "../src/db/migrations";
import { openStore, schemaVersion } from "../src/db/store";

let tmp: string;
let savedHome: string | undefined;

beforeEach(() => {
  tmp = mkdtempSync(path.join(tmpdir(), "tierkeep-test-"));
  // Hermetic: the dev guard (bun test execPath) makes initRoot skip the home
  // bootstrap, so in-process tests stay out of any real TIERKEEP_HOME.
  savedHome = process.env.TIERKEEP_HOME;
  delete process.env.TIERKEEP_HOME;
});

afterEach(() => {
  rmSync(tmp, { recursive: true, force: true });
  if (savedHome !== undefined) process.env.TIERKEEP_HOME = savedHome;
});

describe("initRoot", () => {
  test("creates .tierkeep marker, config, and migrated store", () => {
    const res = initRoot(tmp);
    expect(res.created).toBe(true);
    expect(isInitialized(tmp)).toBe(true);
    const config = loadConfig(tmp);
    expect(config.rootId).toBe(res.rootId);
    expect(config.version).toBe(1);
    const db = openStore(tmp, { create: true });
    expect(schemaVersion(db)).toBe(MIGRATIONS.length);
    db.close();
    expect(existsSync(path.join(tmp, ".tierkeep", "tierkeep.sqlite"))).toBe(
      true,
    );
  });

  test("config gets v2.1 defaults (cascade on, usage tracking on)", () => {
    initRoot(tmp);
    const config = loadConfig(tmp);
    expect(config.cascade).toBe(true);
    expect(config.usageTracking).toBe(true);
  });

  test("usageTracking: opt-out loads, present-but-invalid is loud", () => {
    initRoot(tmp);
    const p = path.join(tmp, ".tierkeep", "config.json");
    const raw = JSON.parse(readFileSync(p, "utf8")) as Record<string, unknown>;
    raw.usageTracking = false;
    writeFileSync(p, JSON.stringify(raw), "utf8");
    expect(loadConfig(tmp).usageTracking).toBe(false);
    raw.usageTracking = "yes";
    writeFileSync(p, JSON.stringify(raw), "utf8");
    expect(() => loadConfig(tmp)).toThrow(TierkeepError);
  });

  test("config respects explicit cascade:false opt-out", () => {
    initRoot(tmp);
    const p = path.join(tmp, ".tierkeep", "config.json");
    const raw = JSON.parse(readFileSync(p, "utf8")) as Record<string, unknown>;
    raw.cascade = false;
    writeFileSync(p, JSON.stringify(raw), "utf8");
    const config = loadConfig(tmp);
    expect(config.cascade).toBe(false);
  });

  test("old-shape config (v2.1 fields absent) loads with defaults", () => {
    mkdirSync(path.join(tmp, ".tierkeep"), { recursive: true });
    writeFileSync(
      path.join(tmp, ".tierkeep", "config.json"),
      JSON.stringify({ version: 1, rootId: "r", createdAt: "2026-01-01" }),
    );
    const config = loadConfig(tmp);
    expect(config.cascade).toBe(true);
    expect(config.usageTracking).toBe(true);
  });

  test("a per-root decayHalfLifeDays is a one-time warn, then ignored", () => {
    mkdirSync(path.join(tmp, ".tierkeep"), { recursive: true });
    const err = spyOn(console, "error").mockImplementation(() => {});
    try {
      // Any value — the field moved to the home config; it is not invalid.
      for (const stale of [7, 0, "30", null]) {
        writeFileSync(
          path.join(tmp, ".tierkeep", "config.json"),
          JSON.stringify({
            version: 1,
            rootId: "r",
            createdAt: "",
            decayHalfLifeDays: stale,
          }),
        );
        expect(loadConfig(tmp).version).toBe(1);
      }
      // warn fires once per process per root, not per load
      expect(err).toHaveBeenCalledTimes(1);
      expect(String((err.mock.calls as unknown[][])[0][0])).toContain(
        "decayHalfLifeDays",
      );
    } finally {
      err.mockRestore();
    }
  });

  test("the decay warn is per-root: another root warns again", () => {
    const other = mkdtempSync(path.join(tmpdir(), "tierkeep-test-"));
    const err = spyOn(console, "error").mockImplementation(() => {});
    try {
      for (const dir of [tmp, other]) {
        mkdirSync(path.join(dir, ".tierkeep"), { recursive: true });
        writeFileSync(
          path.join(dir, ".tierkeep", "config.json"),
          JSON.stringify({
            version: 1,
            rootId: "r",
            createdAt: "",
            decayHalfLifeDays: 7,
          }),
        );
        expect(loadConfig(dir).cascade).toBe(true);
      }
      expect(err).toHaveBeenCalledTimes(2);
    } finally {
      err.mockRestore();
      rmSync(other, { recursive: true, force: true });
    }
  });

  test("present-but-invalid cascade is loud, not coerced", () => {
    mkdirSync(path.join(tmp, ".tierkeep"), { recursive: true });
    writeFileSync(
      path.join(tmp, ".tierkeep", "config.json"),
      JSON.stringify({
        version: 1,
        rootId: "r",
        createdAt: "",
        cascade: "yes",
      }),
    );
    expect(() => loadConfig(tmp)).toThrow(TierkeepError);
  });

  test("is idempotent on an existing root", () => {
    const first = initRoot(tmp);
    const second = initRoot(tmp);
    expect(second.created).toBe(false);
    expect(second.rootId).toBe(first.rootId);
  });

  test("appends .tierkeep/ to an existing .gitignore", () => {
    spawnSync("git", ["init", tmp]);
    writeFileSync(path.join(tmp, ".gitignore"), "node_modules/\n");
    const res = initRoot(tmp);
    expect(res.gitignore).toBe("appended");
    expect(readFileSync(path.join(tmp, ".gitignore"), "utf8")).toContain(
      ".tierkeep/",
    );
  });

  test("re-init reports real gitignore state (heals a missing entry)", () => {
    spawnSync("git", ["init", tmp]);
    const first = initRoot(tmp);
    // init now creates the ignore file rather than warning about it: a store
    // of private notes must never be one `git add .` from a commit.
    expect(first.gitignore).toBe("created");
    writeFileSync(path.join(tmp, ".gitignore"), "node_modules/\n");
    const again = initRoot(tmp);
    expect(again.created).toBe(false);
    expect(again.gitignore).toBe("appended");
    expect(readFileSync(path.join(tmp, ".gitignore"), "utf8")).toContain(
      ".tierkeep/",
    );
  });

  test("re-init refuses, loudly, when .tierkeep is git-tracked", () => {
    spawnSync("git", ["init", tmp]);
    initRoot(tmp);
    spawnSync("git", ["-C", tmp, "add", "-f", ".tierkeep"]);
    expect(() => initRoot(tmp)).toThrow(/tracked by git/);
  });

  test("nested root appends .tierkeep/ to the parent repo's .gitignore", () => {
    spawnSync("git", ["init", tmp]);
    writeFileSync(path.join(tmp, ".gitignore"), "node_modules/\n");
    const res = initRoot(path.join(tmp, "proj"));
    expect(res.gitignore).toBe("appended");
    expect(readFileSync(path.join(tmp, ".gitignore"), "utf8")).toContain(
      ".tierkeep/",
    );
    // The entry lands at the parent toplevel, never in the nested root.
    expect(existsSync(path.join(tmp, "proj", ".gitignore"))).toBe(false);
  });

  test("nested root re-init refuses when the parent tracks proj/.tierkeep", () => {
    spawnSync("git", ["init", tmp]);
    writeFileSync(path.join(tmp, ".gitignore"), "node_modules/\n");
    const proj = path.join(tmp, "proj");
    initRoot(proj);
    // -f: the parent's fresh ".tierkeep/" ignore line would otherwise skip it.
    spawnSync("git", ["-C", tmp, "add", "-f", path.join("proj", ".tierkeep")]);
    expect(() => initRoot(proj)).toThrow(/tracked by git/);
  });

  test("still reports not-a-git-repo outside any git repo", () => {
    const res = initRoot(tmp);
    expect(res.gitignore).toBe("not-a-git-repo");
  });

  test("creates the directory when missing", () => {
    const target = path.join(tmp, "nope");
    const res = initRoot(target);
    expect(res.created).toBe(true);
    expect(isInitialized(target)).toBe(true);
  });
});

describe("initRoot home bootstrap", () => {
  test("TIERKEEP_HOME set + writable: creates tierkeep.config.json + home.sqlite idempotently", () => {
    const home = mkdtempSync(path.join(tmpdir(), "tierkeep-homeboot-"));
    process.env.TIERKEEP_HOME = home;
    try {
      const res = initRoot(tmp);
      expect(res.homeBootstrap).toBe("created");
      expect(existsSync(path.join(home, "tierkeep.config.json"))).toBe(true);
      expect(existsSync(path.join(home, "home.sqlite"))).toBe(true);
      expect(loadGlobalConfig(home)).toEqual({
        decayHalfLifeDays: 30,
        usageTracking: true,
      });
      const again = initRoot(tmp);
      expect(again.created).toBe(false);
      expect(again.homeBootstrap).toBe("existing");
    } finally {
      if (savedHome === undefined) delete process.env.TIERKEEP_HOME;
      else process.env.TIERKEEP_HOME = savedHome;
      rmSync(home, { recursive: true, force: true });
    }
  });

  test("an existing hand-written home config is never clobbered", () => {
    const home = mkdtempSync(path.join(tmpdir(), "tierkeep-homeboot-"));
    writeGlobalConfig(home, { decayHalfLifeDays: 45, usageTracking: false });
    process.env.TIERKEEP_HOME = home;
    try {
      const res = initRoot(tmp);
      expect(res.homeBootstrap).toBe("created");
      expect(loadGlobalConfig(home)).toEqual({
        decayHalfLifeDays: 45,
        usageTracking: false,
      });
    } finally {
      if (savedHome === undefined) delete process.env.TIERKEEP_HOME;
      else process.env.TIERKEEP_HOME = savedHome;
      rmSync(home, { recursive: true, force: true });
    }
  });

  test("unwritable/missing TIERKEEP_HOME dir: skipped-unwritable, repo init survives", () => {
    process.env.TIERKEEP_HOME = path.join(tmp, "no-such-home");
    try {
      const res = initRoot(tmp);
      expect(res.created).toBe(true);
      expect(isInitialized(tmp)).toBe(true);
      expect(res.homeBootstrap).toBe("skipped-unwritable");
    } finally {
      if (savedHome === undefined) delete process.env.TIERKEEP_HOME;
      else process.env.TIERKEEP_HOME = savedHome;
    }
  });

  test("dev runtime without TIERKEEP_HOME: skipped-no-home", () => {
    const res = initRoot(tmp);
    expect(res.created).toBe(true);
    expect(isInitialized(tmp)).toBe(true);
    expect(res.homeBootstrap).toBe("skipped-no-home");
  });
});

describe("findRootDir / requireRoot", () => {
  test("finds root from a nested subdirectory", () => {
    initRoot(tmp);
    const deep = path.join(tmp, "a", "b", "c");
    mkdirSync(deep, { recursive: true });
    expect(findRootDir(deep)).toBe(path.resolve(tmp));
  });

  test("nearest root wins over an ancestor root", () => {
    initRoot(tmp);
    const nested = path.join(tmp, "project");
    initRoot(nested);
    expect(findRootDir(path.join(nested, "src"))).toBe(path.resolve(nested));
    expect(findRootDir(tmp)).toBe(path.resolve(tmp));
  });

  test("returns null outside any root", () => {
    const outside = mkdtempSync(path.join(tmpdir(), "tierkeep-none-"));
    try {
      expect(findRootDir(outside)).toBeNull();
    } finally {
      rmSync(outside, { recursive: true, force: true });
    }
  });

  test("requireRoot throws without any root", () => {
    expect(() => requireRoot(tmp)).toThrow(TierkeepError);
  });

  test("requireRoot with explicit --root must be initialized", () => {
    expect(() => requireRoot(tmp, path.join(tmp, "nope"))).toThrow(
      /not an initialized tierkeep root/,
    );
    initRoot(tmp);
    expect(requireRoot(tmp, tmp)).toBe(path.resolve(tmp));
  });

  test("a symlinked .tierkeep marker is not a root — reads/writes must not follow it", () => {
    initRoot(tmp);
    const linked = path.join(tmp, "linked");
    mkdirSync(linked);
    symlinkSync(path.join(tmp, ".tierkeep"), path.join(linked, ".tierkeep"));
    expect(isInitialized(linked)).toBe(false);
    // The walk skips the symlinked marker and lands on the real ancestor.
    expect(findRootDir(linked)).toBe(path.resolve(tmp));
    expect(isInitialized(tmp)).toBe(true);
  });
});

describe("collectRoots / treeWriteTarget", () => {
  test("repo, then ancestors, then home; cascade:false stops the walk after that root", () => {
    const home = mkdtempSync(path.join(tmpdir(), "tierkeep-home-"));
    // A real three-level ancestor chain: outer > mid > nested, so a missing
    // cascade break would still show outer in the stopped walk.
    const outer = path.join(tmp, "outer");
    const mid = path.join(outer, "mid");
    const nested = path.join(mid, "project");
    const deep = path.join(nested, "sub", "dir");
    mkdirSync(deep, { recursive: true });
    const prev = process.env.TIERKEEP_HOME;
    process.env.TIERKEEP_HOME = home;
    try {
      initRoot(outer);
      initRoot(mid);
      initRoot(nested);
      const roots = collectRoots(deep);
      expect(roots.map((r) => r.tier)).toEqual([
        "repo",
        "tree",
        "tree",
        "user",
      ]);
      expect(roots.map((r) => r.dir)).toEqual([
        path.resolve(nested),
        path.resolve(mid),
        path.resolve(outer),
        home,
      ]);

      // cascade:false on the middle root keeps it in range, excludes above it.
      const cfgPath = path.join(mid, ".tierkeep", "config.json");
      const raw = JSON.parse(readFileSync(cfgPath, "utf8")) as Record<
        string,
        unknown
      >;
      raw.cascade = false;
      writeFileSync(cfgPath, JSON.stringify(raw), "utf8");
      // cascade stops the ancestor walk after that root; home is a separate
      // tier governed by --no-home, so it still appears here.
      const stopped = collectRoots(deep);
      expect(stopped.map((r) => r.dir)).toEqual([
        path.resolve(nested),
        path.resolve(mid),
        home,
      ]);

      const noHome = collectRoots(deep, { noHome: true });
      expect(noHome.map((r) => r.tier)).toEqual(["repo", "tree"]);
    } finally {
      if (prev === undefined) delete process.env.TIERKEEP_HOME;
      else process.env.TIERKEEP_HOME = prev;
      rmSync(home, { recursive: true, force: true });
    }
  });

  test("no user tier under a dev runtime without TIERKEEP_HOME; no roots → empty", () => {
    const prev = process.env.TIERKEEP_HOME;
    delete process.env.TIERKEEP_HOME;
    try {
      initRoot(tmp);
      // bun test runs under the bun runtime → resolveHome() guards to null.
      expect(collectRoots(tmp).map((r) => r.tier)).toEqual(["repo"]);
    } finally {
      if (prev !== undefined) process.env.TIERKEEP_HOME = prev;
    }
    const outside = mkdtempSync(path.join(tmpdir(), "tierkeep-none-"));
    try {
      expect(collectRoots(outside)).toEqual([]);
    } finally {
      rmSync(outside, { recursive: true, force: true });
    }
  });

  test("treeWriteTarget: nearest ancestor above the repo root, null when none", () => {
    initRoot(tmp);
    const nested = path.join(tmp, "project");
    initRoot(nested);
    expect(treeWriteTarget(nested)).toBe(path.resolve(tmp));
    expect(treeWriteTarget(tmp)).toBeNull();
  });
});
