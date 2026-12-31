import { TIERS_RGB } from "../../src/ui/brand";
import type { Tier } from "./api";

export type Theme = "dark" | "light";

function hex(rgb: readonly number[]) {
  return `#${rgb.map((channel) => channel.toString(16).padStart(2, "0")).join("")}`;
}

export const TIER_COLORS: Record<Tier, string> = {
  repo: hex(TIERS_RGB.repo),
  tree: hex(TIERS_RGB.tree),
  user: hex(TIERS_RGB.user),
};

export const TIER_COLORS_LIGHT: Record<Tier, string> = {
  repo: "#225ab0",
  tree: "#087368",
  user: "#7042a2",
};

export const TIER_ORDER: readonly Tier[] = ["repo", "tree", "user"];

export const LINK_COLORS: Record<string, string> = {
  "near-dup": "#fb7185",
  related: "#5c6f8f",
  session: TIER_COLORS.user,
  answer: TIER_COLORS.tree,
  link: "#a3e635",
};

export const LINK_COLORS_LIGHT: Record<string, string> = {
  "near-dup": "#e11d48",
  related: "#94a3b8",
  session: "#6366f1",
  answer: "#0d9488",
  link: "#65a30d",
};

export const tierColors = (theme: Theme): Record<Tier, string> =>
  theme === "light" ? TIER_COLORS_LIGHT : TIER_COLORS;

export const linkColors = (theme: Theme): Record<string, string> =>
  theme === "light" ? LINK_COLORS_LIGHT : LINK_COLORS;

export const LINK_TYPES: readonly string[] = [
  "near-dup",
  "related",
  "session",
  "answer",
  "link",
];

export function linkColor(type: string, theme: Theme = "dark"): string {
  return linkColors(theme)[type] ?? "#64748b";
}

export const shortId = (id: string): string => id.slice(0, 8);

export function formatTs(iso: string | null): string {
  if (iso === null) return "never";
  if (!iso) return "—";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  return d.toLocaleString(undefined, {
    year: "numeric",
    month: "short",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
  });
}

export function pct(rate: number | null): string {
  return rate === null ? "n/a" : `${(rate * 100).toFixed(1)}%`;
}
