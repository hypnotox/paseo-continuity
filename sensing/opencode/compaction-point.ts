import { isRecord } from "../json.ts";

/** A model's limits as OpenCode's model catalog reports them. */
export interface OpenCodeModelLimit {
  readonly context: number;
  readonly input?: number | undefined;
}

/** The room OpenCode keeps free in the window: a share of it, or a token count. */
type CompactionBuffer = { readonly share: number } | { readonly tokens: number };

/** The `compaction` settings that decide where OpenCode compacts on its own. */
export interface OpenCodeCompactionSettings {
  readonly auto: boolean | undefined;
  readonly buffer: CompactionBuffer | undefined;
}

/** A buffer as configured: `"1%"` to `"99%"`, decimals allowed, or a non-negative integer. */
function parseBuffer(value: unknown): CompactionBuffer | undefined {
  if (typeof value === "string") {
    const match = /^([1-9]\d?(?:\.\d+)?)%$/.exec(value);
    return match === null ? undefined : { share: Number(match[1]) / 100 };
  }
  if (typeof value === "number" && Number.isSafeInteger(value) && value >= 0) {
    return { tokens: value };
  }
  return undefined;
}

/**
 * Merges the `compaction` sections of OpenCode configuration documents, given
 * from lowest to highest precedence, as OpenCode 2.4.5 does: each document
 * settles its own buffer, `buffer` beating its older name `reserved`, and a
 * later document overrides each field it sets validly; invalid values drop out.
 */
export function mergeCompactionSettings(documents: readonly unknown[]): OpenCodeCompactionSettings {
  let auto: boolean | undefined;
  let buffer: CompactionBuffer | undefined;
  for (const document of documents) {
    if (!isRecord(document) || !isRecord(document.compaction)) continue;
    const section = document.compaction;
    if (typeof section.auto === "boolean") auto = section.auto;
    buffer = parseBuffer(section.buffer) ?? parseBuffer(section.reserved) ?? buffer;
  }
  return { auto, buffer };
}

const positive = (value: number | undefined) =>
  value !== undefined && Number.isFinite(value) && value > 0 ? value : undefined;

/** The input limit capped at the context limit; a model with only one uses that one. */
export function openCodeWindow(limit: OpenCodeModelLimit): number | undefined {
  const context = positive(limit.context);
  const input = positive(limit.input);
  if (context === undefined || input === undefined) return input ?? context;
  return Math.min(input, context);
}

/**
 * OpenCode 2.4.5's default buffer: 15% of the window, and at least 16K once
 * the window reaches 32K.
 */
function defaultBuffer(window: number): number {
  return Math.max(Math.floor(window * 0.15), window >= 32_000 ? 16_000 : 0);
}

/** A token count at least as large as the window is ignored, as OpenCode does. */
function bufferTokens(buffer: CompactionBuffer | undefined, window: number): number {
  if (buffer === undefined) return defaultBuffer(window);
  if ("share" in buffer) return window * buffer.share;
  return buffer.tokens < window ? buffer.tokens : defaultBuffer(window);
}

/**
 * Where OpenCode compacts on its own: once the conversation fills the window
 * up to the buffer. With automatic compaction off, the window is the limit.
 */
export function openCodeCompactionPoint(
  limit: OpenCodeModelLimit,
  settings: OpenCodeCompactionSettings,
): number | undefined {
  const window = openCodeWindow(limit);
  if (window === undefined) return undefined;
  if (settings.auto === false) return window;
  return Math.round(window - bufferTokens(settings.buffer, window));
}
