import { mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { StatusStore } from "../server/status-store.ts";
import { parseStatus } from "../shared/status.ts";

let root: string;
let directory: string;

beforeEach(async () => {
  root = await mkdtemp(path.join(tmpdir(), "paseo-continuity-test-"));
  directory = path.join(root, "agents");
});
afterEach(() => rm(root, { recursive: true, force: true }));

const usage = { usedTokens: 1_000, windowTokens: 200_000, updatedAt: 7 };
const status = { agentId: "agent-1", usage };

describe("StatusStore", () => {
  it("writes a status a hook can parse", async () => {
    await new StatusStore(directory).write(status);
    const written = JSON.parse(await readFile(path.join(directory, "agent-1.json"), "utf8"));
    expect(parseStatus(written)).toEqual(status);
    expect(await readdir(directory)).toEqual(["agent-1.json"]);
  });

  it("removes an agent's status and the state kept beside it, but not other agents'", async () => {
    const store = new StatusStore(directory);
    await store.write(status);
    await store.write({ ...status, agentId: "agent-10" });
    await writeFile(path.join(directory, "agent-1.pressure.json"), "{}");
    await store.remove("agent-1");
    expect(await readdir(directory)).toEqual(["agent-10.json"]);
  });

  it("survives concurrent writes for the same agent", async () => {
    const store = new StatusStore(directory);
    await Promise.all(
      Array.from({ length: 20 }, (_, index) =>
        store.write({ ...status, usage: { ...usage, usedTokens: index } }),
      ),
    );
    expect(await readdir(directory)).toEqual(["agent-1.json"]);
  });

  it("refuses agent IDs that would leave the directory", async () => {
    await new StatusStore(directory).write({ ...status, agentId: "../escape" });
    expect(await readdir(root)).toEqual([]);
  });
});
