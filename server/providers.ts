/**
 * Whether agents of a provider get the continuity tools. Codex runs `/compact`
 * at once even when queued, so it needs its own path and gets none until then.
 */
export function hasContinuityTools(provider: string): boolean {
  return provider !== "codex";
}

/** OpenCode and Codex compaction APIs drop the instructions after `/compact`. */
export function dropsCompactionInstructions(provider: string): boolean {
  return provider === "opencode" || provider === "codex";
}
