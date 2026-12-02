import { createRequire } from "node:module";
import { dirname } from "node:path";
import { defineConfig } from "vitest/config";

// Stand in for the plugin host using the test renderer's React peer.
const rendererRequire = createRequire(import.meta.resolve("react-dom"));

export default defineConfig({
  resolve: {
    alias: {
      react: dirname(rendererRequire.resolve("react/package.json")),
    },
  },
  test: {
    include: ["tests/**/*.spec.ts"],
    environment: "node",
  },
});
