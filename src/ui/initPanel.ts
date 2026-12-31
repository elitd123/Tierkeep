import { type PanelRow, panelFits, renderPanel } from "./panel";

export interface InitPanelOptions {
  rootDir: string;
  rootId: string;
  schemaVersion: number;
  created: boolean;
  gitignore: "created" | "appended" | "not-a-git-repo" | "present";
  home: "created" | "existing" | "skipped-no-home" | "skipped-unwritable";
  homeDir?: string;
  columns: number;
  color?: boolean;
}

export function initPanelFits(columns: number): boolean {
  return panelFits(columns);
}

export function renderInitPanel(opts: InitPanelOptions): string {
  const home = {
    created: "created",
    existing: "existing",
    "skipped-no-home": "skipped (dev runtime, set TIERKEEP_HOME)",
    "skipped-unwritable": `skipped (unwritable: ${opts.homeDir ?? "unresolved home dir"})`,
  }[opts.home];
  const rows: PanelRow[] = [
    { label: "root", value: opts.rootDir },
    { label: "id", value: opts.rootId },
    { label: "schema", value: String(opts.schemaVersion) },
    { label: "store", value: ".tierkeep/tierkeep.sqlite" },
    { label: "home", value: home },
  ];
  if (opts.gitignore !== "present") {
    const gitignore = {
      created: "created with .tierkeep/",
      appended: "appended .tierkeep/",
      "not-a-git-repo":
        "not a git repo; add .tierkeep/ before this dir becomes one",
    }[opts.gitignore];
    rows.push({ label: "gitignore", value: gitignore });
  }
  rows.push(
    { label: "", value: "" },
    { label: "next", value: 'tierkeep remember decision "..."', style: "bold" },
  );
  return renderPanel({
    title: opts.created ? "root initialized" : "already a root",
    rows,
    columns: opts.columns,
    color: opts.color,
  });
}
