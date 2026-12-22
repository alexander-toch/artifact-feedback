import { readFileSync, writeFileSync } from "node:fs";
import { gzipSync } from "node:zlib";
import { build } from "esbuild";

const browsers = {
  outdir: "dist/public",
  bundle: true,
  minify: true,
  charset: "utf8",
  format: "iife",
  target: ["chrome123", "firefox121", "safari17.5"],
};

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
    ...browsers,
  }),
  build({
    entryPoints: ["src/client/widget.ts"],
    ...browsers,
    alias: { "html2canvas-pro": "./scripts/empty.js" },
    inject: ["src/client/xhr.ts"],
    // Both only fail in a sandboxed page, unless the artifact brings a storage that forgets everything.
    define: { "navigator.locks": "undefined", localStorage: "undefined" },
    banner: { js: "/*! Licenses: /widget.js.LEGAL.txt */" },
  }),
]);

// @siteping/widget contains @medv/finder.
const licenses = ["@siteping/widget", "@medv/finder"].map(
  (name) => `${name}\n\n${readFileSync(`node_modules/${name}/LICENSE`, "utf8").trim()}\n`,
);
writeFileSync("dist/public/widget.js.LEGAL.txt", licenses.join("\n\n"));

const size = gzipSync(readFileSync("dist/public/widget.js"), { level: 9 }).length;
console.log(`dist/public/widget.js: ${(size / 1024).toFixed(1)} KB gzip`);
