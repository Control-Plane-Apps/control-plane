import * as NodeAssert from "node:assert/strict";
import * as NodeFS from "node:fs";
import * as NodeTest from "node:test";

NodeTest.test("phone download controls share one row and height on narrow screens", () => {
  const css = NodeFS.readFileSync(new URL("../public/style.css", import.meta.url), "utf8");
  const phone = [...css.matchAll(/@media\s*\(max-width: 640px\)\s*\{([\s\S]*?)^\}/gm)]
    .map((match) => match[1])
    .join("\n");
  const rules = new Map(
    [...phone.matchAll(/^\s*([^{}]+?)\s*\{([^{}]*)\}/gm)].map(([, selector, body]) => [
      selector.trim(),
      body,
    ]),
  );
  const actions = rules.get(".actions");
  const pills = rules.get(".actions .primary,\n  .actions .iphone");
  NodeAssert.match(actions, /display:\s*grid;/);
  NodeAssert.match(actions, /grid-template-columns:\s*repeat\(2, minmax\(0, 1fr\)\);/);
  NodeAssert.match(rules.get(".free"), /grid-column:\s*1 \/ -1;/);
  NodeAssert.match(pills, /min-width:\s*0;/);
  NodeAssert.match(pills, /white-space:\s*nowrap;/);
  NodeAssert.match(actions, /--action-height:\s*48px;/);
  NodeAssert.match(pills, /height:\s*var\(--action-height\);/);
});

NodeTest.test("the short Mac label preserves the full accessible download name", () => {
  const html = NodeFS.readFileSync(new URL("../public/index.html", import.meta.url), "utf8");
  const css = NodeFS.readFileSync(new URL("../public/style.css", import.meta.url), "utf8");
  const link = html.match(/<a\b[^>]*data-download-location="hero"[^>]*>[\s\S]*?<\/a>/)?.[0];
  NodeAssert.ok(link);
  NodeAssert.match(link, /href="\/api\/download"/);
  NodeAssert.match(link, /aria-label="Download for Mac"/);
  NodeAssert.match(link, /<span class="download-full">Download for Mac<\/span>/);
  NodeAssert.match(link, /<span class="download-short" aria-hidden="true">For Mac<\/span>/);
  NodeAssert.match(css, /\.actions\s*\{[^}]*container-type:\s*inline-size;/);
  NodeAssert.match(css, /\.download-short\s*\{\s*display:\s*none;/);
  NodeAssert.match(
    css,
    /@container\s*\(width < \d+px\)\s*\{\s*\.download-full\s*\{\s*display:\s*none;\s*\}\s*\.download-short\s*\{\s*display:\s*inline;/,
  );
});

NodeTest.test("the iPhone button names the app in full and opens the App Store", () => {
  const html = NodeFS.readFileSync(new URL("../public/index.html", import.meta.url), "utf8");
  const link = html.match(/<a\b[^>]*class="button iphone"[^>]*>[\s\S]*?<\/a>/)?.[0];
  NodeAssert.ok(link);
  NodeAssert.match(link, /href="https:\/\/apps\.apple\.com\/us\/app\/[^"]+\/id6814526611"/);
  NodeAssert.match(link, /aria-label="Get the iPhone app"/);
  NodeAssert.match(link, /<span class="download-full">Get the iPhone app<\/span>/);
});

NodeTest.test("the rule heading keeps its second sentence on a separate, unbroken line", () => {
  const html = NodeFS.readFileSync(new URL("../public/index.html", import.meta.url), "utf8");
  const css = NodeFS.readFileSync(new URL("../public/style.css", import.meta.url), "utf8");
  NodeAssert.match(
    html,
    /class="say rule">\s*<h2>Set a rule once\. <span>Every agent follows it\.<\/span><\/h2>/,
  );
  // The two-column layout can be as narrow as the phone layout.
  const cap = css.match(/^@container\s*\(width < \d+px\)\s*\{\s*\.rule h2\s*\{([^}]*)\}/m)?.[1];
  NodeAssert.ok(cap);
  NodeAssert.match(cap, /font-size:\s*min\(clamp\([^)]+\), 11\.2cqi\);/);
  const secondLine = css.match(/\.rule h2 span\s*\{([^}]*)\}/)?.[1];
  NodeAssert.ok(secondLine);
  NodeAssert.match(secondLine, /display:\s*block;/);
  NodeAssert.match(secondLine, /white-space:\s*nowrap;/);
});
