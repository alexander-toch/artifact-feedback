import { beforeEach, expect, onTestFinished, test, vi } from "vitest";
import { expired, fetch, request, shownLists } from "../src/client/xhr.ts";

const API = "https://review.test/api/siteping";
const sent: string[] = [];
const bodies: (string | undefined)[] = [];
let answer: { status: number; headers: Record<string, string> };
// Set to stop every request at this state, as a slow connection does.
let stuckAt: number | undefined;

beforeEach(() => {
  sent.length = 0;
  bodies.length = 0;
  answer = { status: 200, headers: { ETag: '"one"' } };
  stuckAt = undefined;
  shownLists.clear();
  vi.stubGlobal(
    "XMLHttpRequest",
    class {
      static HEADERS_RECEIVED = 2;
      readyState = 1;
      timeout = 0;
      status = answer.status;
      responseText = answer.status === 304 ? "" : '{"feedbacks":[]}';
      onload = () => {};
      onabort = () => {};
      ontimeout = () => {};
      getResponseHeader(name: string) {
        // As a browser, which logs an error for a header the server does not expose.
        if (!(name in answer.headers)) throw new Error(`${name} is not exposed`);
        return answer.headers[name];
      }
      abort() {
        this.onabort();
      }
      open(_: string, url: string) {
        sent.push(url);
      }
      setRequestHeader() {}
      send(body?: string) {
        bodies.push(body);
        if (stuckAt === undefined) return queueMicrotask(() => this.onload());
        this.readyState = stuckAt;
        setTimeout(() => this.ontimeout(), this.timeout);
      }
    },
  );
});

test("every list is asked for in pages of 100, whatever page size SitePing has", async () => {
  await fetch(`${API}?projectName=a&limit=20&url=%2Findex.html%23%2Fa`);
  await fetch(`${API}?projectName=a&page=2&limit=20`);
  expect(sent).toEqual([
    `${API}?projectName=a&limit=100&url=%2Findex.html%23%2Fa`,
    `${API}?projectName=a&page=2&limit=100`,
  ]);
});

test("a comment is sent to the address as it is", async () => {
  await fetch(API, { method: "POST", body: "{}" });
  expect(sent).toEqual([API]);
});

test("a corrected comment gets an id of its own, and a repeated one keeps its id", async () => {
  const post = async (clientId: string, message: string, type = "bug") => {
    await fetch(API, { method: "POST", body: JSON.stringify({ clientId, type, message }) });
    return JSON.parse(bodies.at(-1) ?? "") as { clientId: string; type: string; message: string };
  };
  const ids = [];
  for (const message of ["First", "First", "Second", "Second", "Third"]) {
    const comment = await post("form-1", message);
    expect(comment).toEqual({ clientId: expect.any(String), type: "bug", message });
    ids.push(comment.clientId);
  }
  const [first, again, second, secondAgain, third] = ids;
  expect([first, again]).toEqual(["form-1", "form-1"]);
  expect(secondAgain).toBe(second);
  expect(new Set([first, second, third]).size).toBe(3);
  for (const id of ids) expect(id).toMatch(/^[a-zA-Z0-9_-]+$/);

  expect((await post("form-2", "Second")).clientId).toBe("form-2");
});

test("a reply is sent as it is, because SitePing gives an edited one a new id", async () => {
  for (const text of ["One", "Two"]) {
    const body = JSON.stringify({ feedbackId: "f", clientId: "reply", body: text });
    await fetch(API, { method: "POST", body });
    expect(bodies.at(-1)).toBe(body);
  }
});

test("the last two lists are kept for comparison, but no further pages of one", async () => {
  for (const query of ["url=1&limit=20", "page=1&limit=20", "page=2&limit=20", "page=3&limit=20"]) {
    await fetch(`${API}?${query}`);
  }
  expect([...shownLists.keys()]).toEqual([`${API}?url=1&limit=100`, `${API}?page=1&limit=100`]);
  await fetch(`${API}?search=x&limit=20`);
  expect([...shownLists.keys()]).toEqual([`${API}?page=1&limit=100`, `${API}?search=x&limit=100`]);
});

test("a list is kept with its tag, and an unchanged one comes back as 304", async () => {
  await fetch(`${API}?url=1`);
  const [[url, shown]] = shownLists;
  expect(shown).toEqual({ list: '{"feedbacks":[]}', etag: '"one"' });
  answer = { status: 304, headers: {} };
  expect((await request(url, {})).status).toBe(304);
});

test("only a list is asked for its tag", async () => {
  answer.headers = {};
  expect((await request(API, { method: "PATCH", body: "{}" })).status).toBe(200);
});

test.each([
  ["GET", 1, "gives up"],
  ["GET", 2, "goes on"],
  ["GET", 3, "goes on"],
  ["POST", 3, "gives up"],
])("%s aborted in state %i %s, and ends after two minutes at the latest", async (method, state, outcome) => {
  vi.useFakeTimers();
  onTestFinished(() => void vi.useRealTimers());
  stuckAt = state;
  const settled = vi.fn();
  const limit = new AbortController();
  request(API, { method, signal: limit.signal }).catch(settled);
  limit.abort();
  await vi.advanceTimersByTimeAsync(119_000);
  expect(settled).toHaveBeenCalledTimes(outcome === "gives up" ? 1 : 0);
  await vi.advanceTimersByTimeAsync(1000);
  expect(settled).toHaveBeenCalledOnce();
});

test("the first 401 says that the grant has run out", async () => {
  const told = vi.fn();
  void expired.then(told);
  answer = { status: 500, headers: {} };
  await fetch(`${API}?url=1`);
  expect(told).not.toHaveBeenCalled();
  answer = { status: 401, headers: {} };
  await fetch(API, { method: "POST", body: "{}" });
  await fetch(`${API}?url=1`);
  expect(told).toHaveBeenCalledOnce();
});
