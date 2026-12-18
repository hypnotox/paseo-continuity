import type { PaseoAgentHandle } from "./paseo-types.ts";

type Timeline = Pick<PaseoAgentHandle["timeline"], "refetch">;
type Page = Awaited<ReturnType<Timeline["refetch"]>>;
type Entry = Page["entries"][number];
type Range = { since: number; wholeTurns?: boolean } | { recentTurns: number };

/** Read back to an action's start or look through a bounded number of recent turns. */
export async function findTimelineRows(
  timeline: Timeline,
  range: Range,
  matches: (entry: Entry) => boolean,
): Promise<Entry[]> {
  // limit counts rows. wholeTurns fills out the oldest turn touched by those rows.
  const options =
    "recentTurns" in range
      ? { limit: 1, wholeTurns: true }
      : { limit: 64, wholeTurns: range.wholeTurns ?? false };
  let page: Page = await timeline.refetch({ direction: "tail", ...options });
  for (let pages = 1; ; pages++) {
    if (page.error) throw new Error(page.error);
    const rows = page.entries.filter(matches);
    if (rows.length) return rows;
    const cursor = page.startCursor;
    if (!page.hasOlder || !cursor || page.reset || page.staleCursor) return [];
    if ("recentTurns" in range) {
      if (pages >= range.recentTurns) return [];
    } else {
      const first = page.entries[0];
      if (first && Date.parse(first.timestamp) < range.since - 5000) return [];
    }
    page = await timeline.refetch({ direction: "before", cursor, ...options });
    if (
      page.startCursor &&
      (page.startCursor.epoch !== cursor.epoch || page.startCursor.seq >= cursor.seq)
    )
      return [];
  }
}
