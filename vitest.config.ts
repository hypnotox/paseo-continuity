import { defineConfig } from "vitest/config";

// Collect only this checkout's tests: effort worktrees under .awf/ hold
// full copies of the repository and would otherwise run twice.
export default defineConfig({
  test: {
    include: ["tests/**/*.test.ts"],
    setupFiles: ["tests/setup.ts"],
  },
});
