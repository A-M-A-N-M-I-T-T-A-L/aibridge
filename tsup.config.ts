import { defineConfig } from "tsup";

export default defineConfig([
  {
    entry: ["src/index.ts", "src/cli.ts", "src/gateway/index.ts"],
    format: ["esm"],
    dts: { entry: ["src/index.ts", "src/gateway/index.ts"] },
    splitting: true,
    sourcemap: true,
    clean: true,
    target: "node20",
    external: ["playwright"],
    shims: { "import.meta.url": true },
  },
]);
