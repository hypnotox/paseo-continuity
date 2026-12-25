import { expect, it } from "vitest";
import marketplace from "../.claude-plugin/marketplace.json" with { type: "json" };
import claude from "../.claude-plugin/plugin.json" with { type: "json" };
import pkg from "../package.json" with { type: "json" };
import agy from "../plugin.json" with { type: "json" };

it("keeps the harness and marketplace releases aligned with the package", () => {
  const { name, version } = pkg;
  expect(agy.version).toBe(version);
  expect(claude.version).toBe(version);
  expect(marketplace.plugins).toContainEqual(expect.objectContaining({ name, version }));
});
