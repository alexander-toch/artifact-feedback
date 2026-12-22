// SitePing's labels name the library, which means nothing to a reviewer. Its nine languages place the name differently.
export function withoutLibraryName(label: string): string {
  const rest = label.replace(/^Siteping[\s—-]*|\s+(d[eio]\s+)?Siteping/, "");
  return rest.charAt(0).toUpperCase() + rest.slice(1);
}
