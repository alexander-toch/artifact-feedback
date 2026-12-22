import { extname } from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import type { ReadableStream as NodeReadableStream } from "node:stream/web";
import { createGunzip, createGzip } from "node:zlib";
import { extract, pack } from "tar-stream";
import type { FileInfo, StoredFile } from "./artifacts.ts";

export class UploadError extends Error {
  override name = "UploadError";
  status: 413 | 415 | 422;
  constructor(status: 413 | 415 | 422, message: string, options?: ErrorOptions) {
    super(message, options);
    this.status = status;
  }
}

const MAX_FILES = 5000;
const MAX_PATH = 400;
const TAR_OVERHEAD = 10 * 1024 * 1024;
const MTIME = new Date("2000-01-01T00:00:00Z");

const text = (type: string) => `${type}; charset=utf-8`;
const TYPES = new Map(
  Object.entries({
    html: text("text/html"),
    css: text("text/css"),
    js: text("text/javascript"),
    mjs: text("text/javascript"),
    json: text("application/json"),
    map: text("application/json"),
    svg: text("image/svg+xml"),
    txt: text("text/plain"),
    md: text("text/markdown"),
    csv: text("text/csv"),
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
  const chunks: Uint8Array[] = [];
  let size = 0;
  // Throwing out of the loop cancels the body.
  for await (const chunk of body) {
    size += chunk.length;
    if (size > maxBytes) throw tooLarge(maxBytes);
    chunks.push(chunk);
  }
  if (size === 0) throw new UploadError(422, "The upload is empty");
  return { path: "index.html", contentType: text("text/html"), data: Buffer.concat(chunks, size) };
}

async function unpack(body: ReadableStream<Uint8Array>, maxBytes: number): Promise<StoredFile[]> {
  const capped = () => {
    let size = 0;
    return async function* (chunks: AsyncIterable<Buffer>) {
      for await (const chunk of chunks) {
        size += chunk.length;
        if (size > maxBytes + TAR_OVERHEAD) throw tooLarge(maxBytes);
        yield chunk;
      }
    };
  };
  const tar = extract();
  // The compressed side is capped too: empty gzip members never produce output.
  const piping = pipeline(
    Readable.fromWeb(body as NodeReadableStream<Uint8Array>),
    capped(),
    createGunzip(),
    capped(),
    tar,
  );
  piping.catch(() => {});

  try {
    const files = await readEntries(tar, maxBytes);
    await piping;
    requireIndex(files);
    return files;
  } catch (error) {
    if (error instanceof UploadError) throw error;
    throw new UploadError(422, "The body is not a readable gzipped tar archive", { cause: error });
  }
}

async function readEntries(tar: ReturnType<typeof extract>, maxBytes: number): Promise<StoredFile[]> {
  const files: StoredFile[] = [];
  const seen = new Set<string>();
  let total = 0;

  for await (const entry of tar) {
    const { header } = entry;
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

    const size = header.size ?? 0;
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
  return files;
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

const ATTRIBUTE = /(?<![\w-])(src|href|srcset)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'>]+))/gi;

function rootAbsolutePaths(html: string): string[] {
  const found = new Set<string>();
  for (const [, name, double, single, bare] of html.matchAll(ATTRIBUTE)) {
    const value = double ?? single ?? bare;
    // Splitting srcset at whitespace keeps the commas inside data: URIs from looking like paths.
    const urls = name.toLowerCase() === "srcset" ? value.split(/\s+/) : [value.trim()];
    for (const url of urls) {
      if (!/^\/(?!\/)/.test(url)) continue;
      found.add(url.replace(/,+$/, "").slice(0, 100));
      if (found.size === 3) return [...found];
    }
  }
  return [...found];
}

export function findWarnings(files: StoredFile[]): string[] {
  return files.flatMap(({ path, contentType, data }) => {
    if (!contentType.startsWith("text/html")) return [];
    const examples = rootAbsolutePaths(new TextDecoder().decode(data));
    if (examples.length === 0) return [];
    return `${path} uses root-absolute paths that will not load here (${examples.join(", ")}). Use relative paths, for a Vite app build with --base ./`;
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
      const entry = tar.entry({ name: file.path, size: file.size, mtime: MTIME });
      await pipeline(Readable.from(read(file)), entry);
    }
    tar.finalize();
  };
  fill().catch((error) => tar.destroy(error));

  return Readable.toWeb(gzip) as ReadableStream<Uint8Array>;
}
