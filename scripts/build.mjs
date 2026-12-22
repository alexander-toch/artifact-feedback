import { readdirSync, readFileSync, writeFileSync } from "node:fs";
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

const licensesOf = (names) => {
  const texts = names.map((name) => {
    // Published without a license file, from the same repository as the widget.
    const folder = `node_modules/${name === "@siteping/server" ? "@siteping/widget" : name}`;
    const files = readdirSync(folder).filter((file) => /^(licen[cs]e|notice|copying)/i.test(file));
    if (files.length === 0) throw new Error(`${name} has no license file`);
    return [name, ...files.map((file) => readFileSync(`${folder}/${file}`, "utf8").trim())].join("\n\n");
  });
  return `${texts.join("\n\n\n")}\n`;
};

// @siteping/widget contains @medv/finder.
const inWidget = ["@siteping/widget", "@medv/finder"];
writeFileSync("dist/public/widget.js.LEGAL.txt", licensesOf(inWidget));

const { packages } = JSON.parse(readFileSync("package-lock.json", "utf8"));
const production = Object.entries(packages)
  .filter(([path, { dev, optional, devOptional }]) => path && !dev && !optional && !devOptional)
  .map(([path]) => path.replace("node_modules/", ""));
writeFileSync("dist/THIRD_PARTY_LICENSES", licensesOf([...production, ...inWidget]));

const size = gzipSync(readFileSync("dist/public/widget.js"), { level: 9 }).length;
console.log(`dist/public/widget.js: ${(size / 1024).toFixed(1)} KB gzip`);
