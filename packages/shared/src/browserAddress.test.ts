import { describe, expect, it } from "@effect/vitest";

import {
  browserSearchQueryFromUrl,
  browserSearchSuggestionQuery,
  browserSearchUrl,
  resolveBrowserAddress,
} from "./browserAddress.ts";

const resolve = (text: string) => resolveBrowserAddress(text, "google");
const googleSearch = (query: string) => ({
  _tag: "Search",
  query,
  url: `https://www.google.com/search?q=${encodeURIComponent(query)}`,
});

describe("resolveBrowserAddress", () => {
  it("searches text with spaces: boise weather", () => {
    expect(resolve("boise weather")).toEqual(googleSearch("boise weather"));
  });

  it("searches a single word: test", () => {
    expect(resolve("test")).toEqual(googleSearch("test"));
  });

  it("searches a dotted word without a real domain ending: node.js", () => {
    expect(resolve("node.js")).toEqual(googleSearch("node.js"));
  });

  it("searches numbers that the URL parser would read as an IP: 3.14", () => {
    expect(resolve("3.14")).toEqual(googleSearch("3.14"));
  });

  it("searches an email address", () => {
    expect(resolve("n@example.com")).toEqual(googleSearch("n@example.com"));
  });

  it("opens a domain with a real ending over https: hometrace.co", () => {
    expect(resolve("hometrace.co")).toEqual({ _tag: "Open", url: "https://hometrace.co/" });
    expect(resolve("docs.hometrace.co/guide?x=1")).toEqual({
      _tag: "Open",
      url: "https://docs.hometrace.co/guide?x=1",
    });
  });

  it("opens a word followed by a slash: test/", () => {
    expect(resolve("test/")).toEqual({ _tag: "Open", url: "http://test/" });
  });

  it("opens localhost over http", () => {
    expect(resolve("localhost")).toEqual({ _tag: "Open", url: "http://localhost/" });
  });

  it("opens localhost:3000 over http", () => {
    expect(resolve("localhost:3000")).toEqual({ _tag: "Open", url: "http://localhost:3000/" });
  });

  it("opens 127.0.0.1:3000 over http", () => {
    expect(resolve("127.0.0.1:3000")).toEqual({ _tag: "Open", url: "http://127.0.0.1:3000/" });
    expect(resolve("[::1]:5173/app")).toEqual({ _tag: "Open", url: "http://[::1]:5173/app" });
  });

  it("opens a machine name with a port: office-1:3000", () => {
    expect(resolve("office-1:3000")).toEqual({ _tag: "Open", url: "http://office-1:3000/" });
  });

  it("opens local network names over http: mymac.local:3000", () => {
    expect(resolve("mymac.local:3000")).toEqual({
      _tag: "Open",
      url: "http://mymac.local:3000/",
    });
  });

  it("opens https:// and http:// addresses exactly as pasted", () => {
    const pasted = "https://Example.com/a%20b?q=Boise+Weather#Top";
    expect(resolve(`  ${pasted}  `)).toEqual({ _tag: "Open", url: pasted });
    expect(resolve("http://localhost:3000")).toEqual({
      _tag: "Open",
      url: "http://localhost:3000",
    });
  });

  it("reports other schemes and broken addresses instead of failing silently", () => {
    expect(resolve("file:///etc/passwd")).toMatchObject({ _tag: "Invalid" });
    expect(resolve("ftp://example.com")).toEqual({
      _tag: "Invalid",
      message: "The browser only opens http and https addresses, not ftp addresses.",
    });
    expect(resolve("https://exa mple.com")).toMatchObject({ _tag: "Invalid" });
  });

  it("ignores blank input", () => {
    expect(resolve("   ")).toBeNull();
  });
});

describe("browserSearchUrl", () => {
  it("builds a URL-encoded search for each engine", () => {
    const query = "c++ & rust?";
    const encoded = "c%2B%2B%20%26%20rust%3F";
    expect(browserSearchUrl(query, "google")).toBe(`https://www.google.com/search?q=${encoded}`);
    expect(browserSearchUrl(query, "duckduckgo")).toBe(`https://duckduckgo.com/?q=${encoded}`);
    expect(browserSearchUrl(query, "bing")).toBe(`https://www.bing.com/search?q=${encoded}`);
    expect(browserSearchUrl(query, "brave")).toBe(`https://search.brave.com/search?q=${encoded}`);
  });

  it("uses the chosen engine when resolving a search", () => {
    expect(resolveBrowserAddress("boise weather", "duckduckgo")).toEqual({
      _tag: "Search",
      query: "boise weather",
      url: "https://duckduckgo.com/?q=boise%20weather",
    });
  });
});

describe("browserSearchQueryFromUrl", () => {
  it("reads the search words back from each engine's results page", () => {
    for (const engine of ["google", "duckduckgo", "bing", "brave"] as const) {
      expect(browserSearchQueryFromUrl(browserSearchUrl("boise weather", engine))).toBe(
        "boise weather",
      );
    }
    // What engines redirect to after a search.
    expect(
      browserSearchQueryFromUrl("https://www.google.com/search?q=boise+weather&sca_esv=1"),
    ).toBe("boise weather");
  });

  it("leaves other pages alone", () => {
    expect(browserSearchQueryFromUrl("https://www.google.com/maps?q=boise")).toBeNull();
    expect(browserSearchQueryFromUrl("https://example.com/search?q=boise")).toBeNull();
    expect(browserSearchQueryFromUrl("not a url")).toBeNull();
  });
});

describe("browserSearchSuggestionQuery", () => {
  it("allows search text of two or more characters", () => {
    expect(browserSearchSuggestionQuery("  bo ")).toBe("bo");
    expect(browserSearchSuggestionQuery("boise weather")).toBe("boise weather");
    expect(browserSearchSuggestionQuery("node.js")).toBe("node.js");
  });

  it.each([
    "",
    "b",
    "localhost",
    "localhost:3000",
    "127.0.0.1:3000",
    "office-1:3000",
    "mymac.local",
    "hometrace.co",
    "hometrace.co/pricing",
    "https://example.com",
    "http://10.0.0.2/x",
    "[::1]:3000",
    "x".repeat(201),
  ])("refuses %j", (text) => {
    expect(browserSearchSuggestionQuery(text)).toBeNull();
  });
});
