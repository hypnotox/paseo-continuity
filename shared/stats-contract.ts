import { defineSubscription } from "@getpaseo/plugin";
import { z } from "zod";

const counts = z.object({
  steps: z.number().int().nonnegative(),
  compactions: z.number().int().nonnegative(),
  handoffs: z.number().int().nonnegative(),
});

/** An agent's turn counter: the current view at once, then each change. */
export const sessionStatsSubscription = defineSubscription({
  name: "session-stats",
  input: z.object({ agentId: z.string().min(1) }),
  event: z.object({ sinceInput: counts, session: counts }),
});
