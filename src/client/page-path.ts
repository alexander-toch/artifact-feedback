import { MAX_URL } from "../shared.ts";

// Where a comment belongs: the same in every version, and without the grant, wherever a router has put it.
export function pagePath(pathname: string, hash: string, grant: string): string {
  const clean = (part: string) => part.replaceAll(`/c/${grant}`, "").replaceAll(grant, "");
  const path = clean(pathname).replace(/^\/*/, "/").replace(/\/$/, "/index.html");
  const route = hash.startsWith("#/") ? clean(hash.split("?")[0]) : "";
  return (path + route).slice(0, MAX_URL);
}

export function readGrant(pathname: string): { grant: string; artifactId: string } {
  const grant = pathname.split("/")[2];
  const payload = grant.split(".")[0].replaceAll("-", "+").replaceAll("_", "/");
  return { grant, artifactId: JSON.parse(atob(payload)).artifactId };
}
