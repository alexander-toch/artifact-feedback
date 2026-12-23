export const LOCALES = ["en", "fr", "de", "es", "it", "pt", "ru", "ja", "ko"] as const;
export type Locale = (typeof LOCALES)[number];

export const PLACEHOLDER_EMAIL = "reviewer@artifact-feedback.invalid";
export const GRANT_HEADER = "X-Artifact-Grant";
export const MAX_NAME = 80;
// Characters of a comment or reply, counted as the maxlength of a text field counts them.
export const MAX_COMMENT = 2000;
// Counted once for reviewers and once for the team, which bounds the memory a list request can take.
export const MAX_COMMENTS_PER_ARTIFACT = 1000;
// Characters of the page a comment belongs to.
export const MAX_URL = 500;
export const DEFAULT_COLOR = "#2563eb";

// The only window message. It brings a MessagePort, which carries everything below.
export type FrameHello = { type: "af:ready"; grant: string };
export type FrameToPage = { type: "af:need-name" } | { type: "af:expired" };
export type PageToFrame =
  | { type: "af:init"; name: string | null; locale: Locale; color: string | null; write: boolean }
  | { type: "af:name"; name: string }
  | { type: "af:name-cancelled" };

export type PageData = {
  url: string;
  version: number;
  latest: number;
  locale: Locale;
  color: string | null;
  write: boolean;
};

// How a comment's urlPattern holds the version it was made on.
export const versionTag = (version: number) => `v${version}`;
export const taggedVersion = (tag: string | null) => Number(tag?.slice(1));

// Control characters take six bytes each in a response and mean nothing in a comment.
// U+E0000 to U+E007F spell out text that people can't see and agents can read.
export const plainText = (text: string) =>
  text.replaceAll("\r\n", "\n").replace(/[^\P{Cc}\t\n]|[\u{E0000}-\u{E007F}]/gu, "");

// Empty when nothing usable is left.
export const cleanName = (name: string) =>
  Array.from(name.replace(/[\p{Cc}\u{E0000}-\u{E007F}]/gu, "").trim())
    .slice(0, MAX_NAME)
    .join("")
    .trim();
