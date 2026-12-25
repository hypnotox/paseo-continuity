import { readdir, rm } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";
import { writeAtomically } from "paseo-plugin-core/harness";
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
    await writeAtomically(path.join(this.#directory, name), JSON.stringify(status));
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
}
