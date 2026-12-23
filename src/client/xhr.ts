type Init = {
  method?: string;
  headers?: Record<string, string>;
  body?: string;
  signal?: AbortSignal;
};

// The lists the widget shows, by address: its panel and its pins ask for one each.
export const shownLists = new Map<string, { list: string; etag: string | null }>();
const MAX_SHOWN = 2;
// The most the server gives. SitePing asks for 20 and counts pages, not entries, so any fixed size works.
const PAGE_SIZE = "100";
const LIMIT_MS = 120_000;

let expire = () => {};
// Resolves at the first 401: the grant has run out or the link was replaced, and only a reload helps.
export const expired = new Promise<void>((resolve) => {
  expire = resolve;
});

export function request(
  url: string,
  { method = "GET", headers: sent = {}, body, signal }: Init,
): Promise<Response> {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    const fail = () => reject(new TypeError("Request failed"));
    xhr.open(method, url);
    for (const [name, value] of Object.entries(sent)) xhr.setRequestHeader(name, value);
    xhr.onload = () => {
      const { status } = xhr;
      if (status === 401) expire();
      const headers = new Headers();
      // The server exposes each header only here, and browsers log an error for a hidden one.
      const name = status === 429 ? "Retry-After" : method === "GET" && status === 200 ? "ETag" : null;
      const value = name && xhr.getResponseHeader(name);
      if (name && value) headers.set(name, value);
      resolve(new Response(xhr.responseText || null, { status, headers }));
    };
    xhr.onerror = fail;
    xhr.onabort = fail;
    xhr.ontimeout = fail;
    xhr.timeout = LIMIT_MS;
    signal?.addEventListener("abort", () => {
      // For a list the limit is meant for the headers: a long one may take its time on a slow connection.
      if (method !== "GET" || xhr.readyState < XMLHttpRequest.HEADERS_RECEIVED) xhr.abort();
    });
    xhr.send(body);
  });
}

let lastSent = { clientId: "", message: "", edits: 0 };

// SitePing's form keeps its id when a send fails, and the server takes a known id for a repeat of the
// comment it already has. An edited reply gets a new id from SitePing itself.
function withOwnId(body: string): string {
  const comment = JSON.parse(body) as { clientId?: string; message?: string };
  const { clientId, message } = comment;
  if (clientId === undefined || message === undefined) return body;
  const edits = clientId === lastSent.clientId ? lastSent.edits + Number(message !== lastSent.message) : 0;
  lastSent = { clientId, message, edits };
  return edits === 0 ? body : JSON.stringify({ ...comment, clientId: `${clientId}-${edits}` });
}

// The build puts this in place of fetch in SitePing: artifacts often replace window.fetch with sample data.
export async function fetch(url: string, init: Init = {}): Promise<Response> {
  const { method = "GET", body } = init;
  if (method !== "GET")
    return request(url, method === "POST" && body ? { ...init, body: withOwnId(body) } : init);
  const address = new URL(url);
  address.searchParams.set("limit", PAGE_SIZE);
  const { href } = address;
  const response = await request(href, init);
  // Further pages change whenever the first one does, and would push it out.
  if (response.ok && (address.searchParams.get("page") ?? "1") === "1") {
    const list = await response.clone().text();
    shownLists.delete(href);
    shownLists.set(href, { list, etag: response.headers.get("ETag") });
    if (shownLists.size > MAX_SHOWN) shownLists.delete(shownLists.keys().next().value as string);
  }
  return response;
}
