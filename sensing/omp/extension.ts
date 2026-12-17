import { agentCountsKey, recordActivity } from "../activity.ts";
import { recordHistory } from "../history.ts";
import { thresholdsFrom } from "../thresholds.ts";
import {
  type OmpAgentIdentity,
  type OmpContextBreakdown,
  type OmpContextUsage,
  senseOmp,
} from "./sensing.ts";

/** Minimal slice of omp's extension API used by context-pressure sensing. */
interface OmpContextEvent {
  readonly messages: readonly unknown[];
}

interface OmpContextEventResult {
  readonly messages: unknown[];
}

interface OmpExtensionContext {
  readonly agent?: OmpAgentIdentity;
  getContextBreakdown?: () => Promise<OmpContextBreakdown | undefined>;
  getContextUsage?: () => OmpContextUsage | undefined;
}

/** omp's event after a compaction, whatever started it. */
interface OmpSessionCompactEvent {
  readonly compactionEntry?: { readonly timestamp?: unknown };
}

interface OmpExtensionApi {
  on(
    event: "context",
    handler: (
      event: OmpContextEvent,
      ctx: OmpExtensionContext,
    ) => Promise<OmpContextEventResult | undefined>,
  ): void;
  on(
    event: "session_compact",
    handler: (event: OmpSessionCompactEvent, ctx: OmpExtensionContext) => Promise<void>,
  ): void;
  getActiveTools?: () => string[];
}

/** Custom message type omp passes through convertToLlm without persisting in history. */
const CUSTOM_TYPE = "paseo-continuity-pressure";

const warn = (message: string) => console.error(message);

function hasBreakdownCore(breakdown: OmpContextBreakdown | null | undefined): boolean {
  return (
    typeof breakdown?.usedTokens === "number" &&
    Number.isFinite(breakdown.usedTokens) &&
    breakdown.usedTokens > 0 &&
    typeof breakdown.contextWindow === "number" &&
    Number.isFinite(breakdown.contextWindow) &&
    breakdown.contextWindow > 0
  );
}

/**
 * omp extension entry: counts model steps and compactions for the Paseo
 * plugin, and injects a transient pressure notice on each model call while
 * pressure is medium, high, or critical, without storing it in history.
 */
export default function paseoContinuityExtension(pi: OmpExtensionApi): void {
  const thresholds = thresholdsFrom(process.env, warn);
  // Paseo runs one omp process per agent, so the agent's ID is in the environment.
  const countsKey = agentCountsKey(process.env);

  pi.on("session_compact", async (event, ctx) => {
    if (countsKey === undefined || ctx.agent?.kind === "sub") return;
    const stamp = event.compactionEntry?.timestamp;
    const at = typeof stamp === "string" ? Date.parse(stamp) : Number.NaN;
    await recordActivity(countsKey, { compactions: [Number.isNaN(at) ? Date.now() : at] }, warn);
  });

  pi.on("context", async (event, ctx) => {
    try {
      if (ctx.agent?.kind === "sub") return undefined;
      // The context event runs once before each model call, so each run is one model step.
      if (countsKey !== undefined) await recordActivity(countsKey, { steps: [Date.now()] }, warn);
      let breakdown: OmpContextBreakdown | undefined;
      try {
        breakdown = await ctx.getContextBreakdown?.();
      } catch (error) {
        warn(`paseo-continuity: ${error instanceof Error ? error.message : String(error)}`);
      }
      const usage = hasBreakdownCore(breakdown) ? undefined : ctx.getContextUsage?.();
      const activeTools = pi.getActiveTools?.() ?? [];
      const result = senseOmp({ agent: ctx.agent, breakdown, usage, activeTools }, thresholds);
      if (!result) return undefined;
      if (countsKey)
        await recordHistory(
          countsKey,
          [[Date.now(), result.usage.usedTokens, result.usage.limitTokens ?? null, result.level]],
          warn,
        );
      if (result.notice === undefined) return undefined;
      return {
        messages: [
          ...event.messages,
          {
            role: "custom",
            customType: CUSTOM_TYPE,
            content: result.notice,
            display: false,
            timestamp: Date.now(),
          },
        ],
      };
    } catch (error) {
      warn(`paseo-continuity: ${error instanceof Error ? error.message : String(error)}`);
      return undefined;
    }
  });
}
