// Codex PostToolUse and Stop hook: counts model steps and compactions for the Paseo plugin,
// and after a tool call inserts a pressure line when the level changes.

import { readStdin } from "paseo-plugin-core/harness";
import { agentCountsKey, recordActivity } from "../activity.ts";
import { readJsonLinesTail } from "../files.ts";
import { isRecord } from "../json.ts";
import { runSensing } from "../run.ts";
import { codexCompactionPoint } from "./compaction-point.ts";
import { codexCompactionSettings, readCodexConfigs } from "./config.ts";
import { readCodexActivity, readCodexRollout } from "./transcript.ts";

const warn = (message: string) => process.stderr.write(`${message}\n`);

async function main(): Promise<void> {
  const input = await readStdin();
  if (!isRecord(input)) return;
  const event = input.hook_event_name;
  if (event !== "PostToolUse" && event !== "Stop") return;
  // A subagent's tool call: it reads the subagent's rollout, but the pressure belongs to the main thread.
  if (typeof input.agent_id === "string") return;
  const { session_id: sessionId, transcript_path: transcriptPath } = input;
  if (typeof sessionId !== "string" || typeof transcriptPath !== "string") return;
  const countsKey = agentCountsKey(process.env);
  // Stop records the last step and pressure without inserting a notice.
  if (event === "Stop" && countsKey === undefined) return;
  const records = await readJsonLinesTail(transcriptPath, warn);
  if (countsKey !== undefined) await recordActivity(countsKey, readCodexActivity(records), warn);
  const configs = await readCodexConfigs(process.env);
  const rollout = readCodexRollout(records);
  const settings = codexCompactionSettings(configs);
  const notice = await runSensing({
    env: process.env,
    endOfTurn: event === "Stop",
    harness: "codex",
    sessionId,
    transcript: rollout,
    limitFor: (windowTokens) =>
      codexCompactionPoint(settings, windowTokens ?? rollout.windowTokens),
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
