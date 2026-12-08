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
