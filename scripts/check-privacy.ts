import { spawnSync } from "node:child_process";
import path from "node:path";

// A forced add can bypass .gitignore. Check the index against the repository's
// rules in CI and locally without echoing private file names to public logs.
const git = spawnSync(
  "git",
  [
    "--git-dir=.git",
    "ls-files",
    "--cached",
    "--ignored",
    "--exclude-from=.gitignore",
    "-z",
  ],
  {
    cwd: path.resolve(import.meta.dir, ".."),
    encoding: "utf8",
  },
);
if (git.error || git.status !== 0) {
  console.error(
    "Could not check the Git index. Run this from a Tierkeep clone with Git installed.",
  );
  process.exit(1);
}
const count = git.stdout.split("\0").filter(Boolean).length;
if (count > 0) {
  console.error(
    count +
      " ignored file(s) in the index. Inspect locally with git ls-files -ci --exclude-from=.gitignore.",
  );
  process.exit(1);
}
console.log("No ignored files are tracked.");
