import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { type OmpSensingInput, resolveOmpUsage, senseOmp } from "../sensing/omp/sensing.ts";

describe("resolveOmpUsage", () => {
  it("prefers breakdown and uses the lower of thresholdTokens and contextWindow", () => {
    expect(
      resolveOmpUsage(
        { contextWindow: 1_000_000, usedTokens: 200_000, thresholdTokens: 690_000 },
        { tokens: 190_000, contextWindow: 1_000_000 },
      ),
    ).toEqual({ usedTokens: 200_000, limitTokens: 690_000 });

    expect(
      resolveOmpUsage(
        { contextWindow: 200_000, usedTokens: 150_000, thresholdTokens: 250_000 },
        undefined,
      ),
    ).toEqual({ usedTokens: 150_000, limitTokens: 200_000 });
  });

  it("uses contextWindow when auto-compaction is off (thresholdTokens absent)", () => {
    expect(resolveOmpUsage({ contextWindow: 200_000, usedTokens: 140_000 }, undefined)).toEqual({
      usedTokens: 140_000,
      limitTokens: 200_000,
    });
  });

  it("falls back field-by-field to getContextUsage", () => {
    expect(resolveOmpUsage(undefined, { tokens: 150_000, contextWindow: 200_000 })).toEqual({
      usedTokens: 150_000,
      limitTokens: 200_000,
    });

    expect(
      resolveOmpUsage(
        { usedTokens: 150_000, contextWindow: 0, thresholdTokens: 0 },
        { tokens: 150_000, contextWindow: 200_000 },
      ),
    ).toEqual({ usedTokens: 150_000, limitTokens: 200_000 });
  });

  it("returns undefined for non-positive or missing token readings", () => {
    expect(resolveOmpUsage(undefined, undefined)).toBeUndefined();
    expect(
      resolveOmpUsage({ usedTokens: 0, contextWindow: 0, thresholdTokens: 0 }, undefined),
    ).toBeUndefined();
    expect(
      resolveOmpUsage({ usedTokens: Number.NaN, contextWindow: 200_000 }, undefined),
    ).toBeUndefined();
  });
});

describe("senseOmp", () => {
  const ompPressureNotice = (input: OmpSensingInput) => senseOmp(input)?.notice;
  it("stays silent at low pressure and for subagents", () => {
    expect(
      ompPressureNotice({
        agent: { kind: "main" },
        breakdown: { contextWindow: 200_000, usedTokens: 50_000, thresholdTokens: 170_000 },
        activeTools: ["compact_session"],
      }),
    ).toBeUndefined();

    expect(
      ompPressureNotice({
        agent: { kind: "sub" },
        breakdown: { contextWindow: 200_000, usedTokens: 160_000, thresholdTokens: 170_000 },
        activeTools: ["compact_session"],
      }),
    ).toBeUndefined();
  });

  it("targets tools when compact_session or handoff_session is active, and user otherwise", () => {
    const withTools = ompPressureNotice({
      agent: { kind: "main" },
      breakdown: { contextWindow: 200_000, usedTokens: 150_000, thresholdTokens: 170_000 },
      activeTools: ["read", "compact_session", "handoff_session"],
    });
    expect(withTools).toContain("pressure=critical");
    expect(withTools).toContain("compact_session");
    expect(withTools).toContain("context-limit=~170000");

    const withoutTools = ompPressureNotice({
      agent: { kind: "main" },
      breakdown: { contextWindow: 200_000, usedTokens: 150_000, thresholdTokens: 170_000 },
      activeTools: ["read", "bash"],
    });
    expect(withoutTools).toContain("pressure=critical");
    expect(withoutTools).toContain("ask the user to run /compact");
  });

  it("does not emit false critical when breakdown returns zeros", () => {
    expect(
      ompPressureNotice({
        agent: { kind: "main" },
        breakdown: { contextWindow: 0, usedTokens: 0, thresholdTokens: 0 },
        activeTools: ["compact_session"],
      }),
    ).toBeUndefined();
  });
});

describe("the bundled omp extension", () => {
  it("counts each model call and compaction of a Paseo agent's main session", async () => {
    const home = await mkdtemp(path.join(tmpdir(), "paseo-continuity-omp-"));
    const saved = { HOME: process.env.HOME, PASEO_AGENT_ID: process.env.PASEO_AGENT_ID };
    process.env.HOME = home;
    process.env.PASEO_AGENT_ID = "agent-1";
    try {
      const modulePath = new URL("../dist/omp-extension.mjs", import.meta.url).href;
      type Handler = (event: object, ctx: { agent?: { kind?: string } }) => Promise<unknown>;
      const { default: register } = (await import(modulePath)) as {
        default: (pi: { on: (event: string, handler: Handler) => void }) => void;
      };
      const handlers = new Map<string, Handler>();
      register({ on: (event, handler) => handlers.set(event, handler) });
      const main = {
        agent: { kind: "main" },
        getContextBreakdown: async () => ({
          contextWindow: 200000,
          thresholdTokens: 140000,
          usedTokens: 22000,
        }),
      };
      await handlers.get("context")?.({ messages: [] }, main);
      await handlers.get("context")?.({ messages: [] }, { agent: { kind: "sub" } });
      const compaction = { compactionEntry: { timestamp: "2026-12-10T10:00:00.000Z" } };
      await handlers.get("session_compact")?.(compaction, main);
      const file = path.join(home, ".cache", "paseo-continuity", "counts", "agent-1.json");
      const counts = JSON.parse(await readFile(file, "utf8"));
      expect(counts.steps.total).toBe(1);
      const data = await readFile(
        path.join(home, ".cache", "paseo-continuity", "history", "agent-1.jsonl"),
        "utf8",
      );
      expect(
        data
          .trim()
          .split("\n")
          .map((line): unknown => JSON.parse(line)),
      ).toEqual([
        [expect.any(Number), 22000, 140000, "low"],
        [Date.parse("2026-12-10T10:00:00.000Z"), "compaction"],
      ]);
      expect(counts.compactions).toEqual({
        total: 1,
        recent: [Date.parse("2026-12-10T10:00:00.000Z")],
      });
    } finally {
      process.env.HOME = saved.HOME;
      if (saved.PASEO_AGENT_ID === undefined) delete process.env.PASEO_AGENT_ID;
      else process.env.PASEO_AGENT_ID = saved.PASEO_AGENT_ID;
      await rm(home, { recursive: true, force: true });
    }
  });

  it("injects a transient custom message on elevated pressure and stays silent at low", async () => {
    const modulePath = new URL("../dist/omp-extension.mjs", import.meta.url).href;
    const { default: register } = (await import(modulePath)) as {
      default: (pi: {
        on: (
          event: string,
          handler: (
            event: { messages: readonly unknown[] },
            ctx: {
              agent?: { kind?: string };
              getContextBreakdown?: () => Promise<{
                contextWindow?: number;
                usedTokens?: number;
                thresholdTokens?: number;
              }>;
              getContextUsage?: () => { tokens?: number; contextWindow?: number };
            },
          ) => Promise<{ messages: unknown[] } | undefined>,
        ) => void;
        getActiveTools: () => string[];
      }) => void;
    };

    let handler:
      | ((
          event: { messages: readonly unknown[] },
          ctx: {
            agent?: { kind?: string };
            getContextBreakdown?: () => Promise<{
              contextWindow?: number;
              usedTokens?: number;
              thresholdTokens?: number;
            }>;
            getContextUsage?: () => { tokens?: number; contextWindow?: number };
          },
        ) => Promise<{ messages: unknown[] } | undefined>)
      | undefined;

    let activeToolsCalledAtLoad = false;
    let activeTools = ["read", "compact_session"];
    let loaded = false;
    register({
      on(event, fn) {
        if (event === "context") handler = fn;
      },
      getActiveTools() {
        if (!loaded) activeToolsCalledAtLoad = true;
        return activeTools;
      },
    });
    loaded = true;
    expect(activeToolsCalledAtLoad).toBe(false);
    if (handler === undefined) throw new Error("expected context handler");

    const baseMessages = [{ role: "user", content: "hello" }];

    // Low pressure -> untouched (undefined)
    const lowResult = await handler(
      { messages: baseMessages },
      {
        agent: { kind: "main" },
        getContextBreakdown: async () => ({
          contextWindow: 200_000,
          usedTokens: 20_000,
          thresholdTokens: 170_000,
        }),
      },
    );
    expect(lowResult).toBeUndefined();

    // Critical pressure -> appends transient custom message without mutating input array
    const highResult = await handler(
      { messages: baseMessages },
      {
        agent: { kind: "main" },
        getContextBreakdown: async () => ({
          contextWindow: 200_000,
          usedTokens: 150_000,
          thresholdTokens: 170_000,
        }),
      },
    );
    expect(baseMessages).toHaveLength(1);
    expect(highResult?.messages).toHaveLength(2);
    const injected = highResult?.messages[1] as {
      role: string;
      customType: string;
      content: string;
      display: boolean;
    };
    expect(injected.role).toBe("custom");
    expect(injected.customType).toBe("paseo-continuity-pressure");
    expect(injected.display).toBe(false);
    expect(injected.content).toContain("pressure=critical");
    expect(injected.content).toContain("compact_session");

    // Outside Paseo (no compact_session) -> user advice
    activeTools = ["read"];
    const userResult = await handler(
      { messages: baseMessages },
      {
        agent: { kind: "main" },
        getContextBreakdown: async () => ({
          contextWindow: 200_000,
          usedTokens: 150_000,
          thresholdTokens: 170_000,
        }),
      },
    );
    const userInjected = userResult?.messages[1] as { content: string } | undefined;
    expect(userInjected?.content).toContain("ask the user to run /compact");

    // Errors in breakdown fall back to getContextUsage when available and never throw
    const fallbackResult = await handler(
      { messages: baseMessages },
      {
        agent: { kind: "main" },
        getContextBreakdown: async () => {
          throw new Error("boom");
        },
        getContextUsage: () => ({ tokens: 180_000, contextWindow: 200_000 }),
      },
    );
    expect((fallbackResult?.messages[1] as { content: string } | undefined)?.content).toContain(
      "pressure=critical",
    );

    const failedResult = await handler(
      { messages: baseMessages },
      {
        agent: { kind: "main" },
        getContextBreakdown: async () => {
          throw new Error("boom");
        },
      },
    );
    expect(failedResult).toBeUndefined();
  });
});
