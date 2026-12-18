import type { HistoryRow, Reading } from "../../shared/history.ts";

type Unit = "percent" | "tokens";
type Marker = Exclude<HistoryRow, Reading>;

export interface Plot {
  readonly readings: readonly Reading[];
  readonly markers: readonly Marker[];
  readonly start: number;
  readonly end: number;
  readonly current: Reading | undefined;
  readonly unit: Unit;
  readonly ceiling: number;
}

export function readingValue(row: Reading, unit: Unit): number {
  return unit === "percent" && row[2] !== null ? (row[1] / row[2]) * 100 : row[1];
}

/** Hooks can write out of order or repeat a marker. A reset invalidates all readings up to its time. */
export function historyPlot(rows: readonly HistoryRow[]): Plot {
  const readings: Reading[] = [];
  const markers: Marker[] = [];
  const seen = new Set<string>();
  let unit: Unit = "percent";
  for (const row of rows) {
    if (row.length === 4) {
      readings.push(row);
      if (row[2] === null) unit = "tokens";
    } else {
      const key = row.join("/");
      if (seen.has(key)) continue;
      seen.add(key);
      markers.push(row);
    }
  }
  readings.sort((a, b) => a[0] - b[0]);
  markers.sort((a, b) => a[0] - b[0]);
  const last = readings.at(-1);
  const reset = markers.at(-1)?.[0] ?? -1;
  const start = Math.min(readings[0]?.[0] ?? Infinity, markers[0]?.[0] ?? Infinity);
  const peak = readings.reduce((max, row) => Math.max(max, readingValue(row, unit)), 0);
  const ceiling =
    unit === "percent"
      ? Math.max(100, Math.ceil(peak / 25) * 25)
      : Math.max(1000, Math.ceil(peak / 1000) * 1000);
  return {
    readings,
    markers,
    start: Number.isFinite(start) ? start : 0,
    end: Math.max(last?.[0] ?? 0, reset),
    current: last && last[0] > reset ? last : undefined,
    unit,
    ceiling,
  };
}

export function positionAt(at: number, plot: Plot): number {
  return plot.start === plot.end ? 0.5 : (at - plot.start) / (plot.end - plot.start);
}

export function nearestReading(readings: readonly Reading[], at: number): number {
  let left = 0,
    right = readings.length - 1;
  while (left < right) {
    const mid = Math.floor((left + right) / 2);
    const candidate = readings[mid];
    if (candidate && candidate[0] < at) left = mid + 1;
    else right = mid;
  }
  const earlier = readings[left - 1],
    later = readings[left];
  return earlier && later && at - earlier[0] < later[0] - at ? left - 1 : left;
}
