// Claude Code PostToolUse and Stop hook: counts model steps and compactions for the Paseo plugin,
// and after a tool call inserts a pressure line when the level changes.
import { homedir } from "node:os";
import path from "node:path";
import { readStdin } from "paseo-plugin-core/harness";
import { agentCountsKey, recordActivity } from "../activity.ts";
import { readJson, readJsonLinesTail } from "../files.ts";
import { isRecord } from "../json.ts";
import { runSensing } from "../run.ts";
import { type ClaudeSettings, claudeCompactionPoint } from "./compaction-point.ts";
import { readClaudeActivity, readClaudeTranscript } from "./transcript.ts";

const MANAGED_SETTINGS =
  process.platform === "darwin"
    ? "/Library/Application Support/ClaudeCode/managed-settings.json"
    : "/etc/claude-code/managed-settings.json";

/**
 * Settings files from highest to lowest precedence, then the global
 * configuration; files that are missing or invalid drop out.
 */
async function readSettings(projectDir: string | undefined): Promise<ClaudeSettings[]> {
  const configDir = process.env.CLAUDE_CONFIG_DIR;
  const files = [
    MANAGED_SETTINGS,
    ...(projectDir ? [path.join(projectDir, ".claude", "settings.local.json")] : []),
    ...(projectDir ? [path.join(projectDir, ".claude", "settings.json")] : []),
    path.join(configDir || path.join(homedir(), ".claude"), "settings.json"),
    configDir ? path.join(configDir, ".claude.json") : path.join(homedir(), ".claude.json"),
  ];
  const contents = await Promise.all(files.map(readJson));
  return contents.filter(isRecord);
}

const warn = (message: string) => process.stderr.write(`${message}\n`);

async function main(): Promise<void> {
  const input = await readStdin();
  if (!isRecord(input)) return;
  const event = input.hook_event_name;
  if (event !== "PostToolUse" && event !== "Stop") return;
  // A subagent's tool call: the pressure and the tools belong to the main conversation.
  if (typeof input.agent_id === "string") return;
  const { session_id: sessionId, transcript_path: transcriptPath, cwd } = input;
  if (typeof sessionId !== "string" || typeof transcriptPath !== "string") return;
  const countsKey = agentCountsKey(process.env);
  // Stop records the last step and pressure without inserting a notice.
  if (event === "Stop" && countsKey === undefined) return;
  const records = await readJsonLinesTail(transcriptPath, warn);
  if (countsKey !== undefined) await recordActivity(countsKey, readClaudeActivity(records), warn);
  // The hook's cwd follows the agent into subdirectories; project settings live at the root.
  const projectDir = process.env.CLAUDE_PROJECT_DIR || (typeof cwd === "string" ? cwd : undefined);
  const settings = await readSettings(projectDir);
  const transcript = readClaudeTranscript(records);
  const notice = await runSensing({
    env: process.env,
    endOfTurn: event === "Stop",
    harness: "claude",
    sessionId,
    transcript,
    limitFor: (windowTokens) =>
      claudeCompactionPoint({ env: process.env, settings, model: transcript.model, windowTokens }),
    warn,
  });
  if (notice === undefined) return;
  const output = {
    hookSpecificOutput: { hookEventName: "PostToolUse", additionalContext: notice },
  };
  process.stdout.write(JSON.stringify(output));
}

// A sensing failure must never disturb the session, so it is reported and the hook succeeds.
main().catch((error: unknown) => {
  warn(`paseo-continuity: ${String(error)}`);
});
