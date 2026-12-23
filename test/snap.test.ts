import { expect, test } from "vitest";
import { type Box, partOn, rivals } from "../src/client/snap.ts";

const box = (left: number, top: number, right: number, bottom: number): Box => ({ left, top, right, bottom });
const section = box(100, 100, 500, 300);
const around = (by: number) => box(100 - by, 100 - by, 500 + by, 300 + by);

test.each([
  ["2 px too large", around(2), section],
  ["32 px too large", around(32), section],
  ["too large on one side", box(120, 120, 480, 330), box(120, 120, 480, 300)],
  ["drawn from outside to inside", box(75, 80, 300, 200), box(100, 100, 300, 200)],
  ["inside", box(120, 120, 200, 200), box(120, 120, 200, 200)],
])("a rectangle that is %s means the element", (_, drawn, part) => {
  expect(partOn(drawn, section)).toEqual(part);
});

test.each([
  ["reaches further", around(33)],
  ["reaches further on one side", box(120, 120, 480, 340)],
  ["has its center next to the element", box(80, 120, 110, 200)],
  ["leaves less than SitePing takes for a rectangle", box(120, 94, 300, 109)],
])("a rectangle that %s does not mean the element", (_, drawn) => {
  expect(partOn(drawn, section)).toBeNull();
});

test("the part lies inside an element between two pixels", () => {
  expect(partOn(box(90, 90, 510, 310), box(100.4, 100.6, 499.5, 299.2))).toEqual(box(101, 101, 499, 299));
});

type Rival = { drawn?: Box; part?: Box; keyed?: boolean };
const competes = (element: Box, { drawn = section, part = section, keyed = false }: Rival = {}) =>
  rivals(drawn, part, element, keyed);

test("something competes when more than half of it is covered", () => {
  expect(competes(box(400, 100, 599, 200))).toBe(true);
  expect(competes(box(400, 100, 601, 200))).toBe(false);
  expect(competes(box(600, 400, 700, 500))).toBe(false);
});

test("lines and visually hidden text do not compete", () => {
  expect(competes(box(100, 200, 500, 202))).toBe(false);
  expect(competes(box(200, 200, 201, 201))).toBe(false);
});

test("a second section competes when it has a good share of the rectangle", () => {
  const second = box(100, 300, 500, 700);
  const across = { drawn: box(120, 280, 480, 318), part: box(120, 280, 480, 300) };
  expect(competes(second, { ...across, keyed: true })).toBe(true);
  expect(competes(second, across)).toBe(false);
  expect(competes(second, { drawn: around(30), part: section, keyed: true })).toBe(false);
});
