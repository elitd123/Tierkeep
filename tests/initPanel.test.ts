import { describe, expect, test } from "bun:test";
import { ACCENT } from "../src/ui/color";
import { initPanelFits, renderInitPanel } from "../src/ui/initPanel";
import { displayWidth, stripAnsi } from "../src/ui/text";

const options = {
  rootDir: "/work/example/project",
  rootId: "12345678-abcd-1234-efab-123456789abc",
  schemaVersion: 3,
  created: true,
  gitignore: "not-a-git-repo",
  home: "skipped-no-home",
  columns: 80,
} as const;

function expectWidth(panel: string, width: number): void {
  expect(panel.split("\n").every((line) => displayWidth(line) === width)).toBe(
    true,
  );
}

describe("init panel", () => {
  test("sizes to content, shows full root details, and has no color by default", () => {
    const panel = renderInitPanel({ ...options, gitignore: "present" });
    expectWidth(panel, 56);
    expect(panel).not.toContain("\x1b");
    expect(renderInitPanel({ ...options, color: false })).not.toContain("\x1b");
    expect(panel).toContain(options.rootDir);
    expect(panel).toContain(options.rootId);
    expect(panel).toContain("schema  3");
    const lines = panel.split("\n");
    expect(
      lines.slice(2, 7).map((line) => line.slice(3).trim().split(/\s+/)[0]),
    ).toEqual(["root", "id", "schema", "store", "home"]);
    expect(lines[7]).toMatch(/^│\s+│$/);
    expect(lines[8]).toContain("next");
    expect(panel).toContain("root initialized");
  });

  test("shows existing roots and omits an already-present gitignore", () => {
    const panel = renderInitPanel({
      ...options,
      created: false,
      gitignore: "present",
    });
    expect(panel).toContain("already a root");
    expect(panel).not.toContain("root initialized");
    expect(panel).not.toContain("gitignore");
  });

  test("fits at the minimum width", () => {
    expect(initPanelFits(55)).toBe(false);
    expect(initPanelFits(56)).toBe(true);
    expectWidth(renderInitPanel({ ...options, columns: 60 }), 60);
  });

  test("color preserves each plain line", () => {
    const plain = renderInitPanel(options).split("\n");
    const colored = renderInitPanel({ ...options, color: true });
    expect(colored).toContain(ACCENT);
    expect(colored.split("\n").map(stripAnsi)).toEqual(plain);
  });

  test("wraps long wide paths without losing characters", () => {
    const path = `/tmp/${"界".repeat(80)}`;
    const panel = renderInitPanel({ ...options, rootDir: path });
    expectWidth(panel, 80);
    expect(panel).not.toContain("…");
    expect((panel.match(/界/g) ?? []).length).toBe(80);
    expect(panel).toContain("│             界");
  });

  test("sanitizes control characters and ANSI before measuring", () => {
    const panel = renderInitPanel({
      ...options,
      rootDir: "/tmp/one\ntwo\x1b[31mred\x1b[0m",
      rootId: "id\x07test",
      home: "skipped-unwritable",
      homeDir: "/the/\x1b[31mpath\x1b[0m\nnext",
    });
    expectWidth(panel, 75);
    expect(panel).toContain("/tmp/one twored");
    expect(panel).toContain("id test");
    expect(panel).toContain("skipped (unwritable: /the/path next)");
    expect(panel).not.toContain("\x1b");
  });

  test("shows the unwritable home path", () => {
    const panel = renderInitPanel({
      ...options,
      home: "skipped-unwritable",
      homeDir: "/the/path",
    });
    expect(panel).toContain("skipped (unwritable: /the/path)");
  });
});
