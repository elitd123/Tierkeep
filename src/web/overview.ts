import { sanitizedExcerpt } from "../core/graph";
import { type MemoryRow, readCascade } from "../core/lookup";
import type { Tier } from "../core/remember";
import { summarizeCascade } from "../core/stats";

const DAY_MS = 86_400_000;
const DAYS = 30;
const RECENT = 5;

/** Use one snapshot for the counters, UTC timeline and five short previews.
 * Only the Memories page needs the complete list. */
export function overview(cwd: string, noHome = false, now = new Date()) {
  const cascade = readCascade(cwd, { noHome, readonly: true });
  const firstDay = Math.floor(now.getTime() / DAY_MS) - DAYS + 1;
  const daily = Array.from({ length: DAYS }, (_, i) => ({
    day: new Date((firstDay + i) * DAY_MS).toISOString().slice(5, 10),
    count: 0,
  }));
  const newest: { row: MemoryRow; tier: Tier; time: number }[] = [];
  for (const { ref, rows } of cascade) {
    for (const row of rows) {
      const time = Date.parse(row.created_at);
      if (!Number.isFinite(time)) continue;
      const bucket = daily[Math.floor(time / DAY_MS) - firstDay];
      if (bucket) bucket.count++;
      if (newest.length === RECENT && time <= newest[RECENT - 1].time) continue;
      newest.push({ row, tier: ref.tier, time });
      newest.sort((a, b) => b.time - a.time);
      if (newest.length > RECENT) newest.pop();
    }
  }
  return {
    updated: now.toISOString(),
    stats: summarizeCascade(cascade),
    daily,
    recent: newest.map(({ row, tier }) => ({
      id: row.id,
      tier,
      kind: row.kind,
      createdAt: row.created_at,
      excerpt: sanitizedExcerpt(row.body),
    })),
  };
}
