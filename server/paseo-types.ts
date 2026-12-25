import type { PluginHooks } from "@getpaseo/plugin/server";
import type { PaseoAgentHandle } from "paseo-plugin-core/sdk";

export type {
  PaseoAgent,
  PaseoAgentHandle,
  PaseoAgentUpdate,
  PaseoApi,
} from "paseo-plugin-core/sdk";

export type PaseoAgentQueueItem = Awaited<
  ReturnType<PaseoAgentHandle["queue"]["list"]>
>["items"][number];

export type JsonValue = PluginHooks["agent.turn.after"]["payload"]["agent"]["metadata"][string];
export type AgentSessionConfig = PluginHooks["agent.create.before"]["request"]["config"];
export type McpServerConfig = NonNullable<AgentSessionConfig["mcpServers"]>[string];
export type ToolPolicy = NonNullable<AgentSessionConfig["toolPolicy"]>;
