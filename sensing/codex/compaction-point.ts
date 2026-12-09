/** The Codex settings that move where it compacts on its own. */
export interface CodexCompactionSettings {
  readonly autoCompactTokenLimit: number | undefined;
  /** `total`, Codex's default, or `body_after_prefix`, which counts only tokens after the carried prefix. */
  readonly autoCompactScope: string | undefined;
  /** Compaction after a final response at this percentage of the usable window; 0 or unset is off. */
  readonly postTurnPercent: number | undefined;
}

/**
 * Codex's usable window is the model's window reduced to this percentage;
 * every model in Codex 0.174.0's catalog uses 95, which is also its default.
 */
const USABLE_PERCENT = 95;
/** Without a configured limit Codex compacts at 90% of the model's window. */
const DEFAULT_LIMIT_PERCENT = 90;

/**
 * Where Codex 0.174.0 compacts on its own (`context_window.rs`,
 * `ModelInfo::auto_compact_token_limit`), given the usable window it reports:
 * at the configured limit or 90% of the model's window, whichever is lower;
 * earlier after a final response when the post-turn percentage is set; and
 * never past the usable window. With the `body_after_prefix` scope the limit
 * counts only part of the context, so the usable window stands in.
 */
export function codexCompactionPoint(
  settings: CodexCompactionSettings,
  windowTokens: number | undefined,
): number | undefined {
  const configured = settings.autoCompactTokenLimit;
  if (windowTokens === undefined) {
    return settings.autoCompactScope === "body_after_prefix" ? undefined : configured;
  }
  const modelWindow = (windowTokens * 100) / USABLE_PERCENT;
  const defaultLimit = Math.floor((modelWindow * DEFAULT_LIMIT_PERCENT) / 100);
  let limit =
    settings.autoCompactScope === "body_after_prefix"
      ? windowTokens
      : Math.min(configured ?? defaultLimit, defaultLimit);
  const percent = settings.postTurnPercent;
  if (percent !== undefined && percent > 0 && percent <= 100) {
    limit = Math.min(limit, Math.floor((windowTokens * percent) / 100));
  }
  return Math.min(limit, windowTokens);
}
