import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  type AdoptionCheck,
  collectAdoptionChecks,
  HARNESS_INSTRUCTION_FILES,
} from "../src/core/adoption";

const CLI = path.resolve(import.meta.dir, "..", "src", "cli", "index.ts");

let tmp: string;

beforeEach(() => {
  tmp = mkdtempSync(path.join(tmpdir(), "tierkeep-doctor-adoption-"));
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

function byHarness(homeDir: string): Map<string, AdoptionCheck> {
  return new Map(collectAdoptionChecks(homeDir).map((c) => [c.harness, c]));
}

describe("HARNESS_INSTRUCTION_FILES", () => {
  test("lists the known harnesses with their home-relative files", () => {
    expect(HARNESS_INSTRUCTION_FILES).toEqual([
      { harness: "home", relPath: "AGENTS.md" },
      { harness: "pi", relPath: ".pi/agent/AGENTS.md" },
      { harness: "claude", relPath: ".claude/CLAUDE.md" },
      { harness: "codex", relPath: ".codex/AGENTS.md" },
      { harness: "vibe", relPath: ".vibe/AGENTS.md" },
      { harness: "devin", relPath: ".config/devin/AGENTS.md" },
    ]);
  });
});

describe("collectAdoptionChecks", () => {
  test("file containing the tierkeep line is adopted (case-insensitive)", () => {
    const home = path.join(tmp, "home");
    mkdirSync(home);
    writeFileSync(
      path.join(home, "AGENTS.md"),
      "# AGENTS\n\n## TIERKEEP\nuse tkeep\n",
    );
    const checks = byHarness(home);
    const homeCheck = checks.get("home");
    expect(homeCheck).toBeDefined();
    expect(homeCheck?.ok).toBe(true);
    expect(homeCheck?.path).toBe("AGENTS.md");
    expect(homeCheck?.detail).toBe("AGENTS.md");
    // Every known harness gets a row; the untouched ones report missing.
    expect(checks.size).toBe(HARNESS_INSTRUCTION_FILES.length);
    expect(checks.get("vibe")?.ok).toBe(false);
    expect(checks.get("vibe")?.detail).toBe("missing");
  });

  test("file without the tierkeep line is not adopted", () => {
    const home = path.join(tmp, "home");
    mkdirSync(path.join(home, ".vibe"), { recursive: true });
    writeFileSync(
      path.join(home, ".vibe", "AGENTS.md"),
      "# AGENTS\nnothing here\n",
    );
    const vibe = byHarness(home).get("vibe");
    expect(vibe?.ok).toBe(false);
    expect(vibe?.path).toBe(".vibe/AGENTS.md");
    expect(vibe?.detail).toBe("no tierkeep line");
  });

  test("missing file is not adopted", () => {
    const home = path.join(tmp, "home");
    mkdirSync(home);
    const codex = byHarness(home).get("codex");
    expect(codex?.ok).toBe(false);
    expect(codex?.detail).toBe("missing");
  });

  test("symlink to an adopted file counts (symlinks followed)", () => {
    const home = path.join(tmp, "home");
    mkdirSync(path.join(home, ".pi", "agent"), { recursive: true });
    const real = path.join(tmp, "real-AGENTS.md");
    writeFileSync(real, "# tierkeep\nremember with tkeep\n");
    symlinkSync(real, path.join(home, ".pi", "agent", "AGENTS.md"));
    const pi = byHarness(home).get("pi");
    expect(pi?.ok).toBe(true);
    expect(pi?.detail).toBe(".pi/agent/AGENTS.md");
  });
});

describe("tierkeep doctor harness adoption (CLI)", () => {
  test("prints advisory harness-instruction rows and still exits 0", () => {
    expect(run(["init"], tmp).status).toBe(0);
    const r = run(["doctor"], tmp);
    // Advisory rows never fail the command.
    expect(r.status).toBe(0);
    expect(r.stdout).not.toContain("FAIL");
    // The probe uses the real os.homedir(), so assert on row presence for
    // every known harness, not on specific ok values.
    for (const { harness, relPath } of HARNESS_INSTRUCTION_FILES) {
      expect(r.stdout).toContain(
        `harness instruction: ${harness} — ${relPath}`,
      );
    }
  });

  test("advisory rows stay advisory when every harness file is missing (HOME pointed at a tmp dir)", () => {
    // os.homedir() follows $HOME on POSIX, so the child probes the fake home:
    // all rows report "missing" and the exit code must STILL be 0.
    expect(run(["init"], tmp).status).toBe(0);
    const fakeHome = path.join(tmp, "fake-home");
    mkdirSync(fakeHome);
    // USERPROFILE too: on Windows os.homedir() ignores HOME.
    const r = run(["doctor"], tmp, { HOME: fakeHome, USERPROFILE: fakeHome });
    expect(r.status).toBe(0);
    expect(r.stdout).not.toContain("FAIL");
    for (const { harness, relPath } of HARNESS_INSTRUCTION_FILES) {
      expect(r.stdout).toContain(
        `harness instruction: ${harness} — ${relPath} — missing`,
      );
    }
  });
});
