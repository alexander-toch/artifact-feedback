export type Box = Pick<DOMRect, "left" | "top" | "right" | "bottom">;

const KEYED = "[data-feedback-anchor]";
const REACH = 32;
// SitePing takes anything smaller for a click.
const MIN_SIZE = 10;
// Lines between sections and visually hidden text are thinner.
const MIN_CONTENT = 4;

// What a drawn rectangle leaves on an element, or null if it means more than the element.
export function partOn(drawn: Box, element: Box): Box | null {
  const [x, y] = [(drawn.left + drawn.right) / 2, (drawn.top + drawn.bottom) / 2];
  if (x < element.left || x > element.right || y < element.top || y > element.bottom) return null;
  const past = Math.max(
    element.left - drawn.left,
    element.top - drawn.top,
    drawn.right - element.right,
    drawn.bottom - element.bottom,
  );
  if (past > REACH) return null;
  // Whole pixels, because browsers round the position of a mouse event.
  const part = {
    left: Math.max(drawn.left, Math.ceil(element.left)),
    top: Math.max(drawn.top, Math.ceil(element.top)),
    right: Math.min(drawn.right, Math.floor(element.right)),
    bottom: Math.min(drawn.bottom, Math.floor(element.bottom)),
  };
  return Math.min(part.right - part.left, part.bottom - part.top) < MIN_SIZE ? null : part;
}

const area = ({ left, top, right, bottom }: Box) => Math.max(0, right - left) * Math.max(0, bottom - top);

const shared = (a: Box, b: Box) =>
  area({
    left: Math.max(a.left, b.left),
    top: Math.max(a.top, b.top),
    right: Math.min(a.right, b.right),
    bottom: Math.min(a.bottom, b.bottom),
  });

// Whether the rectangle also means this other element: it covers most of it, or a good share is on a second section.
export function rivals(drawn: Box, part: Box, other: Box, keyed: boolean): boolean {
  if (Math.min(other.right - other.left, other.bottom - other.top) <= MIN_CONTENT) return false;
  const taken = shared(drawn, other);
  return taken > area(other) / 2 || (keyed && taken > area(part) / 4);
}

// The part to draw again, or null if the rectangle is fine as it is.
function correction(drawn: Box, surfaces: string): Box | null {
  const under = document
    .elementsFromPoint((drawn.left + drawn.right) / 2, (drawn.top + drawn.bottom) / 2)
    .find((element) => !element.closest(surfaces));
  for (let keyed = under?.closest(KEYED); keyed; keyed = keyed.parentElement?.closest(KEYED)) {
    const section = keyed;
    const part = partOn(drawn, section.getBoundingClientRect());
    if (!part) continue;
    // Nothing was cut off.
    if (area(part) === area(drawn)) return null;
    const alone = [...document.body.querySelectorAll("*")].every(
      (other) =>
        !rivals(drawn, part, other.getBoundingClientRect(), other.matches(KEYED)) ||
        section.contains(other) ||
        other.contains(section) ||
        other.closest(surfaces),
    );
    if (alone) return part;
  }
  return null;
}

// SitePing ties a rectangle to an element that contains all of it, so one drawn a little too large would
// miss its section. This draws it again without what lies outside.
export function snapToSections(surfaces: string): void {
  let start: { clientX: number; clientY: number } | undefined;
  const onStart = (event: MouseEvent | TouchEvent) => {
    if (!event.isTrusted) return;
    const { clientX, clientY } = "touches" in event ? event.touches[0] : event;
    start = { clientX, clientY };
  };
  const onEnd = (event: MouseEvent | TouchEvent) => {
    const { target: overlay } = event;
    if (!event.isTrusted || !start || !(overlay instanceof Element)) return;
    if (!overlay.matches(`[role="application"]:is(${surfaces})`)) return;
    const end = "touches" in event ? event.changedTouches[0] : event;
    const drawn = {
      left: Math.min(start.clientX, end.clientX),
      top: Math.min(start.clientY, end.clientY),
      right: Math.max(start.clientX, end.clientX),
      bottom: Math.max(start.clientY, end.clientY),
    };
    start = undefined;
    const part = correction(drawn, surfaces);
    if (!part) return;
    event.stopImmediatePropagation();
    const send = (type: string, clientX: number, clientY: number) =>
      overlay.dispatchEvent(new MouseEvent(type, { clientX, clientY }));
    send("mousedown", part.left, part.top);
    send("mousemove", part.right, part.bottom);
    send("mouseup", part.right, part.bottom);
  };
  for (const type of ["mousedown", "touchstart"] as const) addEventListener(type, onStart, true);
  for (const type of ["mouseup", "touchend"] as const) addEventListener(type, onEnd, true);
}
