import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";

const protocolSrc = fileURLToPath(new URL("./packages/protocol/src/", import.meta.url));

export default defineConfig({
  resolve: {
    alias: [
      // subpath exports (`@pi-hub/protocol/version`, `/status`) map to their source files
      { find: /^@pi-hub\/protocol\/(.+)$/, replacement: `${protocolSrc}$1.ts` },
      { find: /^@pi-hub\/protocol$/, replacement: `${protocolSrc}index.ts` },
    ],
  },
  test: {
    include: ["packages/*/test/**/*.test.ts", "packages/*/src/**/*.test.ts"],
  },
});
