import type { Database } from "bun:sqlite";
import os from "node:os";
import { parseArgs } from "node:util";
import { type AdoptionCheck, collectAdoptionChecks } from "../../core/adoption";
import { configPath, loadConfig } from "../../core/config";
import { TierkeepError } from "../../core/errors";
import { globalConfigPath } from "../../core/globalConfig";
import { pmManagedHint, probeWritable, resolveHome } from "../../core/home";
import { dataModeWarning } from "../../core/privateFiles";
import {
  findGitRoot,
  gitTracks,
  ignoresStore,
  requireRoot,
} from "../../core/root";
import { trashPath } from "../../core/trash";
import {
  dbPath,
  homeDbPath,
  latestSchemaVersion,
  openStore,
  schemaVersion,
} from "../../db/store";
import { wantsColor } from "../../ui/color";
import { type PanelRow, panelFits, renderPanel } from "../../ui/panel";

interface DoctorCheck {
  label: string;
  ok: boolean;
  detail: string;
}

export function doctorPanelResults(checks: DoctorCheck[]): {
  rows: PanelRow[];
  footer: string;
} {
  const failed = checks.filter((check) => !check.ok).length;
  return {
    // No label column: a one-cell mark next to an eight-cell "home dir" label
    // pushed every check text nine cells right. The mark is part of the value
    // instead, so a checklist line starts with its own tick.
    rows: checks.map((check) => ({
      value: [
        { text: `${check.ok ? "✓" : "✗"} `, style: check.ok ? "ok" : "danger" },
        {
          text: `${check.label}${check.detail ? ` — ${check.detail}` : ""}`,
          style: check.ok ? "plain" : "danger",
        },
      ],
    })),
    footer: `${checks.length} checks · ${failed === 0 ? "all ok" : `${failed} failed`}`,
  };
}

export async function doctorCommand(args: string[]): Promise<number> {
  const { values } = parseArgs({
    args,
    options: { root: { type: "string" } },
  });
  const root = requireRoot(process.cwd(), values.root);
  const checks: DoctorCheck[] = [];
  const check = (label: string, ok: boolean, detail = ""): number => {
    checks.push({ label, ok, detail });
    return ok ? 0 : 1;
  };
  let fails = 0;
  fails += check("root discovered", true, root);

  const config = loadConfig(root);
  fails += check(
    "config readable",
    true,
    `version ${config.version}, id ${config.rootId}`,
  );

  // Readonly: doctor must report a deleted or stale store, never recreate or
  // silently migrate it — that is init's job, so its diagnosis stays honest.
  let db: Database | null = null;
  try {
    db = openStore(root, { readonly: true });
  } catch (e) {
    fails += check(
      "store exists",
      false,
      e instanceof TierkeepError ? e.message : String(e),
    );
  }
  if (db) {
    try {
      const v = schemaVersion(db);
      fails += check(
        "store opens + migrated",
        v === latestSchemaVersion(),
        `schema version ${v}/${latestSchemaVersion()}${v === latestSchemaVersion() ? "" : " — run: tierkeep init (applies migrations)"}`,
      );

      const metaRoot = db
        .query("SELECT value FROM meta WHERE key='root_id'")
        .get() as { value: string } | null;
      fails += check(
        "meta root_id matches config",
        metaRoot?.value === config.rootId,
        metaRoot?.value ?? "missing",
      );

      const counts = db
        .query("SELECT COUNT(*) AS memories FROM memories")
        .get() as { memories: number };
      fails += check("memories queryable", true, JSON.stringify(counts));
    } catch {
      fails += check(
        "store schema readable",
        false,
        "back up the store and run: tierkeep init",
      );
    } finally {
      db.close();
    }
  }

  // A repo adopted after `tierkeep init` (or commit before ignore) must surface here.
  const tracked = gitTracks(root, ".tierkeep");
  fails += check(
    ".tierkeep not tracked by git",
    !tracked,
    tracked ? "tracked; run: git rm -r --cached .tierkeep" : "",
  );

  if (!tracked && findGitRoot(root)) {
    const ignored = ignoresStore(root);
    fails += check(
      ".tierkeep ignored by git",
      ignored,
      ignored ? "" : "unprotected store, run: tierkeep init",
    );
  }

  // Home is advisory in doctor: under the dev guard report it as
  // unavailable instead of resolving into the runtime dir; writability matters
  // because home writes fail loud (missing home = skip with a warn on read).
  const home = resolveHome();
  let homeLine: string;
  let homeStyle: PanelRow["style"] = "dim";
  const warnings: string[] = [];
  const projectDb = dbPath(root);
  const projectWarning = dataModeWarning("project", configPath(root), [
    projectDb,
    trashPath(projectDb),
  ]);
  if (projectWarning) warnings.push(projectWarning);
  if (home === null) {
    homeLine = "unavailable (dev runtime; set TIERKEEP_HOME)";
  } else {
    const writable = probeWritable(home);
    homeLine = `${home}${writable ? " (writable)" : " — NOT writable: home writes will fail loud"}`;
    if (!writable) homeStyle = "danger";
    const pm = pmManagedHint(home);
    if (pm) {
      warnings.push(
        `home dir sits under a package-manager path (${pm}) — set TIERKEEP_HOME or move the binary into a folder you own; an upgrade would orphan home.sqlite`,
      );
    }
    const homeDb = homeDbPath(home);
    const homeWarning = dataModeWarning("home", globalConfigPath(home), [
      homeDb,
      trashPath(homeDb),
    ]);
    if (homeWarning) warnings.push(homeWarning);
  }
  // Harness adoption is advisory: each known harness's global
  // instruction file is probed against the real OS home, but these rows never
  // touch `fails` or the footer fail count — a missing instruction file must
  // not fail the command.
  const adoption = collectAdoptionChecks(os.homedir());
  const adoptionLine = (a: AdoptionCheck): string =>
    `harness instruction: ${a.harness} — ${a.path}${a.ok ? "" : ` — ${a.detail}`}`;
  if (process.stdout.isTTY && panelFits(process.stdout.columns || 80)) {
    const { rows, footer } = doctorPanelResults(checks);
    rows.push({
      value: [
        { text: "· ", style: "dim" },
        { text: `home dir: ${homeLine}`, style: homeStyle },
      ],
    });
    for (const warning of warnings) {
      rows.push({
        value: [
          { text: "! ", style: "danger" },
          { text: warning, style: "dim" },
        ],
      });
    }
    for (const a of adoption) {
      rows.push({
        value: [
          { text: "· ", style: "dim" },
          { text: adoptionLine(a), style: a.ok ? "dim" : "danger" },
        ],
      });
    }
    console.log(
      renderPanel({
        title: "doctor",
        rows,
        footer,
        columns: process.stdout.columns || 80,
        color: wantsColor(process.stdout),
      }),
    );
  } else {
    for (const { label, ok, detail } of checks) {
      console.log(
        `${ok ? "ok" : "FAIL"}  ${label}${detail ? ` — ${detail}` : ""}`,
      );
    }
    console.log(`home dir: ${homeLine}`);
    for (const warning of warnings) console.log(`warn: ${warning}`);
    for (const a of adoption) console.log(adoptionLine(a));
  }
  return fails === 0 ? 0 : 1;
}
