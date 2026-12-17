import { defineSubscription } from "@getpaseo/plugin";
import { z } from "zod";
import { MAX_HISTORY_TIME } from "./history.ts";
import { PRESSURE_LEVELS } from "./pressure.ts";

const counts = z.object({
  steps: z.number().int().nonnegative(),
  compactions: z.number().int().nonnegative(),
  handoffs: z.number().int().nonnegative(),
});

/** An agent's turn counter: the first available view, then each change. */
export const sessionStatsSubscription = defineSubscription({
  name: "session-stats",
  input: z.object({ agentId: z.string().min(1) }),
  event: z.object({
    sinceInput: counts,
    session: counts,
    operation: z.string().optional(),
    problem: z.string().optional(),
    countsUnavailable: z.literal(true).optional(),
    window: z
      .object({ usedTokens: z.number().nonnegative(), maxTokens: z.number().positive().nullable() })
      .optional(),
  }),
});

const time = z.number().int().nonnegative().max(MAX_HISTORY_TIME);
const reading = z.tuple([
  time,
  z.number().nonnegative(),
  z.number().positive().nullable(),
  z.enum(PRESSURE_LEVELS),
]);
export const storedRow = z.union([reading, z.tuple([time, z.literal("compaction")])]);
const batch = z.object({
  reset: z.boolean(),
  partial: z.boolean(),
  done: z.boolean(),
  rows: z.array(z.union([storedRow, z.tuple([time, z.literal("handoff")])])),
});
export type HistoryBatch = z.infer<typeof batch>;

/** Only an open details dialog requests the session's readings and subsequent changes. */
export const sessionHistorySubscription = defineSubscription({
  name: "session-history",
  input: z.object({ agentId: z.string().min(1) }),
  event: batch,
});
