import { isRecord } from "../json.ts";

/** Where a handler sits in `hooks.json`; Codex keys a hook's trust by this position. */
export interface HookPosition {
  readonly group: number;
  readonly handler: number;
}

/** The sensing hook's handler definition. Changing any field makes Codex ask for review again. */
function sensingHandler(command: string): Record<string, unknown> {
  // A hung hook would hold up the model; Codex's own default is ten minutes.
  return { type: "command", command, timeout: 10 };
}

function posixQuote(value: string): string {
  return `'${value.replaceAll("'", "'\\''")}'`;
}

/** The shell command that runs the installed script, quoted for a POSIX shell. */
export function hookCommand(scriptPath: string): string {
  return `node ${posixQuote(scriptPath)}`;
}

/** Only the installer command and its older quoting variants belong to us. */
export function isSensingCommand(command: string | undefined, scriptPath: string): boolean {
  return (
    command === hookCommand(scriptPath) ||
    command === `node ${scriptPath}` ||
    command === `node "${scriptPath}"`
  );
}

type Document = Record<string, unknown>;

/**
 * The events the sensing hook runs on: after each tool call it senses
 * pressure and counts activity, and at the end of a turn it counts the last
 * response, which no tool call follows.
 */
export const SENSING_EVENTS = ["PostToolUse", "Stop"] as const;

export type SensingEvent = (typeof SENSING_EVENTS)[number];

function eventGroups(document: Document, event: SensingEvent): unknown[] {
  const hooks = isRecord(document.hooks) ? document.hooks : {};
  const groups = hooks[event];
  return Array.isArray(groups) ? groups : [];
}

function handlersOf(group: unknown): unknown[] {
  return isRecord(group) && Array.isArray(group.hooks) ? group.hooks : [];
}

/** Whether a handler runs the installed script, recognized by its path whatever the quoting. */
function runsScript(hook: unknown, scriptPath: string): boolean {
  return (
    isRecord(hook) && typeof hook.command === "string" && isSensingCommand(hook.command, scriptPath)
  );
}

/** Every handler for an event that runs the installed script. */
export function findSensingHooks(
  document: Document,
  scriptPath: string,
  event: SensingEvent,
): HookPosition[] {
  const positions: HookPosition[] = [];
  for (const [group, entry] of eventGroups(document, event).entries()) {
    for (const [handler, hook] of handlersOf(entry).entries()) {
      if (runsScript(hook, scriptPath)) positions.push({ group, handler });
    }
  }
  return positions;
}

function withGroups(document: Document, event: SensingEvent, groups: unknown[]): Document {
  const hooks = isRecord(document.hooks) ? { ...document.hooks } : {};
  if (groups.length > 0) hooks[event] = groups;
  else delete hooks[event];
  return { ...document, hooks };
}

export interface Installation {
  readonly document: Document;
  readonly position: HookPosition;
  readonly changed: boolean;
}

/**
 * The document with the sensing hook in place for an event. An existing
 * handler for the script keeps its position, so its trust key stays the
 * same, and is brought to the current definition; otherwise a new group goes
 * last, where it shifts no other hook's position.
 */
export function withSensingHook(
  document: Document,
  scriptPath: string,
  command: string,
  event: SensingEvent,
): Installation {
  const handler = sensingHandler(command);
  const groups = eventGroups(document, event);
  const [existing] = findSensingHooks(document, scriptPath, event);
  if (existing === undefined) {
    const position = { group: groups.length, handler: 0 };
    return {
      document: withGroups(document, event, [...groups, { hooks: [handler] }]),
      position,
      changed: true,
    };
  }
  const group = groups[existing.group] as Document;
  const handlers = [...handlersOf(group)];
  const changed = JSON.stringify(handlers[existing.handler]) !== JSON.stringify(handler);
  handlers[existing.handler] = handler;
  const updated = groups.map((entry, index) =>
    index === existing.group ? { ...group, hooks: handlers } : entry,
  );
  return { document: withGroups(document, event, updated), position: existing, changed };
}

/**
 * The document without any handler for the script on any sensing event;
 * groups left empty are removed. Hooks after a removed group move up a
 * position, and Codex asks the user to review them again.
 */
export function withoutSensingHooks(document: Document, scriptPath: string): Document {
  return SENSING_EVENTS.reduce((current, event) => {
    const groups = eventGroups(current, event).flatMap((entry) => {
      const kept = handlersOf(entry).filter((hook) => !runsScript(hook, scriptPath));
      if (kept.length === handlersOf(entry).length) return [entry];
      return kept.length === 0 ? [] : [{ ...(entry as Document), hooks: kept }];
    });
    return withGroups(current, event, groups);
  }, document);
}
