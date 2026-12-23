import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "vitest";
import { ConfigError, loadConfig } from "../src/config.ts";

const base = {
  PUBLIC_URL: "https://x.test/",
  PUBLISH_TOKEN: "t".repeat(32),
  SECRET: "s".repeat(32),
  BRAND_NAME: "Acme",
};

test("applies defaults and strips the trailing slash", () => {
  expect(loadConfig(base)).toMatchObject({
    publicUrl: "https://x.test",
    port: 8080,
    dataDir: "/data",
    maxUploadBytes: 25 * 1024 * 1024,
  });
});

test.each(["https://x.test/feedback", "https://x.test/feedback/", "https://x.test//"])(
  "rejects the path in %s",
  (url) => {
    expect(() => loadConfig({ ...base, PUBLIC_URL: url })).toThrow("PUBLIC_URL must not have a path");
  },
);

test("reads the optional settings", () => {
  const config = loadConfig({
    ...base,
    PUBLIC_URL: "http://localhost:3000/",
    REVIEW_PASSWORD: "hunter2",
    DATA_DIR: "/tmp/af",
    PORT: "3000",
    MAX_UPLOAD_MB: "2",
    EXPIRE_AFTER_DAYS: "30",
    BRAND_NAME: "Acme",
    BRAND_COLOR: "#0A1b2C",
    BRAND_LOGO: "data:image/png;base64,AAAA",
  });
  expect(config).toEqual({
    publicUrl: "http://localhost:3000",
    publishToken: base.PUBLISH_TOKEN,
    secret: base.SECRET,
    reviewPassword: "hunter2",
    dataDir: "/tmp/af",
    port: 3000,
    maxUploadBytes: 2 * 1024 * 1024,
    expireAfterDays: 30,
    brand: { name: "Acme", color: "#0A1b2C", logo: "data:image/png;base64,AAAA" },
  });
});

test("treats empty strings as unset", () => {
  const config = loadConfig({ ...base, REVIEW_PASSWORD: "", PORT: "", BRAND_LOGO: "" });
  expect(config.reviewPassword).toBeUndefined();
  expect(config.port).toBe(8080);
  expect(config.brand.logo).toBeUndefined();
  expect(() => loadConfig({ ...base, SECRET: "" })).toThrow("SECRET is required");
});

test("reports every missing value at once", () => {
  expect(() => loadConfig({})).toThrow(ConfigError);
  expect(() => loadConfig({})).toThrow(/PUBLIC_URL.*PUBLISH_TOKEN.*SECRET/s);
});

test("never echoes secret values", () => {
  expect(() => loadConfig({ ...base, PUBLISH_TOKEN: "leaky-token", SECRET: "leaky-secret" })).toThrow(
    expect.objectContaining({ message: expect.not.stringContaining("leaky") }),
  );
});

test.each([
  ["non-ASCII", "é".repeat(32)],
  ["a space", `${"t".repeat(16)} ${"t".repeat(16)}`],
  ["a control character", `${"t".repeat(16)}\u007f${"t".repeat(16)}`],
])("rejects a PUBLISH_TOKEN with %s, which a header cannot carry", (_, token) => {
  expect(() => loadConfig({ ...base, PUBLISH_TOKEN: token })).toThrow(/PUBLISH_TOKEN.*printable ASCII/);
});

test("accepts every printable ASCII character in PUBLISH_TOKEN", () => {
  const token = String.fromCharCode(...Array.from({ length: 94 }, (_, i) => 0x21 + i));
  expect(loadConfig({ ...base, PUBLISH_TOKEN: token }).publishToken).toBe(token);
});

test.each([
  ["PUBLISH_TOKEN", "short"],
  ["SECRET", "short"],
  ["PUBLIC_URL", "ftp://x"],
  ["PUBLIC_URL", "not a url"],
  ["PUBLIC_URL", "https://x.test/?a=1"],
  ["PORT", "65536"],
  ["MAX_UPLOAD_MB", "0"],
  ["MAX_UPLOAD_MB", "1.5"],
  ["EXPIRE_AFTER_DAYS", "-1"],
  ["BRAND_COLOR", "red"],
  ["BRAND_LOGO", "https://cdn.test/l.svg"],
  ["BRAND_LOGO", "/nonexistent/logo.svg"],
  ["BRAND_LOGO", "package.json"],
  ["PUBLIC_URL", "https://user:pass@x.test"],
  ["PUBLIC_URL", "https://user@x.test"],
  ["EXPIRE_AFTER_DAYS", "3651"],
  ["MAX_UPLOAD_MB", "501"],
  ["BRAND_LOGO", "data:image/bmp;base64,AAAA"],
  ["BRAND_LOGO", "data:image/svg+xml,<svg/>"],
  ["BRAND_LOGO", "data:image/png;base64,"],
  ["BRAND_LOGO", 'data:image/png;base64,AAAA"><script>'],
])("rejects %s=%j", (name, value) => {
  expect(() => loadConfig({ ...base, [name]: value })).toThrow(name);
});

test.each([
  ["PUBLISH_TOKEN", `${"leaky".repeat(8)}\n`],
  ["SECRET", ` ${"leaky".repeat(8)}`],
  ["REVIEW_PASSWORD", "leaky\n"],
])("rejects surrounding whitespace in %s without echoing it", (name, value) => {
  const load = () => loadConfig({ ...base, [name]: value });
  expect(load).toThrow(`${name} must not have leading or trailing whitespace`);
  expect(load).toThrow(expect.objectContaining({ message: expect.not.stringContaining("leaky") }));
});

test("accepts values at the upper bounds", () => {
  const logo = `data:image/webp;base64,${Buffer.alloc(256 * 1024).toString("base64")}`;
  expect(
    loadConfig({ ...base, EXPIRE_AFTER_DAYS: "3650", MAX_UPLOAD_MB: "500", BRAND_LOGO: logo }),
  ).toMatchObject({ expireAfterDays: 3650, maxUploadBytes: 500 * 1024 * 1024, brand: { logo } });
});

test("rejects a logo without a name, which would leave it without a text alternative", () => {
  const logo = "data:image/png;base64,AAAA";
  for (const BRAND_NAME of [undefined, "", "  "]) {
    expect(() => loadConfig({ ...base, BRAND_NAME, BRAND_LOGO: logo })).toThrow(
      "BRAND_NAME is required when BRAND_LOGO is set",
    );
  }
  expect(loadConfig({ ...base, BRAND_NAME: undefined }).brand.name).toBeUndefined();
});

test("rejects a logo data URI over 256 KB", () => {
  const logo = `data:image/png;base64,${Buffer.alloc(256 * 1024 + 1).toString("base64")}`;
  expect(() => loadConfig({ ...base, BRAND_LOGO: logo })).toThrow("BRAND_LOGO");
});

test("limits a logo file to 256 KB", () => {
  const dir = mkdtempSync(join(tmpdir(), "logo-"));
  try {
    const file = join(dir, "logo.png");
    writeFileSync(file, Buffer.alloc(256 * 1024));
    expect(loadConfig({ ...base, BRAND_LOGO: file }).brand.logo).toMatch(/^data:image\/png;base64,/);
    writeFileSync(file, Buffer.alloc(256 * 1024 + 1));
    expect(() => loadConfig({ ...base, BRAND_LOGO: file })).toThrow("BRAND_LOGO");
  } finally {
    rmSync(dir, { recursive: true });
  }
});

test("reads a logo file into a data URI", () => {
  const dir = mkdtempSync(join(tmpdir(), "logo-"));
  try {
    const file = join(dir, "logo.SVG");
    writeFileSync(file, "<svg/>");
    expect(loadConfig({ ...base, BRAND_LOGO: file }).brand.logo).toBe(
      `data:image/svg+xml;base64,${Buffer.from("<svg/>").toString("base64")}`,
    );
  } finally {
    rmSync(dir, { recursive: true });
  }
});

test("the README lists every variable, and no other", () => {
  const read = new Set<string>();
  const env = new Proxy({}, { get: (_, name) => void read.add(String(name)) });
  expect(() => loadConfig(env)).toThrow(ConfigError);

  const readme = readFileSync(new URL("../README.md", import.meta.url), "utf8");
  const listed = [...readme.matchAll(/^\| `([A-Z_]+)`/gm)].map(([, name]) => name);
  expect(listed.sort()).toEqual([...read].sort());
});
