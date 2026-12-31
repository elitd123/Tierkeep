import { describe, expect, test } from "bun:test";
import { wantsColor } from "../src/ui/color";
import {
  GREETING_WIDTH,
  greetingFits,
  renderGreeting,
} from "../src/ui/greeting";
import { displayWidth } from "../src/ui/text";

describe("renderGreeting", () => {
  const lines = renderGreeting({
    installed: "/x/tierkeep",
    next: "tierkeep init",
  }).split("\n");

  test("every line is exactly the box width", () => {
    for (const line of lines) {
      expect(displayWidth(line)).toBe(GREETING_WIDTH);
    }
  });

  test("renders the six-row block wordmark", () => {
    expect(lines.some((l) => l.includes("████████╗"))).toBe(true);
    expect(lines.some((l) => l.includes("╚══════╝"))).toBe(true);
    // Six art rows, all the same width as the box interior.
    const artRows = lines.filter((l) => /[█╗╔╚╝═║]/.test(l) && l.includes("│"));
    expect(artRows.length).toBeGreaterThanOrEqual(6);
  });

  test("renders the tier arrow and the pitch", () => {
    const joined = lines.join("\n");
    expect(joined).toContain("repo ─▶ tree ─▶ user");
    expect(joined).toContain("portfolio memory for coding agents");
  });

  test("shows the install path and next command when given", () => {
    const joined = lines.join("\n");
    expect(joined).toContain("installed  /x/tierkeep");
    expect(joined).toContain("next       tierkeep init");
  });

  test("omits the installed line when there is no install to report", () => {
    const bare = renderGreeting({ next: "tierkeep init" }).split("\n");
    expect(bare.join("\n")).not.toContain("installed");
    for (const line of bare) expect(displayWidth(line)).toBe(GREETING_WIDTH);
  });

  test("colour codes do not change the rendered width", () => {
    const plain = renderGreeting({ installed: "/x", next: "tierkeep init" });
    const colored = renderGreeting({
      installed: "/x",
      next: "tierkeep init",
      color: true,
    });
    expect(displayWidth(colored.split("\n")[1])).toBe(
      displayWidth(plain.split("\n")[1]),
    );
    expect(colored).toContain("\x1b[");
  });

  test("a long install path is truncated, not wrapped", () => {
    const long = `/very/${"deep/".repeat(30)}tierkeep`;
    const out = renderGreeting({
      installed: long,
      next: "tierkeep init",
    }).split("\n");
    for (const line of out) expect(displayWidth(line)).toBe(GREETING_WIDTH);
  });
});

describe("greetingFits", () => {
  test("needs the full box width", () => {
    expect(greetingFits(GREETING_WIDTH - 1)).toBe(false);
    expect(greetingFits(GREETING_WIDTH)).toBe(true);
  });
});

describe("wantsColor", () => {
  // Hermetic: env passed explicitly. Mutating process.env here would make the
  // tests depend on the shell's TERM (a TERM=dumb shell fails "a TTY means
  // colour" even though the code is right); the full matrix with explicit env
  // lives in tests/color.test.ts.
  test("NO_COLOR wins over a TTY", () => {
    expect(wantsColor({ isTTY: true }, { NO_COLOR: "1" })).toBe(false);
  });

  test("a pipe means no colour", () => {
    expect(wantsColor({ isTTY: false }, {})).toBe(false);
  });

  test("a TTY means colour", () => {
    expect(wantsColor({ isTTY: true }, {})).toBe(true);
  });
});
