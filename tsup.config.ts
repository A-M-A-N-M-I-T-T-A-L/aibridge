import { defineConfig } from "tsup";

export default defineConfig([
  {
    entry: ["src/index.ts", "src/cli.ts", "src/gateway/index.ts", "src/control/index.ts"],
    format: ["esm"],
    dts: { entry: ["src/index.ts", "src/gateway/index.ts", "src/control/index.ts"] },
    splitting: true,
    sourcemap: true,
    clean: true,
    target: "node20",
    external: ["playwright", "ink", "react", "ws"],
    shims: { "import.meta.url": true },
  },
]);
