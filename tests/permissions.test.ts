import type { AgentPermissionRequest } from "@getpaseo/protocol/agent-types";
import { describe, expect, it } from "vitest";
import { isOwnToolRequest } from "../server/permissions.ts";

const request = (fields: Partial<AgentPermissionRequest>): AgentPermissionRequest => ({
  id: "r1",
  provider: "claude",
  name: "Bash",
  kind: "tool",
  ...fields,
});

describe("isOwnToolRequest", () => {
  it("matches Claude Code's MCP tool name", () => {
    expect(
      isOwnToolRequest(request({ name: "mcp__paseo__compact_session" }), ["compact_session"]),
    ).toBe(true);
    expect(
      isOwnToolRequest(request({ name: "mcp__paseo__create_agent" }), ["compact_session"]),
    ).toBe(false);
  });

  it("matches Antigravity's call_mcp_tool for the paseo server", () => {
    const agy = request({
      provider: "antigravity",
      name: "call_mcp_tool",
      title: "MCP Tool compact_session",
      input: { ServerName: "paseo", ToolName: "compact_session", Arguments: {} },
    });
    expect(isOwnToolRequest(agy, ["compact_session"])).toBe(true);
    expect(
      isOwnToolRequest({ ...agy, input: { ServerName: "other", ToolName: "compact_session" } }, [
        "compact_session",
      ]),
    ).toBe(false);
  });

  it("matches Codex's elicitation for the paseo server", () => {
    const codex = request({
      provider: "codex",
      name: "CodexMcpElicitation",
      description: 'Allow the paseo MCP server to run tool "compact_session"?',
      metadata: { serverName: "paseo" },
    });
    expect(isOwnToolRequest(codex, ["compact_session"])).toBe(true);
    expect(
      isOwnToolRequest({ ...codex, metadata: { serverName: "other" } }, ["compact_session"]),
    ).toBe(false);
  });
});
