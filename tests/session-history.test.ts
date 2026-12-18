import { watch } from "node:fs";
import { appendFile, mkdir, rename, rm, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { followHistory } from "../server/session-history.ts";
import { HISTORY_DIRECTORY, type HistorySource } from "../shared/history.ts";
import type { HistoryBatch } from "../shared/stats-contract.ts";

vi.mock("node:fs", async (original) => {
  const fs = await original<typeof import("node:fs")>();
  return { ...fs, watch: vi.fn(fs.watch) };
});

const directory = path.join(homedir(), ...HISTORY_DIRECTORY);
let close = () => {};
afterEach(() => close());

function follow(source: HistorySource) {
  const batches: HistoryBatch[] = [];
  const report = vi.fn();
  close = followHistory(
    source,
    async (batch) => {
      batches.push(batch);
    },
    report,
  );
  const rows = () => batches.flatMap((batch) => batch.rows);
  const ready = () => vi.waitFor(() => expect(batches.at(-1)?.done).toBe(true));
  return { batches, rows, ready, report };
}

describe("session history", () => {
  it("joins predecessors through each transfer, excluding later wakes and reopening only the current tail", async () => {
    await mkdir(directory, { recursive: true });
    await writeFile(
      path.join(directory, "old.jsonl"),
      '[10,100,200,"low"]\n[20,"compaction"]\n[31,100,200,"low"]\n',
    );
    await writeFile(path.join(directory, "opencode-ses_2.jsonl"), '[40,12,null,"low"]\n');
    const { batches, rows, ready, report } = follow({
      previous: [
        { fileName: "old.jsonl", until: 30 },
        { fileName: "opencode-ses_2.jsonl", until: 50 },
      ],
      current: "current.jsonl",
    });
    await ready();
    expect(batches[0]).toMatchObject({ reset: true, partial: false });
    expect(rows()).toEqual([
      [10, 100, 200, "low"],
      [20, "compaction"],
      [30, "handoff"],
      [40, 12, null, "low"],
      [50, "handoff"],
    ]);
    await appendFile(path.join(directory, "current.jsonl"), '[60,80,100,"critical"]\n');
    await vi.waitFor(() => expect(rows()).toHaveLength(6));
    expect(batches.at(-1)).toMatchObject({ reset: false, rows: [[60, 80, 100, "critical"]] });
    expect(report).not.toHaveBeenCalled();
  });

  it("preserves valid rows, signals missing history and waits for a complete line", async () => {
    await mkdir(directory, { recursive: true });
    const file = path.join(directory, "partial.jsonl");
    await writeFile(file, 'not json\n[0,"private"]\n[9,20,0,"low"]\n[10,12,100,"low"]\n[11,14');
    const { batches, rows, ready } = follow({
      previous: [{ fileName: "missing.jsonl", until: 2 }],
      current: "partial.jsonl",
    });
    await ready();
    expect(batches[0]?.partial).toBe(true);
    expect(rows()).toEqual([
      [2, "handoff"],
      [10, 12, 100, "low"],
    ]);
    await appendFile(file, ',100,"low"]\n');
    await vi.waitFor(() => expect(rows().at(-1)).toEqual([11, 14, 100, "low"]));
    expect(rows()).toHaveLength(3);
  });

  it.each(["removed", "truncated", "replaced"])(
    "refreshes an open session when its current history file is %s",
    async (change) => {
      await mkdir(directory, { recursive: true });
      const current = `${change}.jsonl`;
      const file = path.join(directory, current);
      await writeFile(path.join(directory, "prior.jsonl"), '[1,20,100,"low"]\n');
      await writeFile(file, '[3,20,100,"low"]\n[4,75,100,"high"]\n');
      const { batches, ready, report } = follow({
        previous: [{ fileName: "prior.jsonl", until: 2 }],
        current,
      });
      await ready();
      const visible = () =>
        batches.slice(batches.findLastIndex((batch) => batch.reset)).flatMap((batch) => batch.rows);
      const carried = [
        [1, 20, 100, "low"],
        [2, "handoff"],
      ];
      expect(visible()).toHaveLength(4);
      if (change === "replaced") {
        const newFile = `${file}.new`;
        await writeFile(newFile, '[5,20,100,"low"]\n[6,34,100,"low"]\n[7,49,100,"low"]\n');
        await rename(newFile, file);
        await vi.waitFor(() =>
          expect(visible()).toEqual([
            ...carried,
            [5, 20, 100, "low"],
            [6, 34, 100, "low"],
            [7, 49, 100, "low"],
          ]),
        );
      } else {
        if (change === "removed") await rm(file);
        else await writeFile(file, "");
        await vi.waitFor(() => expect(visible()).toEqual(carried));
      }
      await appendFile(file, '[8,90,100,"critical"]\n');
      await vi.waitFor(() => expect(visible().at(-1)).toEqual([8, 90, 100, "critical"]));
      expect(report).not.toHaveBeenCalled();
    },
  );

  it("sends a long history at full resolution in bounded batches", async () => {
    await mkdir(directory, { recursive: true });
    const expected = Array.from({ length: 5050 }, (_, i) => [i, i + 1, 200000, "low"]);
    await writeFile(
      path.join(directory, "large.jsonl"),
      `${expected.map((row) => JSON.stringify(row)).join("\n")}\n`,
    );
    const { batches, rows, ready } = follow({ previous: [], current: "large.jsonl" });
    await ready();
    expect(batches.length).toBeGreaterThan(1);
    expect(batches.filter((x) => x.reset)).toHaveLength(1);
    expect(batches.filter((x) => x.done)).toHaveLength(1);
    expect(rows()).toEqual(expected);
  });

  it.each(["send", "watch"])("closes its watcher when a %s fails", async (mode) => {
    const error = new Error("offline");
    const fail = vi.fn();
    const stopped = vi.fn();
    const watcher = vi.mocked(watch);
    watcher.mockClear();
    close = followHistory(
      { previous: [], current: "broken.jsonl" },
      async () => {
        const active = watcher.mock.results.at(-1)?.value;
        active.on("close", stopped);
        if (mode === "send") throw error;
        active.emit("error", error);
      },
      fail,
    );
    await vi.waitFor(() => expect(fail).toHaveBeenCalledExactlyOnceWith(error));
    await vi.waitFor(() => expect(stopped).toHaveBeenCalledTimes(1));
    expect(watcher).toHaveBeenCalledTimes(1);
  });

  it("returns an empty view before the first measurement", async () => {
    const { batches, ready } = follow({ previous: [], current: null });
    await ready();
    expect(batches).toEqual([{ rows: [], done: true, reset: true, partial: false }]);
  });
});
