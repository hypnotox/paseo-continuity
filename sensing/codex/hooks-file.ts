import { type HookSpec, hookCommand } from "paseo-plugin-core/codex";

export const sensingHooks = {
  events: ["PostToolUse", "Stop"],
  runsScript: isSensingCommand,
} as const satisfies HookSpec;

/** Only the installer command and its older quoting variants belong to us. */
export function isSensingCommand(command: string | undefined, scriptPath: string): boolean {
  return (
    command === hookCommand(scriptPath) ||
    command === `node ${scriptPath}` ||
    command === `node "${scriptPath}"`
  );
}
