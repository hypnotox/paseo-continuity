import { randomUUID } from "node:crypto";
import { mkdir, rename, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";
import {
  type ActivityCounts,
  addOccurrences,
  COUNTS_DIRECTORY,
  type CountsKey,
  countsFileName,
  NO_ACTIVITY,
  parseActivityCounts,
} from "../shared/activity.ts";
import { readJson } from "./files.ts";

/** Occurrence times an integration observed, in epoch milliseconds. */
export interface Observed {
  readonly steps?: readonly number[];
  readonly compactions?: readonly number[];
}

/**
 * The counts key for an integration that runs in its agent's own process:
 * only an agent under Paseo has a reader for its counts.
 */
export function agentCountsKey(env: NodeJS.ProcessEnv): CountsKey | undefined {
  const agentId = env.PASEO_AGENT_ID;
  return agentId ? { kind: "agent", agentId } : undefined;
}

/**
 * Adds observed occurrences to a key's counts for the Paseo plugin to read.
 * Overlapping writers, as for parallel tool calls, read the same counts and
 * write the same result when they saw the same transcript; when one saw
 * less, its cursor is older, so the next run adds what it missed. A failure
 * is reported, never thrown, so counting cannot cost a pressure line.
 */
export async function recordActivity(
  key: CountsKey,
  observed: Observed,
  warn: (message: string) => void,
): Promise<void> {
  try {
    await writeCounts(key, observed);
  } catch (error) {
    warn(`paseo-continuity: cannot record activity: ${String(error)}`);
  }
}

async function writeCounts(key: CountsKey, observed: Observed): Promise<void> {
  const name = countsFileName(key);
  if (name === undefined) return;
  const file = path.join(homedir(), ...COUNTS_DIRECTORY, name);
  const before = parseActivityCounts(await readJson(file)) ?? NO_ACTIVITY;
  const after: ActivityCounts = {
    steps: addOccurrences(before.steps, observed.steps ?? []),
    compactions: addOccurrences(before.compactions, observed.compactions ?? []),
  };
  if (after.steps === before.steps && after.compactions === before.compactions) return;
  await mkdir(path.dirname(file), { recursive: true });
  const temporary = `${file}.${randomUUID()}.tmp`;
  await writeFile(temporary, JSON.stringify(after));
  await rename(temporary, file);
}
