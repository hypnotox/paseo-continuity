import { randomUUID } from "node:crypto";
import { mkdir, readdir, rename, rm, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";
import { type AgentStatus, STATUS_DIRECTORY, statusFileName } from "../shared/status.ts";

/** Writes and removes the per-agent status files that sensing hooks read. */
export class StatusStore {
  readonly #directory: string;

  constructor(directory: string = path.join(homedir(), ...STATUS_DIRECTORY)) {
    this.#directory = directory;
  }

  async write(status: AgentStatus): Promise<void> {
    const name = statusFileName(status.agentId);
    if (name === undefined) return;
    await mkdir(this.#directory, { recursive: true });
    const target = path.join(this.#directory, name);
    // Write then rename, so a hook never reads a half-written file. Each write
    // gets its own temporary file, because updates for one agent can overlap.
    const temporary = `${target}.${randomUUID()}.tmp`;
    await writeFile(temporary, JSON.stringify(status));
    await rename(temporary, target);
  }

  /** Removes an agent's status and anything a hook keeps beside it. */
  async remove(agentId: string): Promise<void> {
    const name = statusFileName(agentId);
    if (name === undefined) return;
    const entries = await readdir(this.#directory).catch(() => []);
    const prefix = name.slice(0, -".json".length);
    await Promise.all(
      entries
        .filter((entry) => entry === name || entry.startsWith(`${prefix}.`))
        .map((entry) => rm(path.join(this.#directory, entry), { force: true })),
    );
  }

  /** Removes every status, for when the plugin stops and the tools disappear. */
  async clear(): Promise<void> {
    await rm(this.#directory, { recursive: true, force: true });
  }
}
