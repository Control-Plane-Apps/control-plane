/**
 * Bundles the live browser page that runs inside the phone's web view.
 *
 *   node scripts/build-browser-page.mts            writes livePage.generated.json
 *   node scripts/build-browser-page.mts --preview  serves it with a pretend browser
 *
 * The page has to be one string: an over-the-air update carries JavaScript, and a
 * web view cannot load app modules. A test fails when the file is out of date.
 */
import * as NodeFSP from "node:fs/promises";
import * as NodeHttp from "node:http";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";

import { build, minify } from "vite-plus";

const feature = NodeURL.fileURLToPath(new URL("../src/features/browser/", import.meta.url));
const output = NodePath.join(feature, "livePage.generated.json");

async function bundle(entry: string): Promise<string> {
  const result = await build({
    configFile: false,
    envFile: false,
    logLevel: "error",
    root: feature,
    build: {
      write: false,
      minify: false,
      target: "safari17",
      lib: { entry: NodePath.join(feature, entry), formats: ["iife"], name: "page" },
    },
  });
  const outputs = Array.isArray(result) ? result : [result];
  const chunk = outputs.flatMap((item) => ("output" in item ? item.output : []))[0];
  if (chunk?.type !== "chunk") throw new Error(`${entry} did not produce a script.`);
  const { code } = await minify("page.js", chunk.code);
  // Inside a script element these would end it.
  return code.replaceAll("</script", "<\\/script").replaceAll("<!--", "<\\!--").trim();
}

/** Only this one script may run, and the page may only open sockets. */
const POLICY = [
  "default-src 'none'",
  "script-src 'unsafe-inline'",
  "style-src 'unsafe-inline'",
  "img-src blob:",
  "connect-src ws: wss:",
  "form-action 'none'",
  "base-uri 'none'",
].join("; ");

export async function buildBrowserPage(before = ""): Promise<string> {
  const css = await NodeFSP.readFile(NodePath.join(feature, "page/page.css"), "utf8");
  const script = await bundle("page/main.ts");
  return [
    "<!doctype html>",
    '<html lang="en"><head><meta charset="utf-8">',
    `<meta http-equiv="Content-Security-Policy" content="${POLICY}">`,
    '<meta name="viewport" content="width=device-width,initial-scale=1,maximum-scale=1,user-scalable=no,viewport-fit=cover">',
    "<title>Browser</title>",
    `<style>${css.replaceAll(/\/\*[\s\S]*?\*\//g, "").replaceAll(/\s+/g, " ")}</style>`,
    "</head><body>",
    before === "" ? "" : `<script>${before}</script>`,
    `<script>${script}</script>`,
    "</body></html>",
  ].join("");
}

async function main(): Promise<void> {
  if (!process.argv.includes("--preview")) {
    await NodeFSP.writeFile(
      output,
      `${JSON.stringify({ html: await buildBrowserPage() }, null, 2)}\n`,
    );
    return;
  }
  const server = NodeHttp.createServer((request, response) => {
    if (new URL(request.url ?? "/", "http://localhost").pathname !== "/") {
      response.writeHead(404).end();
      return;
    }
    bundle("testing/pretendApp.ts")
      .then(buildBrowserPage)
      .then(
        (html) => response.writeHead(200, { "content-type": "text/html" }).end(html),
        (error: unknown) => response.writeHead(500).end(String(error)),
      );
  });
  server.listen(Number(process.env.PORT ?? 0), "127.0.0.1", () => {
    const address = server.address();
    if (address && typeof address === "object") console.log(`http://127.0.0.1:${address.port}/`);
  });
}

if (process.argv[1] === NodeURL.fileURLToPath(import.meta.url)) await main();
