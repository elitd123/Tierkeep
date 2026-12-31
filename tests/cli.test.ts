import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  statSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { VERSION } from "../src/version";

const CLI = path.resolve(import.meta.dir, "..", "src", "cli", "index.ts");

let tmp: string;

beforeEach(() => {
  tmp = mkdtempSync(path.join(tmpdir(), "tierkeep-cli-"));
});

afterEach(() => {
  rmSync(tmp, { recursive: true, force: true });
});

// TIERKEEP_HOME is always deleted from the child env first (hermetic: every spawn
// runs as the dev runtime from bun test), then the per-call overrides apply.
function run(args: string[], cwd = tmp, env: Record<string, string> = {}) {
  const childEnv = { ...process.env };
  delete childEnv.TIERKEEP_HOME;
  Object.assign(childEnv, env);
  return spawnSync(process.execPath, [CLI, ...args], {
    cwd,
    encoding: "utf8",
    env: childEnv,
  });
}

describe("tierkeep cli", () => {
  test("init creates a root, then doctor passes", () => {
    const r = run(["init"]);
    expect(r.status).toBe(0);
    expect(r.stdout).toContain("initialized tierkeep root");
    expect(existsSync(path.join(tmp, ".tierkeep", "tierkeep.sqlite"))).toBe(
      true,
    );
    const d = run(["doctor"]);
    expect(d.status).toBe(0);
    expect(d.stdout).toMatch(/^ok {2}root discovered/m);
    expect(d.stdout).not.toContain("FAIL");
  });

  test.skipIf(process.platform === "win32")(
    "doctor warns about legacy data permissions without changing them",
    () => {
      const home = path.join(tmp, "data");
      mkdirSync(home);
      const env = { TIERKEEP_HOME: home };
      expect(run(["init"], tmp, env).status).toBe(0);
      const doctor = () => run(["doctor"], tmp, env);
      expect(doctor().stdout).not.toContain("group or other");
      const projectFile = path.join(tmp, ".tierkeep", "tierkeep.sqlite");
      const homeFile = path.join(home, "home.sqlite");
      chmodSync(projectFile, 0o644);
      chmodSync(homeFile, 0o640);
      const result = doctor();
      expect(result.status).toBe(0);
      expect(result.stdout).toMatch(/warn: project.*group or other/);
      expect(result.stdout).toMatch(/warn: home.*group or other/);
      expect(statSync(projectFile).mode & 0o777).toBe(0o644);
      expect(statSync(homeFile).mode & 0o777).toBe(0o640);
    },
  );

  test("root fails outside any root, resolves from a subdir", () => {
    const nested = path.join(tmp, "a", "b");
    mkdirSync(nested, { recursive: true });
    const noRoot = run(["root"], nested);
    expect(noRoot.status).toBe(1);
    expect(noRoot.stderr).toContain("no tierkeep root found");
    run(["init"]);
    const ok = run(["root"], nested);
    expect(ok.status).toBe(0);
    // macOS tmpdir lives behind a /var -> /private/var symlink; children cwd-resolve.
    expect(ok.stdout.trim()).toBe(realpathSync(tmp));
  });

  test("doctor --root must be initialized (TierkeepError exit 1)", () => {
    const r = run(["doctor", "--root", path.join(tmp, "nope")]);
    expect(r.status).toBe(1);
    expect(r.stderr).toContain("not an initialized tierkeep root");
  });

  test("nested root: doctor sees the parent repo's tracking state", () => {
    spawnSync("git", ["init", tmp]);
    const proj = path.join(tmp, "proj");
    expect(run(["init", proj]).status).toBe(0);
    const ok = run(["doctor", "--root", proj]);
    expect(ok.status).toBe(0);
    expect(ok.stdout).toContain(".tierkeep not tracked by git");
    // -f: the parent's ".tierkeep/" ignore line would otherwise skip it.
    spawnSync("git", ["-C", tmp, "add", "-f", "proj/.tierkeep"]);
    const bad = run(["doctor", "--root", proj]);
    expect(bad.status).toBe(1);
    expect(bad.stdout).toContain("tracked; run: git rm -r --cached .tierkeep");
  });

  test("doctor flags unignored stores when Git is initialized later", () => {
    expect(run(["init"]).status).toBe(0);
    expect(spawnSync("git", ["init", tmp]).status).toBe(0);
    const warning = run(["doctor"]);
    expect(warning.status).toBe(1);
    expect(warning.stdout).toContain("run: tierkeep init");
    expect(run(["init"]).status).toBe(0);
    expect(run(["doctor"]).status).toBe(0);
  });

  test("re-init is idempotent", () => {
    run(["init"]);
    const r = run(["init"]);
    expect(r.status).toBe(0);
    expect(r.stdout).toContain("already a tierkeep root");
  });

  test("doctor home: dev guard without TIERKEEP_HOME, TIERKEEP_HOME honored, unwritable loud", () => {
    run(["init"]);
    // bun test spawns the CLI with bun as execPath — the dev guard is live.
    const d = run(["doctor"]);
    expect(d.status).toBe(0);
    expect(d.stdout).toContain(
      "home dir: unavailable (dev runtime; set TIERKEEP_HOME)",
    );
    const m = run(["doctor"], tmp, {
      TIERKEEP_HOME: "/nonexistent-tierkeep-home",
    });
    expect(m.status).toBe(0);
    // The displayed path is drive-resolved on Windows
    // (C:\nonexistent-tierkeep-home) — assert the invariant parts.
    expect(m.stdout).toContain("nonexistent-tierkeep-home");
    expect(m.stdout).toContain("NOT writable");
  });

  test("init with TIERKEEP_HOME creates home.sqlite + tierkeep.config.json, idempotent re-init", () => {
    const home = mkdtempSync(path.join(tmpdir(), "tierkeep-cli-home-"));
    try {
      const r = run(["init"], tmp, { TIERKEEP_HOME: home });
      expect(r.status).toBe(0);
      expect(existsSync(path.join(home, "home.sqlite"))).toBe(true);
      expect(existsSync(path.join(home, "tierkeep.config.json"))).toBe(true);
      expect(r.stdout).toContain("home store: created");
      const again = run(["init"], tmp, { TIERKEEP_HOME: home });
      expect(again.status).toBe(0);
      expect(again.stdout).toContain("already a tierkeep root");
      expect(again.stdout).toContain("home store: existing");
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  test("init without TIERKEEP_HOME under a dev runtime exits 0 and skips home", () => {
    const r = run(["init"]);
    expect(r.status).toBe(0);
    expect(r.stdout).toContain("initialized tierkeep root");
    expect(r.stdout).toContain(
      "home bootstrap skipped: dev runtime without TIERKEEP_HOME",
    );
  });

  test("exit codes: unknown command 2, no args 2, help 0", () => {
    expect(run(["wat"]).status).toBe(2);
    expect(run([]).status).toBe(2);
    expect(run(["help"]).status).toBe(0);
    expect(run(["toString"]).status).toBe(2);
  });

  test("--version prints the version from src/version.ts", () => {
    const r = run(["--version"]);
    expect(r.status).toBe(0);
    // Assert against the constant, not a literal: this test is about the flag
    // working, and tests/version.test.ts already guards the number itself.
    expect(r.stdout.trim()).toBe(VERSION);
  });

  test("unknown flag = usage exit 2, not unexpected exit 1", () => {
    const r = run(["search", "foo", "--bogus"]);
    expect(r.status).toBe(2);
    expect(r.stderr).toMatch(/Unknown option/);
  });

  test("deleted store: search fails clean naming the path; doctor FAILs without recreating", () => {
    run(["init"]);
    rmSync(path.join(tmp, ".tierkeep", "tierkeep.sqlite"));
    const s = run(["search", "bun"]);
    expect(s.status).toBe(1);
    expect(s.stderr).toContain("tierkeep: store missing:");
    const d = run(["doctor"]);
    expect(d.status).toBe(1);
    expect(d.stdout).toContain("FAIL  store exists");
    expect(d.stdout).toContain("home dir:"); // report continues past the fail
  });
});
