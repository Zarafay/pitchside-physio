import { defineConfig } from "vitest/config";
// Only maintained tests belong to the suite. Local staging copies must not run.
export default defineConfig({
  test: {
    include: [
      "tests/**/*.test.ts",
      "apps/*/tests/**/*.test.ts",
      "packages/*/tests/**/*.test.ts",
    ],
  },
});
