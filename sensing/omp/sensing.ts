import { pressureNotice } from "../../shared/advice.ts";
import {
  type ContextUsage,
  DEFAULT_THRESHOLDS,
  type PressureLevel,
  pressureLevel,
  type Thresholds,
} from "../../shared/pressure.ts";

/** Subset of omp's `ctx.agent` used to skip subagent sessions. */
export interface OmpAgentIdentity {
  readonly kind?: string;
}

/** Subset of omp's `ctx.getContextBreakdown()` result. */
export interface OmpContextBreakdown {
  readonly contextWindow?: number | null;
  readonly usedTokens?: number | null;
  readonly thresholdTokens?: number | null;
}

/** Subset of omp's `ctx.getContextUsage()` result (fallback when breakdown lacks fields). */
export interface OmpContextUsage {
  readonly tokens?: number | null;
  readonly contextWindow?: number | null;
}

export interface OmpSensingInput {
  readonly agent?: OmpAgentIdentity | null | undefined;
  readonly breakdown?: OmpContextBreakdown | null | undefined;
  readonly usage?: OmpContextUsage | null | undefined;
  readonly activeTools: readonly string[];
}

function positiveFinite(value: number | null | undefined): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : undefined;
}

/**
 * Resolves live token usage and context limit from omp's breakdown (preferred,
 * because it carries omp's own auto-compaction `thresholdTokens`), falling back
 * field-by-field to `getContextUsage()`. Non-positive values are ignored so
 * cold starts or unset models never trigger false critical notices.
 */
export function resolveOmpUsage(
  breakdown: OmpContextBreakdown | null | undefined,
  usage: OmpContextUsage | null | undefined,
): ContextUsage | undefined {
  const usedTokens = positiveFinite(breakdown?.usedTokens) ?? positiveFinite(usage?.tokens);
  if (usedTokens === undefined) return undefined;
  const windowTokens =
    positiveFinite(breakdown?.contextWindow) ?? positiveFinite(usage?.contextWindow);
  const thresholdTokens = positiveFinite(breakdown?.thresholdTokens);
  const limitTokens =
    windowTokens !== undefined && thresholdTokens !== undefined
      ? Math.min(thresholdTokens, windowTokens)
      : (thresholdTokens ?? windowTokens);
  return { usedTokens, limitTokens };
}

/**
 * Measures each main session model call. Only elevated levels produce notices.
 */
export function senseOmp(
  input: OmpSensingInput,
  thresholds: Thresholds = DEFAULT_THRESHOLDS,
): { usage: ContextUsage; level: PressureLevel; notice: string | undefined } | undefined {
  if (input.agent?.kind === "sub") return undefined;
  const resolved = resolveOmpUsage(input.breakdown, input.usage);
  if (resolved === undefined) return undefined;
  const level = pressureLevel(resolved, thresholds);
  if (level === "low") return { usage: resolved, level, notice: undefined };
  const hasTools =
    input.activeTools.includes("compact_session") || input.activeTools.includes("handoff_session");
  return {
    usage: resolved,
    level,
    notice: pressureNotice(resolved, level, hasTools ? "tools" : "user"),
  };
}
