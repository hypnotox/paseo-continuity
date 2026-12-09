const SUFFIXES: Readonly<Record<string, number>> = { "": 1, k: 1_000, m: 1_000_000 };

/**
 * Parses a token count as harnesses write it: `700000`, `800k`, `0.5M`.
 * A number without a suffix is a count of tokens. Returns undefined for
 * anything else, including zero and negative counts.
 */
export function parseTokenCount(value: unknown): number | undefined {
  if (typeof value === "number") {
    return Number.isFinite(value) && value > 0 ? Math.round(value) : undefined;
  }
  if (typeof value !== "string") return undefined;
  const match = /^\s*(\d+(?:\.\d+)?)\s*([kKmM]?)\s*$/.exec(value);
  if (match === null) return undefined;
  const [, amount = "", suffix = ""] = match;
  const tokens = Math.round(Number(amount) * (SUFFIXES[suffix.toLowerCase()] ?? Number.NaN));
  return Number.isFinite(tokens) && tokens > 0 ? tokens : undefined;
}

/** A token count from a usage record, or 0 when it is missing or invalid. */
export function countOf(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : 0;
}
