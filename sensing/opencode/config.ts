import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";
import { parseJsonc } from "../json.ts";
import type { Env } from "../thresholds.ts";

const SYSTEM_DIRECTORY =
  process.platform === "darwin" ? "/Library/Application Support/opencode" : "/etc/opencode";

const NAMES = ["opencode.json", "opencode.jsonc"] as const;

async function readJsonc(file: string): Promise<unknown> {
  const text = await readFile(file, "utf8").catch(() => undefined);
  return text === undefined ? undefined : parseJsonc(text);
}

/** The directories from the filesystem root down to `directory`. */
function rootToDirectory(directory: string): string[] {
  const chain: string[] = [];
  for (let current = path.resolve(directory); ; current = path.dirname(current)) {
    chain.unshift(current);
    if (path.dirname(current) === current) return chain;
  }
}

/** An OpenCode environment switch, set by `1` or `true`. */
const isSet = (value: string | undefined) => value !== undefined && /^(1|true)$/i.test(value);

/**
 * OpenCode's configuration documents for a project, from lowest to highest
 * precedence; missing or invalid files are left out. The order and the
 * environment variables follow OpenCode 2.4.5's documentation and code: the
 * global directory (`OPENCODE_CONFIG_DIR`, else `opencode` under the XDG
 * configuration home), `OPENCODE_CONFIG`, direct project files from the
 * filesystem root down to the project, the project's `.opencode` files in the
 * same order, `OPENCODE_CONFIG_CONTENT`, then the system directory. Project
 * files drop out when `OPENCODE_CONFIG_PROJECT_DISABLE` or
 * `OPENCODE_DISABLE_PROJECT_CONFIG` is set.
 */
export async function readOpenCodeConfigs(
  directory: string,
  env: Env,
  systemDirectory: string = SYSTEM_DIRECTORY,
): Promise<unknown[]> {
  const globalDirectory =
    env.OPENCODE_CONFIG_DIR ||
    path.join(env.XDG_CONFIG_HOME || path.join(homedir(), ".config"), "opencode");
  const inDirectory = (base: string) => NAMES.map((name) => path.join(base, name));
  const projectDisabled = isSet(
    env.OPENCODE_CONFIG_PROJECT_DISABLE ?? env.OPENCODE_DISABLE_PROJECT_CONFIG,
  );
  const chain = projectDisabled ? [] : rootToDirectory(directory);
  const files = [
    ...inDirectory(globalDirectory),
    ...(env.OPENCODE_CONFIG ? [env.OPENCODE_CONFIG] : []),
    ...chain.flatMap(inDirectory),
    ...chain.flatMap((base) => inDirectory(path.join(base, ".opencode"))),
  ];
  const [fromFiles, fromSystem] = await Promise.all([
    Promise.all(files.map(readJsonc)),
    Promise.all(inDirectory(systemDirectory).map(readJsonc)),
  ]);
  const inline = env.OPENCODE_CONFIG_CONTENT ? parseJsonc(env.OPENCODE_CONFIG_CONTENT) : undefined;
  return [...fromFiles, inline, ...fromSystem].filter((document) => document !== undefined);
}
