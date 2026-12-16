import { type ChildProcessWithoutNullStreams, spawn } from "node:child_process";
import { createInterface } from "node:readline";
import { isRecord } from "../json.ts";
import { SENSING_EVENTS, type SensingEvent } from "./hooks-file.ts";

/** One hook as Codex's `hooks/list` reports it. */
export interface ListedHook {
  readonly event: SensingEvent;
  readonly key: string;
  readonly command: string | undefined;
  readonly currentHash: string;
  readonly trustStatus: string;
}

const REQUEST_TIMEOUT_MS = 30_000;

/**
 * A JSON-RPC session with `codex app-server` over stdio, so hooks are listed
 * and trust is written by Codex itself: it computes the hashes and edits its
 * own `config.toml`.
 */
export class CodexAppServer {
  readonly #process: ChildProcessWithoutNullStreams;
  readonly #pending = new Map<number, (message: Record<string, unknown>) => void>();
  #nextId = 0;
  #exited: Error | undefined;

  private constructor(child: ChildProcessWithoutNullStreams) {
    this.#process = child;
    createInterface({ input: child.stdout }).on("line", (line) => this.#receive(line));
    const fail = (error: Error) => {
      this.#exited = error;
      for (const resolve of this.#pending.values()) resolve({ error: { message: error.message } });
      this.#pending.clear();
    };
    child.on("error", fail);
    child.stdin.on("error", fail);
    child.on("exit", (code) => fail(new Error(`codex app-server exited with code ${code}`)));
  }

  static async start(env: NodeJS.ProcessEnv): Promise<CodexAppServer> {
    const server = new CodexAppServer(spawn("codex", ["app-server"], { env }));
    try {
      await server.request("initialize", {
        clientInfo: { name: "paseo-continuity", version: "0" },
        capabilities: { experimentalApi: true },
      });
      server.#process.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", method: "initialized" })}\n`);
      return server;
    } catch (error) {
      server.close();
      throw error;
    }
  }

  #receive(line: string): void {
    let message: unknown;
    try {
      message = JSON.parse(line);
    } catch {
      return;
    }
    // Requests from Codex carry a method; only replies answer this client's requests.
    if (!isRecord(message) || typeof message.id !== "number" || "method" in message) return;
    this.#pending.get(message.id)?.(message);
    this.#pending.delete(message.id);
  }

  async request(method: string, params: unknown): Promise<unknown> {
    if (this.#exited !== undefined) throw this.#exited;
    const id = this.#nextId++;
    const reply = await new Promise<Record<string, unknown>>((resolve) => {
      const timer = setTimeout(
        () => resolve({ error: { message: "no reply in time" } }),
        REQUEST_TIMEOUT_MS,
      );
      this.#pending.set(id, (message) => {
        clearTimeout(timer);
        resolve(message);
      });
      this.#process.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
    });
    if (isRecord(reply.error)) {
      throw new Error(`codex app-server ${method}: ${String(reply.error.message)}`);
    }
    return reply.result;
  }

  /** Only the two user-level events managed by this installer. */
  async userHooks(cwd: string): Promise<ListedHook[]> {
    const result = await this.request("hooks/list", { cwds: [cwd] });
    const entries = isRecord(result) && Array.isArray(result.data) ? result.data : [];
    return entries.flatMap((entry) => {
      const hooks = isRecord(entry) && Array.isArray(entry.hooks) ? entry.hooks : [];
      return hooks.filter(isRecord).flatMap((hook): ListedHook[] => {
        const { key, command, currentHash, trustStatus, source, eventName } = hook;
        // hooks/list uses lower camel case for hooks.json event names.
        const event = SENSING_EVENTS.find(
          (name) => name.charAt(0).toLowerCase() + name.slice(1) === eventName,
        );
        if (event === undefined) return [];
        if (source !== "user" || typeof key !== "string" || typeof currentHash !== "string") {
          return [];
        }
        return [
          {
            event,
            key,
            command: typeof command === "string" ? command : undefined,
            currentHash,
            trustStatus: String(trustStatus),
          },
        ];
      });
    });
  }

  /** Records the user's trust in a hook's current definition, as Codex's `/hooks` does. */
  async trust(hook: ListedHook): Promise<void> {
    await this.request("config/batchWrite", {
      edits: [
        {
          keyPath: "hooks.state",
          mergeStrategy: "upsert",
          value: { [hook.key]: { trusted_hash: hook.currentHash } },
        },
      ],
    });
  }

  /** Removes a hook's trust entry. */
  async forget(key: string): Promise<void> {
    const quoted = JSON.stringify(key);
    await this.request("config/value/write", {
      keyPath: `hooks.state.${quoted}`,
      mergeStrategy: "replace",
      value: null,
    });
  }

  close(): void {
    // Codex can keep the stdio server alive after SIGTERM while stdin is open.
    this.#process.stdin.end();
  }
}
