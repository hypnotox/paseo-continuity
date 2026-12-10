import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll } from "vitest";

// Tests run inside harness sessions under Paseo. Without this, code that reads
// the agent's environment would write counts and state into the real home.
for (const name of Object.keys(process.env)) {
  if (name.startsWith("PASEO_")) delete process.env[name];
}
const home = mkdtempSync(path.join(tmpdir(), "paseo-continuity-test-home-"));
process.env.HOME = home;
afterAll(() => rmSync(home, { recursive: true, force: true }));
