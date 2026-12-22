import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";

const read = (path) => readFileSync(path, "utf8");

function licenseOf(folder) {
  // Published without a license file, from the same repository as the widget.
  const from = folder.replace("@siteping/server", "@siteping/widget");
  const files = readdirSync(from).filter((file) => /^(licen[cs]e|notice|copying)/i.test(file));
  if (files.length === 0) throw new Error(`${folder} has no license file`);
  return files.map((file) => read(join(from, file)).trim()).join("\n\n");
}

const { packages } = JSON.parse(read("package-lock.json"));
const folders = Object.entries(packages)
  .filter(([path, { dev, optional, devOptional }]) => path && !dev && !optional && !devOptional)
  .map(([path]) => path);

const texts = [
  ...folders.map((folder) => `${folder.split("node_modules/").at(-1)}\n\n${licenseOf(folder)}`),
  read("dist/public/widget.js.LEGAL.txt").trim(),
  read("scripts/bundled-licenses.txt").trim(),
];
const result = `${texts.join("\n\n\n")}\n`;

const NAME = "((?:@[\\w.-]+/)?[\\w.-]+)";
const BLOCK = /Bundled license information:(.*?)\*\/\s*(?:$|\/\/#)/gs;
const ENTRY = new RegExp(`^\\s*${NAME}/.*\\.[cm]?js:$`, "gm");
const PNPM_PATH = /node_modules\/\.pnpm\/((?:@[\w.-]+\+)?[\w.-]+)@/g;

function namesIn(path) {
  const code = read(path);
  const names = [...code.matchAll(BLOCK)].flatMap(([, block]) => [...block.matchAll(ENTRY)]);
  const paths = [...code.matchAll(PNPM_PATH)];
  // The generated client comes without its source map, which is the only complete list of its contents.
  const map = `node_modules/@prisma/client/runtime/${basename(path)}.map`;
  const bundle = path.startsWith("generated/") && basename(dirname(path)) === "runtime";
  if (bundle && !existsSync(map)) {
    throw new Error(`${map} is missing, so the licenses of the packages in ${path} cannot be checked`);
  }
  const { sources } = bundle ? JSON.parse(read(map)) : { sources: [] };
  const mapped = sources.flatMap((source) => [
    ...source.matchAll(new RegExp(`node_modules/${NAME}/(?!.*node_modules/)`, "g")),
  ]);
  return [...names, ...paths, ...mapped].map(([, name]) => name.replace("+", "/"));
}

const covered = new Set(result.split("\n"));
const missing = new Set();
// The image has the generated client instead.
const shipped = folders.filter((folder) => folder !== "node_modules/@prisma/client");
for (const folder of ["generated", "dist", ...shipped]) {
  for (const file of readdirSync(folder, { recursive: true })) {
    if (!/\.[cm]?js$/.test(file)) continue;
    const path = join(folder, file);
    for (const name of namesIn(path)) if (!covered.has(name)) missing.add(`${name} (in ${path})`);
  }
}
if (missing.size > 0) {
  throw new Error(`Add the licenses of these to scripts/bundled-licenses.txt:\n${[...missing].join("\n")}`);
}
writeFileSync("THIRD_PARTY_LICENSES", result);
