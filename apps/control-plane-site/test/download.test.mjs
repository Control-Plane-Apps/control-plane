import * as NodeAssert from "node:assert/strict";
import * as NodeTest from "node:test";
import handler from "../api/download.mjs";

const originalFetch = globalThis.fetch;
NodeTest.afterEach(() => {
  globalThis.fetch = originalFetch;
});

function response() {
  const headers = new Map();
  return {
    headers,
    setHeader(name, value) {
      headers.set(name, value);
    },
    end() {},
  };
}

for (const owner of ["Control-Plane-Apps", "hometrace-apps"]) {
  NodeTest.test(`redirects to the arm64 DMG from ${owner}`, async () => {
    const dmg = `https://github.com/${owner}/control-plane/releases/download/0.0.54/Control-Plane-0.0.54-arm64.dmg`;
    globalThis.fetch = async () => ({
      ok: true,
      json: async () => ({
        assets: [
          {
            name: "Control-Plane-0.0.54-arm64.zip",
            browser_download_url: "https://example.com/zip",
          },
          { name: "Control-Plane-0.0.54-arm64.dmg", browser_download_url: dmg },
        ],
      }),
    });

    const res = response();
    await handler({ method: "GET" }, res);

    NodeAssert.equal(res.statusCode, 302);
    NodeAssert.equal(res.headers.get("Location"), dmg);
    NodeAssert.match(res.headers.get("Cache-Control"), /s-maxage=300/);
  });
}

NodeTest.test("rejects URLs outside the exact release asset paths", async () => {
  const name = "Control-Plane-0.0.54-arm64.dmg";
  const url = `https://github.com/hometrace-apps/control-plane/releases/download/0.0.54/${name}`;
  for (const invalid of [
    url.replace("https:", "http:"),
    url.replace("github.com", "github.com.example.org"),
    url.replace("hometrace-apps", "other"),
    url.replace("control-plane", "control-plane-fork"),
    url.replace("0.0.54/", "0.0.55/"),
    url.replace(name, "other.dmg"),
    url.replace(name, "../other"),
    url + "?download=1",
    url + "#fragment",
  ]) {
    globalThis.fetch = async () => ({
      ok: true,
      json: async () => ({ assets: [{ name, browser_download_url: invalid }] }),
    });
    const res = response();
    await handler({ method: "HEAD" }, res);
    NodeAssert.equal(
      res.headers.get("Location"),
      "https://github.com/Control-Plane-Apps/control-plane/releases/latest",
      invalid,
    );
    NodeAssert.equal(res.headers.get("Cache-Control"), "no-store");
  }
});

NodeTest.test("falls back to releases without caching an API failure", async () => {
  globalThis.fetch = async () => {
    throw new Error("GitHub unavailable");
  };

  const res = response();
  await handler({ method: "GET" }, res);

  NodeAssert.equal(
    res.headers.get("Location"),
    "https://github.com/Control-Plane-Apps/control-plane/releases/latest",
  );
  NodeAssert.equal(res.headers.get("Cache-Control"), "no-store");
});

NodeTest.test("rejects non-download methods", async () => {
  globalThis.fetch = async () => {
    throw new Error("unexpected fetch");
  };

  const res = response();
  await handler({ method: "POST" }, res);

  NodeAssert.equal(res.statusCode, 405);
  NodeAssert.equal(res.headers.get("Allow"), "GET, HEAD");
});
