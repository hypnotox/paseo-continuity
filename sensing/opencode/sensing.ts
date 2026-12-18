import type { CountsKey } from "../../shared/activity.ts";
import { type AdviceAudience, pressureResetNotice } from "../../shared/advice.ts";
import type { ContinuityToolName } from "../../shared/guidance.ts";
import type { Reading } from "../../shared/history.ts";
import type { Thresholds } from "../../shared/pressure.ts";
import { type PressureState, parsePressureState } from "../../shared/pressure-state.ts";
import type { Observed } from "../activity.ts";
import { sense } from "../sense.ts";
import {
  mergeCompactionSettings,
  type OpenCodeModelLimit,
  openCodeCompactionPoint,
} from "./compaction-point.ts";
import { readOpenCodeCompactions, readOpenCodeMessages } from "./transcript.ts";

/** A model as OpenCode's session and catalog APIs name it. */
interface ModelRef {
  readonly providerID: string;
  readonly id: string;
}

/** The parts of OpenCode's `context` hook event that sensing reads. */
export interface ContextHookEvent {
  readonly sessionID: string;
  readonly model: ModelRef;
  readonly tools: Readonly<Record<string, unknown>>;
}

/** The parts of OpenCode's plugin context that sensing uses; tests substitute it. */
export interface OpenCodeHost {
  readonly session: {
    get(input: { sessionID: string }): Promise<{ readonly parentID?: string | undefined }>;
    context(input: { sessionID: string }): Promise<readonly unknown[]>;
    readonly instructions: {
      readonly entry: {
        put(input: { sessionID: string; key: string; value: string }): Promise<void>;
      };
    };
  };
  readonly model: {
    list(): Promise<{
      readonly data: readonly (ModelRef & { readonly limit: OpenCodeModelLimit })[];
    }>;
  };
  readonly storage: {
    get(key: string): Promise<unknown>;
    set(key: string, value: unknown): Promise<void>;
  };
}

export interface SensingOptions {
  readonly host: OpenCodeHost;
  /** Records a Paseo session's activity for the Paseo plugin. */
  readonly record: (key: CountsKey, observed: Observed) => Promise<void>;
  readonly recordReading: (key: CountsKey, reading: Reading) => Promise<void>;
  readonly thresholds: Thresholds;
  /** OpenCode's configuration documents, lowest precedence first. */
  readonly readConfigs: () => Promise<readonly unknown[]>;
}

/** The instruction entry that carries the latest pressure line. */
export const ENTRY_KEY = "paseo-continuity-pressure";

/** Paseo's OpenCode bridge exposes its tools, compact_session among them, as `paseo_<name>`. */
const CONTINUITY_TOOL = `paseo_${"compact_session" satisfies ContinuityToolName}`;

const stateKey = (sessionID: string) => `pressure/${sessionID}`;

/**
 * Pressure sensing for one OpenCode plugin instance, run from the `context`
 * hook before each model call of a main session. A level change becomes the
 * session's instruction entry, which OpenCode stores in history and
 * announces from the next model call on; the caller adds the line to the
 * current call too, so it arrives one call sooner. OpenCode's compaction
 * keeps the most recent messages verbatim, the last pressure line often
 * among them, so a compaction that clears an announced level puts a reset
 * line in its place.
 */
export class OpenCodeSensing {
  private readonly options: SensingOptions;
  /** Sessions already checked for a parent, and whether they have one. */
  private readonly subagents = new Map<string, boolean>();
  /** Slow reads can be superseded, but a started instruction and state write must finish together. */
  private readonly latest = new Map<string, symbol>();
  private readonly writes = new Map<string, Promise<void>>();

  constructor(options: SensingOptions) {
    this.options = options;
  }

  /** The line to add to this model call, when the level changed or a compaction reset it. */
  async beforeModelCall(
    event: ContextHookEvent,
    signal?: AbortSignal,
  ): Promise<string | undefined> {
    const { sessionID } = event;
    const pass = Symbol();
    this.latest.set(sessionID, pass);
    const current = () => !signal?.aborted && this.latest.get(sessionID) === pass;
    try {
      return await this.measure(event, current);
    } finally {
      if (this.latest.get(sessionID) === pass) this.latest.delete(sessionID);
    }
  }

  private async measure(
    event: ContextHookEvent,
    current: () => boolean,
  ): Promise<string | undefined> {
    const at = Date.now();
    const { sessionID } = event;
    if (await this.isSubagent(sessionID)) return undefined;
    const { host } = this.options;
    const counts: CountsKey | undefined =
      CONTINUITY_TOOL in event.tools ? { kind: "opencode", sessionId: sessionID } : undefined;
    // The hook itself is a step, even if the session read fails or times out.
    if (counts) await this.options.record(counts, { steps: [at] });
    if (!current()) return undefined;
    const messages = await host.session.context({ sessionID });
    if (!current()) return undefined;
    if (counts) {
      const compactions = readOpenCodeCompactions(messages);
      if (compactions.length) await this.options.record(counts, { compactions });
    }
    const transcript = readOpenCodeMessages(messages);
    const key = stateKey(sessionID);
    const audience: AdviceAudience = counts ? "tools" : "user";
    const limitTokens =
      transcript.usage === undefined ? undefined : await this.limitFor(event.model);
    await this.writes.get(sessionID);
    if (!current()) return undefined;
    const before = parsePressureState(await host.storage.get(key));
    if (!current()) return undefined;
    const result = sense({
      state: before,
      transcript,
      status: undefined,
      audience,
      limitTokens,
      thresholds: this.options.thresholds,
    });
    if (counts && result.reading) {
      await this.options.recordReading(counts, result.reading);
      if (!current()) return undefined;
    }
    const line = result.notice ?? (result.cleared ? pressureResetNotice() : undefined);
    if (!changed(before, result.state)) return line;
    const writing = this.publish(sessionID, line, result.state);
    this.writes.set(
      sessionID,
      writing.catch(() => {}),
    );
    try {
      await writing;
      return current() ? line : undefined;
    } finally {
      this.writes.delete(sessionID);
    }
  }

  private async publish(
    sessionID: string,
    line: string | undefined,
    state: PressureState,
  ): Promise<void> {
    const { host } = this.options;
    // Put first: a failed put then repeats the line on the next call instead of losing it.
    if (line !== undefined) {
      await host.session.instructions.entry.put({ sessionID, key: ENTRY_KEY, value: line });
    }
    await host.storage.set(stateKey(sessionID), state);
  }

  /** A subagent's session: the pressure and the tools belong to the main session. */
  private async isSubagent(sessionID: string): Promise<boolean> {
    const known = this.subagents.get(sessionID);
    if (known !== undefined) return known;
    const info = await this.options.host.session.get({ sessionID });
    const subagent = info.parentID !== undefined;
    this.subagents.set(sessionID, subagent);
    return subagent;
  }

  /** Where OpenCode compacts this model on its own, or undefined when its limits are unknown. */
  private async limitFor(model: ModelRef): Promise<number | undefined> {
    const [catalog, configs] = await Promise.all([
      this.options.host.model.list(),
      this.options.readConfigs(),
    ]);
    const entry = catalog.data.find(
      (candidate) => candidate.providerID === model.providerID && candidate.id === model.id,
    );
    if (entry === undefined) return undefined;
    return openCodeCompactionPoint(entry.limit, mergeCompactionSettings(configs));
  }
}

function changed(before: PressureState, after: PressureState): boolean {
  return before.level !== after.level || before.compactedAt !== after.compactedAt;
}
