import {
  type PluginComposerPillItemProps,
  type PluginComposerPillPopoverProps,
  useSubscription,
} from "@getpaseo/plugin/client";
import { ComposerPill, Markdown } from "@getpaseo/plugin/client/ui";
import { useState } from "react";
import {
  compactNotation,
  type StatsView,
  spelledOut,
  statsTable,
  worthShowing,
} from "../shared/session-stats.ts";
import { sessionStatsSubscription } from "../shared/stats-contract.ts";

/** The agent's turn counter, live from the plugin, or undefined until the first view arrives. */
function useStats(agentId: string): StatsView | undefined {
  const [view, setView] = useState<StatsView | undefined>(undefined);
  useSubscription(sessionStatsSubscription, { agentId }, setView);
  return view;
}

const EXPLANATION =
  "A turn is one model step with the actions it requests. The last input is your latest message, or the parent agent's latest prompt, that started a turn. A session continues across handoffs.";

function StatsPopover({ agentId }: PluginComposerPillPopoverProps) {
  const view = useStats(agentId);
  if (view === undefined) return null;
  return <Markdown>{`${statsTable(view)}\n\n${EXPLANATION}`}</Markdown>;
}

/**
 * Turns, compactions, and handoffs since the last input, shown once the
 * agent has worked on its own for more than one turn.
 */
export function SessionStatsPill({ agentId, openPopover }: PluginComposerPillItemProps) {
  const view = useStats(agentId);
  if (view === undefined || !worthShowing(view.sinceInput)) return null;
  return (
    <ComposerPill
      icon="Repeat"
      label={compactNotation(view.sinceInput)}
      title={spelledOut(view.sinceInput)}
      onPress={() => openPopover(StatsPopover)}
    />
  );
}
