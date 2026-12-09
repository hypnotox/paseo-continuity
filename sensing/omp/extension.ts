import { thresholdsFrom } from "../thresholds.ts";
import {
  type OmpAgentIdentity,
  type OmpContextBreakdown,
  type OmpContextUsage,
  ompPressureNotice,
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

interface OmpExtensionApi {
  on(
    event: "context",
    handler: (
      event: OmpContextEvent,
      ctx: OmpExtensionContext,
    ) => Promise<OmpContextEventResult | undefined>,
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
 * omp extension entry: injects a transient pressure notice on each model call
 * while pressure is medium, high, or critical, without storing it in history.
 */
export default function paseoContinuityExtension(pi: OmpExtensionApi): void {
  const thresholds = thresholdsFrom(process.env, warn);

  pi.on("context", async (event, ctx) => {
    try {
      if (ctx.agent?.kind === "sub") return undefined;
      let breakdown: OmpContextBreakdown | undefined;
      try {
        breakdown = await ctx.getContextBreakdown?.();
      } catch (error) {
        warn(`paseo-continuity: ${error instanceof Error ? error.message : String(error)}`);
      }
      const usage = hasBreakdownCore(breakdown) ? undefined : ctx.getContextUsage?.();
      const activeTools = pi.getActiveTools?.() ?? [];
      const notice = ompPressureNotice(
        { agent: ctx.agent, breakdown, usage, activeTools },
        thresholds,
      );
      if (notice === undefined) return undefined;
      return {
        messages: [
          ...event.messages,
          {
            role: "custom",
            customType: CUSTOM_TYPE,
            content: notice,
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
