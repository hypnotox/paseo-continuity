import type { Env } from "../thresholds.ts";
import { parseTokenCount } from "../tokens.ts";

/**
 * Where Antigravity compacts on its own. `AGY_CLI_AUTO_COMPACT_OVERRIDE`
 * (Antigravity CLI 1.5.15 and later) takes a token count, a `K` or `M`
 * shorthand, or a percentage of the window. Without it the server decides,
 * which a hook cannot see, so the window stands in.
 */
export function antigravityCompactionPoint(
  env: Env,
  windowTokens: number | undefined,
): number | undefined {
  const override = env.AGY_CLI_AUTO_COMPACT_OVERRIDE?.trim();
  if (!override) return windowTokens;
  if (override.endsWith("%")) {
    const percent = Number(override.slice(0, -1));
    if (!(percent > 0 && percent <= 100) || windowTokens === undefined) return windowTokens;
    return Math.round((windowTokens * percent) / 100);
  }
  const tokens = parseTokenCount(override);
  if (tokens === undefined) return windowTokens;
  return windowTokens === undefined ? tokens : Math.min(tokens, windowTokens);
}
