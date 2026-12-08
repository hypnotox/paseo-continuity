import type { AgentPermissionRequest } from "@getpaseo/protocol/agent-types";

/**
 * Whether a permission request is for one of this plugin's tools, which reach
 * agents through Paseo's MCP server named `paseo`. Each harness asks in its
 * own shape: Claude Code names the MCP tool; Antigravity sends `call_mcp_tool`
 * with the server and tool in its input; Codex names the server in metadata
 * and the tool only in the description.
 */
export function isOwnToolRequest(
  request: AgentPermissionRequest,
  toolNames: readonly string[],
): boolean {
  if (toolNames.some((tool) => request.name === `mcp__paseo__${tool}`)) return true;
  if (request.name === "call_mcp_tool") {
    const { ServerName, ToolName } = request.input ?? {};
    return ServerName === "paseo" && typeof ToolName === "string" && toolNames.includes(ToolName);
  }
  if (request.metadata?.serverName !== "paseo") return false;
  const description = request.description ?? "";
  return toolNames.some((tool) => description.includes(`"${tool}"`));
}
