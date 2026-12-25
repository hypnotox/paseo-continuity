import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { PluginServerContext } from "@getpaseo/plugin/server";
import { connectRuntime, type Daemon } from "paseo-plugin-core/runtime";
import { expect, it, vi } from "vitest";
import contribute from "../index.server.ts";
import { STATUS_DIRECTORY } from "../shared/status.ts";

type Open = (event: unknown, context: unknown) => Promise<unknown>;

it("joins the runtime without losing continuity tools or their status file", async ({
  onTestFinished,
}) => {
  const opens = new Set<Open>();
  const cleanup = contribute({
    handle() {},
    addHook(name: string, handler: Open) {
      if (name === "agent.open.before") opens.add(handler);
      return () => opens.delete(handler);
    },
  } as unknown as PluginServerContext);
  onTestFinished(cleanup);

  // The observer can use the same empty feature module as Continuity.
  const installation = { path: process.cwd() };
  const plugins = { "hypnotox-continuity": installation, observer: installation };
  const release = vi.fn();
  const paseo = {
    hosts: { list: async () => ({ self: { serverId: "continuity-test" } }) },
    config: { get: async () => ({ config: { plugins } }) },
    agents: {
      subscribe: () => release,
      list: async () => ({ entries: [], pageInfo: { hasMore: false } }),
    },
  };
  const request = {
    agentId: "probe",
    purpose: "interactive",
    metadata: {},
    provider: "codex",
    tools: [],
  };
  let opened: unknown;
  for (const open of opens) {
    const result = await open({ request }, { paseo });
    if (result !== undefined) opened = result;
  }
  expect(opened).toMatchObject({
    tools: [{ name: "compact_session" }, { name: "handoff_session" }],
  });
  const file = join(homedir(), ...STATUS_DIRECTORY, "probe.json");
  await vi.waitFor(() =>
    expect(JSON.parse(readFileSync(file, "utf8"))).toEqual({ agentId: "probe" }),
  );
  const observer = await connectRuntime({ id: "observer", paseo: paseo as unknown as Daemon });
  onTestFinished(() => observer.close());
  expect(observer.status().leader).toBe("hypnotox-continuity");
  await cleanup();
  expect(observer.status().participants).toEqual(["observer"]);
  expect(release).toHaveBeenCalledOnce();
  expect(existsSync(file)).toBe(false);
});
