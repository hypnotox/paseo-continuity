import type { PluginHooks } from "@getpaseo/plugin/server";
import type {
  AgentSessionConfig,
  JsonValue,
  McpServerConfig,
  ToolPolicy,
} from "@getpaseo/protocol/agent-types";

/** The metadata key under which the plugin keeps an agent's creation settings. */
const CREATION_KEY = "paseo-continuity.creation";

/**
 * Creation settings a successor should inherit that the agent snapshot does
 * not expose; only `agent.create.before` sees them.
 */
export type CreationSettings = Pick<
  AgentSessionConfig,
  "systemPrompt" | "mcpServers" | "toolPolicy"
>;

type CreateRequest = PluginHooks["agent.create.before"]["request"];
type CreateResult = PluginHooks["agent.create.before"]["result"];

/** Stores the settings on the agent being created, so a later handoff can pass them on. */
export function recordCreation(request: CreateRequest): CreateResult {
  const { systemPrompt, mcpServers, toolPolicy } = request.config;
  const settings: Record<string, JsonValue> = {};
  if (systemPrompt !== undefined) settings.systemPrompt = systemPrompt;
  if (mcpServers !== undefined) settings.mcpServers = mcpServers as unknown as JsonValue;
  if (toolPolicy !== undefined) settings.toolPolicy = toolPolicy as unknown as JsonValue;
  if (Object.keys(settings).length === 0) return request;
  return { ...request, metadata: { ...request.metadata, [CREATION_KEY]: settings } };
}

function isRecord(value: JsonValue | undefined): value is Record<string, JsonValue> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Reads what `recordCreation` stored. The values passed Paseo's validation
 * when the agent was created and only this plugin writes the key, so they
 * are trusted after a shape check.
 */
export function readCreation(
  metadata: Readonly<Record<string, JsonValue>> | null | undefined,
): CreationSettings {
  const value = metadata?.[CREATION_KEY];
  if (!isRecord(value)) return {};
  const settings: CreationSettings = {};
  const { systemPrompt, mcpServers, toolPolicy } = value;
  if (typeof systemPrompt === "string") settings.systemPrompt = systemPrompt;
  if (isRecord(mcpServers)) {
    settings.mcpServers = mcpServers as unknown as Record<string, McpServerConfig>;
  }
  if (isRecord(toolPolicy) && Array.isArray(toolPolicy.preapproved)) {
    settings.toolPolicy = toolPolicy as unknown as ToolPolicy;
  }
  return settings;
}
