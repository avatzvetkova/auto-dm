import { defineConfig } from "vitest/config";
import path from "node:path";
export default defineConfig({
  resolve: {
    alias: {
      "@ig": path.resolve(__dirname, "upstream/instagram-mcp/src"),
      "@": path.resolve(__dirname, "upstream/auto-dm/src"),
    },
  },
  test: { include: ["tests/**/*.test.ts"], testTimeout: 60000, hookTimeout: 60000, server: { deps: { inline: [/upstream/] } } },
});
