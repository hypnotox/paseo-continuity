// OpenCode server plugin: counts a Paseo session's model steps and compactions for the Paseo
// plugin, and inserts a pressure line when a session's level changes.
import { recordActivity } from "../activity.ts";
import { recordHistory } from "../history.ts";
import { thresholdsFrom } from "../thresholds.ts";
import { readOpenCodeConfigs } from "./config.ts";
import { type ContextHookEvent, type OpenCodeHost, OpenCodeSensing } from "./sensing.ts";

/** A message of the outgoing model request, as the `context` hook lets plugins edit it. */
interface RequestMessage {
  readonly role: "system";
  readonly content: readonly { readonly type: "text"; readonly text: string }[];
}

/** The plugin context OpenCode passes to `setup`, narrowed to what this plugin uses. */
interface OpenCodePluginContext extends OpenCodeHost {
  readonly location: { readonly directory: string };
  readonly session: OpenCodeHost["session"] & {
    hook(
      name: "context",
      callback: (event: ContextHookEvent & { messages: RequestMessage[] }) => Promise<void>,
    ): Promise<unknown>;
  };
}

/** How long a model call may wait for sensing before it goes ahead without a line. */
const SENSING_TIMEOUT_MS = 5_000;

const warn = (message: string) => console.error(message);

/** The sensing result, or undefined once the time limit passes. */
async function withinTimeLimit<T>(
  work: (signal: AbortSignal) => Promise<T>,
): Promise<T | undefined> {
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<undefined>((resolve) => {
    timer = setTimeout(() => {
      controller.abort();
      warn("paseo-continuity: sensing timed out");
      resolve(undefined);
    }, SENSING_TIMEOUT_MS);
  });
  try {
    return await Promise.race([work(controller.signal), timeout]);
  } finally {
    clearTimeout(timer);
  }
}

export default {
  id: "paseo-continuity",
  async setup(ctx: OpenCodePluginContext): Promise<void> {
    const sensing = new OpenCodeSensing({
      host: ctx,
      recordReading: (key, reading) => recordHistory(key, [reading], warn),
      record: (key, observed) => recordActivity(key, observed, warn),
      thresholds: thresholdsFrom(process.env, warn),
      readConfigs: () => readOpenCodeConfigs(ctx.location.directory, process.env),
    });
    await ctx.session.hook("context", async (event) => {
      try {
        const line = await withinTimeLimit((signal) => sensing.beforeModelCall(event, signal));
        // Request-only: the instruction entry carries the line in history from the next call on.
        if (line !== undefined) {
          event.messages.push({ role: "system", content: [{ type: "text", text: line }] });
        }
      } catch (error) {
        // A sensing failure must never disturb the session, so it is reported and dropped.
        warn(`paseo-continuity: ${String(error)}`);
      }
    });
  },
};
