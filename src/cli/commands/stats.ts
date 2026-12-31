import { parseArgs } from "node:util";
import { TIERS } from "../../core/remember";
import { computeStats, type MemoryStats } from "../../core/stats";
import { NEAR_DUP_THRESHOLD } from "../../db/dedupe";
import { wantsColor } from "../../ui/color";
import { type PanelRow, panelFits, renderPanel } from "../../ui/panel";

function pct(n: number, d: number): string {
  if (d === 0) return "n/a (0 in denominator)";
  return `${((n / d) * 100).toFixed(1)}% (${n}/${d})`;
}

export function statsPanel(data: MemoryStats): {
  rows: PanelRow[];
  footer: string;
} {
  return {
    rows: [
      { label: "total", value: String(data.total) },
      {
        label: "by tier",
        value: TIERS.flatMap((tier, i) => [
          { text: `${i === 0 ? "" : " · "}`, style: "plain" as const },
          { text: tier, style: `tier-${tier}` as const },
          { text: ` ${data.byTier[tier]}` },
        ]),
      },
      {
        label: "by kind",
        value: Object.entries(data.byKind)
          .sort((a, b) => b[1] - a[1])
          .map(([kind, count]) => `${kind} ${count}`)
          .join(" · "),
      },
      // Labels stay short on purpose: a long label column squeezes the value
      // column and wraps "agreement" in half on an 80-column terminal.
      {
        label: "requested != landed",
        value: `${pct(data.mismatched, data.decided)}`,
      },
      {
        label: "fact/pref at user",
        value: `${pct(data.userKindLanded, data.userKindDecided)}`,
      },
      {
        label: `near-dupes (≥ ${NEAR_DUP_THRESHOLD})`,
        value: `${pct(data.crossDupes, data.crossPairs)} of cross-tier pairs`,
      },
      {
        label: "never retrieved",
        value: `${pct(data.neverUsed, data.total)} · open questions: ${data.questionsOpen}`,
      },
    ],
    footer: "placement counts explicit scopes only",
  };
}

export async function statsCommand(args: string[]): Promise<number> {
  const { values } = parseArgs({
    args,
    options: { json: { type: "boolean" }, "no-home": { type: "boolean" } },
  });
  const stats = computeStats(process.cwd(), { noHome: values["no-home"] });
  const {
    total,
    byTier,
    byKind,
    decided,
    mismatched,
    userKindDecided,
    userKindLanded,
    crossPairs,
    crossDupes,
    neverUsed,
    questionsOpen,
  } = stats;
  if (values.json) {
    console.log(
      JSON.stringify(
        {
          total,
          by_tier: byTier,
          by_kind: byKind,
          placement: {
            decided,
            mismatched,
            mismatch_rate: decided === 0 ? null : mismatched / decided,
            user_kind_decided: userKindDecided,
            user_kind_at_user: userKindLanded,
            user_kind_rate:
              userKindDecided === 0 ? null : userKindLanded / userKindDecided,
          },
          cross_tier_near_duplicates: {
            threshold: NEAR_DUP_THRESHOLD,
            pairs: crossPairs,
            duplicates: crossDupes,
            rate: crossPairs === 0 ? null : crossDupes / crossPairs,
          },
          never_used: neverUsed,
          questions_open: questionsOpen,
        },
        null,
        2,
      ),
    );
    return 0;
  }

  if (total === 0) {
    console.log("no memories in range");
    return 0;
  }
  const columns = process.stdout.columns || 80;
  if (process.stdout.isTTY && panelFits(columns)) {
    const panel = statsPanel(stats);
    console.log(
      renderPanel({
        title: "stats",
        ...panel,
        columns,
        color: wantsColor(process.stdout),
      }),
    );
    return 0;
  }
  console.log(`total: ${total}`);
  console.log(`by tier: ${TIERS.map((t) => `${t} ${byTier[t]}`).join(" · ")}`);
  console.log(
    `by kind: ${Object.entries(byKind)
      .sort((a, b) => b[1] - a[1])
      .map(([k, n]) => `${k} ${n}`)
      .join(" · ")}`,
  );
  console.log("");
  console.log("placement (explicit scopes only):");
  console.log(`  requested != landed: ${pct(mismatched, decided)}`);
  console.log(
    `  fact/preference at user: ${pct(userKindLanded, userKindDecided)}`,
  );
  console.log("");
  console.log(
    `cross-tier near-duplicates (jaccard ≥ ${NEAR_DUP_THRESHOLD}): ${pct(crossDupes, crossPairs)} of cross-tier pairs`,
  );
  console.log(
    `never retrieved: ${pct(neverUsed, total)} · open questions: ${questionsOpen}`,
  );
  return 0;
}
