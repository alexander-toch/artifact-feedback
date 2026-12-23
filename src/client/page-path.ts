import { MAX_URL } from "../shared.ts";

// Where a comment belongs: the same in every version, and without the grant, wherever a router has put it.
export function pagePath(pathname: string, hash: string, grant: string): string {
  const clean = (part: string) => part.replaceAll(`/c/${grant}`, "").replaceAll(grant, "");
  const path = clean(pathname).replace(/^\/*/, "/").replace(/\/$/, "/index.html");
  const route = hash.startsWith("#/") ? clean(hash.split("?")[0]) : "";
  // A link to #/ leads to the same view as the page without a hash.
  return (path + (route === "#/" ? "" : route)).slice(0, MAX_URL);
}

// From the first of these addresses that has one.
export function readGrant(...addresses: (() => string)[]): { grant: string; artifactId: string } {
  for (const address of addresses) {
    try {
      const grant = new URL(address()).pathname.split("/")[2];
      const payload = grant.split(".")[0].replaceAll("-", "+").replaceAll("_", "/");
      const { artifactId } = JSON.parse(atob(payload));
      if (typeof artifactId === "string") return { grant, artifactId };
    } catch {
      // Not an address of this artifact.
    }
  }
  throw new Error("The address has no grant");
}
