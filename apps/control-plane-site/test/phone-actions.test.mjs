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
  const pill = rules.get(".actions .primary");
  NodeAssert.match(actions, /display:\s*grid;/);
  NodeAssert.match(actions, /grid-template-columns:\s*auto minmax\(0, 1fr\);/);
  NodeAssert.match(rules.get(".free"), /grid-column:\s*1 \/ -1;/);
  NodeAssert.match(pill, /min-width:\s*0;/);
  NodeAssert.match(pill, /white-space:\s*nowrap;/);
  NodeAssert.match(actions, /--action-height:\s*clamp\(40px, [^;]+, 48px\);/);
  for (const rule of [pill, rules.get(".badge img")]) {
    NodeAssert.match(rule, /height:\s*var\(--action-height\);/);
  }
});
