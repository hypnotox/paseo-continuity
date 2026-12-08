/**
 * Provider behavior that differs for compaction. Codex runs `/compact` at once
 * even when queued, so it needs its own path and gets no tools until then.
 */
export function supportsQueuedCompaction(provider: string): boolean {
  return provider !== "codex";
}

/** OpenCode and Codex compaction APIs drop the instructions after `/compact`. */
export function dropsCompactionInstructions(provider: string): boolean {
  return provider === "opencode" || provider === "codex";
}
