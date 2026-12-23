import { expect, test } from "vitest";
import { pagePath, readGrant } from "../src/client/page-path.ts";
import { MAX_URL } from "../src/shared.ts";
import { signGrant } from "../src/tokens.ts";

test.each([
  ["/c/GRANT/", "", "/index.html"],
  ["/c/GRANT/index.html", "", "/index.html"],
  ["/c/GRANT/sub/", "", "/sub/index.html"],
  ["/c/GRANT/a/c/x.html", "", "/a/c/x.html"],
  ["/c/GRANT/%C3%BCber%20uns.html", "", "/%C3%BCber%20uns.html"],
  ["/c/GRANT/index.html", "#pricing", "/index.html"],
  ["/c/GRANT/index.html", "#/checkout", "/index.html#/checkout"],
  ["/c/GRANT/index.html", "#/checkout?step=2", "/index.html#/checkout"],
  ["/c/GRANT/", "#/", "/index.html"],
  ["/c/GRANT/", "#/?step=1", "/index.html"],
  ["/c/GRANT/", "#/c/GRANT/", "/index.html"],
  // What a router in the artifact makes of the address.
  ["/dashboard", "", "/dashboard"],
  ["/", "", "/index.html"],
  ["/c/GRANT", "", "/index.html"],
  ["/c/GRANT//team.html", "", "/team.html"],
  ["/app/c/GRANT/", "", "/app/index.html"],
  ["/c/GRANT/", "#/c/GRANT/index.html", "/index.html#/index.html"],
  ["/c/GRANT/", "#/login/%2Fc%2FGRANT%2F", "/index.html#/login/%2Fc%2F%2F"],
])("%s%s → %s", (pathname, hash, path) => expect(pagePath(pathname, hash, "GRANT")).toBe(path));

test("a route that carries data is cut to the length the API takes", () => {
  expect(pagePath("/c/GRANT/", `#/${"x".repeat(900)}`, "GRANT")).toHaveLength(MAX_URL);
});

test("the grant and its artifact are read from the address", () => {
  const grant = signGrant("s".repeat(32), {
    artifactId: "cm4abc",
    slug: "häuser-🏠",
    version: 2,
    write: true,
  });
  const address = `https://review.test/c/${grant}/sub/page.html`;
  expect(readGrant(() => address)).toEqual({ grant, artifactId: "cm4abc" });

  // An artifact can replace what the browser says about the page load.
  for (const other of ["https://cdn.test/lib/app.js", "https://cdn.test/c/MTIz/x.js", "/no/address"]) {
    expect(
      readGrant(
        () => other,
        () => address,
      ).grant,
    ).toBe(grant);
  }
  const broken = () => {
    throw new TypeError("performance is null");
  };
  expect(readGrant(broken, () => address).grant).toBe(grant);
});

test.each(["/", "/c/", "/c/nonsense/index.html"])("%s has no readable grant", (pathname) =>
  expect(() => readGrant(() => `https://review.test${pathname}`)).toThrow(),
);
