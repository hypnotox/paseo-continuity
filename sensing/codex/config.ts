import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";
import type { Env } from "../thresholds.ts";
import type { CodexCompactionSettings } from "./compaction-point.ts";

type TomlScalar = string | number | boolean;

/** The user's Codex directory: `CODEX_HOME`, else `~/.codex`. */
export function codexHome(env: Env): string {
  return env.CODEX_HOME || path.join(homedir(), ".codex");
}

/** Where a value stands at the end of a line: open brackets, or inside a multi-line string. */
interface ValueState {
  readonly depth: number;
  readonly multiline: string | undefined;
}

const COMPLETE: ValueState = { depth: 0, multiline: undefined };

/**
 * Scans one line of a value from `state`, skipping strings and stopping at a
 * comment, and returns the code before the comment and the state after the line.
 */
function scanLine(line: string, state: ValueState): { code: string; state: ValueState } {
  let { depth, multiline } = state;
  let index = 0;
  while (index < line.length) {
    if (multiline !== undefined) {
      const close = line.indexOf(multiline, index);
      if (close === -1) return { code: line, state: { depth, multiline } };
      index = close + multiline.length;
      multiline = undefined;
      continue;
    }
    const char = line[index];
    const triple = line.slice(index, index + 3);
    if (triple === '"""' || triple === "'''") {
      multiline = triple;
      index += 3;
    } else if (char === '"' || char === "'") {
      index += 1;
      while (index < line.length && line[index] !== char)
        index += char === '"' && line[index] === "\\" ? 2 : 1;
      index += 1;
    } else if (char === "#") {
      return { code: line.slice(0, index), state: { depth, multiline } };
    } else {
      if (char === "[" || char === "{") depth += 1;
      if (char === "]" || char === "}") depth -= 1;
      index += 1;
    }
  }
  return { code: line, state: { depth, multiline } };
}

function isComplete(state: ValueState): boolean {
  return state.depth <= 0 && state.multiline === undefined;
}

function scalar(value: string): TomlScalar | undefined {
  if (/^[+-]?\d[\d_]*$/.test(value)) return Number(value.replaceAll("_", ""));
  if (value === "true" || value === "false") return value === "true";
  const string = /^"([^"\\]*)"$|^'([^']*)'$/.exec(value);
  return string === null ? undefined : (string[1] ?? string[2]);
}

/**
 * The plain scalar keys of a TOML document's root table: integers, booleans,
 * and single-line strings without escapes, which covers the settings sensing
 * reads. In TOML every root key precedes the first table header; values this
 * reader does not understand, such as arrays and inline tables, are skipped,
 * including their continuation lines.
 */
export function rootTomlScalars(text: string): ReadonlyMap<string, TomlScalar> {
  const values = new Map<string, TomlScalar>();
  let open = COMPLETE;
  for (const rawLine of text.split(/\r?\n/)) {
    if (!isComplete(open)) {
      open = scanLine(rawLine, open).state;
      continue;
    }
    const line = rawLine.trim();
    if (line === "" || line.startsWith("#")) continue;
    if (line.startsWith("[")) break;
    const entry = /^([A-Za-z0-9_-]+)\s*=\s*(.*)$/.exec(line);
    if (entry === null) continue;
    const [, key = "", value = ""] = entry;
    const scanned = scanLine(value, COMPLETE);
    open = scanned.state;
    if (!isComplete(open)) continue;
    const parsed = scalar(scanned.code.trim());
    if (parsed !== undefined) values.set(key, parsed);
  }
  return values;
}

function positiveInteger(value: TomlScalar | undefined): number | undefined {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0 ? value : undefined;
}

/**
 * The compaction settings from Codex configuration documents, highest
 * precedence first; the first document that sets a key decides it.
 */
export function codexCompactionSettings(
  documents: readonly ReadonlyMap<string, TomlScalar>[],
): CodexCompactionSettings {
  const first = (key: string) =>
    documents.find((document) => document.has(key))?.get(key) ?? undefined;
  const scope = first("model_auto_compact_token_limit_scope");
  const percent = first("model_post_turn_compact_threshold_percent");
  return {
    autoCompactTokenLimit: positiveInteger(first("model_auto_compact_token_limit")),
    autoCompactScope: typeof scope === "string" ? scope : undefined,
    postTurnPercent: typeof percent === "number" ? percent : undefined,
  };
}

/**
 * Reads the user's and the system's `config.toml`, user first. Project
 * layers, `--profile` files, `-c` overrides, managed configuration, and
 * settings Paseo passes per thread are not read.
 */
export async function readCodexConfigs(env: Env): Promise<ReadonlyMap<string, TomlScalar>[]> {
  const files = [path.join(codexHome(env), "config.toml"), "/etc/codex/config.toml"];
  const texts = await Promise.all(files.map((file) => readFile(file, "utf8").catch(() => "")));
  return texts.map(rootTomlScalars);
}
