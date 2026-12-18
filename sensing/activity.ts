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
  freshOccurrences,
  NO_ACTIVITY,
  parseActivityCounts,
  type Tally,
} from "../shared/activity.ts";
import { readJsonIfPresent } from "./files.ts";
import { recordHistory } from "./history.ts";

export type ObservedStep = number | { readonly at: number; readonly responseId: string };

/** Occurrence times in epoch milliseconds, with identity for multi-block steps. */
export interface Observed {
  readonly steps?: readonly ObservedStep[];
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
    const times = await writeCounts(key, observed);
    if (times?.length)
      await recordHistory(
        key,
        times.map((at) => [at, "compaction"]),
        warn,
      );
  } catch (error) {
    warn(`paseo-continuity: cannot record activity: ${String(error)}`);
  }
}

/** A later block can outlive the first block in the sliding transcript tail. */
function addSteps(before: Tally, steps: readonly ObservedStep[]): Tally {
  const times: number[] = [];
  const ids = new Map<number, string>();
  for (const step of steps) {
    if (typeof step === "number") {
      times.push(step);
    } else if (step.responseId !== before.lastResponseId) {
      times.push(step.at);
      ids.set(step.at, step.responseId);
    }
  }
  const tally = addOccurrences(before, times);
  // A re-read can also supply the missing ID for a time-only counts file.
  if (tally.lastResponseId !== undefined) return tally;
  const latest = tally.recent.at(-1);
  const lastResponseId = latest === undefined ? undefined : ids.get(latest);
  return lastResponseId === undefined ? tally : { ...tally, lastResponseId };
}

async function writeCounts(key: CountsKey, observed: Observed): Promise<number[] | undefined> {
  const name = countsFileName(key);
  if (name === undefined) return;
  const file = path.join(homedir(), ...COUNTS_DIRECTORY, name);
  const stored = await readJsonIfPresent(file);
  const before = stored === undefined ? NO_ACTIVITY : parseActivityCounts(stored);
  if (!before) throw new Error("Invalid activity counts");
  const after: ActivityCounts = {
    steps: addSteps(before.steps, observed.steps ?? []),
    compactions: addOccurrences(before.compactions, observed.compactions ?? []),
  };
  if (after.steps === before.steps && after.compactions === before.compactions) return;
  await mkdir(path.dirname(file), { recursive: true });
  const temporary = `${file}.${randomUUID()}.tmp`;
  await writeFile(temporary, JSON.stringify(after));
  await rename(temporary, file);
  return freshOccurrences(before.compactions, observed.compactions ?? []);
}
