import { describe, expect, it } from "vitest";
import { historyPlot, nearestReading, positionAt, readingValue } from "../client/dialog/chart.ts";
import { activityWarning, fallbackText, frameAfterError } from "../client/dialog/status.ts";
import type { HistoryRow } from "../shared/history.ts";

describe("session status without a working graph", () => {
  it("only retries a missed first load before the page signals readiness", () => {
    for (const error of ["navigation", "load"] as const) {
      expect(frameAfterError("first", false, error)).toBe("retry");
      expect(frameAfterError("retry", false, error)).toBe("failed");
      expect(frameAfterError("first", true, error)).toBe("failed");
    }
    for (const error of ["script", "message", "csp"] as const) {
      expect(frameAfterError("first", false, error)).toBe("failed");
    }
  });

  const view = {
    sinceInput: { steps: 4, compactions: 1, handoffs: 0 },
    session: { steps: 18, compactions: 3, handoffs: 1 },
    problem: "Check the queue.",
  };
  it("keeps the problem and both sets of counts in the plain text fallback", () => {
    const text = fallbackText(view, false);
    expect(text).toContain(view.problem);
    expect(text).toContain("4 turns, 1 compaction, 0 handoffs since");
    expect(text).toContain("18 turns, 3 compactions, 1 handoff");
    expect(fallbackText({ ...view, countsUnavailable: true }, false)).not.toContain("turns");
  });
  it("only advises reopening the dialog for streams that reopen with it", () => {
    expect(activityWarning({ statsFailed: false, historyFailed: true, partial: false })).toMatch(
      /reopen/i,
    );
    expect(activityWarning({ statsFailed: true, historyFailed: false, partial: false })).toMatch(
      /reload/i,
    );
    expect(fallbackText(view, true)).toMatch(/reload/i);
    expect(
      activityWarning({ statsFailed: false, historyFailed: false, partial: false }),
    ).toBeUndefined();
  });
});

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
