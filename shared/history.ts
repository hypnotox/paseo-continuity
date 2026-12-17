import type { PressureLevel } from "./pressure.ts";

/** One valid observation at source resolution. The effective limit may be unknown. */
export type Reading = [
  at: number,
  usedTokens: number,
  limitTokens: number | null,
  level: PressureLevel,
];
export type HistoryRow = Reading | [at: number, event: "compaction" | "handoff"];

export const HISTORY_DIRECTORY = [".cache", "paseo-continuity", "history"] as const;

/** History and counts have the same validated agent or OpenCode session key. */
export function historyFileName(countsName: string): string {
  return countsName.replace(/\.json$/, ".jsonl");
}
