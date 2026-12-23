/// <reference lib="es2024.arraybuffer" />
import { extname } from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import type { ReadableStream as NodeReadableStream } from "node:stream/web";
import { createGunzip, createGzip, type Gunzip } from "node:zlib";
import { extract, pack } from "tar-stream";
import type { FileInfo, StoredFile } from "./artifacts.ts";

export class UploadError extends Error {
  override name = "UploadError";
  status: 408 | 413 | 415 | 422;
  constructor(status: 408 | 413 | 415 | 422, message: string, options?: ErrorOptions) {
    super(message, options);
    this.status = status;
  }
}

const MAX_FILES = 5000;
const MAX_ENTRIES = 20_000;
const MAX_PATH = 400;
// Checked on every entry before the name is normalized and split, skipped ones included.
const MAX_RAW_NAME = 4096;
const MAX_PAX_KEYS = 100;
// tar-stream parses the value again for every later entry; no real size needs more digits.
const MAX_PAX_SIZE = 20;
const RAW_ALLOWANCE = 32 * 1024 * 1024;
const COMPRESSED_ALLOWANCE = 10 * 1024 * 1024;
// tar-stream sets no error code.
const BROKEN_TAR = /^(Invalid (tar )?header|Header exceeds max size|Unexpected end of data)/;
const MTIME = new Date("2000-01-01T00:00:00Z");

const text = (type: string) => `${type}; charset=utf-8`;
const TYPES = new Map(
  Object.entries({
    html: text("text/html"),
    htm: text("text/html"),
    css: text("text/css"),
    js: text("text/javascript"),
    mjs: text("text/javascript"),
    json: text("application/json"),
    map: text("application/json"),
    svg: text("image/svg+xml"),
    txt: text("text/plain"),
    md: text("text/markdown"),
    csv: text("text/csv"),
    vtt: text("text/vtt"),
    xml: text("application/xml"),
    png: "image/png",
    jpg: "image/jpeg",
    jpeg: "image/jpeg",
    gif: "image/gif",
    webp: "image/webp",
    avif: "image/avif",
    ico: "image/x-icon",
    woff: "font/woff",
    woff2: "font/woff2",
    ttf: "font/ttf",
    otf: "font/otf",
    pdf: "application/pdf",
    mp4: "video/mp4",
    webm: "video/webm",
    mp3: "audio/mpeg",
    wav: "audio/wav",
    wasm: "application/wasm",
  }),
);

const tooLarge = (maxBytes: number) =>
  new UploadError(413, `The upload is larger than the limit of ${maxBytes} bytes`);

export async function parseUpload(
  contentType: string,
  body: ReadableStream<Uint8Array>,
  maxBytes: number,
): Promise<StoredFile[]> {
  const type = contentType.split(";", 1)[0].trim().toLowerCase();
  if (type === "text/html") return [await readHtml(body, maxBytes)];
  if (type === "application/gzip" || type === "application/x-gzip") return unpack(body, maxBytes);
  await body.cancel().catch(() => {});
  throw new UploadError(415, "Send text/html for one file or application/gzip for a tar of a folder");
}

async function readHtml(body: ReadableStream<Uint8Array>, maxBytes: number): Promise<StoredFile> {
  // Grows in place, so the body is never held twice.
  const store = new ArrayBuffer(0, { maxByteLength: maxBytes });
  const data = new Uint8Array(store);
  // Throwing out of the loop cancels the body.
  for await (const chunk of body) {
    const size = store.byteLength;
    if (size + chunk.length > maxBytes) throw tooLarge(maxBytes);
    store.resize(size + chunk.length);
    data.set(chunk, size);
  }
  if (data.length === 0) throw new UploadError(422, "The upload is empty");
  return { path: "index.html", contentType: text("text/html"), data };
}

type Pax = Partial<Record<string, string>> | null;
type TarInternals = {
  _decodeLongHeader: (this: TarInternals, data: Buffer) => void;
  _pax: Pax;
  _paxGlobal: Pax;
};

// tar-stream merges the global PAX header into each later one, also into headers that never become an
// entry, so the keys have to be counted as each header is decoded.
function limitPax(tar: ReturnType<typeof extract>): void {
  const internals = tar as unknown as TarInternals;
  const decode = internals._decodeLongHeader;
  internals._decodeLongHeader = function (data) {
    decode.call(this, data);
    for (const pax of [this._paxGlobal, this._pax]) {
      if (Object.keys(pax ?? {}).length > MAX_PAX_KEYS) {
        throw new UploadError(422, `A PAX header has more than ${MAX_PAX_KEYS} keys`);
      }
      if ((pax?.size?.length ?? 0) > MAX_PAX_SIZE) {
        throw new UploadError(422, `A PAX size field is longer than ${MAX_PAX_SIZE} characters`);
      }
    }
  };
}

// Node's gunzip ends its output at a zero byte after the data, and a pipeline still writing to it then
// fails. So it is fed by hand, and whatever it did not read must be zeros, as macOS tar pads with them.
async function* gunzip(chunks: AsyncIterable<Buffer>): AsyncGenerator<Buffer> {
  const inflate = createGunzip();
  const feeding = feed(inflate, chunks);
  feeding.catch((error) => inflate.destroy(error));
  yield* inflate;
  await feeding;
}

// The write callback may never come when the output ends or fails. Listeners are removed again, because
// racing one long-lived promise would keep something for every chunk.
const write = (inflate: Gunzip, chunk: Buffer) =>
  new Promise<void>((resolve) => {
    const done = () => {
      inflate.off("end", done).off("close", done);
      resolve();
    };
    inflate.on("end", done).on("close", done);
    inflate.write(chunk, done);
  });

async function feed(inflate: Gunzip, chunks: AsyncIterable<Buffer>): Promise<void> {
  let written = 0;
  let padding = false;
  for await (const chunk of chunks) {
    let rest = chunk;
    if (!padding) {
      written += chunk.length;
      await write(inflate, chunk);
      const unread = written - inflate.bytesWritten;
      if (unread === 0) continue;
      padding = true;
      rest = chunk.subarray(chunk.length - unread);
    }
    if (rest.some((byte) => byte !== 0)) {
      throw new UploadError(422, "The body has other data after the end of the gzip data");
    }
  }
  if (!padding) inflate.end();
}

async function unpack(body: ReadableStream<Uint8Array>, maxBytes: number): Promise<StoredFile[]> {
  const capped = (allowance: number) => {
    let size = 0;
    return async function* (chunks: AsyncIterable<Buffer>) {
      for await (const chunk of chunks) {
        size += chunk.length;
        if (size > maxBytes + allowance) throw tooLarge(maxBytes);
        yield chunk;
      }
    };
  };
  const tar = extract();
  limitPax(tar);
  // The compressed side is capped too: empty gzip members never produce output.
  const piping = pipeline(
    Readable.fromWeb(body as NodeReadableStream<Uint8Array>),
    capped(COMPRESSED_ALLOWANCE),
    gunzip,
    capped(RAW_ALLOWANCE),
    tar,
  );
  piping.catch(() => {});

  try {
    const files = await readEntries(tar, maxBytes);
    await piping;
    requireIndex(files);
    return files;
  } catch (error) {
    const { code, message } = error as NodeJS.ErrnoException;
    if (code !== "Z_DATA_ERROR" && code !== "Z_BUF_ERROR" && !BROKEN_TAR.test(message)) throw error;
    throw new UploadError(422, "The body is not a readable gzipped tar archive", { cause: error });
  }
}

async function readEntries(tar: ReturnType<typeof extract>, maxBytes: number): Promise<StoredFile[]> {
  const files: StoredFile[] = [];
  const seen = new Set<string>();
  let total = 0;
  let entries = 0;

  for await (const entry of tar) {
    const { header } = entry;
    if (++entries > MAX_ENTRIES) throw new UploadError(422, `More than ${MAX_ENTRIES} entries`);
    if (header.name.length > MAX_RAW_NAME) {
      throw new UploadError(422, `A path is longer than ${MAX_PATH} characters`);
    }
    // tar-stream takes an unreadable size as null and then never ends the entry, skipped or not.
    if (typeof header.size !== "number") throw new UploadError(422, "An entry has an unreadable size");
    const path = header.name.replace(/^(\.\/)+/, "").normalize("NFC");
    const segments = path.split("/");
    const junk = segments.some((s) => s === "__MACOSX" || s === ".DS_Store" || s.startsWith("._"));
    if (header.type === "directory" || junk) {
      entry.resume();
      continue;
    }
    const shown = JSON.stringify(path.slice(0, 100));
    if (header.type !== "file") throw new UploadError(422, `${shown} is not a regular file or a folder`);
    if (Object.keys(header.pax ?? {}).some((key) => key.startsWith("GNU.sparse."))) {
      throw new UploadError(422, `${shown} is stored as a sparse file, pack it with tar --no-read-sparse`);
    }
    if (/[\\\p{Cc}]/u.test(path) || segments.some((s) => s === "" || s === "." || s === "..")) {
      throw new UploadError(422, `Invalid path ${shown}`);
    }
    if (path.length > MAX_PATH) {
      throw new UploadError(422, `The path ${shown}... is longer than ${MAX_PATH} characters`);
    }
    if (seen.has(path)) throw new UploadError(422, `${shown} appears twice`);
    if (files.length === MAX_FILES) throw new UploadError(422, `More than ${MAX_FILES} files`);

    const { size } = header;
    total += size;
    // Checked before allocating: the declared size is not trustworthy.
    if (total > maxBytes) throw tooLarge(maxBytes);

    const data = Buffer.alloc(size);
    let offset = 0;
    for await (const chunk of entry as AsyncIterable<Buffer>) {
      data.set(chunk, offset);
      offset += chunk.length;
    }
    seen.add(path);
    const extension = extname(path).slice(1).toLowerCase();
    files.push({ path, contentType: TYPES.get(extension) ?? "application/octet-stream", data });
  }
  requireNoClash(seen);
  return files;
}

// Looks the parents up per path instead of collecting them, which could reach a million strings.
function requireNoClash(paths: Set<string>): void {
  for (const path of paths) {
    for (let slash = path.indexOf("/"); slash > 0; slash = path.indexOf("/", slash + 1)) {
      const folder = path.slice(0, slash);
      if (paths.has(folder)) {
        throw new UploadError(422, `${JSON.stringify(folder.slice(0, 100))} is both a file and a folder`);
      }
    }
  }
}

function requireIndex(files: StoredFile[]): void {
  if (files.some((file) => file.path === "index.html")) return;
  const nested = files
    .map((file) => file.path)
    .filter((path) => path.endsWith("/index.html"))
    .sort((a, b) => a.split("/").length - b.split("/").length)[0];
  if (!nested) throw new UploadError(422, "The upload has no index.html at its top level");
  let folder = nested.slice(0, -"/index.html".length);
  if (!/^[\w./-]+$/.test(folder)) folder = `'${folder.replaceAll("'", "'\\''")}'`;
  throw new UploadError(
    422,
    `No index.html at the top of the upload, only ${nested}. Pack the folder's contents: tar czf - -C ${folder} .`,
  );
}

const ATTRIBUTE = /(?<![\w.-])(src|href|srcset)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'>]+))/gi;

function rootAbsolutePaths(html: string): string[] {
  const found = new Set<string>();
  for (const [, name, double, single, bare] of html.matchAll(ATTRIBUTE)) {
    // oxlint-disable-next-line typescript/no-unnecessary-condition -- only one group matches
    const value = double ?? single ?? bare;
    // Splitting srcset at whitespace keeps the commas inside data: URIs from looking like paths.
    // Lazily, because a srcset can have millions of entries.
    const urls = name.toLowerCase() === "srcset" ? value.matchAll(/\S+/g) : [[value.trim()]];
    for (const [url] of urls) {
      if (!/^\/(?!\/)/.test(url)) continue;
      // Cut first, and only match at the start of a comma run: a bare /,+$/ is quadratic.
      found.add(url.slice(0, 100).replace(/(?<!,),+$/, ""));
      if (found.size === 3) return [...found];
    }
  }
  return [...found];
}

const POLICY = /<meta\s[^<>]*http-equiv\s*=\s*["']?content-security-policy(?![\w-])/i;

export function findWarnings(files: StoredFile[]): string[] {
  return files.flatMap(({ path, contentType, data }) => {
    if (!contentType.startsWith("text/html")) return [];
    const html = new TextDecoder().decode(data);
    const warnings: string[] = [];
    const examples = rootAbsolutePaths(html);
    if (examples.length > 0) {
      warnings.push(
        `${path} uses root-absolute paths that will not load here (${examples.join(", ")}). Use relative paths, for a Vite app build with --base ./`,
      );
    }
    if (POLICY.test(html)) {
      warnings.push(
        `${path} sets a Content-Security-Policy in a meta tag, which can block the comment tool. Remove that tag`,
      );
    }
    return warnings;
  });
}

export function packTar(
  files: FileInfo[],
  read: (f: FileInfo) => AsyncIterable<Uint8Array>,
): ReadableStream<Uint8Array> {
  const tar = pack();
  const gzip = createGzip();
  // Errors and cancellation travel between the two, the consumer sees them on the web stream.
  pipeline(tar, gzip).catch(() => {});

  const fill = async () => {
    for (const file of files) {
      // Before tar.entry: if read() throws, an entry without listeners would crash the process.
      const source = Readable.from(read(file));
      await pipeline(source, tar.entry({ name: file.path, size: file.size, mtime: MTIME }));
    }
    tar.finalize();
  };
  fill().catch((error) => tar.destroy(error));

  return Readable.toWeb(gzip) as ReadableStream<Uint8Array>;
}
