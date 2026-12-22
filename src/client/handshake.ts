import type { FrameHello } from "../shared.ts";

type Hello = {
  data: { [key in keyof FrameHello]?: unknown } | null;
  source: unknown;
  ports: readonly MessagePort[];
};
type Frame = { contentWindow: unknown; getAttribute(name: "src"): string | null };

// A foreign page in the sandboxed frame has the origin "null" too, so only the grant tells them apart.
export function acceptPort({ data, source, ports }: Hello, frame: Frame | null): MessagePort | null {
  if (!frame || source !== frame.contentWindow || data?.type !== "af:ready") return null;
  if (typeof data.grant !== "string" || frame.getAttribute("src") !== `/c/${data.grant}/`) return null;
  return ports.length === 1 ? ports[0] : null;
}
