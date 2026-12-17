import { type FSWatcher, watch } from "node:fs";
import { mkdir, open } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";
import { HISTORY_DIRECTORY, type HistoryRow, type HistorySource } from "../shared/history.ts";
import { type HistoryBatch, storedRow } from "../shared/stats-contract.ts";

function parseLine(text: string): HistoryRow | undefined {
  try {
    return storedRow.safeParse(JSON.parse(text)).data;
  } catch {
    return undefined;
  }
}

/** Read complete lines only. The next append can finish a partial final line. */
async function readRows(file: string, offset: number) {
  const handle = await open(file, "r");
  try {
    const { size } = await handle.stat();
    const length = Math.max(0, size - offset);
    const data = Buffer.alloc(length);
    let read = 0;
    while (read < length) {
      const { bytesRead } = await handle.read(data, read, length - read, offset + read);
      if (!bytesRead) break;
      read += bytesRead;
    }
    const end = data.lastIndexOf(10) + 1;
    const lines = end ? data.toString("utf8", 0, end - 1).split("\n") : [];
    return { offset: offset + end, lines };
  } finally {
    await handle.close();
  }
}

/**
 * One subscription watches the current file while reading earlier segments once.
 * Watch before the first read so an append during loading schedules another pass.
 */
export function followHistory(
  source: HistorySource,
  push: (batch: HistoryBatch) => Promise<void>,
  report: (error: unknown) => void,
): () => void {
  const dir = path.join(homedir(), ...HISTORY_DIRECTORY);
  let watcher: FSWatcher | undefined;
  let closed = false;
  let dirty = true;
  let running = false;
  let offset = 0;
  let partial = false;
  let reset = true;
  let published: { done: boolean; partial: boolean } | undefined;
  let rows: HistoryRow[] = [];

  const flush = async (done: boolean) => {
    // A create and a write can both wake the watcher for the same append.
    if (closed || (published?.done && published.partial === partial && !rows.length)) return;
    await push({ rows, reset, partial, done });
    published = { done, partial };
    reset = false;
    rows = [];
  };
  const read = async (name: string, until?: number) => {
    const result = await readRows(path.join(dir, name), until === undefined ? offset : 0).catch(
      (error: NodeJS.ErrnoException) => {
        if (error.code !== "ENOENT") report(error);
        if (error.code !== "ENOENT" || until !== undefined) partial = true;
      },
    );
    if (!result) return;
    for (const line of result.lines) {
      if (closed) return;
      const row = parseLine(line);
      if (!row) partial = true;
      else if (until === undefined || row[0] <= until) rows.push(row);
      if (rows.length >= 512) await flush(false);
    }
    if (until === undefined) offset = result.offset;
  };

  const drain = async () => {
    if (running || closed) return;
    running = true;
    try {
      if (reset) {
        if (source.current) {
          try {
            await mkdir(dir, { recursive: true });
            if (closed) return;
            watcher = watch(dir, (_event, name) => {
              if (name !== null && name !== source.current) return;
              dirty = true;
              drain().catch(report);
            });
            watcher.on("error", report);
          } catch (error) {
            partial = true;
            report(error);
          }
        }
        for (const { fileName, until } of source.previous) {
          if (closed) return;
          if (fileName) await read(fileName, until);
          else partial = true;
          rows.push([until, "handoff"]);
          if (rows.length >= 512) await flush(false);
        }
      }
      while (dirty && !closed) {
        dirty = false;
        if (source.current) await read(source.current);
        await flush(true);
      }
    } finally {
      running = false;
    }
  };
  drain().catch(report);
  return () => {
    closed = true;
    watcher?.close();
  };
}
