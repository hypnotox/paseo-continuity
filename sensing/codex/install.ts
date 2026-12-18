// Installs, updates, or removes the Codex sensing hook and its trust entry.
// Usage: npx -p github:hypnotox/paseo-continuity paseo-continuity-codex [--yes] [--remove]
import { randomUUID } from "node:crypto";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { createInterface } from "node:readline/promises";
import { fileURLToPath } from "node:url";
import { isRecord } from "../json.ts";
import { CodexAppServer } from "./app-server.ts";
import { codexHome } from "./config.ts";
import {
  findSensingHooks,
  hookCommand,
  isSensingCommand,
  SENSING_EVENTS,
  withoutSensingHooks,
  withSensingHook,
} from "./hooks-file.ts";

/** The bundled hook beside this script, which the install copies. */
const BUNDLED_HOOK = fileURLToPath(new URL("./codex-hook.mjs", import.meta.url));

/** Where the installed hook lives. The definition names this fixed path, so updates keep its trust. */
function installedHook(home: string): string {
  return path.join(home, "hooks", "paseo-continuity.mjs");
}

async function readHooksFile(file: string): Promise<Record<string, unknown>> {
  let text: string;
  try {
    text = await readFile(file, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return {};
    throw error;
  }
  const document: unknown = JSON.parse(text);
  if (!isRecord(document)) throw new Error(`${file} does not hold a JSON object`);
  return document;
}

/** Writes through a temporary file, so Codex never reads a half-written file. */
async function writeAtomically(file: string, content: string): Promise<void> {
  await mkdir(path.dirname(file), { recursive: true });
  const temporary = `${file}.${randomUUID()}.tmp`;
  await writeFile(temporary, content);
  await rename(temporary, file);
}

async function confirm(question: string, assumeYes: boolean): Promise<boolean> {
  if (assumeYes) return true;
  if (!process.stdin.isTTY) {
    throw new Error("confirmation needs a terminal; rerun with --yes to approve these changes");
  }
  const prompt = createInterface({ input: process.stdin, output: process.stdout });
  const answer = await prompt.question(`${question} [y/N] `);
  prompt.close();
  return /^y(es)?$/i.test(answer.trim());
}

async function withAppServer<T>(task: (server: CodexAppServer) => Promise<T>): Promise<T> {
  const server = await CodexAppServer.start(process.env);
  try {
    return await task(server);
  } finally {
    server.close();
  }
}

async function install(home: string, assumeYes: boolean): Promise<void> {
  const hooksFile = path.join(home, "hooks.json");
  const script = installedHook(home);
  const command = hookCommand(script);
  let document = await readHooksFile(hooksFile);
  const changedEvents: string[] = [];
  for (const event of SENSING_EVENTS) {
    const installation = withSensingHook(document, script, command, event);
    document = installation.document;
    if (installation.changed) changedEvents.push(event);
  }
  const events = SENSING_EVENTS.join(" and ");
  console.log(
    [
      "This will:",
      `- copy the sensing hook to ${script}`,
      changedEvents.length > 0
        ? `- add or update ${changedEvents.join(" and ")} hooks running \`${command}\` in ${hooksFile}`
        : `- keep its ${events} hooks in ${hooksFile}`,
      `- record your trust in those hooks in ${path.join(home, "config.toml")} through Codex`,
      "The hook reads Codex's session rollout and config.toml and inserts a notice when context pressure changes. Under Paseo it counts steps and compactions and saves context usage history locally.",
    ].join("\n"),
  );
  if (!(await confirm("Proceed?", assumeYes))) {
    console.log("Nothing changed.");
    return;
  }
  await writeAtomically(script, await readFile(BUNDLED_HOOK, "utf8"));
  if (changedEvents.length > 0) {
    await writeAtomically(hooksFile, `${JSON.stringify(document, null, 2)}\n`);
  }
  await withAppServer(async (server) => {
    // Found by their command, so the keys are whatever path spelling Codex itself uses.
    const hooks = (await server.userHooks(process.cwd())).filter(
      (listed) => listed.command === command,
    );
    if (!SENSING_EVENTS.every((event) => hooks.some((hook) => hook.event === event))) {
      throw new Error(
        `the hook script and ${hooksFile} are written, but Codex does not list all ${events} hooks, so they are not trusted; check ${hooksFile} and run this command again`,
      );
    }
    for (const hook of hooks) {
      if (hook.trustStatus !== "trusted") await server.trust(hook);
    }
  });
  console.log("Installed. New Codex sessions run the hook.");
}

async function remove(home: string, assumeYes: boolean): Promise<void> {
  const hooksFile = path.join(home, "hooks.json");
  const script = installedHook(home);
  const document = await readHooksFile(hooksFile);
  const count = SENSING_EVENTS.reduce(
    (total, event) => total + findSensingHooks(document, script, event).length,
    0,
  );
  console.log(
    [
      "This will:",
      `- remove ${count} hook(s) running ${script} from ${hooksFile}`,
      `- remove their trust entries from ${path.join(home, "config.toml")} through Codex`,
      `- delete ${script}`,
    ].join("\n"),
  );
  if (!(await confirm("Proceed?", assumeYes))) {
    console.log("Nothing changed.");
    return;
  }
  if (count > 0) {
    // Trust goes first: its keys name positions in hooks.json, which the rewrite changes.
    await withAppServer(async (server) => {
      const hooks = await server.userHooks(process.cwd());
      for (const hook of hooks) {
        if (isSensingCommand(hook.command, script)) await server.forget(hook.key);
      }
    });
    const remaining = withoutSensingHooks(document, script);
    await writeAtomically(hooksFile, `${JSON.stringify(remaining, null, 2)}\n`);
  }
  await rm(script, { force: true });
  console.log("Removed.");
}

async function main(): Promise<void> {
  const args = new Set(process.argv.slice(2));
  const unknown = [...args].filter((arg) => arg !== "--yes" && arg !== "--remove");
  if (unknown.length > 0) throw new Error(`unknown arguments: ${unknown.join(" ")}`);
  const home = path.resolve(codexHome(process.env));
  if (args.has("--remove")) await remove(home, args.has("--yes"));
  else await install(home, args.has("--yes"));
}

main().catch((error: unknown) => {
  console.error(`paseo-continuity: ${error instanceof Error ? error.message : String(error)}`);
  process.exitCode = 1;
});
