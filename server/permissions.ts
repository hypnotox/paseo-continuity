import type { AgentPermissionRequest } from "@getpaseo/protocol/agent-types";

/**
 * Whether a permission request is for one of this plugin's tools. Claude Code
 * names the MCP tool; Codex names the server in metadata and the tool only in
 * the description.
 */
export function isOwnToolRequest(
  request: AgentPermissionRequest,
  toolNames: readonly string[],
): boolean {
  if (toolNames.some((tool) => request.name === `mcp__paseo__${tool}`)) return true;
  if (request.metadata?.serverName !== "paseo") return false;
  const description = request.description ?? "";
  return toolNames.some((tool) => description.includes(`"${tool}"`));
}
