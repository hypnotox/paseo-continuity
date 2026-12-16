import { insertedContext } from "./inserted-context.ts";
import type { ContextUsage, PressureLevel } from "./pressure.ts";

/**
 * Whether the agent can act itself: `tools` when the Paseo plugin gives it
 * compact_session and handoff_session, `user` when only the user can compact.
 */
export type AdviceAudience = "tools" | "user";

const ADVICE: Readonly<Record<PressureLevel, string>> = {
  low: "Continue normally.",
  medium: "Continue normally. Preserve important information known only in this session.",
  high: "Continue working. Save important state. Do not compact or hand off solely because pressure is high.",
  critical: "Reduce context at the next safe checkpoint.",
};

/** The same decision at session open and at critical pressure. */
export const CONTINUITY_CHOICE = [
  "Prefer handoff_session at a clean phase boundary when a fresh agent can continue from saved state and a kickoff.",
  "Use compact_session when work depends on the live session, an ongoing investigation, or unarchived subagents.",
].join(" ");

const ACTIONS: Readonly<Record<AdviceAudience, string>> = {
  tools: CONTINUITY_CHOICE,
  user: "At that checkpoint, ask the user to run /compact.",
};

function usageFigures(usage: ContextUsage): string {
  const used = `tokens=~${usage.usedTokens}`;
  if (usage.limitTokens === undefined) return `${used}; context-limit=unknown`;
  const percent = ((usage.usedTokens / usage.limitTokens) * 100).toFixed(1);
  return `${used}; context-limit=~${usage.limitTokens}; used=~${percent}%`;
}

/** The wrapped pressure line a sensing integration inserts when the level changes. */
export function pressureNotice(
  usage: ContextUsage,
  level: PressureLevel,
  audience: AdviceAudience,
): string {
  const advice = level === "critical" ? `${ADVICE[level]} ${ACTIONS[audience]}` : ADVICE[level];
  return insertedContext("pressure", `${usageFigures(usage)}; pressure=${level}. ${advice}`);
}

/**
 * The line that supersedes an earlier pressure line once the context was
 * compacted, for harnesses whose compaction keeps recent messages, earlier
 * lines among them, verbatim.
 */
export function pressureResetNotice(): string {
  return insertedContext(
    "pressure",
    "pressure=low. The context was compacted, so earlier pressure notices no longer apply. Continue normally.",
  );
}
