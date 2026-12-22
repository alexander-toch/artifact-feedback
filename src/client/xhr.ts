type Init = {
  method?: string;
  headers?: Record<string, string>;
  body?: string;
  signal?: AbortSignal;
};

// The lists the widget shows, by address: its panel and its pins ask for one each.
export const shownLists = new Map<string, string>();
const MAX_SHOWN = 2;
// The most the server gives. SitePing asks for 20 and counts pages, not entries, so any fixed size works.
const PAGE_SIZE = "100";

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
      // The server exposes the header on this status only, and browsers log an error for a hidden one.
      const retryAfter = status === 429 ? xhr.getResponseHeader("Retry-After") : null;
      const headers = new Headers(retryAfter ? { "Retry-After": retryAfter } : {});
      resolve(new Response(xhr.responseText || null, { status, headers }));
    };
    xhr.onerror = fail;
    xhr.onabort = fail;
    signal?.addEventListener("abort", () => xhr.abort());
    xhr.send(body);
  });
}

// The build puts this in place of fetch in SitePing: artifacts often replace window.fetch with sample data.
export async function fetch(url: string, init: Init = {}): Promise<Response> {
  if ((init.method ?? "GET") !== "GET") return request(url, init);
  const address = new URL(url);
  address.searchParams.set("limit", PAGE_SIZE);
  const { href } = address;
  const response = await request(href, init);
  // Further pages change whenever the first one does, and would push it out.
  if (response.ok && (address.searchParams.get("page") ?? "1") === "1") {
    const list = await response.clone().text();
    shownLists.delete(href);
    shownLists.set(href, list);
    if (shownLists.size > MAX_SHOWN) shownLists.delete(shownLists.keys().next().value as string);
  }
  return response;
}
