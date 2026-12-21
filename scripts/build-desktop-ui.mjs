// Build apps/web with --base /__ui/<HEAD>/ in a clean checkout.
// node scripts/build-desktop-ui.mjs inspect <base-sha> <dist>
// Trusted compatibility runner adds {passed:true,shell,server,bridge} to that
// exact inspection after testing. Keep this receipt outside the untrusted dist.
// node scripts/build-desktop-ui.mjs sign <receipt.json> <dist> <output> <sequence> <public.pem> < private.pem
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeURL from "node:url";
import * as NodePath from "node:path";

const sha256 = (bytes) => NodeCrypto.createHash("sha256").update(bytes).digest("hex");
const git = (...args) => NodeChildProcess.execFileSync("git", args, { encoding: "utf8" });

function eligibleRevision(base) {
  if (typeof base !== "string" || !/^[a-f0-9]{40}$/.test(base)) throw Error("Expected base SHA");
  const revision = git("rev-parse", "HEAD").trim();
  if (git("status", "--porcelain", "--untracked-files=normal")) throw Error("Dirty checkout");
  git("merge-base", "--is-ancestor", base, revision);
  // Include both sides of renames. Never infer compatibility for tooling,
  // dependencies, shared packages, native code or changes to file modes.
  const changes = git("diff", "--raw", "-z", "--no-renames", base, revision, "--").split("\0");
  if (changes.length === 1) throw Error("No UI changes");
  for (let i = 0; i < changes.length - 1; i += 2) {
    const path = changes[i + 1];
    if (
      !/^:(100644|000000) (100644|000000) /.test(changes[i]) ||
      !/^apps\/web\/(src\/.+\.(tsx?|css|svg|png|webp|woff2?)|public\/.+\.(png|ico|svg|webp|woff2?)|index\.html)$/.test(
        path,
      )
    ) {
      throw Error("Ineligible UI change: " + path);
    }
  }
  return revision;
}

export function inspect(base, dist, destination) {
  const revision = eligibleRevision(base);
  return { base, revision, ...measureAssets(revision, dist, destination) };
}

// The destination checks the transferred dist without needing the source checkout.
export function measureAssets(revision, dist, destination) {
  const files = [];
  let index;
  function visit(relative) {
    const input = NodePath.join(dist, relative);
    const stat = NodeFS.lstatSync(input);
    if (stat.isDirectory()) {
      if (destination) NodeFS.mkdirSync(NodePath.join(destination, relative));
      for (const name of NodeFS.readdirSync(input).sort()) {
        // Vite emits build metadata alongside the runtime assets.
        if (
          !relative &&
          name === ".vite" &&
          NodeFS.lstatSync(NodePath.join(input, name)).isDirectory()
        ) {
          const metadata = NodeFS.readdirSync(NodePath.join(input, name));
          if (
            metadata.length === 1 &&
            metadata[0] === "manifest.json" &&
            NodeFS.lstatSync(NodePath.join(input, name, "manifest.json")).isFile()
          )
            continue;
        }
        if (name.startsWith(".") || /[\\?#%\p{Cc}]/u.test(name)) throw Error("Unsafe asset name");
        visit(NodePath.join(relative, name));
      }
    } else {
      if (!relative || !stat.isFile()) throw Error("Expected regular UI asset");
      const bytes = NodeFS.readFileSync(input);
      if (relative === "index.html") index = bytes.toString("utf8");
      files.push({ path: relative, size: bytes.length, sha256: sha256(bytes) });
      if (destination)
        NodeFS.writeFileSync(NodePath.join(destination, relative), bytes, { flag: "wx" });
    }
  }
  visit("");
  const prefix = "/__ui/" + revision + "/";
  const paths = new Set(files.map((file) => file.path));
  const references = [...(index ?? "").matchAll(/\b(src|href)\s*=\s*["']([^"']+)["']/gi)];
  if (
    !references.some(([, attr, url]) => attr === "src" && url.endsWith(".js")) ||
    references.some(([, , url]) => !url.startsWith(prefix) || !paths.has(url.slice(prefix.length)))
  ) {
    throw Error("Missing or unpinned UI entry assets");
  }
  return { files, filesSha256: sha256(JSON.stringify(files)) };
}

export function produce(receipt, dist, output, sequence, publicKey, readKey = () => NodeFS.readFileSync(0)) {
  const { base, shell, server, bridge } = receipt;
  if (
    receipt.passed !== true ||
    typeof shell !== "string" ||
    !/^\d+\.\d+\.\d+$/.test(shell) ||
    typeof server !== "string" ||
    !/^\d+\.\d+\.\d+$/.test(server) ||
    bridge !== 1
  )
    throw Error("Unknown UI compatibility");
  if (!Number.isSafeInteger(sequence) || sequence < 1) throw Error("Invalid sequence");
  if (
    NodePath.resolve(output) === NodePath.resolve(dist) ||
    NodePath.resolve(output).startsWith(NodePath.resolve(dist) + NodePath.sep)
  )
    throw Error("Output must be outside dist");
  const key = NodeCrypto.createPublicKey(publicKey);
  if (key.asymmetricKeyType !== "ed25519") throw Error("Expected Ed25519");
  const staging = NodeFS.mkdtempSync(NodePath.join(NodePath.dirname(output), ".ui-"));
  try {
    const { revision, files, filesSha256 } = inspect(base, dist, NodePath.join(staging, "client"));
    if (receipt.revision !== revision || receipt.filesSha256 !== filesSha256)
      throw Error("Untested UI revision or bytes");
    const manifest = Buffer.from(
      JSON.stringify({
        channel: "stable",
        revision,
        sequence,
        compatibility: [{ shell, server, bridge }],
        files,
      }),
    );
    const privateKey = NodeCrypto.createPrivateKey(readKey());
    if (privateKey.asymmetricKeyType !== "ed25519") throw Error("Expected Ed25519");
    const signature = NodeCrypto.sign(null, manifest, privateKey);
    if (!NodeCrypto.verify(null, manifest, key, signature))
      throw Error("Signing key does not match pinned public key");
    NodeFS.writeFileSync(NodePath.join(staging, "manifest.json"), manifest);
    NodeFS.writeFileSync(NodePath.join(staging, "manifest.sig"), signature.toString("base64"));
    NodeFS.renameSync(staging, output);
  } finally {
    NodeFS.rmSync(staging, { recursive: true, force: true });
  }
}

// node scripts/build-desktop-ui.mjs run DIRECTORY DIST < private.pem
async function main() {
  const [command, input, dist, output, sequence, pin, ...extra] = process.argv.slice(2);
  if (command === "run" && dist && output === undefined) {
    const { runDesktopUi } = await import("./lib/desktop-ui-job.mjs");
    const results = await runDesktopUi(input, dist);
    console.log(JSON.stringify(results));
    if (results.some((host) => host.status !== "active")) process.exitCode = 1;
  } else if (command === "inspect" && dist && output === undefined) {
    const { base, revision, filesSha256 } = inspect(input, dist);
    console.log(JSON.stringify({ base, revision, filesSha256 }));
  } else if (command === "sign" && pin && extra.length === 0) {
    produce(
      JSON.parse(NodeFS.readFileSync(input, "utf8")),
      dist,
      output,
      Number(sequence),
      NodeFS.readFileSync(pin),
    );
  } else {
    throw Error("Expected inspect BASE DIST or sign RECEIPT DIST OUTPUT SEQUENCE PUBLIC_KEY");
  }
}

if (process.argv[1] && import.meta.url === NodeURL.pathToFileURL(process.argv[1]).href) {
  void main().catch((error) => {
    console.error(error.message);
    process.exitCode = 1;
  });
}
