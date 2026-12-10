import type { PluginClientContext } from "@getpaseo/plugin/client";
import { SessionStatsPill } from "./client/session-stats-pill.tsx";

export default function contribute(client: PluginClientContext) {
  const cleanup = client.addComposerPillItem({
    id: "session-stats",
    title: "Turn counter",
    Component: SessionStatsPill,
  });
  return cleanup;
}
