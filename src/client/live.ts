import type { FeedbackResponse, SitepingInstance } from "@siteping/widget";
import { expired, request, shownLists } from "./xhr.ts";

const POLL_MS = 60_000;
const TIMEOUT_MS = 10_000;

type Live = {
  widget: SitepingInstance;
  root: ShadowRoot;
  headers: Record<string, string>;
  // The comment whose details were opened last.
  openedId: () => string | undefined;
  onReplaced: (field: HTMLTextAreaElement) => void;
};

const recordOf = (id: string) =>
  [...shownLists.values()]
    .reverse()
    .flatMap(({ list }) => (JSON.parse(list) as { feedbacks: FeedbackResponse[] }).feedbacks)
    .find((feedback) => feedback.id === id);

// Brings in comments, replies and status changes made elsewhere, without disturbing what the reviewer does.
export function keepLive({ widget, root, headers, openedId, onReplaced }: Live): void {
  let annotating = false;
  let checking = false;
  widget.on("annotation:start", () => {
    annotating = true;
  });
  widget.on("annotation:end", () => {
    annotating = false;
  });

  const field = () => root.activeElement as HTMLTextAreaElement | null;
  const busy = () =>
    annotating ||
    (field()?.localName === "textarea" && field()?.value !== "") ||
    root.querySelector(".sp-card--selected") !== null;
  const cardOf = (id: string | undefined) =>
    id ? root.querySelector<HTMLElement>(`.sp-card[data-feedback-id="${CSS.escape(id)}"]`) : null;

  async function changed(): Promise<boolean> {
    // oxlint-disable-next-line unicorn/no-useless-spread -- a copy, as request() re-adds the entry
    for (const [url, { etag }] of [...shownLists]) {
      const response = await request(url, {
        headers: etag ? { ...headers, "If-None-Match": etag } : headers,
        signal: AbortSignal.timeout(TIMEOUT_MS),
      });
      if (response.status === 304) continue;
      if (!response.ok) return false;
      const list = await response.text();
      if (shownLists.has(url) && list !== shownLists.get(url)?.list) return true;
    }
    // Nothing is loaded, so the last attempt failed.
    return shownLists.size === 0;
  }

  async function update(): Promise<void> {
    const card = root.activeElement?.closest<HTMLElement>(".sp-card")?.dataset.feedbackId;
    const before = JSON.stringify(recordOf(openedId() ?? ""));
    // SitePing asks only for what is on screen now, and an old list would look changed for ever.
    shownLists.clear();
    await widget.refresh();
    if (busy()) return;

    const detail = root.querySelector(".sp-detail--visible");
    if (!detail) {
      if (document.activeElement === document.body) cardOf(card)?.focus({ preventScroll: true });
      return;
    }
    const id = openedId();
    if (JSON.stringify(recordOf(id ?? "")) !== before) redraw(detail, cardOf(id));
  }

  // SitePing draws an open thread only when it is opened, and then moves the focus to its back button.
  function redraw(detail: Element, card: HTMLElement | null): void {
    const back = detail.querySelector<HTMLElement>(".sp-detail-back");
    const content = detail.querySelector(".sp-detail-content");
    if (!card || !back || !content) return;
    const writing = root.activeElement?.localName === "textarea";
    const { scrollTop } = content;

    // Its focus is welcome only when the drawing removes the button that had it.
    if (writing || !detail.contains(root.activeElement)) back.focus = () => {};
    // Not card.click(), which the artifact would see as a click of the reviewer.
    card.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    requestAnimationFrame(() => Reflect.deleteProperty(back, "focus"));

    for (const animation of content.getAnimations({ subtree: true })) animation.finish();
    content.scrollTop = scrollTop;
    const next = content.querySelector("textarea");
    if (writing && next) {
      onReplaced(next);
      next.focus({ preventScroll: true });
    }
  }

  async function check(): Promise<void> {
    if (document.hidden || checking || busy()) return;
    checking = true;
    try {
      if ((await changed()) && !busy()) await update();
    } catch {
      // Offline or restarting: the next round tries again.
    } finally {
      checking = false;
    }
  }

  const tick = () => void check();
  const timer = setInterval(tick, POLL_MS);
  document.addEventListener("visibilitychange", tick);
  void expired.then(() => {
    clearInterval(timer);
    document.removeEventListener("visibilitychange", tick);
  });
}
