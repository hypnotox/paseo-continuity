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

interface Position {
  identity: string;
  size: number;
  offset: number;
}

/** Read complete lines only. The next append can finish a partial final line. */
async function readRows(file: string, from?: Position) {
  const handle = await open(file, "r");
  try {
    const { size, dev, ino, birthtimeMs } = await handle.stat();
    const identity = `${dev}/${ino}/${birthtimeMs}`;
    const replaced = from && (from.identity !== identity || size < from.size);
    const offset = from && !replaced ? from.offset : 0;
    const length = size - offset;
    const data = Buffer.alloc(length);
    let read = 0;
    while (read < length) {
      const { bytesRead } = await handle.read(data, read, length - read, offset + read);
      if (!bytesRead) break;
      read += bytesRead;
    }
    const end = data.lastIndexOf(10) + 1;
    const lines = end ? data.toString("utf8", 0, end - 1).split("\n") : [];
    return { position: { identity, size, offset: offset + end }, lines, replaced };
  } finally {
    await handle.close();
  }
}

/**
 * Earlier segments are read once per stream, including when a file reset restarts it.
 * Watch before the first read so an append during loading schedules another pass.
 */
export function followHistory(
  source: HistorySource,
  push: (batch: HistoryBatch) => Promise<void>,
  onFailure: (error: unknown) => void,
): () => void {
  const dir = path.join(homedir(), ...HISTORY_DIRECTORY);
  let watcher: FSWatcher | undefined;
  let closed = false;
  let dirty = true;
  let running = false;
  let position: Position | undefined;
  let partial = false;
  let published: { done: boolean; partial: boolean } | undefined;
  let rows: HistoryRow[] = [];

  const close = () => {
    closed = true;
    watcher?.close();
  };
  const fail = (error: unknown) => {
    if (closed) return;
    close();
    onFailure(error);
  };

  const flush = async (done: boolean) => {
    // A create and a write can both wake the watcher for the same append.
    if (closed || (published?.done && published.partial === partial && !rows.length)) return;
    await push({ rows, reset: !published, partial, done });
    published = { done, partial };
    rows = [];
  };
  const append = async (lines: string[], until?: number) => {
    for (const line of lines) {
      if (closed) return;
      const row = parseLine(line);
      if (!row) partial = true;
      else if (until === undefined || row[0] <= until) rows.push(row);
      if (rows.length >= 512) await flush(false);
    }
  };

  const readPredecessors = async () => {
    for (const { fileName, until } of source.previous) {
      if (closed) return;
      const result = fileName && (await readRows(path.join(dir, fileName)).catch(() => undefined));
      if (result) await append(result.lines, until);
      else partial = true;
      rows.push([until, "handoff"]);
      if (rows.length >= 512) await flush(false);
    }
  };

  const drain = async () => {
    if (running || closed) return;
    running = true;
    try {
      if (!watcher && source.current) {
        await mkdir(dir, { recursive: true });
        if (closed) return;
        watcher = watch(dir, (_event, name) => {
          if (name !== null && name !== source.current) return;
          dirty = true;
          drain().catch(fail);
        });
        watcher.on("error", fail);
      }
      while (dirty && !closed) {
        dirty = false;
        const current =
          source.current &&
          (await readRows(path.join(dir, source.current), position).catch(
            (error: NodeJS.ErrnoException) => {
              if (error.code !== "ENOENT") throw error;
            },
          ));
        // A cache clear or replacement invalidates the offset and all current rows in the client.
        if (position && (!current || current.replaced)) {
          published = undefined;
          partial = false;
        }
        if (!published) await readPredecessors();
        if (current) await append(current.lines);
        position = current ? current.position : undefined;
        await flush(true);
      }
    } finally {
      running = false;
    }
  };
  drain().catch(fail);
  return close;
}
