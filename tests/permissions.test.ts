import type { AgentPermissionRequest } from "@getpaseo/protocol/agent-types";
import { describe, expect, it } from "vitest";
import { ownToolApproval } from "../server/permissions.ts";

const request = (fields: Partial<AgentPermissionRequest>): AgentPermissionRequest => ({
  id: "r1",
  provider: "claude",
  name: "Bash",
  kind: "tool",
  ...fields,
});

const ompSelect = (
  toolLine: string,
  options: Array<{ label: string }> = [
    { label: "Approve" },
    { label: "Approve compact_session for this session" },
    { label: "Deny" },
  ],
) =>
  request({
    provider: "omp",
    name: "OMP select",
    kind: "question",
    title: `${toolLine}\nArguments:\n{"instructions":"keep plan"}`,
    input: {
      questions: [
        {
          question: `${toolLine}\nArguments:\n{"instructions":"keep plan"}`,
          header: "Response",
          options,
          multiSelect: false,
        },
      ],
    },
    metadata: { extensionUiMethod: "select", answerHeader: "Response" },
  });

describe("ownToolApproval", () => {
  it("approves Claude Code's MCP tool name", () => {
    expect(
      ownToolApproval(request({ name: "mcp__paseo__compact_session" }), ["compact_session"]),
    ).toEqual({ behavior: "allow" });
    expect(
      ownToolApproval(request({ name: "mcp__paseo__create_agent" }), ["compact_session"]),
    ).toBeUndefined();
  });

  it("decides by the MCP identity when Paseo provides one", () => {
    const agy = request({
      provider: "antigravity",
      name: "paseo.compact_session",
      mcp: { server: "paseo", tool: "compact_session" },
      title: "MCP Tool compact_session",
      input: { ServerName: "paseo", ToolName: "compact_session", Arguments: {} },
    });
    expect(ownToolApproval(agy, ["compact_session"])).toEqual({ behavior: "allow" });
    expect(
      ownToolApproval({ ...agy, mcp: { server: "paseo", tool: "create_agent" } }, [
        "compact_session",
      ]),
    ).toBeUndefined();
    // The identity overrides a name that would match an older shape.
    expect(
      ownToolApproval(
        request({
          name: "mcp__paseo__compact_session",
          mcp: { server: "other", tool: "compact_session" },
        }),
        ["compact_session"],
      ),
    ).toBeUndefined();
  });

  it("approves Antigravity's call_mcp_tool for the paseo server", () => {
    const agy = request({
      provider: "antigravity",
      name: "call_mcp_tool",
      title: "MCP Tool compact_session",
      input: { ServerName: "paseo", ToolName: "compact_session", Arguments: {} },
    });
    expect(ownToolApproval(agy, ["compact_session"])).toEqual({ behavior: "allow" });
    expect(
      ownToolApproval({ ...agy, input: { ServerName: "other", ToolName: "compact_session" } }, [
        "compact_session",
      ]),
    ).toBeUndefined();
  });

  it("approves Codex's elicitation for the paseo server", () => {
    const codex = request({
      provider: "codex",
      name: "CodexMcpElicitation",
      description: 'Allow the paseo MCP server to run tool "compact_session"?',
      metadata: { serverName: "paseo" },
    });
    expect(ownToolApproval(codex, ["compact_session"])).toEqual({ behavior: "allow" });
    expect(
      ownToolApproval({ ...codex, metadata: { serverName: "other" } }, ["compact_session"]),
    ).toBeUndefined();
  });

  it("approves omp's OMP select prompt with the chosen answer label", () => {
    expect(ownToolApproval(ompSelect("Allow tool: compact_session"), ["compact_session"])).toEqual({
      behavior: "allow",
      updatedInput: { answers: { Response: "Approve" } },
    });

    // Prefers "Approve Once" when omp also lists remembered grants labeled "Approve".
    const withOnce = ompSelect("Allow tool: compact_session", [
      { label: "Approve Once" },
      { label: "Approve" },
      { label: "Deny" },
    ]);
    expect(ownToolApproval(withOnce, ["compact_session"])).toEqual({
      behavior: "allow",
      updatedInput: { answers: { Response: "Approve Once" } },
    });
  });

  it("ignores non-matching or malformed omp select prompts", () => {
    expect(
      ownToolApproval(ompSelect("Allow tool: create_agent"), ["compact_session"]),
    ).toBeUndefined();
    expect(
      ownToolApproval(ompSelect("Allow tool: compact_session", [{ label: "Deny" }]), [
        "compact_session",
      ]),
    ).toBeUndefined();
    expect(
      ownToolApproval(
        {
          ...ompSelect("Allow tool: compact_session"),
          name: "OMP ask",
        },
        ["compact_session"],
      ),
    ).toBeUndefined();
    expect(
      ownToolApproval(
        {
          ...ompSelect("Allow tool: compact_session"),
          metadata: { extensionUiMethod: "confirm", answerHeader: "Response" },
        },
        ["compact_session"],
      ),
    ).toBeUndefined();
  });
});
