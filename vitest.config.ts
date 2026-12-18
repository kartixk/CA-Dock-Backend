import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: ["src/**/*.test.ts"],
    globalSetup: ["src/tests/global-setup.ts"],
    fileParallelism: false,
    hookTimeout: 120_000,
  },
});
