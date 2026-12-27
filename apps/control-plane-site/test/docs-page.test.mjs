import * as NodeAssert from "node:assert/strict";
import * as NodeFSP from "node:fs/promises";
import * as NodeTest from "node:test";

const publicDir = new URL("../public/", import.meta.url);
const read = (path) => NodeFSP.readFile(new URL(path, publicDir), "utf8");

NodeTest.test("the homepage links to the docs", async () => {
  NodeAssert.match(await read("index.html"), /class="button secondary" href="\/docs"/);
});

NodeTest.test("every section link on the docs page has a target", async () => {
  const docs = await read("docs.html");
  const links = [...docs.matchAll(/href="#([^"]+)"/g)].map((match) => match[1]);
  NodeAssert.ok(links.length > 10);
  for (const id of links) NodeAssert.ok(docs.includes(`id="${id}"`), `missing #${id}`);
});

NodeTest.test("no page links to Support in its navigation", async () => {
  const pages = (await NodeFSP.readdir(publicDir, { recursive: true })).filter((p) =>
    p.endsWith(".html"),
  );
  for (const page of pages) NodeAssert.doesNotMatch(await read(page), /href="\/support"/, page);
});

NodeTest.test("the docs page sends people to GitHub Issues, not an email address", async () => {
  const docs = await read("docs.html");
  NodeAssert.match(docs, /href="https:\/\/github\.com\/Control-Plane-Apps\/control-plane\/issues"/);
  NodeAssert.doesNotMatch(docs, /mailto:/);
});
