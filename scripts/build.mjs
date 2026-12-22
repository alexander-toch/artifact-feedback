import { build } from "esbuild";

await build({
  entryPoints: ["src/server.ts"],
  outfile: "dist/server.js",
  bundle: true,
  packages: "external",
  external: ["../generated/*"],
  platform: "node",
  format: "esm",
  target: "node22",
});
