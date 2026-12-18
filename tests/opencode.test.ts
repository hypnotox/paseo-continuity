import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { isRecord, parseJsonc } from "../sensing/json.ts";
import {
  mergeCompactionSettings,
  openCodeCompactionPoint,
  openCodeWindow,
} from "../sensing/opencode/compaction-point.ts";
import { readOpenCodeConfigs } from "../sensing/opencode/config.ts";
import { ENTRY_KEY, type OpenCodeHost, OpenCodeSensing } from "../sensing/opencode/sensing.ts";
import { readOpenCodeMessages } from "../sensing/opencode/transcript.ts";
import { pressureResetNotice } from "../shared/advice.ts";
import { DEFAULT_THRESHOLDS } from "../shared/pressure.ts";

const LOW = {
  medium: { fraction: 0.99, tokens: 3_000 },
  high: { fraction: 0.99, tokens: 6_000 },
  critical: { fraction: 0.99, tokens: 9_000 },
};

const noSettings = { auto: undefined, buffer: undefined };
const configured = (buffer: unknown) => mergeCompactionSettings([{ compaction: { buffer } }]);

describe("openCodeCompactionPoint", () => {
  it("measures the input limit capped at the context limit", () => {
    expect(openCodeWindow({ context: 200_000, input: 160_000 })).toBe(160_000);
    expect(openCodeWindow({ context: 100_000, input: 160_000 })).toBe(100_000);
    expect(openCodeWindow({ context: 1_000_000 })).toBe(1_000_000);
    expect(openCodeWindow({ context: 0 })).toBeUndefined();
  });

  it("keeps 15% of the window free by default, at least 16K from a 32K window up", () => {
    expect(openCodeCompactionPoint({ context: 1_000_000 }, noSettings)).toBe(850_000);
    expect(openCodeCompactionPoint({ context: 100_000 }, noSettings)).toBe(84_000);
    expect(openCodeCompactionPoint({ context: 20_000 }, noSettings)).toBe(17_000);
  });

  it("follows a configured share or token count, ignoring a count that fills the window", () => {
    const limit = { context: 200_000, input: 160_000 };
    expect(openCodeCompactionPoint(limit, configured("20%"))).toBe(128_000);
    expect(openCodeCompactionPoint(limit, configured(30_000))).toBe(130_000);
    expect(openCodeCompactionPoint(limit, configured(160_000))).toBe(136_000);
  });

  it("uses the window when automatic compaction is off", () => {
    const settings = mergeCompactionSettings([{ compaction: { auto: false, buffer: "20%" } }]);
    expect(openCodeCompactionPoint({ context: 1_000_000 }, settings)).toBe(1_000_000);
  });

  it("lets later documents override each valid field, buffer beating its older name", () => {
    const limit = { context: 1_000_000 };
    const settings = mergeCompactionSettings([
      { compaction: { auto: false, buffer: "10%" } },
      { compaction: { reserved: 20_000, buffer: "25%" } },
      { compaction: { buffer: "150%", auto: "no" } },
      "not a document",
    ]);
    expect(settings.auto).toBe(false);
    expect(openCodeCompactionPoint(limit, { ...settings, auto: undefined })).toBe(750_000);
  });
});

describe("readOpenCodeConfigs", () => {
  let scratch: string;
  /** Writes a configuration whose buffer marks where the document came from. */
  const write = async (file: string, buffer: string) => {
    await mkdir(path.dirname(file), { recursive: true });
    await writeFile(file, `// ${buffer}\n{ "compaction": { "buffer": "${buffer}", }, }`);
  };
  /** The buffers of the documents this test wrote, in the order they were read. */
  const order = (documents: readonly unknown[], written: readonly string[]) =>
    documents
      .map((document) =>
        isRecord(document) && isRecord(document.compaction)
          ? document.compaction.buffer
          : undefined,
      )
      .filter((buffer): buffer is string => typeof buffer === "string" && written.includes(buffer));

  beforeEach(async () => {
    scratch = await mkdtemp(path.join(tmpdir(), "paseo-continuity-opencode-"));
  });

  afterEach(async () => {
    await rm(scratch, { recursive: true, force: true });
  });

  it("parses JSONC comments, trailing commas, and a byte order mark outside strings", () => {
    const text = '\uFEFF{\n  // note\n  "a": "x // y, }", /* block */\n  "b": [1, 2,],\n}';
    expect(parseJsonc(text)).toEqual({ a: "x // y, }", b: [1, 2] });
    expect(parseJsonc("{ invalid")).toBeUndefined();
  });

  it("orders global, project, .opencode, inline, and system documents by precedence", async () => {
    const project = path.join(scratch, "repo", "app");
    await write(path.join(scratch, "xdg", "opencode", "opencode.jsonc"), "11%");
    await write(path.join(scratch, "custom.json"), "12%");
    await write(path.join(scratch, "repo", ".opencode", "opencode.json"), "15%");
    await write(path.join(scratch, "repo", "opencode.json"), "13%");
    await write(path.join(project, "opencode.jsonc"), "14%");
    await write(path.join(scratch, "system", "opencode.json"), "17%");
    const env = {
      XDG_CONFIG_HOME: path.join(scratch, "xdg"),
      OPENCODE_CONFIG: path.join(scratch, "custom.json"),
      OPENCODE_CONFIG_CONTENT: '{ "compaction": { "buffer": "16%" } }',
    };
    const written = ["11%", "12%", "13%", "14%", "15%", "16%", "17%"];
    const documents = await readOpenCodeConfigs(project, env, path.join(scratch, "system"));
    expect(order(documents, written)).toEqual(written);
  });

  it("honors a moved global directory and disabled project files", async () => {
    const project = path.join(scratch, "repo");
    await write(path.join(scratch, "xdg", "opencode", "opencode.json"), "21%");
    await write(path.join(scratch, "moved", "opencode.json"), "22%");
    await write(path.join(project, "opencode.json"), "23%");
    const env = {
      XDG_CONFIG_HOME: path.join(scratch, "xdg"),
      OPENCODE_CONFIG_DIR: path.join(scratch, "moved"),
      OPENCODE_DISABLE_PROJECT_CONFIG: "true",
    };
    const documents = await readOpenCodeConfigs(project, env, path.join(scratch, "none"));
    expect(order(documents, ["21%", "22%", "23%"])).toEqual(["22%"]);
  });
});

describe("readOpenCodeMessages", () => {
  const assistant = (completed: number, input: number) => ({
    type: "assistant",
    time: { created: completed - 100, completed },
    tokens: { input, output: 10, reasoning: 5, cache: { read: 1_000, write: 0 } },
  });

  it("reads the last assistant message's usage, counting cached input", () => {
    const reading = readOpenCodeMessages([
      { type: "user", time: { created: 1 } },
      assistant(200, 100),
      assistant(300, 500),
    ]);
    expect(reading).toEqual({
      usage: { usedTokens: 1_515, observedAt: 300 },
      compactedAt: undefined,
    });
  });

  it("records a completed compaction without taking its tokens as usage", () => {
    const compaction = {
      type: "compaction",
      status: "completed",
      time: { created: 400 },
      tokens: { input: 90_000, output: 2_000, reasoning: 0, cache: { read: 0, write: 0 } },
    };
    expect(readOpenCodeMessages([compaction])).toEqual({ usage: undefined, compactedAt: 400 });
    expect(readOpenCodeMessages([compaction, assistant(500, 100)]).compactedAt).toBe(400);
  });
});

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

interface FakeHost extends OpenCodeHost {
  readonly entries: Map<string, string>;
  messages: unknown[];
}

function fakeHost(options: { parentID?: string } = {}): FakeHost {
  const storage = new Map<string, unknown>();
  const entries = new Map<string, string>();
  const host: FakeHost = {
    entries,
    messages: [],
    session: {
      get: async () => ({ parentID: options.parentID }),
      context: async () => host.messages,
      instructions: {
        entry: {
          put: async ({ key, value }) => void entries.set(key, value),
        },
      },
    },
    model: {
      list: async () => ({
        data: [{ providerID: "opencode", id: "m", limit: { context: 200_000, input: 160_000 } }],
      }),
    },
    storage: {
      get: async (key) => storage.get(key),
      set: async (key, value) => void storage.set(key, value),
    },
  };
  return host;
}

const step = (completed: number, input: number) => ({
  type: "assistant",
  time: { created: completed - 1, completed },
  tokens: { input, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
});

const call = (tools: Record<string, unknown> = {}) => ({
  sessionID: "ses_1",
  model: { providerID: "opencode", id: "m" },
  tools,
});

describe("OpenCodeSensing", () => {
  const sensing = (host: OpenCodeHost) =>
    new OpenCodeSensing({
      host,
      recordReading: async () => {},
      record: async () => {},
      thresholds: LOW,
      readConfigs: async () => [],
    });

  it("announces a level change once, in the call and the instruction entry", async () => {
    const host = fakeHost();
    const subject = sensing(host);
    host.messages = [step(10, 2_000)];
    expect(await subject.beforeModelCall(call())).toBeUndefined();
    host.messages = [step(10, 2_000), step(20, 7_000)];
    const notice = await subject.beforeModelCall(call());
    expect(notice).toContain("tokens=~7000; context-limit=~136000");
    expect(notice).toContain("pressure=high");
    expect(notice).not.toContain("/compact");
    expect(host.entries.get(ENTRY_KEY)).toBe(notice);
    expect(await subject.beforeModelCall(call())).toBeUndefined();
  });

  it("advises the continuity tools when Paseo provides them", async () => {
    const host = fakeHost();
    host.messages = [step(10, 9_500)];
    const notice = await sensing(host).beforeModelCall(call({ paseo_compact_session: {} }));
    expect(notice).toContain("compact_session");
  });

  it("supersedes the last line after a compaction, which keeps recent messages", async () => {
    const host = fakeHost();
    const subject = sensing(host);
    host.messages = [step(10, 9_500)];
    expect(await subject.beforeModelCall(call())).toContain("pressure=critical");
    host.messages = [{ type: "compaction", status: "completed", time: { created: 30 } }];
    expect(await subject.beforeModelCall(call())).toBe(pressureResetNotice());
    expect(host.entries.get(ENTRY_KEY)).toBe(pressureResetNotice());
    expect(await subject.beforeModelCall(call())).toBeUndefined();
    host.messages.push(step(40, 6_500));
    expect(await subject.beforeModelCall(call())).toContain("pressure=high");
  });

  it("discards a late lookup instead of restoring pressure after compaction", async () => {
    const host = fakeHost();
    const subject = sensing(host);
    host.messages = [step(10, 7_000)];
    await subject.beforeModelCall(call());
    const catalog = await host.model.list();
    const delayed = deferred<typeof catalog>();
    const started = deferred<void>();
    vi.spyOn(host.model, "list").mockImplementationOnce(() => {
      started.resolve();
      return delayed.promise;
    });
    host.messages = [step(20, 9_500)];
    const pending = subject.beforeModelCall(call());
    await started.promise;
    host.messages = [{ type: "compaction", status: "completed", time: { created: 30 } }];
    expect(await subject.beforeModelCall(call())).toBe(pressureResetNotice());
    delayed.resolve(catalog);
    expect(await pending).toBeUndefined();
    expect(host.entries.get(ENTRY_KEY)).toBe(pressureResetNotice());
    expect(await host.storage.get("pressure/ses_1")).toEqual({ level: "low", compactedAt: 30 });
  });

  it("orders a reset after an instruction write already in flight", async () => {
    const host = fakeHost();
    const subject = sensing(host);
    const put = host.session.instructions.entry.put;
    const writing = deferred<void>();
    const resume = deferred<void>();
    vi.spyOn(host.session.instructions.entry, "put").mockImplementationOnce(async (input) => {
      writing.resolve();
      await resume.promise;
      return put(input);
    });
    host.messages = [step(20, 9_500)];
    const pending = subject.beforeModelCall(call());
    await writing.promise;
    host.messages = [{ type: "compaction", status: "completed", time: { created: 30 } }];
    const reset = subject.beforeModelCall(call());
    await new Promise<void>((resolve) => setImmediate(resolve));
    resume.resolve();
    await pending;
    expect(await reset).toBe(pressureResetNotice());
    expect(host.entries.get(ENTRY_KEY)).toBe(pressureResetNotice());
    expect(await host.storage.get("pressure/ses_1")).toEqual({ level: "low", compactedAt: 30 });
  });

  it("ignores the kept messages that a compaction carries over", async () => {
    const host = fakeHost();
    const subject = sensing(host);
    host.messages = [step(10, 9_500)];
    await subject.beforeModelCall(call());
    // OpenCode keeps recent messages verbatim after the compaction record, with older stamps.
    host.messages = [
      { type: "compaction", status: "completed", time: { created: 30 } },
      step(10, 9_500),
    ];
    expect(await subject.beforeModelCall(call())).toBe(pressureResetNotice());
    expect(await subject.beforeModelCall(call())).toBeUndefined();
  });

  it("measures against the compaction point from OpenCode's configuration", async () => {
    const host = fakeHost();
    host.messages = [step(10, 100_000)];
    const subject = new OpenCodeSensing({
      host,
      recordReading: async () => {},
      record: async () => {},
      thresholds: DEFAULT_THRESHOLDS,
      readConfigs: async () => [{ compaction: { buffer: "50%" } }],
    });
    // 100,000 of the 80,000 left by a 50% buffer on a 160,000 window.
    expect(await subject.beforeModelCall(call())).toContain("context-limit=~80000");
  });

  it("stays silent after a compaction when no level was announced", async () => {
    const host = fakeHost();
    host.messages = [{ type: "compaction", status: "completed", time: { created: 30 } }];
    expect(await sensing(host).beforeModelCall(call())).toBeUndefined();
  });

  it("records each model call of a Paseo session as a step, with its compactions", async () => {
    const host = fakeHost();
    const steps: unknown[] = [];
    const compactions: number[] = [];
    const subject = new OpenCodeSensing({
      host,
      recordReading: async () => {},
      record: async (key, observed) => {
        expect(key).toEqual({ kind: "opencode", sessionId: "ses_1" });
        steps.push(...(observed.steps ?? []));
        compactions.push(...(observed.compactions ?? []));
      },
      thresholds: LOW,
      readConfigs: async () => [],
    });
    host.messages = [{ type: "compaction", status: "completed", time: { created: 30 } }];
    await subject.beforeModelCall(call({ paseo_compact_session: {} }));
    // Without Paseo's tools neither kind should be recorded.
    await subject.beforeModelCall(call());
    expect(steps).toEqual([expect.any(Number)]);
    expect(compactions).toEqual([30]);
  });

  it("leaves subagent sessions alone", async () => {
    const host = fakeHost({ parentID: "ses_parent" });
    host.messages = [step(10, 9_500)];
    expect(await sensing(host).beforeModelCall(call())).toBeUndefined();
    expect(host.entries.size).toBe(0);
  });

  it("measures tokens alone for a model the catalog does not list", async () => {
    const host = fakeHost();
    host.messages = [step(10, 300_000)];
    const subject = new OpenCodeSensing({
      host,
      recordReading: async () => {},
      record: async () => {},
      thresholds: DEFAULT_THRESHOLDS,
      readConfigs: async () => [],
    });
    const notice = await subject.beforeModelCall({
      ...call(),
      model: { providerID: "x", id: "y" },
    });
    expect(notice).toContain("context-limit=unknown; pressure=medium");
  });
});

/** The default export OpenCode loads from the package's `./server` entry. */
interface BundledPlugin {
  readonly id: string;
  setup(ctx: object): Promise<void>;
}

describe("the bundled OpenCode plugin", () => {
  let scratch: string;

  beforeEach(async () => {
    scratch = await mkdtemp(path.join(tmpdir(), "paseo-continuity-opencode-"));
    vi.stubEnv("XDG_CONFIG_HOME", scratch);
    vi.stubEnv("HOME", scratch);
    vi.stubEnv("PASEO_CONTINUITY_THRESHOLDS", JSON.stringify(LOW));
  });

  const activity = async () => {
    const file = path.join(scratch, ".cache", "paseo-continuity", "counts", "opencode-ses_1.json");
    return JSON.parse(await readFile(file, "utf8"));
  };

  afterEach(async () => {
    vi.unstubAllEnvs();
    await rm(scratch, { recursive: true, force: true });
  });

  it("adds the line to the outgoing request from its context hook", async () => {
    // The committed bundle, which `npm run bundle:check` keeps fresh, is what OpenCode loads.
    const bundle = new URL("../dist/opencode-plugin.mjs", import.meta.url).href;
    const { default: plugin }: { default: BundledPlugin } = await import(bundle);
    expect(plugin.id).toBe("paseo-continuity");
    const host = fakeHost();
    host.messages = [step(10, 7_000)];
    let hook: ((event: object) => Promise<void>) | undefined;
    await plugin.setup({
      ...host,
      location: { directory: scratch },
      session: {
        ...host.session,
        hook: async (name: string, callback: (event: object) => Promise<void>) => {
          if (name === "context") hook = callback;
        },
      },
    });
    const event = { ...call({ paseo_compact_session: {} }), messages: [] as { role: string }[] };
    await hook?.(event);
    expect(event.messages).toEqual([
      { role: "system", content: [{ type: "text", text: host.entries.get(ENTRY_KEY) }] },
    ]);
    expect(JSON.stringify(event.messages)).toContain("pressure=high");
    const file = path.join(
      scratch,
      ".cache",
      "paseo-continuity",
      "history",
      "opencode-ses_1.jsonl",
    );
    expect(JSON.parse(await readFile(file, "utf8"))).toEqual([10, 7000, 136000, "high"]);
  });

  it("expires a slow lookup before it can commit a pressure change", async () => {
    const bundle = new URL("../dist/opencode-plugin.mjs", import.meta.url).href;
    const { default: plugin }: { default: BundledPlugin } = await import(bundle);
    const host = fakeHost();
    host.messages = [step(10, 9_500)];
    const pending = deferred<readonly unknown[]>();
    const started = deferred<void>();
    let hook!: (event: object) => Promise<void>;
    await plugin.setup({
      ...host,
      location: { directory: scratch },
      session: {
        ...host.session,
        context: () => {
          started.resolve();
          return pending.promise;
        },
        hook: async (_name: string, callback: typeof hook) => {
          hook = callback;
        },
      },
    });
    const event = { ...call({ paseo_compact_session: {} }), messages: [] };
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    try {
      const startedAt = Date.now();
      const done = hook(event);
      await started.promise;
      await vi.advanceTimersByTimeAsync(5000);
      await done;
      expect(errors).toHaveBeenCalledWith(expect.stringContaining("timed out"));
      expect(await activity()).toMatchObject({ steps: { total: 1, recent: [startedAt] } });
      pending.resolve([{ type: "compaction", status: "completed", time: { created: 30 } }]);
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(await host.storage.get("pressure/ses_1")).toBeUndefined();
      expect(event.messages).toEqual([]);
    } finally {
      vi.useRealTimers();
      errors.mockRestore();
    }
  });

  it("leaves the request unchanged and logs when sensing fails", async () => {
    const bundle = new URL("../dist/opencode-plugin.mjs", import.meta.url).href;
    const { default: plugin }: { default: BundledPlugin } = await import(bundle);
    const host = fakeHost();
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    let hook: ((event: object) => Promise<void>) | undefined;
    await plugin.setup({
      ...host,
      location: { directory: scratch },
      session: {
        ...host.session,
        context: async () => {
          throw new Error("session store unavailable");
        },
        hook: async (_name: string, callback: (event: object) => Promise<void>) => {
          hook = callback;
        },
      },
    });
    const event = { ...call({ paseo_compact_session: {} }), messages: [] as object[] };
    await hook?.(event);
    expect(event.messages).toEqual([]);
    expect(errors).toHaveBeenCalledWith("paseo-continuity: Error: session store unavailable");
    errors.mockRestore();
    expect(await activity()).toMatchObject({ steps: { total: 1 } });
  });
});
