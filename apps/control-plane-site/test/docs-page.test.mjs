import assert from "node:assert/strict";
import { readFile, readdir } from "node:fs/promises";
import { test } from "node:test";

const publicDir = new URL("../public/", import.meta.url);
const read = (path) => readFile(new URL(path, publicDir), "utf8");

test("the homepage links to the docs", async () => {
  assert.match(await read("index.html"), /class="button secondary" href="\/docs"/);
});

test("every section link on the docs page has a target", async () => {
  const docs = await read("docs.html");
  const links = [...docs.matchAll(/href="#([^"]+)"/g)].map((match) => match[1]);
  assert.ok(links.length > 10);
  for (const id of links) assert.ok(docs.includes(`id="${id}"`), `missing #${id}`);
});

test("no page links to Support in its navigation", async () => {
  const pages = (await readdir(publicDir, { recursive: true })).filter((p) => p.endsWith(".html"));
  for (const page of pages) assert.doesNotMatch(await read(page), /href="\/support"/, page);
});

test("the docs page sends people to GitHub Issues, not an email address", async () => {
  const docs = await read("docs.html");
  assert.match(docs, /href="https:\/\/github\.com\/Control-Plane-Apps\/control-plane\/issues"/);
  assert.doesNotMatch(docs, /mailto:/);
});
