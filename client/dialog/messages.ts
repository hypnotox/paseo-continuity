import type { PluginComposerPillItemProps } from "@getpaseo/plugin/client";
import type { StatsView } from "../../shared/session-stats.ts";
import type { HistoryBatch } from "../../shared/stats-contract.ts";

export type Colors = PluginComposerPillItemProps["theme"]["colors"];
export type DialogMessage =
  | { kind: "stats"; view: StatsView; colors: Colors; statsFailed: boolean }
  | { kind: "history"; batch: HistoryBatch }
  | { kind: "disconnected" };
