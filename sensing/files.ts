import { createHash, randomUUID } from "node:crypto";
import { mkdir, open, readFile, rename, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";
import {
  INITIAL_PRESSURE_STATE,
  type PressureState,
  parsePressureState,
} from "../shared/pressure-state.ts";
import {
  type AgentStatus,
  parseStatus,
  STATUS_DIRECTORY,
  statusFileName,
} from "../shared/status.ts";

export type Harness = "claude" | "antigravity" | "codex";

/** Where a hook keeps its level: beside the agent's status under Paseo, else per harness session. */
export type StateKey =
  | { readonly kind: "agent"; readonly agentId: string }
  | { readonly kind: "session"; readonly harness: Harness; readonly sessionId: string };

function agentsDirectory(): string {
  return path.join(homedir(), ...STATUS_DIRECTORY);
}

/** Session state sits beside the agents directory: `~/.cache/paseo-continuity/sessions`. */
function sessionsDirectory(): string {
  return path.join(path.dirname(agentsDirectory()), "sessions");
}

/** For read-modify-write updates, absence is the only safe reason to start fresh. */
export async function readJsonIfPresent(file: string): Promise<unknown> {
  try {
    return JSON.parse(await readFile(file, "utf8"));
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") return undefined;
    throw error;
  }
}

export async function readJson(file: string): Promise<unknown> {
  return readJsonIfPresent(file).catch(() => undefined);
}

/** The status the Paseo plugin publishes for an agent, or undefined when there is none. */
export async function readStatus(agentId: string): Promise<AgentStatus | undefined> {
  const name = statusFileName(agentId);
  if (name === undefined) return undefined;
  const status = parseStatus(await readJson(path.join(agentsDirectory(), name)));
  return status?.agentId === agentId ? status : undefined;
}

/**
 * The state file for a key. Agent state sits beside the status file, so the
 * Paseo plugin removes both together; session state is named by a hash, so
 * any session ID stays inside the directory.
 */
function stateFile(key: StateKey): string | undefined {
  if (key.kind === "agent") {
    const name = statusFileName(key.agentId);
    return name && path.join(agentsDirectory(), `${name.slice(0, -".json".length)}.pressure.json`);
  }
  const digest = createHash("sha256").update(`${key.harness}\0${key.sessionId}`).digest("hex");
  return path.join(sessionsDirectory(), `${key.harness}-${digest.slice(0, 32)}.json`);
}

export async function readState(key: StateKey): Promise<PressureState> {
  const file = stateFile(key);
  return file === undefined ? INITIAL_PRESSURE_STATE : parsePressureState(await readJson(file));
}

/**
 * Saves the state. Overlapping hooks, as for parallel tool calls, never see a
 * half-written file, but both may read the old level and announce the same one.
 */
export async function writeState(key: StateKey, state: PressureState): Promise<void> {
  const file = stateFile(key);
  if (file === undefined) return;
  await mkdir(path.dirname(file), { recursive: true });
  const temporary = `${file}.${randomUUID()}.tmp`;
  await writeFile(temporary, JSON.stringify(state));
  await rename(temporary, file);
}

/**
 * The JSON records in the last `maxBytes` of a JSON Lines file, oldest first.
 * Transcripts grow large and the newest records are what matters, so only the
 * tail is read; a partial first line and unparsable lines are skipped. A file
 * that cannot be read is reported and reads as empty.
 */
export async function readJsonLinesTail(
  file: string,
  warn: (message: string) => void,
  maxBytes = 1 << 20,
): Promise<unknown[]> {
  let handle: Awaited<ReturnType<typeof open>> | undefined;
  try {
    handle = await open(file, "r");
    const { size } = await handle.stat();
    const start = Math.max(0, size - maxBytes);
    const buffer = Buffer.alloc(size - start);
    await handle.read(buffer, 0, buffer.length, start);
    const lines = buffer.toString("utf8").split("\n");
    if (start > 0) lines.shift();
    const records: unknown[] = [];
    for (const line of lines) {
      if (line.trim() === "") continue;
      try {
        records.push(JSON.parse(line));
      } catch {
        // A line still being written, or one cut by the tail boundary.
      }
    }
    return records;
  } catch (error) {
    warn(`paseo-continuity: cannot read transcript ${file}: ${String(error)}`);
    return [];
  } finally {
    await handle?.close();
  }
}
