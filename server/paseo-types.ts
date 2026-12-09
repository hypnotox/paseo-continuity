import type { PluginHookContext, PluginHooks } from "@getpaseo/plugin/server";

/**
 * Paseo's server plugin bundler resolves only `@getpaseo/plugin/*` and `zod`
 * when installing from a clean Git clone (no `node_modules`), rejecting even
 * `import type` from `@getpaseo/client` or `@getpaseo/protocol/*`. Derive the
 * needed types from `@getpaseo/plugin/server` in one place.
 */

export type PaseoApi = PluginHookContext["paseo"];
export type PaseoAgentHandle = ReturnType<PaseoApi["agents"]["ref"]>;
export type PaseoAgentUpdate = Parameters<Parameters<PaseoApi["agents"]["subscribe"]>[0]>[0];
export type PaseoAgent = Extract<PaseoAgentUpdate, { kind: "upsert" }>["agent"];
export type PaseoAgentQueueItem = Awaited<
  ReturnType<PaseoAgentHandle["queue"]["list"]>
>["items"][number];

export type JsonValue = PluginHooks["agent.turn.after"]["payload"]["agent"]["metadata"][string];
export type AgentPermissionRequest = PluginHooks["agent.permission.before"]["payload"]["request"];
export type AgentPermissionResponse =
  PluginHooks["agent.permission.after"]["payload"]["resolution"];
export type AgentSessionConfig = PluginHooks["agent.create.before"]["request"]["config"];
export type McpServerConfig = NonNullable<AgentSessionConfig["mcpServers"]>[string];
export type ToolPolicy = NonNullable<AgentSessionConfig["toolPolicy"]>;
