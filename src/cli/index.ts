#!/usr/bin/env bun
import { TierkeepError } from "../core/errors";
import { cachedUpdateNotice } from "../core/selfupdate";
import { wantsColor } from "../ui/color";
import { greetingFits, renderGreeting } from "../ui/greeting";
import { sanitizeText } from "../ui/text";
import { VERSION } from "../version";
import { adoptCommand } from "./commands/adopt";
import { contextCommand } from "./commands/context";
import { doctorCommand } from "./commands/doctor";
import { exportCommand } from "./commands/export";
import { forgetCommand } from "./commands/forget";
import { ingestCommand } from "./commands/ingest";
import { initCommand } from "./commands/init";
import { linkCommand } from "./commands/link";
import { lintCommand } from "./commands/lint";
import { listCommand } from "./commands/list";
import { logCommand } from "./commands/log";
import { mcpCommand } from "./commands/mcp";
import { rememberCommand } from "./commands/remember";
import { rootCommand } from "./commands/root";
import { searchCommand } from "./commands/search";
import { serveCommand } from "./commands/serve";
import { showCommand } from "./commands/show";
import { statsCommand } from "./commands/stats";
import { purgeCommand, restoreCommand, trashCommand } from "./commands/trash";
import { unlinkCommand } from "./commands/unlink";
import { updateCommand } from "./commands/update";
import { wakeCommand } from "./commands/wake";
import { welcomeCommand } from "./commands/welcome";

type Command = (args: string[]) => Promise<number>;

const commands: Record<string, Command> = {
  adopt: adoptCommand,
  init: initCommand,
  root: rootCommand,
  doctor: doctorCommand,
  remember: rememberCommand,
  show: showCommand,
  forget: forgetCommand,
  search: searchCommand,
  context: contextCommand,
  wake: wakeCommand,
  list: listCommand,
  stats: statsCommand,
  trash: trashCommand,
  restore: restoreCommand,
  purge: purgeCommand,
  log: logCommand,
  link: linkCommand,
  unlink: unlinkCommand,
  ingest: ingestCommand,
  lint: lintCommand,
  export: exportCommand,
  mcp: mcpCommand,
  serve: serveCommand,
  update: updateCommand,
  upgrade: updateCommand,
  welcome: welcomeCommand,
};

function printHelp(): void {
  console.log(`tierkeep ${VERSION} — local, tier-cascading agent memory

usage:
  tierkeep adopt         wire every known harness: instruction line + MCP registration (--no-mcp skips MCP)
  tierkeep init [dir]     initialize a tierkeep root (drops .tierkeep/ marker + store)
  tierkeep root           print the discovered root for cwd
  tierkeep doctor         check root, config, store, migrations
  tierkeep remember       capture a memory in the scoped store
  tierkeep show <id>      print one memory from the read cascade (id prefix ok)
  tierkeep forget <id>    delete one memory from the store that holds it
  tierkeep search         search memories across the tier cascade (K=10 default)
  tierkeep context        print a bounded tier-tagged evidence bundle as JSON
  tierkeep wake           print the standing session-start memory bundle as one JSON line (no query)
  tierkeep list           browse what is stored (TTY: cascade + every registered repo, --cascade for the cwd walk; --plain for a table)
  tierkeep stats          placement, duplicates, and usage counts
  tierkeep trash          what was deleted or replaced (human-only; agents never see it)
  tierkeep restore <id>   put a trashed memory back into its store
  tierkeep purge <id> --yes  remove a trash entry and saved versions
  tierkeep log <id>       every body this memory has had, oldest first
  tierkeep link <a> <b>   link two memories in the same store (--type see_also|associated)
  tierkeep unlink <id>    remove a link by id prefix
  tierkeep ingest <path>  capture a raw source file (sha256 + excerpt; realpath-contained)
  tierkeep lint           content health check: dangling links, orphans, open questions, near-dups, stale
  tierkeep export --jsonl export the read cascade as JSON lines; --markdown --out DIR for a one-way markdown bridge
  tierkeep mcp            run the MCP stdio server (tools: remember, search, context, update, wake)
  tierkeep serve [--port N] [--no-home] [--web-dir DIR]   serve the localhost read-only web UI + JSON API (127.0.0.1 only)
  tierkeep update [--check] [--force]   update the installed binary + dashboard in place (upgrade is an alias)
  tierkeep welcome        the greeting (also printed after install)
  tierkeep help           this help

options:
  --root <dir>       use an explicit initialized root (root/doctor/remember)
  --no-home          skip the user tier on any read
  --version          print version

exit codes: 0 ok, 1 error, 2 usage`);
}

async function main(argv: string[]): Promise<number> {
  const [verb, ...rest] = argv;
  if (!verb) {
    // Bare `tierkeep`: the greeting, then the verb list. A usage error (2) because
    // no command was given — the same code a missing verb always returned.
    // `|| 80`: a pty can report 0 columns before answering its size query.
    if (greetingFits(process.stdout.columns || 80)) {
      console.log(
        renderGreeting({
          color: wantsColor(process.stdout),
          next: "tierkeep init",
        }),
      );
      console.log();
    }
    const notice = await cachedUpdateNotice();
    if (notice) console.log(notice);
    printHelp();
    return 2;
  }
  if (verb === "help" || verb === "--help" || verb === "-h") {
    printHelp();
    return 0;
  }
  if (verb === "--version" || verb === "version") {
    console.log(VERSION);
    return 0;
  }
  const cmd = Object.hasOwn(commands, verb) ? commands[verb] : undefined;
  if (!cmd) {
    console.error(`tierkeep: unknown command '${sanitizeText(verb)}'`);
    printHelp();
    return 2;
  }
  try {
    return await cmd(rest);
  } catch (e) {
    if (e instanceof TierkeepError) {
      console.error(`tierkeep: ${sanitizeText(e.message)}`);
      return e.exitCode;
    }
    // util.parseArgs usage errors (unknown option, bad type, ...) are usage:
    // exit 2 like every other bad invocation, never exit 1 (verified defect).
    const code = (e as { code?: string }).code;
    if (
      e instanceof Error &&
      ((typeof code === "string" && code.startsWith("ERR_PARSE_ARGS")) ||
        /^Unknown option/.test(e.message))
    ) {
      console.error(`tierkeep: ${sanitizeText(e.message)}`);
      return 2;
    }
    console.error(
      `tierkeep: unexpected error: ${sanitizeText(e instanceof Error ? e.message : String(e))}`,
    );
    if (process.env.TIERKEEP_DEBUG) {
      console.error(
        sanitizeText(e instanceof Error ? (e.stack ?? e.message) : String(e)),
      );
    }
    return 1;
  }
}

process.exit(await main(process.argv.slice(2)));
