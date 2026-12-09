import { isRecord } from "../json.ts";
import type { Env } from "../thresholds.ts";
import { parseTokenCount } from "../tokens.ts";

/** One Claude Code settings or global configuration file's parsed contents. */
export type ClaudeSettings = Readonly<Record<string, unknown>>;

export interface ClaudeCompactionInput {
  readonly env: Env;
  /**
   * Settings files from highest to lowest precedence: managed, project-local,
   * project, user, then the global configuration, which holds the
   * auto-compact switch that `/config` toggles.
   */
  readonly settings: readonly ClaudeSettings[];
  /** The model from the transcript, for per-model settings. */
  readonly model: string | undefined;
  readonly windowTokens: number | undefined;
}

/**
 * Claude Code's documented behavior (code.claude.com/docs, model-config and
 * env-vars, checked with 2.1.339): the "auto" window is 400K on current
 * native-1M models and the model's window on smaller ones; compaction runs
 * about 33K before the window (400K compacts near 367K, 1M near 967K);
 * windows below 100K are rejected; disabling 1M context holds models at 200K.
 */
const AUTO_WINDOW = 400_000;
const TRIGGER_MARGIN = 33_000;
const MIN_WINDOW = 100_000;
const HELD_WINDOW = 200_000;

const withoutLongContext = (model: string) => model.replace(/\[1m\]$/i, "");

/**
 * A `/autocompact` value saved for the model. A key matches its dated and
 * `[1m]` spellings; the most specific matching key wins.
 */
function perModelWindow(settings: ClaudeSettings, model: string | undefined): unknown {
  const { modelSettings } = settings;
  if (model === undefined || !isRecord(modelSettings)) return undefined;
  const target = withoutLongContext(model);
  let best: { length: number; value: unknown } | undefined;
  for (const [key, entry] of Object.entries(modelSettings)) {
    const base = withoutLongContext(key);
    if (target !== base && !target.startsWith(`${base}-`)) continue;
    if (!isRecord(entry) || entry.autoCompactWindow === undefined) continue;
    if (best === undefined || base.length > best.length) {
      best = { length: base.length, value: entry.autoCompactWindow };
    }
  }
  return best?.value;
}

function windowSetting(value: unknown): number | "auto" | undefined {
  if (typeof value === "string" && value.trim() === "auto") return "auto";
  const tokens = parseTokenCount(value);
  return tokens !== undefined && tokens >= MIN_WINDOW ? tokens : undefined;
}

/** The environment beats settings; within a file a per-model value beats the top-level one. */
function configuredWindow(input: ClaudeCompactionInput): number | "auto" {
  const fromEnv = windowSetting(input.env.CLAUDE_CODE_AUTO_COMPACT_WINDOW);
  if (fromEnv !== undefined) return fromEnv;
  for (const settings of input.settings) {
    const value =
      windowSetting(perModelWindow(settings, input.model)) ??
      windowSetting(settings.autoCompactWindow);
    if (value !== undefined) return value;
  }
  return "auto";
}

function autoCompactDisabled(input: ClaudeCompactionInput): boolean {
  const { env } = input;
  if (env.DISABLE_AUTO_COMPACT === "1" || env.DISABLE_COMPACT === "1") return true;
  const deciding = input.settings.find((file) => typeof file.autoCompactEnabled === "boolean");
  return deciding?.autoCompactEnabled === false;
}

/** The window: Paseo's figure, else `CLAUDE_CODE_MAX_CONTEXT_TOKENS`, held at 200K when 1M is off. */
function modelWindow(input: ClaudeCompactionInput): number | undefined {
  const window = input.windowTokens ?? parseTokenCount(input.env.CLAUDE_CODE_MAX_CONTEXT_TOKENS);
  if (input.env.CLAUDE_CODE_DISABLE_1M_CONTEXT !== "1") return window;
  return Math.min(window ?? HELD_WINDOW, HELD_WINDOW);
}

/**
 * Where Claude Code compacts on its own, in tokens, or the window when
 * auto-compaction is off. It cannot see a `--autocompact` launch flag, and
 * without a known window "auto" counts as 400K even for smaller models.
 */
export function claudeCompactionPoint(input: ClaudeCompactionInput): number | undefined {
  const window = modelWindow(input);
  if (autoCompactDisabled(input)) return window;
  const configured = configuredWindow(input);
  const chosen = configured === "auto" ? Math.min(window ?? AUTO_WINDOW, AUTO_WINDOW) : configured;
  const compactWindow = Math.min(chosen, window ?? chosen);
  const trigger = compactWindow - TRIGGER_MARGIN;
  const percent = Number(input.env.CLAUDE_AUTOCOMPACT_PCT_OVERRIDE);
  if (!(percent >= 1 && percent <= 100)) return trigger;
  return Math.min(trigger, Math.round((compactWindow * percent) / 100));
}
