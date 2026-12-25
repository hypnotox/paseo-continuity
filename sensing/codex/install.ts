// Installs, updates, or removes the Codex sensing hook and its trust entry.
// Usage: npx -p github:hypnotox/paseo-continuity paseo-continuity-codex [--yes] [--remove]

import { errorMessage } from "paseo-plugin-core";
import { runCodexInstaller } from "paseo-plugin-core/codex";
import { sensingHooks } from "./hooks-file.ts";

runCodexInstaller({
  ...sensingHooks,
  id: "paseo-continuity",
  bundle: new URL("./codex-hook.mjs", import.meta.url),
  description:
    "The hook reads Codex's session rollout and config.toml and inserts a notice when context pressure changes. Under Paseo it counts steps and compactions and saves context usage history locally.",
}).catch((error: unknown) => {
  console.error(`paseo-continuity: ${errorMessage(error)}`);
  process.exitCode = 1;
});
