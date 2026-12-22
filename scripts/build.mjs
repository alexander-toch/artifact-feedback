import { build } from "esbuild";

await Promise.all([
  build({
    entryPoints: ["src/server.ts"],
    outfile: "dist/server.js",
    bundle: true,
    packages: "external",
    external: ["../generated/*"],
    platform: "node",
    format: "esm",
    target: "node22",
  }),
  build({
    entryPoints: ["src/client/review.ts", "src/client/review.css"],
    outdir: "dist/public",
    bundle: true,
    minify: true,
    format: "iife",
    target: ["chrome123", "firefox121", "safari17.5"],
  }),
]);
