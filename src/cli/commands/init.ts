import { parseArgs } from "node:util";
import { TierkeepError } from "../../core/errors";
import { resolveHome } from "../../core/home";
import { initRoot } from "../../core/root";
import { openStore, schemaVersion } from "../../db/store";
import { wantsColor } from "../../ui/color";
import { initPanelFits, renderInitPanel } from "../../ui/initPanel";

export async function initCommand(args: string[]): Promise<number> {
  const { positionals } = parseArgs({
    args,
    allowPositionals: true,
    options: {},
  });
  if (positionals.length > 1) {
    throw new TierkeepError("usage: tierkeep init [dir]", 2);
  }
  const res = initRoot(positionals[0] ?? ".");
  // Open once so migrations apply and the store is usable immediately —
  // init is the one command allowed to create a store.
  const db = openStore(res.rootDir);
  db.query(
    "INSERT OR REPLACE INTO meta (key, value) VALUES ('root_id', ?)",
  ).run(res.rootId);
  const v = schemaVersion(db);
  db.close();
  // `|| 80`, not `?? 80`: a pty can report 0 columns before the terminal
  // answers its size query, and a 0 would silently suppress the panel.
  if (process.stdout.isTTY && initPanelFits(process.stdout.columns || 80)) {
    console.log(
      renderInitPanel({
        rootDir: res.rootDir,
        rootId: res.rootId,
        schemaVersion: v,
        created: res.created,
        gitignore:
          res.gitignore === "already-present" ? "present" : res.gitignore,
        home: res.homeBootstrap,
        homeDir:
          res.homeBootstrap === "skipped-unwritable"
            ? (resolveHome() ?? "unresolved home dir")
            : undefined,
        columns: process.stdout.columns || 80,
        color: wantsColor(process.stdout),
      }),
    );
    return 0;
  }
  if (res.created) {
    console.log(`initialized tierkeep root: ${res.rootDir}`);
    console.log(`root id: ${res.rootId}`);
    console.log(`schema version: ${v}`);
  } else {
    console.log(`already a tierkeep root: ${res.rootDir} (id ${res.rootId})`);
  }
  if (res.gitignore === "created") {
    console.log("created .gitignore with .tierkeep/");
  } else if (res.gitignore === "not-a-git-repo") {
    console.log(
      "note: not a git repo; add '.tierkeep/' to .gitignore before this dir becomes one",
    );
  } else if (res.gitignore === "appended") {
    console.log("appended .tierkeep/ to .gitignore");
  }
  switch (res.homeBootstrap) {
    case "created":
      console.log("home store: created");
      break;
    case "existing":
      console.log("home store: existing");
      break;
    case "skipped-no-home":
      console.log("home bootstrap skipped: dev runtime without TIERKEEP_HOME");
      break;
    case "skipped-unwritable":
      console.log(
        `home bootstrap skipped: unwritable: ${resolveHome() ?? "unresolved home dir"}`,
      );
      break;
  }
  return 0;
}
