/**
 * Whether a provider runs `/compact` at once even when queued, cancelling the
 * running turn; Codex does, so its compaction waits for a quiet agent instead.
 */
export function compactsOutOfBand(provider: string): boolean {
  return provider === "codex";
}

/** OpenCode's compaction API drops the instructions after `/compact`; Codex's does too. */
export function dropsCompactionInstructions(provider: string): boolean {
  return provider === "opencode" || provider === "codex";
}
