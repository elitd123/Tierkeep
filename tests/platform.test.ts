import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  binaryPathCandidates,
  readWindowsShimTarget,
  writeWindowsShims,
} from "../src/core/platform";

test("windows shims round-trip: written launchers parse back to the binary", () => {
  const tmp = mkdtempSync(path.join(tmpdir(), "tierkeep-shim-"));
  try {
    const binary = path.join(tmp, "share", "tierkeep", "tierkeep.exe");
    mkdirSync(path.dirname(binary), { recursive: true });
    writeFileSync(binary, "bin");
    const written = writeWindowsShims(tmp, "tierkeep", binary);
    expect(written.length).toBe(2);
    for (const shim of written) {
      expect(readWindowsShimTarget(shim)).toBe(binary);
    }
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test("readWindowsShimTarget rejects foreign files", () => {
  const tmp = mkdtempSync(path.join(tmpdir(), "tierkeep-shim-"));
  try {
    const foreign = path.join(tmp, "tierkeep.cmd");
    writeFileSync(foreign, "@echo off\necho hello\n");
    expect(readWindowsShimTarget(foreign)).toBeNull();
    for (const text of [
      '@echo off\n"C:\\bin\\not-tierkeep.exe" %*\n',
      'echo before\n"tierkeep.exe" %*\n',
      '"tierkeep.exe" %*',
    ]) {
      writeFileSync(foreign, text);
      expect(readWindowsShimTarget(foreign)).toBeNull();
    }
    expect(readWindowsShimTarget(path.join(tmp, "missing"))).toBeNull();
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test("binaryPathCandidates covers shim variants only on windows", () => {
  const names = binaryPathCandidates("tierkeep");
  if (process.platform === "win32") {
    expect(names).toEqual(["tierkeep", "tierkeep.exe", "tierkeep.cmd"]);
  } else {
    expect(names).toEqual(["tierkeep"]);
  }
});

test("launcher paths cannot trigger shell expansion", () => {
  const dir = mkdtempSync(path.join(tmpdir(), "tierkeep-shim-"));
  try {
    for (const segment of ["%TEMP%", "$HOME", "!temp!", "line\nbreak"]) {
      expect(() =>
        writeWindowsShims(
          dir,
          "tierkeep",
          path.join(dir, segment, "tierkeep.exe"),
        ),
      ).toThrow(/unsafe/);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
