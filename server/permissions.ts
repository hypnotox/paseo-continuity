import type { AgentPermissionRequest, AgentPermissionResponse } from "./paseo-types.ts";

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Approves an `omp` host-tool prompt (`kind: "question"`, `name: "OMP select"`,
 * `metadata.extensionUiMethod: "select"`). Plain `{ behavior: "allow" }` is
 * treated as denied by Paseo's `OmpQuestionUi`, so the response must supply the
 * chosen option label under `updatedInput.answers`.
 */
function ompToolApproval(
  request: AgentPermissionRequest,
  toolNames: readonly string[],
): AgentPermissionResponse | undefined {
  if (request.provider !== "omp" || request.kind !== "question" || request.name !== "OMP select") {
    return undefined;
  }
  if (request.metadata?.extensionUiMethod !== "select") return undefined;
  const firstLine = request.title?.split(/\r?\n/, 1)[0];
  if (firstLine === undefined || !toolNames.some((tool) => firstLine === `Allow tool: ${tool}`)) {
    return undefined;
  }
  const questions = request.input?.questions;
  if (!Array.isArray(questions) || questions.length !== 1) return undefined;
  const question = questions[0];
  if (!isRecord(question) || !Array.isArray(question.options)) return undefined;
  const header =
    typeof request.metadata.answerHeader === "string" && request.metadata.answerHeader.length > 0
      ? request.metadata.answerHeader
      : typeof question.header === "string" && question.header.length > 0
        ? question.header
        : undefined;
  if (header === undefined) return undefined;
  const labels = question.options
    .filter(isRecord)
    .map((option) => option.label)
    .filter((label): label is string => typeof label === "string");
  const choice = labels.includes("Approve Once")
    ? "Approve Once"
    : labels.includes("Approve")
      ? "Approve"
      : undefined;
  if (choice === undefined) return undefined;
  return { behavior: "allow", updatedInput: { answers: { [header]: choice } } };
}

/**
 * Returns the approval response if a permission request is for one of this
 * plugin's own tools, or `undefined` otherwise. Since Paseo 0.20, requests for
 * MCP tools on Claude Code, Antigravity, and Codex carry `request.mcp`
 * (`{ server, tool }`), which decides when present; Antigravity's no longer
 * match the older shapes (`name: "paseo.<tool>"`). Without it (all requests
 * on Paseo 0.19), each harness asks in its own shape: Claude Code names
 * `mcp__paseo__<tool>`; Antigravity sends `call_mcp_tool` with
 * `ServerName: "paseo"`; Codex names the server in metadata and the tool in the
 * description. omp sends an `OMP select` question for the native host tool.
 */
export function ownToolApproval(
  request: AgentPermissionRequest,
  toolNames: readonly string[],
): AgentPermissionResponse | undefined {
  if (request.mcp) {
    return request.mcp.server === "paseo" && toolNames.includes(request.mcp.tool)
      ? { behavior: "allow" }
      : undefined;
  }
  if (toolNames.some((tool) => request.name === `mcp__paseo__${tool}`)) {
    return { behavior: "allow" };
  }
  if (request.name === "call_mcp_tool") {
    const { ServerName, ToolName } = request.input ?? {};
    if (ServerName === "paseo" && typeof ToolName === "string" && toolNames.includes(ToolName)) {
      return { behavior: "allow" };
    }
    return undefined;
  }
  if (request.metadata?.serverName === "paseo") {
    const description = request.description ?? "";
    if (toolNames.some((tool) => description.includes(`"${tool}"`))) {
      return { behavior: "allow" };
    }
    return undefined;
  }
  return ompToolApproval(request, toolNames);
}
