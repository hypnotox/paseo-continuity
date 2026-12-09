import type { PluginHooks } from "@getpaseo/plugin/server";
import { describe, expect, it } from "vitest";
import { readCreation, recordCreation } from "../server/creation.ts";

type CreateRequest = PluginHooks["agent.create.before"]["request"];

const request = (config: Partial<CreateRequest["config"]>): CreateRequest => ({
  config: { provider: "claude", cwd: "/work", ...config },
  metadata: { other: 1, "paseo-continuity.predecessor": "old-agent" },
  workspaceId: null,
});

describe("creation settings", () => {
  it("stores the settings a successor inherits and reads them back", () => {
    const settings = {
      systemPrompt: "be terse",
      mcpServers: { docs: { type: "http" as const, url: "https://example.test/mcp" } },
      toolPolicy: { preapproved: [] },
    };
    const result = recordCreation(request(settings));
    expect(result.metadata?.other).toBe(1);
    expect(result.metadata?.["paseo-continuity.predecessor"]).toBe("old-agent");
    expect(readCreation(result.metadata)).toEqual(settings);
  });

  it("leaves a request without such settings unchanged", () => {
    const plain = request({});
    expect(recordCreation(plain)).toBe(plain);
    expect(readCreation(plain.metadata)).toEqual({});
  });
});
