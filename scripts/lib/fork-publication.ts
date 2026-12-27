// @effect-diagnostics nodeBuiltinImport:off - Standalone release tooling.
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import { forkDesktopReleaseAssetNames } from "../fork-desktop-version.ts";
import { FORK_APP_BASE_NAME } from "./fork-identity.ts";
import { parseUpdateManifest } from "./update-manifest.ts";

export interface Asset {
  name: string;
  sha512: string;
  size: number;
}

export async function desktopAssets(directory: string, version: string) {
  if (!/^\d+\.\d+\.\d+$/.test(version)) throw Error("Expected a stable version without a prefix");
  const assets: Asset[] = [];
  for (const name of forkDesktopReleaseAssetNames(version)) {
    const hash = NodeCrypto.createHash("sha512");
    let size = 0;
    for await (const chunk of NodeFS.createReadStream(NodePath.join(directory, name))) {
      hash.update(chunk);
      size += chunk.length;
    }
    if (!size) throw Error("Empty asset " + name);
    assets.push({ name, size, sha512: hash.digest("base64") });
  }
  const path = NodePath.join(directory, "latest-mac.yml");
  const raw = NodeFS.readFileSync(path, "utf8");
  const manifest = parseUpdateManifest(raw, path, "macOS");
  const files = assets.filter((a) => /\.(zip|dmg)$/.test(a.name));
  if (
    manifest.version !== version ||
    manifest.files.length !== files.length ||
    !files.every((a) =>
      manifest.files.some((f) => f.url === a.name && f.sha512 === a.sha512 && f.size === a.size),
    )
  ) {
    throw Error("Manifest differs from signed files");
  }
  const legacy = (key: string) =>
    raw
      .split(/\r?\n/)
      .find((line) => line.startsWith(key + ":"))
      ?.slice(key.length + 1)
      .trim()
      .replace(/^'|'$/g, "");
  if (
    (legacy("path") || legacy("sha512")) &&
    !files.some((a) => a.name === legacy("path") && a.sha512 === legacy("sha512"))
  )
    throw Error("Invalid legacy update digest");
  return assets;
}

export interface Remote {
  id: string;
  tagName: string;
  targetCommitish: string;
  isDraft: boolean;
  isPrerelease: boolean;
  assets: { name: string; size: number }[];
}
export interface Publication {
  version: string;
  commit: string;
  notes: string;
  assets: Asset[];
  directory: string;
  downloads: string;
}
export interface Journal {
  guard: () => void;
  get: (key: string) => string | undefined;
  save: (key: string, value: string) => void;
}

export function github(repo: string) {
  if (!/^[\w.-]+\/[\w.-]+$/.test(repo)) throw Error("Invalid repository");
  const gh = (...args: string[]) =>
    NodeChildProcess.execFileSync("gh", ["release", ...args, "--repo", repo], {
      encoding: "utf8",
      timeout: 600_000,
    });
  return {
    inspect(version: string): Remote | undefined {
      const list: { tagName: string }[] = JSON.parse(
        gh("list", "--limit", "1000", "--json", "tagName"),
      );
      const matches = list.filter((item) => item.tagName === version);
      if (matches.length > 1 || (!matches.length && list.length >= 1000))
        throw Error("Ambiguous release list");
      if (!matches.length) return undefined;
      return JSON.parse(
        gh("view", version, "--json", "id,tagName,targetCommitish,isDraft,isPrerelease,assets"),
      );
    },
    tag(version: string) {
      return NodeChildProcess.execFileSync(
        "git",
        ["ls-remote", "--tags", `https://github.com/${repo}.git`, "refs/tags/" + version],
        { encoding: "utf8", timeout: 60000 },
      )
        .trim()
        .split(/\s/)[0];
    },
    create(p: Publication) {
      gh(
        "create",
        p.version,
        "--draft",
        "--target",
        p.commit,
        "--title",
        FORK_APP_BASE_NAME + " " + p.version,
        "--notes",
        p.notes,
      );
    },
    upload(p: Publication, name: string) {
      gh("upload", p.version, NodePath.join(p.directory, name));
    },
    promote(version: string) {
      gh("edit", version, "--draft=false");
    },
    download(version: string, directory: string) {
      gh("download", version, "--dir", directory);
    },
  };
}

export async function publish(
  p: Publication,
  j: Journal,
  remote: ReturnType<typeof github>,
  verifyOnly = false,
) {
  const { version, commit, assets } = p;
  const inspect = () => {
    j.guard();
    const release = remote.inspect(version);
    const tag = remote.tag(version);
    if (
      (tag && tag !== commit) ||
      (!release && tag) ||
      (release &&
        (!release.id ||
          release.tagName !== version ||
          release.targetCommitish !== commit ||
          release.isPrerelease !== false ||
          typeof release.isDraft !== "boolean" ||
          (!release.isDraft && tag !== commit) ||
          new Set(release.assets.map((a) => a.name)).size !== release.assets.length ||
          release.assets.some((a) => !assets.some((b) => a.name === b.name && a.size === b.size))))
    )
      throw Error("Release target, tag or asset conflict");
    const prior = j.get("releaseId");
    if (prior && prior !== release?.id) throw Error("Release identity changed");
    if (release && !prior) j.save("releaseId", release.id);
    return release;
  };
  const mutate = (key: string, action: () => void) => {
    if (verifyOnly || j.get(key)) throw Error("Uncertain or missing remote outcome: " + key);
    j.guard();
    j.save(key, "intent");
    action();
  };
  let release = inspect();
  if (!release) {
    mutate("create", () => remote.create(p));
    release = inspect();
    if (!release) throw Error("Draft unconfirmed");
  }
  j.save("create", "confirmed");
  for (const asset of assets) {
    const key = "upload:" + asset.name;
    if (!release.assets.some((a) => a.name === asset.name)) {
      if (!release.isDraft) throw Error("Incomplete public release");
      mutate(key, () => remote.upload(p, asset.name));
      release = inspect();
      if (!release?.assets.some((a) => a.name === asset.name)) throw Error("Upload unconfirmed");
    }
    j.save(key, "confirmed");
  }
  if (verifyOnly && release.isDraft) throw Error("Publication unconfirmed");
  if (release.isDraft || verifyOnly) {
    j.guard();
    NodeFS.mkdirSync(p.downloads, { recursive: true });
    const directory = NodeFS.mkdtempSync(
      NodePath.join(p.downloads, release.isDraft ? "draft-" : "public-"),
    );
    j.save("download", directory);
    remote.download(version, directory);
    const downloaded = await desktopAssets(directory, version);
    if (JSON.stringify(downloaded) !== JSON.stringify(assets))
      throw Error("Download hash conflict");
    const current = inspect();
    if (!current || current.assets.length !== assets.length || current.isDraft !== release.isDraft)
      throw Error("Release changed during verification");
    j.save(release.isDraft ? "verifiedDraft" : "verifiedPublic", directory);
  }
  if (release.isDraft) {
    mutate("promote", () => remote.promote(version));
    if (inspect()?.isDraft !== false) throw Error("Promotion unconfirmed");
  }
  j.save("promote", "confirmed");
}
