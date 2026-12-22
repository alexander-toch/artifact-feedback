import { expect, onTestFinished, test } from "vitest";
import { acceptPort } from "../src/client/handshake.ts";

const GRANT = "eyJhIjoxfQ.c2ln";
const contentWindow = {} as Window;
const frame = { contentWindow, getAttribute: () => `/c/${GRANT}/` };

function hello(change: Record<string, unknown> = {}) {
  const { port1, port2 } = new MessageChannel();
  onTestFinished(() => port1.close());
  return { data: { type: "af:ready", grant: GRANT }, source: contentWindow, ports: [port2], ...change };
}

test("a hello from the frame with its grant and one port is accepted", () => {
  const event = hello();
  expect(acceptPort(event, frame)).toBe(event.ports[0]);
});

test.each([
  ["another window", { source: {} }],
  ["no window", { source: null }],
  ["no grant", { data: { type: "af:ready" } }],
  ["a wrong grant", { data: { type: "af:ready", grant: "eyJhIjoxfQ.c2lm" } }],
  ["an empty grant", { data: { type: "af:ready", grant: "" } }],
  ["a grant that is not text", { data: { type: "af:ready", grant: [GRANT] } }],
  ["another type", { data: { type: "af:need-name", grant: GRANT } }],
  ["no data", { data: null }],
  ["no port", { ports: [] }],
  ["two ports", { ports: [{}, {}] }],
])("a hello with %s is ignored", (_, change) => {
  expect(acceptPort(hello(change), frame)).toBeNull();
});

test("nothing is accepted before the frame exists", () => {
  expect(acceptPort(hello({ source: null }), null)).toBeNull();
});
