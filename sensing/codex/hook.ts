// Codex PostToolUse hook: inserts a pressure line when the level changes.
import { readJsonLinesTail } from "../files.ts";
import { isRecord } from "../json.ts";
import { runSensing } from "../run.ts";
import { readStdin } from "../stdin.ts";
import { codexCompactionPoint } from "./compaction-point.ts";
import { codexCompactionSettings, readCodexConfigs } from "./config.ts";
import { readCodexRollout } from "./transcript.ts";

const warn = (message: string) => process.stderr.write(`${message}\n`);

async function main(): Promise<void> {
  const input = await readStdin();
  if (!isRecord(input) || input.hook_event_name !== "PostToolUse") return;
  // A subagent's tool call: it reads the subagent's rollout, but the pressure belongs to the main thread.
  if (typeof input.agent_id === "string") return;
  const { session_id: sessionId, transcript_path: transcriptPath } = input;
  if (typeof sessionId !== "string" || typeof transcriptPath !== "string") return;
  const [configs, records] = await Promise.all([
    readCodexConfigs(process.env),
    readJsonLinesTail(transcriptPath, warn),
  ]);
  const rollout = readCodexRollout(records);
  const settings = codexCompactionSettings(configs);
  const notice = await runSensing({
    env: process.env,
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
