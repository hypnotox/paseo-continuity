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

/** The shell command that runs the installed script, quoted for a POSIX shell. */
export function hookCommand(scriptPath: string): string {
  return `node '${scriptPath.replaceAll("'", "'\\''")}'`;
}

type Document = Record<string, unknown>;

function postToolUseGroups(document: Document): unknown[] {
  const hooks = isRecord(document.hooks) ? document.hooks : {};
  const groups = hooks.PostToolUse;
  return Array.isArray(groups) ? groups : [];
}

function handlersOf(group: unknown): unknown[] {
  return isRecord(group) && Array.isArray(group.hooks) ? group.hooks : [];
}

/** Whether a handler runs the installed script, recognized by its path whatever the quoting. */
function runsScript(hook: unknown, scriptPath: string): boolean {
  return isRecord(hook) && typeof hook.command === "string" && hook.command.includes(scriptPath);
}

/** Every PostToolUse handler that runs the installed script. */
export function findSensingHooks(document: Document, scriptPath: string): HookPosition[] {
  const positions: HookPosition[] = [];
  for (const [group, entry] of postToolUseGroups(document).entries()) {
    for (const [handler, hook] of handlersOf(entry).entries()) {
      if (runsScript(hook, scriptPath)) positions.push({ group, handler });
    }
  }
  return positions;
}

function withGroups(document: Document, groups: unknown[]): Document {
  const hooks = isRecord(document.hooks) ? { ...document.hooks } : {};
  if (groups.length > 0) hooks.PostToolUse = groups;
  else delete hooks.PostToolUse;
  return { ...document, hooks };
}

export interface Installation {
  readonly document: Document;
  readonly position: HookPosition;
  readonly changed: boolean;
}

/**
 * The document with the sensing hook in place. An existing handler for the
 * script keeps its position, so its trust key stays the same, and is brought
 * to the current definition; otherwise a new group goes last, where it shifts
 * no other hook's position.
 */
export function withSensingHook(
  document: Document,
  scriptPath: string,
  command: string,
): Installation {
  const handler = sensingHandler(command);
  const groups = postToolUseGroups(document);
  const [existing] = findSensingHooks(document, scriptPath);
  if (existing === undefined) {
    const position = { group: groups.length, handler: 0 };
    return {
      document: withGroups(document, [...groups, { hooks: [handler] }]),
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
  return { document: withGroups(document, updated), position: existing, changed };
}

/**
 * The document without any handler for the script; groups left empty are
 * removed. Hooks after a removed group move up a position, and Codex asks
 * the user to review them again.
 */
export function withoutSensingHooks(document: Document, scriptPath: string): Document {
  const groups = postToolUseGroups(document).flatMap((entry) => {
    const kept = handlersOf(entry).filter((hook) => !runsScript(hook, scriptPath));
    if (kept.length === handlersOf(entry).length) return [entry];
    return kept.length === 0 ? [] : [{ ...(entry as Document), hooks: kept }];
  });
  return withGroups(document, groups);
}
