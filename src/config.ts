import { readFileSync, statSync } from "node:fs";
import { extname } from "node:path";

export type Config = {
  publicUrl: string; // origin only, no trailing slash
  publishToken: string;
  secret: string;
  reviewPassword?: string;
  dataDir: string;
  port: number;
  maxUploadBytes: number;
  expireAfterDays?: number;
  brand: { name?: string; logo?: string; color?: string }; // logo is always a data URI here
};

export class ConfigError extends Error {
  override name = "ConfigError";
}

const LOGO_TYPES: Record<string, string> = {
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
};

const LOGO_MAX_BYTES = 256 * 1024;
const LOGO_DATA_URI = /^data:image\/(?:svg\+xml|png|jpeg|webp|gif);base64,([A-Za-z0-9+/]+={0,2})$/;

export function loadConfig(env: NodeJS.ProcessEnv): Config {
  const problems: string[] = [];
  const optional = (name: string) => env[name] || undefined;

  const required = (name: string) => {
    const value = optional(name);
    if (!value) problems.push(`${name} is required`);
    return value ?? "";
  };

  // A trailing newline from a mounted secret would otherwise fail every comparison without a hint.
  const untrimmed = (name: string, value: string) => {
    if (value !== value.trim()) problems.push(`${name} must not have leading or trailing whitespace`);
    return value;
  };

  const key = (name: string) => {
    const value = untrimmed(name, required(name));
    if (value && value.length < 32) problems.push(`${name} must be at least 32 characters`);
    return value;
  };

  const publishToken = () => {
    const value = key("PUBLISH_TOKEN");
    // Node decodes headers as latin1, and a space would split the Authorization value.
    if (/[^!-~]/.test(value)) problems.push("PUBLISH_TOKEN must be printable ASCII without spaces");
    return value;
  };

  const positiveInt = (name: string, max: number) => {
    const value = optional(name);
    if (value === undefined) return undefined;
    const number = Number(value);
    if (!/^\d+$/.test(value) || number < 1 || number > max) {
      problems.push(`${name} must be a whole number from 1 to ${max}`);
    }
    return number;
  };

  const publicUrl = () => {
    const value = required("PUBLIC_URL");
    if (!value) return "";
    const url = URL.parse(value);
    if (!url || !/^https?:$/.test(url.protocol) || url.username || url.password || /[?#]/.test(value)) {
      problems.push("PUBLIC_URL must be an http(s) URL without credentials, query or fragment");
      return "";
    }
    // Content and the widget are addressed from the root of the host.
    if (url.pathname !== "/") problems.push("PUBLIC_URL must not have a path, only the scheme and host");
    return url.origin;
  };

  const logo = () => {
    const value = optional("BRAND_LOGO");
    if (!value) return undefined;
    if (value.startsWith("data:")) {
      const data = LOGO_DATA_URI.exec(value)?.[1];
      if (data && Buffer.byteLength(data, "base64") <= LOGO_MAX_BYTES) return value;
    } else {
      const type = LOGO_TYPES[extname(value).toLowerCase()];
      try {
        const file = statSync(value);
        if (type && file.isFile() && file.size <= LOGO_MAX_BYTES) {
          return `data:${type};base64,${readFileSync(value).toString("base64")}`;
        }
      } catch {}
    }
    problems.push(
      "BRAND_LOGO must be a base64 data:image/ URI or a file (svg, png, jpg, gif, webp), at most 256 KB",
    );
  };

  const color = optional("BRAND_COLOR");
  if (color && !/^#[0-9a-f]{6}$/i.test(color)) problems.push("BRAND_COLOR must be #rrggbb");

  const name = optional("BRAND_NAME")?.trim() || undefined;
  if (optional("BRAND_LOGO") && !name) {
    problems.push("BRAND_NAME is required when BRAND_LOGO is set, as the text for people who cannot see it");
  }

  const config: Config = {
    publicUrl: publicUrl(),
    publishToken: publishToken(),
    secret: key("SECRET"),
    reviewPassword: untrimmed("REVIEW_PASSWORD", env.REVIEW_PASSWORD ?? "") || undefined,
    dataDir: optional("DATA_DIR") ?? "/data",
    port: positiveInt("PORT", 65535) ?? 8080,
    maxUploadBytes: (positiveInt("MAX_UPLOAD_MB", 500) ?? 25) * 1024 * 1024,
    expireAfterDays: positiveInt("EXPIRE_AFTER_DAYS", 3650),
    brand: { name, logo: logo(), color },
  };

  if (problems.length > 0) throw new ConfigError(`Invalid configuration:\n  ${problems.join("\n  ")}`);
  return config;
}
