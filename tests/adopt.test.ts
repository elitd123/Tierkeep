import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import {
  existsSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { TIERKEEP_INSTRUCTION } from "../src/core/adopt";
import { HARNESS_INSTRUCTION_FILES } from "../src/core/adoption";

const CLI = path.resolve(import.meta.dir, "..", "src", "cli", "index.ts");

let tmp: string;
let fakeHome: string;
let emptyPath: string;

beforeEach(() => {
  tmp = mkdtempSync(path.join(tmpdir(), "tierkeep-adopt-"));
  fakeHome = path.join(tmp, "home");
  emptyPath = path.join(tmp, "empty-path");
  mkdirSync(fakeHome, { recursive: true });
  mkdirSync(emptyPath, { recursive: true });
});

afterEach(() => {
  rmSync(tmp, { recursive: true, force: true });
});

// PATH is emptied so no harness CLI is found — every cli-kind MCP step must
// degrade to "manual" instead of touching the real harnesses. TIERKEEP_BIN is
// pinned so resolveTierkeepBin never falls back to a PATH lookup.
function run(args: string[], env: Record<string, string> = {}) {
  const childEnv = { ...process.env };
  delete childEnv.TIERKEEP_HOME;
  Object.assign(
    childEnv,
    {
      HOME: fakeHome,
      // Node resolves the home directory from USERPROFILE on Windows and
      // ignores HOME entirely — without both, adopt writes into the CI
      // runner's real profile and the assertions never see the files.
      USERPROFILE: fakeHome,
      PATH: emptyPath,
      // Already canonical per platform: Windows path.resolve is
      // drive-relative, and the child cwd may sit on another drive than the
      // test process, so a POSIX-style input would resolve differently in
      // each. A drive-lettered input resolves to itself everywhere.
      TIERKEEP_BIN:
        process.platform === "win32" ? "C:\\fake\\tierkeep" : "/fake/tierkeep",
    },
    env,
  );
  return spawnSync(process.execPath, [CLI, ...args], {
    cwd: tmp,
    encoding: "utf8",
    env: childEnv,
  });
}

describe("tierkeep adopt", () => {
  test("creates instruction files and devin MCP config for every harness", () => {
    const r = run(["adopt"]);
    expect(r.status).toBe(0);
    for (const { harness, relPath } of HARNESS_INSTRUCTION_FILES) {
      const abs = path.join(fakeHome, relPath);
      expect(existsSync(abs)).toBe(true);
      const instructions = readFileSync(abs, "utf8");
      expect(instructions).toContain(
        "The CLI defaults to --scope repo for every kind",
      );
      expect(instructions).toContain(
        "MCP remember tool requires an explicit scope",
      );
      expect(instructions).toContain("explicitly use --scope user");
      expect(instructions).not.toContain("always filed at user");
      expect(r.stdout).toContain(`${harness}:`);
    }
    // devin's MCP step is a JSON merge, not a CLI call — it registers even
    // with an empty PATH.
    const cfg = JSON.parse(
      readFileSync(
        path.join(fakeHome, ".config", "devin", "mcp_config.json"),
        "utf8",
      ),
    ) as {
      mcpServers: Record<
        string,
        { command: string; args: string[]; transport?: string }
      >;
    };
    expect(cfg.mcpServers.tierkeep).toEqual({
      // canonical input, so the registered command is verbatim on every
      // platform — resolution of relative input is not under test here.
      command:
        process.platform === "win32" ? "C:\\fake\\tierkeep" : "/fake/tierkeep",
      args: ["mcp"],
      transport: "stdio",
    });
    // cli-kind harnesses degrade to manual with the exact command printed.
    expect(r.stdout).toContain("claude mcp add --scope user tierkeep");
  });

  test("appends to an existing instruction file without the tierkeep line", () => {
    const vibe = path.join(fakeHome, ".vibe");
    mkdirSync(vibe, { recursive: true });
    writeFileSync(path.join(vibe, "AGENTS.md"), "# mine\nexisting rules\n");
    const r = run(["adopt", "vibe", "--no-mcp"]);
    expect(r.status).toBe(0);
    const content = readFileSync(path.join(vibe, "AGENTS.md"), "utf8");
    expect(content).toContain("existing rules");
    expect(content).toContain(TIERKEEP_INSTRUCTION);
    expect(content.match(/existing rules/g)?.length).toBe(1);
  });

  test("is idempotent: second run reports already and does not duplicate", () => {
    expect(run(["adopt"]).status).toBe(0);
    const before = readFileSync(path.join(fakeHome, "AGENTS.md"), "utf8");
    const r2 = run(["adopt"]);
    expect(r2.status).toBe(0);
    expect(r2.stdout).toContain("instruction already present");
    expect(r2.stdout).toContain("mcp already registered");
    expect(readFileSync(path.join(fakeHome, "AGENTS.md"), "utf8")).toBe(before);
  });

  test("--no-mcp skips MCP registration entirely", () => {
    const r = run(["adopt", "devin", "--no-mcp"]);
    expect(r.status).toBe(0);
    expect(
      existsSync(path.join(fakeHome, ".config", "devin", "mcp_config.json")),
    ).toBe(false);
    expect(
      readFileSync(
        path.join(fakeHome, ".config", "devin", "AGENTS.md"),
        "utf8",
      ),
    ).toContain("tierkeep");
  });

  test("subset: only the named harnesses are touched", () => {
    const r = run(["adopt", "codex"]);
    expect(r.status).toBe(0);
    expect(existsSync(path.join(fakeHome, ".codex", "AGENTS.md"))).toBe(true);
    expect(existsSync(path.join(fakeHome, ".vibe", "AGENTS.md"))).toBe(false);
  });

  test("source checkout without a binary cannot register Bun as the server", () => {
    const r = run(["adopt", "devin"], { TIERKEEP_BIN: "" });
    expect(r.status).toBe(1);
    expect(r.stdout).toContain("TIERKEEP_BIN");
    expect(
      existsSync(path.join(fakeHome, ".config", "devin", "mcp_config.json")),
    ).toBe(false);
    expect(
      run(["adopt", "devin", "--no-mcp"], { TIERKEEP_BIN: "" }).status,
    ).toBe(0);
  });

  test("unknown harness is a usage error", () => {
    const r = run(["adopt", "emacs"]);
    expect(r.status).toBe(2);
    expect(r.stderr).toContain("unknown harness 'emacs'");
  });
});

test("adopt preserves an existing malformed MCP configuration", () => {
  const dir = path.join(fakeHome, ".config", "devin");
  mkdirSync(dir, { recursive: true });
  const file = path.join(dir, "mcp_config.json");
  for (const incompatible of ["[]", "null", '{"mcpServers":["other"]}']) {
    writeFileSync(file, incompatible);
    const r = run(["adopt", "devin"]);
    expect(r.status).not.toBe(0);
    expect(readFileSync(file, "utf8")).toBe(incompatible);
  }
});

test("adopt refuses linked instruction files without changing the other name", () => {
  const existing = path.join(fakeHome, "existing.md");
  writeFileSync(existing, "private content");
  linkSync(existing, path.join(fakeHome, "AGENTS.md"));
  const r = run(["adopt", "home", "--no-mcp"]);
  expect(r.status).toBe(1);
  expect(readFileSync(existing, "utf8")).toBe("private content");
});
