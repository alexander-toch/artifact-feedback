import { createHash } from "node:crypto";
import { once } from "node:events";
import { Readable } from "node:stream";
import { buffer } from "node:stream/consumers";
import { pipeline } from "node:stream/promises";
import { Worker } from "node:worker_threads";
import { constants, createGzip, gunzipSync, gzipSync } from "node:zlib";
import { type Header, pack } from "tar-stream";
import { describe, expect, test, vi } from "vitest";
import { Artifacts, type FileInfo, type StoredFile } from "../src/artifacts.ts";
import { findWarnings, packTar, parseUpload } from "../src/upload.ts";
import { testDb } from "./helpers.ts";

type Entry = Partial<Header> & { name: string; content?: string | Uint8Array; pax?: Record<string, string> };

const LIMIT = 1_000_000;
const COMPRESSED_SLACK = 10 * 1024 * 1024;
const RAW_SLACK = 32 * 1024 * 1024;

async function tarball(entries: Entry[]) {
  const tar = pack();
  for (const { content = "", ...header } of entries) tar.entry(header, Buffer.from(content));
  tar.finalize();
  return buffer(tar);
}

const targz = async (entries: Entry[]) => gzipSync(await tarball(entries));

// pack() cannot write a global PAX header.
function globalPax(records: Record<string, string>) {
  const lines = Object.entries(records).map(([key, value]) => {
    const rest = ` ${key}=${value}\n`;
    let length = rest.length;
    while (String(length).length + rest.length !== length) length = String(length).length + rest.length;
    return length + rest;
  });
  const data = Buffer.from(lines.join(""));
  const header = Buffer.alloc(512);
  header.write("PaxHeader");
  header.write(`${data.length.toString(8).padStart(11, "0")} `, 124);
  header.write("g", 156);
  header.write("ustar\u000000", 257);
  header.fill(" ", 148, 156);
  const sum = header.reduce((a, b) => a + b, 0);
  header.write(`${sum.toString(8).padStart(6, "0")}\0 `, 148);
  return Buffer.concat([header, data, Buffer.alloc((512 - (data.length % 512)) % 512)]);
}

const keys = (count: number, prefix = "k") =>
  Object.fromEntries(Array.from({ length: count }, (_, i) => [`${prefix}${i}`, "1"]));

function source(bytes: Uint8Array) {
  const state = { offset: 0, cancelled: false };
  const stream = new ReadableStream<Uint8Array>({
    pull(controller) {
      if (state.offset >= bytes.length) return controller.close();
      controller.enqueue(bytes.slice(state.offset, state.offset + 16 * 1024));
      state.offset += 16 * 1024;
    },
    cancel() {
      state.cancelled = true;
    },
  });
  return { stream, state };
}

const parse = (contentType: string, bytes: string | Uint8Array, maxBytes = LIMIT) =>
  parseUpload(contentType, source(Buffer.from(bytes)).stream, maxBytes);

const unpack = async (entries: Entry[], maxBytes = LIMIT) =>
  parse("application/gzip", await targz(entries), maxBytes);

const index = { name: "index.html", content: "<p>hi</p>" };
const paths = (files: StoredFile[]) => files.map((f) => f.path);
const rejects = (promise: Promise<unknown>, status: number, message: RegExp = /./) =>
  expect(promise).rejects.toMatchObject({
    name: "UploadError",
    status,
    message: expect.stringMatching(message),
  });

describe("single HTML file", () => {
  test("text/html becomes index.html", async () => {
    const [file, ...rest] = await parse("text/html", "<p>grün</p>");
    expect(rest).toEqual([]);
    expect(file.path).toBe("index.html");
    expect(file.contentType).toBe("text/html; charset=utf-8");
    expect(Buffer.from(file.data).toString()).toBe("<p>grün</p>");
  });

  test("accepts parameters and any letter case in the content type", async () => {
    expect(paths(await parse("Text/HTML; charset=utf-8", "<p>"))).toEqual(["index.html"]);
    expect(paths(await parse("application/x-gzip", await targz([index])))).toEqual(["index.html"]);
  });

  test("applies the limit and stops reading", async () => {
    const { stream, state } = source(Buffer.alloc(200_000, "a"));
    await rejects(parseUpload("text/html", stream, 20_000), 413);
    expect(state.cancelled).toBe(true);
    expect(state.offset).toBeLessThan(200_000);
  });

  test("accepts exactly the limit", async () => {
    expect(await parse("text/html", "abcd", 4)).toHaveLength(1);
  });

  test("returns the body without a second copy, and the store accepts it", async () => {
    const body = Buffer.from(`<a href="/x">ü</a>${"abc".repeat(200_000)}`);
    const files = await parse("text/html", body);
    expect((files[0].data.buffer as ArrayBuffer & { resizable: boolean }).resizable).toBe(true);
    expect(files[0].data.byteLength).toBe(body.length);
    expect(findWarnings(files)).toHaveLength(1);

    const artifacts = new Artifacts(await testDb());
    const { id } = await artifacts.create("t", files);
    const [info] = await artifacts.files(id, 1);
    const stored = await buffer(Readable.from(artifacts.read(info)));
    expect(stored.equals(body)).toBe(true);
    expect(info.hash).toBe(createHash("sha256").update(body).digest("hex"));
  });

  test.each(["text/html", "application/gzip"])("rejects an empty %s body", async (type) => {
    await rejects(parse(type, ""), 422);
  });
});

test("other content types: 415, and the body is cancelled", async () => {
  for (const type of ["application/zip", "text/plain", "", "constructor"]) {
    const { stream, state } = source(Buffer.from("x"));
    await rejects(parseUpload(type, stream, LIMIT), 415);
    expect(state.cancelled).toBe(true);
  }
});

describe("tar archive", () => {
  test("unpacks a folder with content types", async () => {
    const types = {
      "index.html": "text/html; charset=utf-8",
      "a/old.HTM": "text/html; charset=utf-8",
      "a/subtitles.vtt": "text/vtt; charset=utf-8",
      "a/style.css": "text/css; charset=utf-8",
      "a/app.js": "text/javascript; charset=utf-8",
      "a/mod.mjs": "text/javascript; charset=utf-8",
      "a/i.svg": "image/svg+xml; charset=utf-8",
      "a/P.PNG": "image/png",
      "a/f.woff2": "font/woff2",
      "a/d.json": "application/json; charset=utf-8",
      "a/w.wasm": "application/wasm",
      "a/x.bin": "application/octet-stream",
      "a/x.constructor": "application/octet-stream",
      "a/js": "application/octet-stream",
    };
    const files = await unpack([
      { name: "a/", type: "directory" },
      ...Object.keys(types).map((name) => ({ name, content: name })),
      { name: "empty.txt" },
    ]);
    expect(Object.fromEntries(files.map((f) => [f.path, f.contentType]))).toEqual({
      ...types,
      "empty.txt": "text/plain; charset=utf-8",
    });
    for (const file of files) {
      expect(Buffer.from(file.data).toString()).toBe(file.path === "empty.txt" ? "" : file.path);
    }
  });

  test("keeps content intact across many chunks", async () => {
    const content = Buffer.from(Array.from({ length: 300_000 }, (_, i) => i % 251));
    const [, big] = await unpack([index, { name: "big.bin", content }]);
    expect(createHash("sha256").update(big.data).digest("hex")).toBe(
      createHash("sha256").update(content).digest("hex"),
    );
  });

  test("macOS tar: strips ./ and drops ._*, .DS_Store and __MACOSX at any depth", async () => {
    const files = await unpack([
      { name: "./", type: "directory" },
      { name: "./._index.html", content: "junk" },
      { name: "./index.html", content: "<p>" },
      { name: "./.DS_Store", content: "junk" },
      { name: "./a/._b.js", content: "junk" },
      { name: "./a/.DS_Store", content: "junk" },
      { name: "./a/__MACOSX/c", content: "junk" },
      { name: "__MACOSX/._index.html", content: "junk" },
      { name: "./a/b.js", content: "1" },
      { name: "./.well-known/x", content: "1" },
    ]);
    expect(paths(files)).toEqual(["index.html", "a/b.js", ".well-known/x"]);
  });

  test("stores paths in NFC and treats NFD and NFC as the same file", async () => {
    const files = await unpack([index, { name: "u\u0308ber.txt" }]);
    expect(paths(files)).toEqual(["index.html", "\u00fcber.txt"]);
    await rejects(unpack([index, { name: "u\u0308.txt" }, { name: "\u00fc.txt" }]), 422, /twice/);
  });

  test("index.html one level down: 422 names the folder", async () => {
    const result = unpack([{ name: "dist/assets/index.html" }, { name: "dist/index.html" }]);
    await rejects(result, 422, /dist\/index\.html.*tar czf - -C dist \./s);
  });

  test("quotes a folder name that the shell would interpret", async () => {
    await rejects(unpack([{ name: "my $(x)'s/index.html" }]), 422, /-C 'my \$\(x\)'\\''s' \./);
  });

  test("no index.html: 422", async () => {
    await rejects(unpack([{ name: "page.html" }]), 422, /index\.html/);
    await rejects(unpack([]), 422, /index\.html/);
  });

  test.each(["../x", "/etc/x", "a/../../x", "a/./b", "a//b", "a\\b", "a\nb", "a\u0085b"])(
    "rejects path %j",
    async (name) => {
      await rejects(unpack([index, { name }]), 422, /path/);
    },
  );

  test("rejects a NUL byte in a pax path", async () => {
    await rejects(unpack([index, { name: "x", pax: { path: "a\0b" } }]), 422);
  });

  test.each(["symlink", "link", "character-device", "block-device", "fifo"] as const)(
    "rejects a %s",
    async (type) => {
      await rejects(unpack([index, { name: "x", type, linkname: "index.html" }]), 422, /regular file/);
    },
  );

  test("rejects sparse files, whose data is not the file content", async () => {
    await rejects(
      unpack([index, { name: "x", content: "1", pax: { "GNU.sparse.major": "1" } }]),
      422,
      /sparse/,
    );
  });

  test("rejects paths over 400 characters", async () => {
    expect(await unpack([index, { name: "a".repeat(400) }])).toHaveLength(2);
    await rejects(unpack([index, { name: "a".repeat(401) }]), 422, /400/);
  });

  test("rejects two entries with the same path", async () => {
    await rejects(unpack([index, { name: "./index.html" }]), 422, /twice/);
  });

  test.each([
    ["a", "a/b"],
    ["a/b/c", "a"],
    ["x/a/b", "x/a"],
  ])("rejects %s together with %s", async (first, second) => {
    await rejects(unpack([index, { name: first }, { name: "a.txt" }, { name: second }]), 422, /folder/);
  });

  test("rejects a PAX header with more than 100 keys, also on skipped entries", async () => {
    for (const name of ["x", "._x"]) {
      await rejects(unpack([index, { name, pax: keys(101) }]), 422, /PAX/);
    }
    await rejects(unpack([index, { name: "d/", type: "directory", pax: keys(101) }]), 422, /PAX/);
    // pack() adds a path record of its own.
    expect(await unpack([index, { name: "x", pax: keys(99) }])).toHaveLength(2);
  });

  test("rejects a large global PAX header before any entry carries it", async () => {
    const body = gzipSync(Buffer.concat([globalPax(keys(101)), await tarball([index])]));
    await rejects(parse("application/gzip", body), 422, /PAX/);
  });

  test("counts global and local PAX keys together", async () => {
    const tail = await tarball([index, { name: "x", pax: keys(60, "l") }]);
    await rejects(
      parse("application/gzip", gzipSync(Buffer.concat([globalPax(keys(60)), tail]))),
      422,
      /PAX/,
    );
  });

  test("rejects a PAX size value longer than 20 characters", async () => {
    const size = (length: number) => ({ size: "1".padStart(length, "0") });
    await rejects(unpack([index, { name: "x", content: "1", pax: size(21) }]), 422, /PAX size/);
    const global = gzipSync(Buffer.concat([globalPax(size(21)), await tarball([index])]));
    await rejects(parse("application/gzip", global), 422, /PAX size/);
    expect(await unpack([index, { name: "x", content: "1", pax: size(20) }])).toHaveLength(2);
  });

  test("rejects a huge name even on a skipped entry", async () => {
    await rejects(unpack([index, { name: `._/${"a/".repeat(3000)}` }]), 422, /path/);
  });

  test("counts skipped entries toward a limit of 20000 entries", async () => {
    const dirs = Array.from({ length: 10_000 }, (_, i) => ({ name: `d${i}/`, type: "directory" as const }));
    const junk = Array.from({ length: 9999 }, (_, i) => ({ name: `._${i}` }));
    expect(await unpack([index, ...dirs, ...junk])).toHaveLength(1);
    await rejects(unpack([index, ...dirs, ...junk, { name: ".DS_Store" }]), 422, /20000/);
  }, 30_000);

  test("rejects more than 5000 files", async () => {
    const many = Array.from({ length: 4999 }, (_, i) => ({ name: `f${i}` }));
    expect(await unpack([index, ...many])).toHaveLength(5000);
    await rejects(unpack([index, ...many, { name: "one-more" }]), 422, /5000/);
  });

  test("limits the sum of the file sizes", async () => {
    const files = [index, { name: "a", content: "x".repeat(600) }, { name: "b", content: "x".repeat(600) }];
    await rejects(unpack(files, 1000), 413);
  });

  test("stops at the limit while unpacking", async () => {
    const size = 100 * 1024 * 1024;
    let bytesReadFromBomb = 0;
    let closed = false;
    async function* zeros() {
      try {
        const chunk = Buffer.alloc(64 * 1024);
        for (; bytesReadFromBomb < size; bytesReadFromBomb += chunk.length) yield chunk;
      } finally {
        closed = true;
      }
    }
    const tar = pack();
    const gzip = createGzip({ flush: constants.Z_SYNC_FLUSH });
    pipeline(Readable.from(zeros()), tar.entry({ name: "index.html", size })).catch(() => {});
    pipeline(tar, gzip).catch(() => {});

    const body = Readable.toWeb(gzip) as ReadableStream<Uint8Array>;
    await rejects(parseUpload("application/gzip", body, LIMIT), 413);
    await vi.waitFor(() => expect(closed).toBe(true));
    expect(bytesReadFromBomb).toBeLessThan(5_000_000);
  });

  test("allows 32 MB of tar overhead beyond the limit", async () => {
    const skipped = { name: "__MACOSX/big", content: Buffer.alloc(RAW_SLACK - 1_000_000) };
    expect(await unpack([index, skipped], 1000)).toHaveLength(1);
  });

  test("limits what skipped entries and padding can unpack", async () => {
    const skipped = { name: "__MACOSX/big", content: Buffer.alloc(RAW_SLACK + 100_000) };
    await rejects(unpack([index, skipped], 1000), 413);
    const zeros = gzipSync(Buffer.alloc(RAW_SLACK + 100_000));
    await rejects(parse("application/gzip", zeros, 1000), 413);
  });

  test("limits compressed input that unpacks to nothing", async () => {
    const empty = gzipSync("");
    const members = Buffer.concat(Array(Math.ceil((COMPRESSED_SLACK + 100_000) / empty.length)).fill(empty));
    await rejects(parse("application/gzip", members, 1000), 413);
  }, 30_000);

  test.each([
    ["is not gzip", async () => Buffer.from("not gzip at all")],
    ["is gzip but not tar", async () => gzipSync(Buffer.alloc(2048, "x"))],
    ["has a cut off gzip stream", async () => (await targz([index])).subarray(0, 40)],
    [
      "has a cut off tar",
      async () =>
        gzipSync((await tarball([{ name: "index.html", content: "x".repeat(2000) }])).subarray(0, 1024)),
    ],
  ])("422 when the body %s", async (_, body) => {
    await rejects(parse("application/gzip", await body()), 422, /gzipped tar/);
  });

  test("cancels the body when an entry is rejected", async () => {
    const big = {
      name: "noise.bin",
      content: Buffer.from(Array.from({ length: 400_000 }, () => Math.random() * 256)),
    };
    const { stream, state } = source(await targz([{ name: "../x" }, big]));
    await rejects(parseUpload("application/gzip", stream, LIMIT), 422);
    expect(state.cancelled).toBe(true);
  });

  test.each(["text/html", "application/gzip"])("rethrows the error of an aborted %s body", async (type) => {
    const bytes = await targz([index]);
    const aborted = new Error("aborted");
    let sent = false;
    const body = new ReadableStream<Uint8Array>({
      pull(controller) {
        if (sent) return controller.error(aborted);
        sent = true;
        controller.enqueue(bytes.subarray(0, 20));
      },
    });
    await expect(parseUpload(type, body, LIMIT)).rejects.toBe(aborted);
  });

  test("rethrows an internal failure as it is", async () => {
    const failure = new RangeError("Array buffer allocation failed");
    const body = await targz([index]);
    const alloc = vi.spyOn(Buffer, "alloc").mockImplementation(() => {
      throw failure;
    });
    try {
      await expect(parse("application/gzip", body)).rejects.toBe(failure);
    } finally {
      alloc.mockRestore();
    }
  });
});

// Sends exactly these pieces, so a test decides where the chunk borders are.
const inPieces = (pieces: Uint8Array[]) => {
  let next = 0;
  return new ReadableStream<Uint8Array>(
    {
      pull(controller) {
        if (next === pieces.length) return controller.close();
        controller.enqueue(new Uint8Array(pieces[next++]));
      },
    },
    { highWaterMark: 0 },
  );
};

const cut = (bytes: Uint8Array, ...at: number[]) =>
  [0, ...at, bytes.length].slice(1).map((end, i) => bytes.subarray([0, ...at][i], end));

const unpackPieces = (pieces: Uint8Array[], maxBytes = LIMIT) =>
  parseUpload("application/gzip", inPieces(pieces), maxBytes);

// macOS tar fills up its last block with zero bytes when it writes to a pipe.
describe("zero bytes after the gzip data", () => {
  test.each([1, 2, 9, 511, 6885, 10_239, 40_000])(
    "accepts %i of them, however they arrive",
    async (count) => {
      const gz = await targz([index]);
      const bytes = Buffer.concat([gz, Buffer.alloc(count)]);
      const borders = [1, gz.length - 4, gz.length, gz.length + 1, gz.length + count - 1].filter(
        (at) => at < bytes.length,
      );
      for (const pieces of [
        [bytes],
        [gz, Buffer.alloc(count)],
        cut(bytes, ...new Set(borders.sort((a, b) => a - b))),
        ...borders.map((at) => cut(bytes, at)),
      ]) {
        expect(paths(await unpackPieces(pieces))).toEqual(["index.html"]);
      }
    },
  );

  test("accepts them after an archive of several gzip members", async () => {
    const tar = await tarball([index, { name: "big", content: "x".repeat(100_000) }]);
    const members = cut(tar, 700, 40_000).map((part) => gzipSync(part));
    const bytes = Buffer.concat([...members, Buffer.alloc(3000)]);
    const border = members[0].length;
    for (const pieces of [[bytes], [...members, Buffer.alloc(3000)], cut(bytes, border, border + 1)]) {
      expect(paths(await unpackPieces(pieces))).toEqual(["index.html", "big"]);
    }
  });

  test("accepts a large piped archive whose output backs up", async () => {
    const content = Buffer.alloc(900_000, "y");
    const gz = await targz([index, { name: "a", content }]);
    const files = await unpackPieces([Buffer.concat([gz, Buffer.alloc(8000)])]);
    expect(files[1].data.length).toBe(content.length);
  });

  test.each([
    ["junk", Buffer.from("junk")],
    ["one byte", Buffer.from([1])],
    ["half a gzip magic number", Buffer.from([0x1f])],
    ["zeros and then junk", Buffer.concat([Buffer.alloc(100), Buffer.from("junk")])],
    ["zeros and then one byte", Buffer.concat([Buffer.alloc(20_000), Buffer.from([1])])],
    ["zeros and then another gzip member", Buffer.concat([Buffer.alloc(100), gzipSync("x")])],
  ])("422 when %s follows the gzip data", async (_, tail) => {
    const gz = await targz([index]);
    const bytes = Buffer.concat([gz, tail]);
    for (const pieces of [[bytes], [gz, tail], cut(bytes, gz.length + 1), cut(bytes, bytes.length - 1)]) {
      await rejects(unpackPieces(pieces), 422);
    }
  });

  test("count toward the limit for compressed input", async () => {
    const block = Buffer.alloc(1024 * 1024);
    const pieces = [await targz([index]), ...Array<Buffer>(11).fill(block)];
    await rejects(unpackPieces(pieces, 1000), 413);
  });
});

function repairChecksum(tar: Buffer, at: number) {
  tar.fill(" ", at + 148, at + 156);
  const sum = tar.subarray(at, at + 512).reduce((a, b) => a + b, 0);
  tar.write(`${sum.toString(8).padStart(6, "0")}\0 `, at + 148);
  return tar;
}

// A first byte like this makes tar-stream report the size as null and never end the entry.
test.each(["index.html", "__MACOSX/x"])("422 when the size of %s cannot be read", async (name) => {
  const tar = await tarball(
    [{ name, content: "x".repeat(20) }, index].slice(0, name === "index.html" ? 1 : 2),
  );
  tar[124] = 0xee;
  await rejects(parse("application/gzip", gzipSync(repairChecksum(tar, 0))), 422, /size/);
});

test("damaged and cut off archives are only ever accepted or refused with an UploadError", async () => {
  // Seeded, so that a failing case stays the same from run to run.
  let seed = 1;
  const random = (below: number) => {
    seed = (seed * 48_271) % 2_147_483_647;
    return seed % below;
  };
  const tar = await tarball([
    index,
    { name: `long/${"n".repeat(150)}`, content: "x".repeat(900) },
    { name: "p", content: "y", pax: { comment: "c".repeat(30), size: "1" } },
    { name: "d/", type: "directory" },
  ]);
  const headerAt = [...Array(tar.length / 512).keys()]
    .map((i) => i * 512)
    .filter((at) => tar.toString("latin1", at + 257, at + 262) === "ustar");

  const damaged = (bytes: Buffer) => {
    const copy = Buffer.from(bytes);
    for (let i = random(4); i >= 0; i--) copy[random(copy.length)] = random(256);
    if (random(4) === 0) return copy.subarray(0, random(copy.length));
    return copy;
  };
  // With a repaired checksum, the damage reaches what tar does with the fields.
  const damagedHeader = () => {
    const copy = Buffer.from(tar);
    const at = headerAt[random(headerAt.length)];
    const field = [0, 124, 156, 257, 345, 512][random(6)];
    for (let i = random(8); i >= 0; i--) {
      copy[at + field + random(12)] = [0, 32, 45, 48, 57, 103, 120, 128, 255, random(256)][random(10)];
    }
    return repairChecksum(copy, at);
  };

  const other: string[] = [];
  for (let run = 0; run < 3000; run++) {
    const gz = random(2)
      ? gzipSync(damagedHeader())
      : damaged(random(2) ? gzipSync(tar) : gzipSync(damaged(tar)));
    const bytes = random(2) ? Buffer.concat([gz, Buffer.alloc(1 + random(10_240))]) : gz;
    const borders = Array.from({ length: random(4) }, () => random(bytes.length + 1)).sort((a, b) => a - b);
    try {
      await unpackPieces(cut(bytes, ...borders));
    } catch (error) {
      const { name, message } = error as Error;
      if (name !== "UploadError") other.push(`run ${run}: ${name} ${message}`);
    }
  }
  expect(other).toEqual([]);
}, 60_000);

describe("findWarnings", () => {
  const html = (content: string, path = "index.html"): StoredFile => ({
    path,
    contentType: "text/html; charset=utf-8",
    data: Buffer.from(content),
  });

  test.each([
    '<script src="/assets/x.js"></script>',
    "<link rel=stylesheet HREF = '/assets/x.js'>",
    "<img src=/assets/x.js>",
    '<img srcset="small.png 1x, /assets/x.js 2x">',
  ])("warns about %s", (content) => {
    const warnings = findWarnings([html(content)]);
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain("index.html");
    expect(warnings[0]).toContain("/assets/x.js");
    expect(warnings[0]).toContain("--base ./");
  });

  test("no warning for https://, //host, #, relative paths, data URIs or other attributes", () => {
    const content = `
      <a href="https://x.test/a">a</a><a href="//x.test/a">b</a><a href="#/route">c</a>
      <script src="./a.js"></script><img src="a/b.png" data-src="/lazy.png">
      <img srcset="data:image/jpeg;base64,/9j/4AAQ 1x, a.png 2x"><img src="data:image/jpeg;base64,/9j/">`;
    expect(findWarnings([html(content)])).toEqual([]);
  });

  test("one warning per HTML file with up to 3 distinct paths", () => {
    const many = ["/a", "/a", "/b", "/c", "/d"].map((p) => `<a href="${p}">`).join("");
    const script = { path: "a.js", contentType: "text/javascript", data: Buffer.from('src="/x"') };
    const warnings = findWarnings([html(many), html(many, "sub/page.html"), script]);
    expect(warnings).toHaveLength(2);
    expect(warnings[0]).toContain("(/a, /b, /c)");
    expect(warnings[1]).toContain("sub/page.html");
  });

  test.each([
    `<meta http-equiv="Content-Security-Policy" content="default-src 'self'">`,
    "<META content=\"default-src 'none'\"\n HTTP-EQUIV = content-security-policy>",
  ])("warns about %s", (content) => {
    expect(findWarnings([html(content, "sub/page.html")])).toEqual([
      expect.stringMatching(/^sub\/page\.html .*Content-Security-Policy.*comment/),
    ]);
  });

  test("no warning for other meta tags, and one for each problem of a file", () => {
    const report = '<meta http-equiv="Content-Security-Policy-Report-Only" content="x">';
    const text = '<meta charset="utf-8"><p>http-equiv="Content-Security-Policy"</p>';
    expect(findWarnings([html(report + text)])).toEqual([]);
    const policy = '<meta http-equiv="Content-Security-Policy" content="x">';
    expect(findWarnings([html(`${policy}<a href="/x">`)])).toHaveLength(2);
  });

  test("looks for a policy in linear time", () => {
    const start = performance.now();
    for (const part of ["<meta ", "<meta http-equiv", "http-equiv= "]) {
      findWarnings([html(`<meta ${part.repeat(200_000)}`)]);
    }
    expect(performance.now() - start).toBeLessThan(1000);
  });

  test("ignores assignments to properties named src or href", () => {
    expect(findWarnings([html('<script>location.href = "/x"; img.src = "/y"</script>')])).toEqual([]);
  });

  test("strips trailing commas in linear time", () => {
    const start = performance.now();
    findWarnings([html(`<img src="/${",".repeat(200_000)}x">`)]);
    expect(performance.now() - start).toBeLessThan(1000);
  });

  test("scans a huge srcset without holding all its entries", async () => {
    const script = `
      import(${JSON.stringify(new URL("../src/upload.ts", import.meta.url).href)}).then(({ findWarnings }) => {
        const data = Buffer.from('<img srcset="' + "ab ".repeat(3_000_000) + '">');
        findWarnings([{ path: "index.html", contentType: "text/html", data }]);
      });
    `;
    const worker = new Worker(script, { eval: true, resourceLimits: { maxOldGenerationSizeMb: 64 } });
    expect(await once(worker, "exit")).toEqual([0]);
  }, 30_000);

  test("shortens very long paths", () => {
    expect(findWarnings([html(`<a href="/${"a".repeat(5000)}">`)])[0].length).toBeLessThan(300);
  });
});

describe("packTar", () => {
  const stored = new Map<string, Uint8Array>([
    ["index.html", Buffer.from("<p>hi</p>")],
    ["empty.txt", Buffer.alloc(0)],
    [`assets/${"long-name-".repeat(20)}.js`, Buffer.from("1")],
    ["bilder/\u00fcbersicht.png", Buffer.alloc(200_000, 7)],
  ]);
  const infos: FileInfo[] = [...stored].map(([path, data]) => ({
    path,
    contentType: "",
    hash: "",
    size: data.length,
  }));
  async function* read(file: FileInfo) {
    const data = stored.get(file.path) as Uint8Array;
    for (let at = 0; at < data.length; at += 64 * 1024) yield data.subarray(at, at + 64 * 1024);
  }

  test("round-trips through parseUpload", async () => {
    const files = await parseUpload("application/gzip", packTar(infos, read), LIMIT);
    expect(paths(files)).toEqual([...stored.keys()]);
    for (const file of files) expect(Buffer.from(file.data)).toEqual(stored.get(file.path));
  });

  test("gives the same archive every time", async () => {
    const first = await buffer(packTar(infos, read));
    await new Promise((resolve) => setTimeout(resolve, 1100));
    expect(await buffer(packTar(infos, read))).toEqual(first);
    expect(gunzipSync(first).length % 512).toBe(0);
  });

  test("stops reading when the consumer cancels", async () => {
    const size = 64 * 1024 * 1024;
    let produced = 0;
    let closed = false;
    async function* noise() {
      try {
        const chunk = Buffer.from(Array.from({ length: 64 * 1024 }, () => Math.random() * 256));
        for (; produced < size; produced += chunk.length) yield chunk;
      } finally {
        closed = true;
      }
    }
    const files = [0, 1].map((i) => ({ path: `f${i}`, contentType: "", hash: "", size }));
    const reader = packTar(files, noise).getReader();
    await reader.read();
    await reader.cancel();
    await vi.waitFor(() => expect(closed).toBe(true));
    expect(produced).toBeLessThan(8 * 1024 * 1024);
  });

  test("errors the stream when read throws at once", async () => {
    const failing = () => {
      throw new Error("no such content");
    };
    await expect(buffer(packTar(infos, failing))).rejects.toThrow("no such content");
  });

  test("errors the stream when reading a file fails", async () => {
    async function* broken() {
      yield Buffer.from("<p>");
      throw new Error("disk gone");
    }
    await expect(buffer(packTar(infos, broken))).rejects.toThrow("disk gone");
  });
});
