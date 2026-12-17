import { appendFile, mkdir } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";
import { type CountsKey, countsFileName } from "../shared/activity.ts";
import { HISTORY_DIRECTORY, type HistoryRow, historyFileName } from "../shared/history.ts";

/** One append per batch. A failed history write must never suppress a pressure notice. */
export async function recordHistory(
  key: CountsKey,
  rows: HistoryRow[],
  warn: (message: string) => void,
): Promise<void> {
  const name = countsFileName(key);
  if (!name || !rows.length) return;
  try {
    const dir = path.join(homedir(), ...HISTORY_DIRECTORY);
    await mkdir(dir, { recursive: true });
    const data = rows.map((row) => JSON.stringify(row)).join("\n");
    await appendFile(path.join(dir, historyFileName(name)), `${data}\n`);
  } catch (error) {
    warn(`paseo-continuity: cannot record context history: ${String(error)}`);
  }
}
