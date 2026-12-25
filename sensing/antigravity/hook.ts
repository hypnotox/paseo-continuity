// Antigravity PreInvocation hook: counts model steps and compactions for the Paseo plugin,
// and inserts a pressure line when the level changes.

import { readStdin } from "paseo-plugin-core/harness";
import { agentCountsKey, recordActivity } from "../activity.ts";
import { readJsonLinesTail } from "../files.ts";
import { isRecord } from "../json.ts";
import { runSensing } from "../run.ts";
import { antigravityCompactionPoint } from "./compaction-point.ts";
import { readAntigravityCompactions, readAntigravityTranscript } from "./transcript.ts";

const warn = (message: string) => process.stderr.write(`${message}\n`);

async function main(): Promise<void> {
  const input = await readStdin();
  if (!isRecord(input) || input.hookEventName !== "PreInvocation") return;
  const { conversationId, transcriptPath } = input;
  if (typeof conversationId !== "string" || typeof transcriptPath !== "string") return;
  const records = await readJsonLinesTail(transcriptPath, warn);
  const countsKey = agentCountsKey(process.env);
  if (countsKey !== undefined) {
    // The hook runs once before each model call, so each run is one model step.
    const observed = { steps: [Date.now()], compactions: readAntigravityCompactions(records) };
    await recordActivity(countsKey, observed, warn);
  }
  const notice = await runSensing({
    env: process.env,
    harness: "antigravity",
    sessionId: conversationId,
    transcript: readAntigravityTranscript(records),
    limitFor: (windowTokens) => antigravityCompactionPoint(process.env, windowTokens),
    warn,
  });
  if (notice === undefined) return;
  // Antigravity drops output with any field beyond the documented ones, including metadata.
  const output = { injectSteps: [{ systemMessage: { systemMessage: notice } }] };
  process.stdout.write(JSON.stringify(output));
}

// A sensing failure must never disturb the session, so it is reported and the hook succeeds.
main().catch((error: unknown) => {
  warn(`paseo-continuity: ${String(error)}`);
});
