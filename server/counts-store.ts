import { type FSWatcher, watch } from "node:fs";
import { mkdir, readFile, rm } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";
import { type ActivityCounts, COUNTS_DIRECTORY, parseActivityCounts } from "../shared/activity.ts";

/** Where the plugin reads the sensing integrations' counts; tests substitute it. */
export interface CountsSource {
  /** Missing, unreadable, or invalid files give no information about the totals. */
  read(fileName: string): Promise<ActivityCounts | undefined>;
  remove(fileName: string): Promise<void>;
  /** Calls back with a file's name when it may have changed; returns the cleanup. */
  watch(onChange: (fileName: string) => void, onError: (error: unknown) => void): () => void;
}

/**
 * The counts directory the sensing integrations write. Like the status
 * directory it ignores `XDG_CACHE_HOME`, so the daemon and the harnesses agree.
 */
export class CountsStore implements CountsSource {
  readonly #directory = path.join(homedir(), ...COUNTS_DIRECTORY);

  async read(fileName: string): Promise<ActivityCounts | undefined> {
    try {
      const text = await readFile(path.join(this.#directory, fileName), "utf8");
      return parseActivityCounts(JSON.parse(text));
    } catch {
      return undefined;
    }
  }

  async remove(fileName: string): Promise<void> {
    await rm(path.join(this.#directory, fileName), { force: true });
  }

  watch(onChange: (fileName: string) => void, onError: (error: unknown) => void): () => void {
    let watcher: FSWatcher | undefined;
    let closed = false;
    mkdir(this.#directory, { recursive: true })
      .then(() => {
        if (closed) return;
        watcher = watch(this.#directory, (_event, name) => {
          // Writers rename a temporary file into place; only the result matters.
          if (typeof name === "string" && name.endsWith(".json")) onChange(name);
        });
        watcher.on("error", onError);
      })
      .catch(onError);
    return () => {
      closed = true;
      watcher?.close();
    };
  }
}
