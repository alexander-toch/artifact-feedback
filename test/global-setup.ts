import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { TestProject } from "vitest/node";

declare module "vitest" {
  interface ProvidedContext {
    templateDir: string;
  }
}

export default function setup(project: TestProject) {
  execFileSync("node", ["scripts/build.mjs"], { stdio: ["ignore", "ignore", "inherit"] });
  const templateDir = mkdtempSync(join(tmpdir(), "af-test-"));
  execFileSync("npx", ["prisma", "migrate", "deploy", "--schema", "prisma/sqlite/schema.prisma"], {
    env: {
      ...process.env,
      CHECKPOINT_DISABLE: "1",
      DATABASE_URL: `file:${join(templateDir, "artifacts.db")}`,
    },
    stdio: ["ignore", "ignore", "inherit"],
  });
  project.provide("templateDir", templateDir);
  return () => rmSync(templateDir, { recursive: true, force: true });
}
