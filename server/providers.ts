export interface CompactInput {
  readonly instructions?: string | undefined;
  readonly afterCompactMessage: string;
}

export function compactCommand(provider: string, instructions: string | null | undefined): string {
  return instructions && !dropsCompactionInstructions(provider)
    ? `/compact ${instructions}`
    : "/compact";
}

/**
 * Whether Paseo routes `/compact` through its out-of-band path even when
 * queued, aborting or cancelling a running turn; Codex and omp do, so their
 * compaction waits for the requesting turn to end and the agent to be quiet.
 */
export function compactsOutOfBand(provider: string): boolean {
  return provider === "codex" || provider === "omp";
}

/**
 * Whether an out-of-band compaction runs asynchronously as its own
 * `autonomous-` turn (Codex) rather than inside Paseo's foreground mutation
 * lock with no turn events (omp).
 */
export function compactsAsAutonomousTurn(provider: string): boolean {
  return provider === "codex";
}

/** OpenCode's compaction API drops the instructions after `/compact`; Codex's does too. */
export function dropsCompactionInstructions(provider: string): boolean {
  return provider === "opencode" || provider === "codex";
}
