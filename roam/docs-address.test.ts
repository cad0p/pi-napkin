import { describe, expect, it } from "vitest";
import {
  docsAddress,
  docsNote,
  docsPlaces,
  docsUrl,
} from "./docs-address.ts";

const fact = (over = {}) =>
  JSON.stringify({
    url: "https://docs.pier.piercloud.net",
    root: "/home/pier/docs",
    links: { Goldmine: "/home/pier/personal/github/Goldmine" },
    ...over,
  });

describe("docsPlaces", () => {
  it("refuses an address a page must not frame", () => {
    for (const url of ["http://docs.x", "javascript:1", "https://a:b@docs.x", ""])
      expect(docsPlaces(fact({ url }))).toBeUndefined();
    expect(docsPlaces('{"url":"https://docs.x"}')).toBeUndefined();
    expect(docsPlaces("not json")).toBeUndefined();
  });
  it("keeps the origin alone", () => {
    expect(docsPlaces(fact({ url: "https://docs.x/a; script-src *" }))?.url).toBe(
      "https://docs.x",
    );
  });
});

describe("docsNote", () => {
  const places = docsPlaces(fact());
  const note = (path: string) => places && docsNote(places, path);
  it("knows a note by its place in Docs, and by the real place of a linked folder", () => {
    expect(note("/home/pier/docs/Goldmine/a b.md")).toBe("Goldmine/a b.md");
    expect(note("/home/pier/personal/github/Goldmine/People/Ada.md")).toBe(
      "Goldmine/People/Ada.md",
    );
  });
  it("leaves every other file alone", () => {
    for (const path of [
      "/home/pier/personal/github/pc-tenant/README.md",
      "/home/pier/personal/github/Goldmine-2/a.md",
      "/home/pier/docs/a.txt",
      "/home/pier/docs/.git/a.md",
      "/home/pier/docs/../secret.md",
      "/home/pier/docs//a.md",
    ])
      expect(note(path)).toBeUndefined();
  });
});

it("spells the address with no .md and every name encoded", () => {
  expect(docsUrl("https://docs.x", "a b/c#d.md")).toBe(
    "https://docs.x/a%20b/c%23d",
  );
  expect(docsAddress("home-piroam.pier.piercloud.net", "x.md")).toBe(
    "https://docs.pier.piercloud.net/x",
  );
  expect(docsAddress("localhost", "x.md")).toBeUndefined();
});
