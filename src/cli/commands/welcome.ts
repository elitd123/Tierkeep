import { parseArgs } from "node:util";
import { cachedUpdateNotice } from "../../core/selfupdate";
import { ACCENT, paint, wantsColor } from "../../ui/color";
import { greetingFits, renderGreeting } from "../../ui/greeting";

/**
 * `tierkeep welcome` — the greeting, printed by `scripts/install.sh` after a
 * successful install and by bare `tierkeep`. It lives in TypeScript rather than a
 * shell heredoc so the box cannot drift out of alignment.
 */
export async function welcomeCommand(args: string[]): Promise<number> {
  const { values } = parseArgs({
    args,
    options: {
      installed: { type: "string" },
      next: { type: "string" },
    },
  });
  // `|| 80`: a pty can report 0 columns before answering its size query.
  const columns = process.stdout.columns || 80;
  if (!greetingFits(columns)) {
    // Too narrow: a wrapped box looks broken, so degrade to one line.
    console.log("tierkeep — portfolio memory for coding agents");
    if (values.installed) console.log(`installed  ${values.installed}`);
    console.log(`next       ${values.next ?? "tierkeep init"}`);
    const note = await cachedUpdateNotice();
    if (note) console.log(paint(ACCENT, note, wantsColor(process.stdout)));
    return 0;
  }
  console.log(
    renderGreeting({
      installed: values.installed,
      next: values.next ?? "tierkeep init",
      color: wantsColor(process.stdout),
    }),
  );
  const notice = await cachedUpdateNotice();
  if (notice) console.log(paint(ACCENT, notice, wantsColor(process.stdout)));
  return 0;
}
