import { describe, expect, it } from "vitest";
import { historyPlot, nearestReading, positionAt, readingValue } from "../client/dialog/chart.ts";
import type { HistoryRow } from "../shared/history.ts";

describe("session plot", () => {
  it("uses observation time, keeps every reading, and collapses duplicate markers", () => {
    const rows: HistoryRow[] = [
      [31, 120, 400, "low"],
      [10, 320, 400, "high"],
      [15, "compaction"],
      [15, "compaction"],
      [30, "handoff"],
      [10, 351, 400, "critical"],
    ];
    const plot = historyPlot(rows);
    expect(plot.start).toBe(10);
    expect(plot.end).toBe(31);
    expect(plot.readings.map((row) => row[1])).toEqual([320, 351, 120]);
    expect(plot.markers).toEqual([
      [15, "compaction"],
      [30, "handoff"],
    ]);
    expect(plot.current).toEqual(rows[0]);
    expect(plot.unit).toBe("percent");
    expect(readingValue([10, 320, 400, "high"], plot.unit)).toBe(80);
    expect(positionAt(17, plot)).toBeCloseTo(1 / 3);
  });
  it.each(["compaction", "handoff"] as const)(
    "waits for new data after a %s even with stale or equal timestamps",
    (event) => {
      expect(
        historyPlot([
          [23, event],
          [22, 280, 300, "critical"],
          [23, 300, 300, "critical"],
        ]).current,
      ).toBeUndefined();
      expect(historyPlot([[23, event]]).current).toBeUndefined();
      expect(historyPlot([]).current).toBeUndefined();
    },
  );
  it("switches the full chart to tokens for mixed limits, and includes peaks above 100%", () => {
    const plot = historyPlot([
      [1, 250000, null, "medium"],
      [2, 10000, 16000, "medium"],
    ]);
    expect(plot.unit).toBe("tokens");
    expect(plot.ceiling).toBeGreaterThanOrEqual(250000);
    expect(readingValue([1, 250000, null, "medium"], plot.unit)).toBe(250000);
    expect(historyPlot([[3, 200000, 160000, "critical"]]).ceiling).toBeGreaterThanOrEqual(125);
  });
  it("supports a single observation and selects the nearest sample even at the edges", () => {
    expect(positionAt(1, historyPlot([[1, 0, 500, "low"]]))).toBe(0.5);
    const plot = historyPlot([
      [100, 4, 50, "low"],
      [120, 8, 50, "low"],
      [300, 22, 50, "low"],
    ]);
    expect(nearestReading(plot.readings, 0)).toBe(0);
    expect(nearestReading(plot.readings, 154)).toBe(1);
    expect(nearestReading(plot.readings, 995)).toBe(2);
  });
});
