import { defineConfig } from "vitest/config";
import path from "node:path";
export default defineConfig({
  resolve: {
    alias: {
      "@electric-sql/pglite": path.resolve(__dirname, "node_modules/@electric-sql/pglite"),
      "@ig": path.resolve(__dirname, "upstream/instagram-mcp/src"),
      "@": path.resolve(__dirname, "../src"),
    },
  },
  test: { include: ["tests/**/*.test.ts"], testTimeout: 60000, hookTimeout: 60000, server: { deps: { inline: [/upstream/, /\/src\//, /drizzle-orm/] } } },
});
