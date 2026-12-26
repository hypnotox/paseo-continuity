import { fileURLToPath } from "node:url";
import { withPackedPlugin } from "harness-tooling/testing";
import { expect, it } from "vitest";
import pkg from "../package.json" with { type: "json" };

it("pins core to a commit tarball so OpenCode skips Git dependency preparation", () => {
  expect(pkg.dependencies["paseo-plugin-core"]).toMatch(
    /^https:\/\/codeload\.github\.com\/hypnotox\/paseo-plugin-core\/tar\.gz\/[0-9a-f]{40}$/,
  );
});

it("requires versioned Claude manifests and a lockfile", () => {
  expect(pkg.harnessTooling).toEqual({ claude: "versioned", lockfile: true });
});

it("ships the OpenCode server, omp extension and Codex installer with its hook", async () => {
  expect(pkg.omp.extensions).toContain("./dist/omp-extension.mjs");
  expect(pkg.bin["paseo-continuity-codex"]).toBe("dist/codex-install.mjs");
  const root = fileURLToPath(new URL("..", import.meta.url));
  await withPackedPlugin(root, async ({ files, probe }) => {
    expect(files).toContain("dist/omp-extension.mjs");
    expect(files).toContain(pkg.bin["paseo-continuity-codex"]);
    expect(files).toContain("dist/codex-hook.mjs");
    expect(await probe("console.log(JSON.stringify([plugin.id, typeof plugin.setup]))")).toEqual([
      "paseo-continuity",
      "function",
    ]);
  });
});
