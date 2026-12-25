import { PARENT_LABEL } from "paseo-plugin-core/agents";
import type { PaseoAgent, PaseoApi } from "./paseo-types.ts";

/** Archiving a parent can archive or detach every child, including idle children. */
export function isLiveSubagent(child: Pick<PaseoAgent, "status" | "archivedAt">): boolean {
  return child.status !== "closed" && !child.archivedAt;
}

export async function countLiveSubagents(paseo: PaseoApi, parentId: string) {
  const options = {
    filter: { labels: { [PARENT_LABEL]: parentId }, includeBackground: true },
    includeBackground: true,
  };
  let page = await paseo.agents.list(options);
  let count = 0;
  for (;;) {
    count += page.entries.filter(({ agent }) => isLiveSubagent(agent)).length;
    if (!page.pageInfo.hasMore || page.pageInfo.nextCursor === null) return count;
    page = await paseo.agents.list({
      ...options,
      page: { limit: 200, cursor: page.pageInfo.nextCursor },
    });
  }
}
