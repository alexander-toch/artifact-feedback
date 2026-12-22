import { MAX_URL } from "../shared.ts";

const PREFIX = /^\/c\/[^/]+(?=\/)/;

// Where a comment belongs: the same in every version, and without the grant.
export function pagePath(pathname: string, hash: string): string {
  const path = pathname.replace(PREFIX, "").replace(/\/$/, "/index.html");
  const route = hash.startsWith("#/") ? hash.split("?")[0] : "";
  return (path + route).slice(0, MAX_URL);
}

export function readGrant(pathname: string): { grant: string; artifactId: string } {
  const grant = pathname.split("/")[2];
  const payload = grant.split(".")[0].replaceAll("-", "+").replaceAll("_", "/");
  return { grant, artifactId: JSON.parse(atob(payload)).artifactId };
}
