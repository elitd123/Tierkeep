import { expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, renameSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { openStore } from "../src/db/store";
import { stripAnsi } from "../src/ui/text";

const CLI = path.resolve(import.meta.dir, "..", "src", "cli", "index.ts");

// These tests drive the TUI through a PTY and parse the raw escape stream
// frame by frame. On Windows, Bun.Terminal is backed by ConPTY, which
// interprets the sequences and re-renders its own — the stream no longer
// matches what the parser expects even though the TUI itself is fine in a
// real terminal. Interactive coverage stays on macOS/Linux.
const testPty = process.platform === "win32" ? test.skip : test;

testPty(
  "detail scrolling survives actions and resets on selection changes",
  async () => {
    const tmp = mkdtempSync(path.join(tmpdir(), "tierkeep-tui-pty-"));
    const repo = path.join(tmp, "repo");
    const home = path.join(tmp, "home");
    mkdirSync(repo);
    mkdirSync(home);
    const env = { ...process.env, TIERKEEP_HOME: home, NO_COLOR: "1" };
    const run = (args: string[]) => {
      const result = spawnSync(process.execPath, [CLI, ...args], {
        cwd: repo,
        env,
        encoding: "utf8",
        timeout: 5_000,
      });
      expect(result.status).toBe(0);
    };

    try {
      run(["init"]);
      for (const name of ["older", "newer"]) {
        const body = Array.from(
          { length: 20 },
          (_, i) => `${name} line ${i}`,
        ).join("\n");
        run(["remember", "decision", body, "--scope", "repo"]);
      }
      const db = openStore(repo);
      try {
        db.query("UPDATE memories SET created_at = ? WHERE body LIKE ?").run(
          "2025-01-01T00:00:00Z",
          "older line%",
        );
        db.query("UPDATE memories SET created_at = ? WHERE body LIKE ?").run(
          "2026-01-01T00:00:00Z",
          "newer line%",
        );
      } finally {
        db.close();
      }

      const frames: string[] = [];
      let buffer = "";
      let waiting: ((frame: string) => void) | undefined;
      const decoder = new TextDecoder();
      const terminal = new Bun.Terminal({
        cols: 80,
        rows: 24,
        data(_terminal, data) {
          buffer += decoder.decode(data, { stream: true });
          while (true) {
            let end = 0;
            for (let i = 0; i < 24; i++) {
              const marker = buffer.indexOf("\x1b[K", end);
              if (marker === -1) return;
              end = marker + 3;
            }
            const frame = stripAnsi(buffer.slice(0, end));
            buffer = buffer.slice(end);
            if (waiting) {
              const resolve = waiting;
              waiting = undefined;
              resolve(frame);
            } else {
              frames.push(frame);
            }
          }
        },
      });
      const child = (() => {
        try {
          return Bun.spawn([process.execPath, CLI, "list"], {
            cwd: repo,
            env,
            terminal,
          });
        } catch (error) {
          terminal.close();
          throw error;
        }
      })();
      const nextFrame = () => {
        const frame = frames.shift();
        if (frame !== undefined) return Promise.resolve(frame);
        return new Promise<string>((resolve, reject) => {
          const timeout = setTimeout(() => {
            waiting = undefined;
            reject(new Error("timed out waiting for the list TUI"));
          }, 5_000);
          waiting = (result) => {
            clearTimeout(timeout);
            resolve(result);
          };
        });
      };
      const key = async (input: string) => {
        terminal.write(input);
        return nextFrame();
      };
      const waitForExit = () =>
        new Promise<number>((resolve, reject) => {
          const timeout = setTimeout(
            () => reject(new Error("timed out waiting for the TUI to exit")),
            5_000,
          );
          child.exited.then(
            (code) => {
              clearTimeout(timeout);
              resolve(code);
            },
            (error) => {
              clearTimeout(timeout);
              reject(error);
            },
          );
        });

      try {
        // No popup until Enter/Space on a memory row.
        const first = await nextFrame();
        expect(first).toContain("2 of 2 memories");
        expect(first).not.toContain("┌");

        // Enter opens the detail popup; up/down scroll it while open.
        const pinned = await key("\r");
        expect(pinned).toContain("┌");
        expect(pinned).toContain("DETAIL");
        expect(pinned).toContain("newer line 0");
        expect(await key("j")).toContain("DETAIL 2-");
        expect(await key("k")).toContain("DETAIL 1-");
        // Esc closes it again.
        expect(await key("\x1b")).not.toContain("┌");

        // Left pane filter still works with Enter; Space opens the popup too —
        // Enter and Space are the same key in both panes.
        await key("h");
        const filtered = await key("\r");
        expect(filtered).toContain("MEMORIES ─ repo");
        await key("l");
        const spaced = await key(" ");
        expect(spaced).toContain("┌");
        expect(spaced).toContain("newer line 0");

        // Move the highlight and re-pin with Space: the popup follows the pin.
        await key("\x1b");
        const moved = await key("j");
        expect(moved).toMatch(/▸ [0-9a-f]{8}.*older line 0/); // highlight moved
        const switched = await key(" ");
        expect(switched).toContain("┌");
        expect(switched).toContain("DETAIL");
        expect(switched).toContain("older line 0");

        const store = path.join(repo, ".tierkeep", "tierkeep.sqlite");
        const backup = `${store}.backup`;
        renameSync(store, backup);
        try {
          const asked = await key("d");
          expect(asked).toContain("delete this memory?");
          expect(asked).toContain("y delete");
          const failed = await key("y");
          expect(failed).toContain("delete failed");
          // Back in normal mode the pinned detail popup is still there.
          expect(failed).toContain("older line 0");
        } finally {
          renameSync(backup, store);
        }

        // Edit: the editor is a popup too; ctrl+s saves, the row is rewritten.
        const editing = await key("e");
        expect(editing).toContain("EDITING");
        expect(editing).toContain("ctrl+s save");
        for (const letter of " EDITED") await key(letter);
        const saved = await key("\x13");
        expect(saved).toContain("saved");
        expect(saved).toContain("older line 0");

        await key("/");
        for (const letter of "line") await key(letter);
        const searched = await key("\r");
        expect(searched).toContain("2 of 2 memories");
        expect(searched).toContain("older line 0");

        await key("d");
        const deleted = await key("y");
        expect(deleted).toContain("deleted");
        expect(deleted).toContain("1 of 1 memories");
        expect(deleted).toContain("older line 0");

        // A failed save keeps the editor popup open with the draft intact.
        await key("e");
        for (const letter of "zzz") await key(letter);
        for (let i = 0; i < 400; i++) await key("\x7f");
        const rejected = await key("\x13");
        expect(rejected).toContain("save failed");
        expect(rejected).toContain("EDITING");
        const escaped = await key("\x1b");
        expect(escaped).not.toContain("EDITING");
        expect(escaped).toContain("older line 0");

        // Escape leaves the draft alone: the row keeps its saved body.
        await key("e");
        for (const letter of "qqq") await key(letter);
        const cancelled = await key("\x1b");
        expect(cancelled).not.toContain("qqq");
        expect(cancelled).toContain("older line 0");
        terminal.write("q");
        expect(await waitForExit()).toBe(0);

        // The save hit the store, not just the screen.
        const savedDb = openStore(repo, { readonly: true });
        try {
          const bodies = savedDb.query("SELECT body FROM memories").all() as {
            body: string;
          }[];
          expect(bodies.some((b) => b.body.endsWith(" EDITED"))).toBe(true);
          expect(bodies.some((b) => b.body.includes("zzz"))).toBe(false);
        } finally {
          savedDb.close();
        }
      } finally {
        if (child.exitCode === null) child.kill("SIGKILL");
        terminal.close();
        await waitForExit();
      }
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  },
  30_000,
);

testPty(
  "list --all lists repos in the TUI and selecting one filters",
  async () => {
    const tmp = mkdtempSync(path.join(tmpdir(), "tierkeep-tui-all-"));
    const home = path.join(tmp, "home");
    const alpha = path.join(tmp, "alpha");
    const beta = path.join(tmp, "beta");
    mkdirSync(home);
    mkdirSync(alpha);
    mkdirSync(beta);
    const env = { ...process.env, TIERKEEP_HOME: home, NO_COLOR: "1" };
    const run = (cwd: string, args: string[]) => {
      const result = spawnSync(process.execPath, [CLI, ...args], {
        cwd,
        env,
        encoding: "utf8",
        timeout: 5_000,
      });
      expect(result.status).toBe(0);
    };
    run(alpha, ["init"]);
    run(beta, ["init"]);
    // Repo-tier memories only: `fact` is hard-filed at user tier, which lives
    // in the home store, not the registered repo store --all browses.
    run(alpha, ["remember", "decision", "port is 8080", "--scope", "repo"]);
    run(beta, ["remember", "decision", "port is 9090", "--scope", "repo"]);

    const frames: string[] = [];
    let waiting: ((frame: string) => void) | undefined;
    const decoder = new TextDecoder();
    let buffer = "";
    const terminal = new Bun.Terminal({
      cols: 80,
      rows: 24,
      data(_terminal, data) {
        buffer += decoder.decode(data, { stream: true });
        for (;;) {
          let end = 0;
          for (let i = 0; i < 24; i++) {
            const marker = buffer.indexOf("\x1b[K", end);
            if (marker === -1) return;
            end = marker + 3;
          }
          const frame = stripAnsi(buffer.slice(0, end));
          buffer = buffer.slice(end);
          if (waiting) {
            const resolve = waiting;
            waiting = undefined;
            resolve(frame);
          } else {
            frames.push(frame);
          }
        }
      },
    });
    const child = (() => {
      try {
        return Bun.spawn([process.execPath, CLI, "list", "--all"], {
          cwd: tmp,
          env,
          terminal,
        });
      } catch (error) {
        terminal.close();
        throw error;
      }
    })();
    const nextFrame = () => {
      const frame = frames.shift();
      if (frame !== undefined) return Promise.resolve(frame);
      return new Promise<string>((resolve, reject) => {
        const timeout = setTimeout(() => {
          waiting = undefined;
          reject(new Error("timed out waiting for the list --all TUI"));
        }, 5_000);
        waiting = (result) => {
          clearTimeout(timeout);
          resolve(result);
        };
      });
    };
    const key = async (input: string) => {
      terminal.write(input);
      return nextFrame();
    };
    const waitForExit = () =>
      new Promise<number>((resolve, reject) => {
        const timeout = setTimeout(
          () => reject(new Error("timed out waiting for the TUI to exit")),
          5_000,
        );
        child.exited.then(
          (code) => {
            clearTimeout(timeout);
            resolve(code);
          },
          (error) => {
            clearTimeout(timeout);
            reject(error);
          },
        );
      });

    try {
      // Both repos are listed in a REPOS group at 80x24, with all their memories.
      const first = await nextFrame();
      expect(first).toContain("REPOS");
      expect(first).toContain("alpha");
      expect(first).toContain("beta");
      expect(first).toContain("2 of 2 memories");

      // Move to the left pane and walk down to the alpha repo row.
      await key("h");
      let frame = "";
      for (let i = 0; i < 8 && !frame.includes("│▸ alpha"); i++) {
        frame = await key("j");
      }
      expect(frame).toContain("│▸ alpha");

      // Selecting it filters to its memories only.
      const filtered = await key("\r");
      expect(filtered).toContain("MEMORIES ─ alpha");
      expect(filtered).toContain("1 of 2 memories");
      expect(filtered).toContain("8080");
      expect(filtered).not.toContain("9090");

      // Selecting again clears the filter — the plain all-list comes back.
      const cleared = await key("\r");
      expect(cleared).toContain("2 of 2 memories");
      expect(cleared).toContain("9090");

      terminal.write("q");
      expect(await waitForExit()).toBe(0);
    } finally {
      if (child.exitCode === null) child.kill("SIGKILL");
      terminal.close();
      await waitForExit();
      rmSync(tmp, { recursive: true, force: true });
    }
  },
  30_000,
);

testPty(
  "arrow keys (CSI and SS3), space and tab work in the list TUI",
  async () => {
    const tmp = mkdtempSync(path.join(tmpdir(), "tierkeep-tui-keys-"));
    const home = path.join(tmp, "home");
    const alpha = path.join(tmp, "alpha");
    const beta = path.join(tmp, "beta");
    mkdirSync(home);
    mkdirSync(alpha);
    mkdirSync(beta);
    const env = { ...process.env, TIERKEEP_HOME: home, NO_COLOR: "1" };
    const run = (cwd: string, args: string[]) => {
      const result = spawnSync(process.execPath, [CLI, ...args], {
        cwd,
        env,
        encoding: "utf8",
        timeout: 5_000,
      });
      expect(result.status).toBe(0);
    };
    run(alpha, ["init"]);
    run(beta, ["init"]);
    // Alpha's body is long so the detail pane scrolls; created_at is pinned so
    // the mid-pane order is deterministic: beta (9090) first, alpha (8080) second.
    run(alpha, [
      "remember",
      "decision",
      [
        "port is 8080",
        ...Array.from({ length: 20 }, (_, i) => `alpha line ${i}`),
      ].join("\n"),
      "--scope",
      "repo",
    ]);
    run(beta, ["remember", "decision", "port is 9090", "--scope", "repo"]);
    for (const [repo, stamp] of [
      [alpha, "2025-01-01T00:00:00Z"],
      [beta, "2026-01-01T00:00:00Z"],
    ] as const) {
      const db = openStore(repo);
      try {
        db.query("UPDATE memories SET created_at = ?").run(stamp);
      } finally {
        db.close();
      }
    }

    const frames: string[] = [];
    let waiting: ((frame: string) => void) | undefined;
    const decoder = new TextDecoder();
    let buffer = "";
    const terminal = new Bun.Terminal({
      cols: 80,
      rows: 24,
      data(_terminal, data) {
        buffer += decoder.decode(data, { stream: true });
        for (;;) {
          let end = 0;
          for (let i = 0; i < 24; i++) {
            const marker = buffer.indexOf("\x1b[K", end);
            if (marker === -1) return;
            end = marker + 3;
          }
          const frame = stripAnsi(buffer.slice(0, end));
          buffer = buffer.slice(end);
          if (waiting) {
            const resolve = waiting;
            waiting = undefined;
            resolve(frame);
          } else {
            frames.push(frame);
          }
        }
      },
    });
    const child = (() => {
      try {
        return Bun.spawn([process.execPath, CLI, "list", "--all"], {
          cwd: tmp,
          env,
          terminal,
        });
      } catch (error) {
        terminal.close();
        throw error;
      }
    })();
    const nextFrame = () => {
      const frame = frames.shift();
      if (frame !== undefined) return Promise.resolve(frame);
      return new Promise<string>((resolve, reject) => {
        const timeout = setTimeout(() => {
          waiting = undefined;
          reject(new Error("timed out waiting for the list TUI"));
        }, 5_000);
        waiting = (result) => {
          clearTimeout(timeout);
          resolve(result);
        };
      });
    };
    const key = async (input: string) => {
      terminal.write(input);
      return nextFrame();
    };
    const waitForExit = () =>
      new Promise<number>((resolve, reject) => {
        const timeout = setTimeout(
          () => reject(new Error("timed out waiting for the TUI to exit")),
          5_000,
        );
        child.exited.then(
          (code) => {
            clearTimeout(timeout);
            resolve(code);
          },
          (error) => {
            clearTimeout(timeout);
            reject(error);
          },
        );
      });
    // Repo registration order is not pinned, so walk to a row by its marker.
    const walkDown = async (marker: string) => {
      let frame = "";
      for (let i = 0; i < 10 && !frame.includes(marker); i++)
        frame = await key("j");
      return frame;
    };
    const walkUp = async (marker: string) => {
      let frame = "";
      for (let i = 0; i < 10 && !frame.includes(marker); i++)
        frame = await key("k");
      return frame;
    };

    try {
      const first = await nextFrame();
      expect(first).toContain("REPOS");
      expect(first).toContain("2 of 2 memories");
      expect(first).not.toContain("┌"); // no popup until Enter/Space on a row

      // Enter opens the detail popup on the focused row; Esc closes;
      // Space opens it again — Enter and Space are the same function.
      const pinned = await key("\r");
      expect(pinned).toContain("┌");
      expect(pinned).toContain("DETAIL");
      expect(pinned).toContain("9090");
      expect(await key("\x1b")).not.toContain("┌");
      const spaced = await key(" ");
      expect(spaced).toContain("┌");
      expect(spaced).toContain("9090");

      // with the popup closed, arrows move the selection everywhere
      // j/k work. Terminals in application cursor mode send SS3 (\x1bOA..) —
      // both forms must work.
      await key("\x1b");
      const down = await key("\x1b[B"); // CSI down
      expect(down).toMatch(/▸ [0-9a-f]{8}.*8080/);
      await key("\x1bOB"); // SS3 down, clamped at the end
      const up = await key("\x1bOA"); // SS3 up
      expect(up).toMatch(/▸ [0-9a-f]{8}.*9090/);
      await key("\x1b[A"); // CSI up, clamped at the start
      // Re-pin the moved-to row with Space; while the popup is open, up/down
      // scroll it instead of moving the list.
      await key("\x1b[B");
      const repinned = await key(" ");
      expect(repinned).toContain("┌");
      expect(repinned).toContain("8080");
      expect(await key("\x1b[B")).toContain("DETAIL 2-");
      expect(await key("\x1b[A")).toContain("DETAIL 1-");

      // Left/right arrows switch panes like h/l, and up/down then move the left
      // pane's selection.
      await key("\x1b");
      await key("\x1b[D"); // focus: memories -> tiers
      expect(await key("\x1b[B")).toContain("│▸ tree");
      expect(await key("\x1bOB")).toContain("│▸ user");
      expect(await key("\x1bOA")).toContain("│▸ tree");
      expect(await key("\x1b[A")).toContain("│▸ repo");
      await key("\x1b[C"); // focus: tiers -> memories
      expect(await key("\x1b[B")).toMatch(/▸ [0-9a-f]{8}.*8080/); // mid pane moved
      await key("\x1b[D"); // focus: memories -> tiers

      // space toggles every left-row type Enter toggles.
      expect(await key(" ")).toContain("MEMORIES ─ repo"); // tier row
      expect(await key(" ")).toContain("MEMORIES ─ all");
      expect(await walkDown("│▸ decision")).toContain("│▸ decision");
      expect(await key(" ")).toContain("MEMORIES ─ decision"); // kind row
      expect(await key(" ")).toContain("MEMORIES ─ all");
      expect(await walkDown("│▸ alpha")).toContain("│▸ alpha"); // alpha repo row
      const spaced2 = await key(" ");
      expect(spaced2).toContain("MEMORIES ─ alpha"); // repo row
      expect(spaced2).toContain("1 of 2 memories");
      expect(spaced2).toContain("8080");
      expect(spaced2).not.toContain("9090");
      expect(await key(" ")).toContain("2 of 2 memories"); // toggles back off

      // tab on a repo row unpacks it (filters) and stays in the left
      // pane; on any other row it keeps cycling panes.
      expect(await key("\t")).toContain("MEMORIES ─ alpha"); // tab filters the repo row
      // Still in the left pane: the next down/up arrow moves the left selection.
      let frame = await key("j");
      if (!frame.includes("│▸ beta")) frame = await key("k"); // repos are the last rows
      expect(frame).toContain("│▸ beta");
      const tabbed = await key("\t"); // tab on beta filters to beta
      expect(tabbed).toContain("MEMORIES ─ beta");
      expect(tabbed).toContain("9090");
      expect(await key(" ")).toContain("2 of 2 memories"); // space clears the beta filter
      expect(await walkUp("│▸ repo")).toContain("│▸ repo"); // back to the tier row
      await key("\t"); // non-repo row: tab cycles panes, applies no filter
      const cycled = await key("j"); // focus is the memories pane: j moves the selection
      expect(cycled).toContain("MEMORIES ─ all"); // filter unchanged by tab
      expect(cycled).toMatch(/▸ [0-9a-f]{8}.*(8080|9090)/);

      terminal.write("q");
      expect(await waitForExit()).toBe(0);
    } finally {
      if (child.exitCode === null) child.kill("SIGKILL");
      terminal.close();
      await waitForExit();
      rmSync(tmp, { recursive: true, force: true });
    }
  },
  30_000,
);

testPty(
  "interactive list defaults to the cascade plus all repos; --cascade is the plain walk",
  async () => {
    const tmp = mkdtempSync(path.join(tmpdir(), "tierkeep-tui-default-"));
    const home = path.join(tmp, "home");
    const alpha = path.join(tmp, "alpha");
    const beta = path.join(tmp, "beta");
    mkdirSync(home);
    mkdirSync(alpha);
    mkdirSync(beta);
    const env = { ...process.env, TIERKEEP_HOME: home, NO_COLOR: "1" };
    const run = (cwd: string, args: string[]) => {
      const result = spawnSync(process.execPath, [CLI, ...args], {
        cwd,
        env,
        encoding: "utf8",
        timeout: 5_000,
      });
      expect(result.status).toBe(0);
    };
    run(alpha, ["init"]);
    run(beta, ["init"]);
    run(alpha, ["remember", "decision", "port is 8080", "--scope", "repo"]);
    run(beta, ["remember", "decision", "port is 9090", "--scope", "repo"]);
    run(alpha, ["remember", "fact", "cedar likes bun", "--scope", "user"]);

    // One pty session per invocation, sharing the frame-parsing machinery.
    const startTui = (args: string[], cwd: string) => {
      const frames: string[] = [];
      let waiting: ((frame: string) => void) | undefined;
      const decoder = new TextDecoder();
      let buffer = "";
      const terminal = new Bun.Terminal({
        cols: 80,
        rows: 24,
        data(_terminal, data) {
          buffer += decoder.decode(data, { stream: true });
          for (;;) {
            let end = 0;
            for (let i = 0; i < 24; i++) {
              const marker = buffer.indexOf("\x1b[K", end);
              if (marker === -1) return;
              end = marker + 3;
            }
            const frame = stripAnsi(buffer.slice(0, end));
            buffer = buffer.slice(end);
            if (waiting) {
              const resolve = waiting;
              waiting = undefined;
              resolve(frame);
            } else {
              frames.push(frame);
            }
          }
        },
      });
      const child = Bun.spawn([process.execPath, CLI, ...args], {
        cwd,
        env,
        terminal,
      });
      const nextFrame = () => {
        const frame = frames.shift();
        if (frame !== undefined) return Promise.resolve(frame);
        return new Promise<string>((resolve, reject) => {
          const timeout = setTimeout(() => {
            waiting = undefined;
            reject(new Error("timed out waiting for the list TUI"));
          }, 5_000);
          waiting = (result) => {
            clearTimeout(timeout);
            resolve(result);
          };
        });
      };
      const stop = async () => {
        terminal.write("q");
        const timeout = setTimeout(() => {
          if (child.exitCode === null) child.kill("SIGKILL");
        }, 5_000);
        const code = await child.exited;
        clearTimeout(timeout);
        terminal.close();
        return code;
      };
      return { nextFrame, stop };
    };

    try {
      // No flags on a TTY: the classic cascade plus every registered repo —
      // REPOS group present, and the user-tier count is real, not 0.
      const allView = startTui(["list"], tmp);
      const first = await allView.nextFrame();
      expect(first).toContain("REPOS");
      expect(first).toContain("alpha");
      expect(first).toContain("beta");
      expect(first).toContain("3 of 3 memories");
      expect(first).toContain("8080");
      expect(first).toContain("9090");
      expect(first).toContain("cedar likes bun");
      expect(first).toMatch(/user\s+1/);
      expect(await allView.stop()).toBe(0);

      // --cascade: the plain cwd walk is still reachable, no REPOS group —
      // from alpha that is alpha's store plus the home store, not beta.
      const cascadeView = startTui(["list", "--cascade"], alpha);
      const second = await cascadeView.nextFrame();
      expect(second).not.toContain("REPOS");
      expect(second).toContain("2 of 2 memories");
      expect(second).toContain("8080");
      expect(second).toContain("cedar likes bun");
      expect(second).not.toContain("9090");
      expect(await cascadeView.stop()).toBe(0);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  },
  30_000,
);

testPty(
  "held keys repeat: one coalesced chunk of j/k or arrows moves once per key",
  async () => {
    const tmp = mkdtempSync(path.join(tmpdir(), "tierkeep-tui-held-"));
    const repo = path.join(tmp, "repo");
    const home = path.join(tmp, "home");
    mkdirSync(repo);
    mkdirSync(home);
    const env = { ...process.env, TIERKEEP_HOME: home, NO_COLOR: "1" };
    const run = (args: string[]) => {
      const result = spawnSync(process.execPath, [CLI, ...args], {
        cwd: repo,
        env,
        encoding: "utf8",
        timeout: 5_000,
      });
      expect(result.status).toBe(0);
    };

    try {
      run(["init"]);
      // m3 is newest, m0 oldest — the list sorts newest first: m3 m2 m1 m0.
      for (let i = 0; i < 4; i++) {
        run(["remember", "decision", `marker m${i}`, "--scope", "repo"]);
        const db = openStore(repo);
        try {
          db.query("UPDATE memories SET created_at = ? WHERE body = ?").run(
            `2026-01-0${i + 1}T00:00:00Z`,
            `marker m${i}`,
          );
        } finally {
          db.close();
        }
      }

      const frames: string[] = [];
      let buffer = "";
      let waiting: ((frame: string) => void) | undefined;
      const decoder = new TextDecoder();
      const terminal = new Bun.Terminal({
        cols: 80,
        rows: 24,
        data(_terminal, data) {
          buffer += decoder.decode(data, { stream: true });
          while (true) {
            let end = 0;
            for (let i = 0; i < 24; i++) {
              const marker = buffer.indexOf("\x1b[K", end);
              if (marker === -1) return;
              end = marker + 3;
            }
            const frame = stripAnsi(buffer.slice(0, end));
            buffer = buffer.slice(end);
            if (waiting) {
              const resolve = waiting;
              waiting = undefined;
              resolve(frame);
            } else {
              frames.push(frame);
            }
          }
        },
      });
      const child = (() => {
        try {
          return Bun.spawn([process.execPath, CLI, "list"], {
            cwd: repo,
            env,
            terminal,
          });
        } catch (error) {
          terminal.close();
          throw error;
        }
      })();
      const nextFrame = () => {
        const frame = frames.shift();
        if (frame !== undefined) return Promise.resolve(frame);
        return new Promise<string>((resolve, reject) => {
          const timeout = setTimeout(() => {
            waiting = undefined;
            reject(new Error("timed out waiting for the list TUI"));
          }, 5_000);
          waiting = (result) => {
            clearTimeout(timeout);
            resolve(result);
          };
        });
      };
      // Write a whole chunk at once (what a held key produces when its repeats
      // coalesce into one read), then drain one frame per handled key.
      const chunk = async (input: string, count: number) => {
        terminal.write(input);
        let frame = "";
        for (let i = 0; i < count; i++) frame = await nextFrame();
        return frame;
      };
      const waitForExit = () =>
        new Promise<number>((resolve, reject) => {
          const timeout = setTimeout(
            () => reject(new Error("timed out waiting for the TUI to exit")),
            5_000,
          );
          child.exited.then(
            (code) => {
              clearTimeout(timeout);
              resolve(code);
            },
            (error) => {
              clearTimeout(timeout);
              reject(error);
            },
          );
        });

      try {
        const first = await nextFrame();
        expect(first).toContain("4 of 4 memories");
        expect(first).toMatch(/▸ [0-9a-f]{8}.*m3/); // newest first, index 0

        // one chunk of two j's moves down twice, like held arrows.
        const jj = await chunk("jj", 2);
        expect(jj).toMatch(/▸ [0-9a-f]{8}.*m1/); // index 2
        // A coalesced CSI pair moves twice more, clamped at the last row.
        const arrows = await chunk("\x1b[B\x1b[B", 2);
        expect(arrows).toMatch(/▸ [0-9a-f]{8}.*m0/); // index 3
        // One chunk of two k's moves back up twice.
        const kk = await chunk("kk", 2);
        expect(kk).toMatch(/▸ [0-9a-f]{8}.*m2/); // index 1

        terminal.write("q");
        expect(await waitForExit()).toBe(0);
      } finally {
        if (child.exitCode === null) child.kill("SIGKILL");
        terminal.close();
        await waitForExit();
      }
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  },
  30_000,
);
