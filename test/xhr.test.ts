import { beforeEach, expect, test, vi } from "vitest";
import { fetch, shownLists } from "../src/client/xhr.ts";

const API = "https://review.test/api/siteping";
const sent: string[] = [];

beforeEach(() => {
  sent.length = 0;
  shownLists.clear();
  vi.stubGlobal(
    "XMLHttpRequest",
    class {
      status = 200;
      responseText = '{"feedbacks":[]}';
      onload = () => {};
      open(_: string, url: string) {
        sent.push(url);
      }
      setRequestHeader() {}
      send() {
        queueMicrotask(() => this.onload());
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

test("the last two lists are kept for comparison, but no further pages of one", async () => {
  for (const query of ["url=1&limit=20", "page=1&limit=20", "page=2&limit=20", "page=3&limit=20"]) {
    await fetch(`${API}?${query}`);
  }
  expect([...shownLists.keys()]).toEqual([`${API}?url=1&limit=100`, `${API}?page=1&limit=100`]);
  await fetch(`${API}?search=x&limit=20`);
  expect([...shownLists.keys()]).toEqual([`${API}?page=1&limit=100`, `${API}?search=x&limit=100`]);
});
