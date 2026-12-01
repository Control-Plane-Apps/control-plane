#!/usr/bin/env node

// Derives every tracked desktop and web icon from the vector app tiles.
//
// macOS keeps the tracked rounded body and shadow, with the tile in its 824px safe area.

import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import { Command, Flag } from "effect/unstable/cli";
import sharp from "sharp";

import { BRAND_ASSET_PATHS, resolveWebIconOverrides } from "./lib/release-brand-assets.ts";
import { encodePngIco, WINDOWS_ICON_SIZES } from "./lib/icon-export.ts";

const MASTER_SIZE = 1024;
// The macOS pre-Tahoe icon body is 824x824, inset 100px, with the shadow outside it.
const MACOS_BODY_SIZE = 824;
const MACOS_BODY_INSET = (MASTER_SIZE - MACOS_BODY_SIZE) / 2;

export class IconExportError extends Schema.TaggedError<IconExportError>()("IconExportError", {
  path: Schema.String,
  cause: Schema.Defect(),
}) {
  override get message(): string {
    return `Icon export failed for ${this.path}.`;
  }
}

export class IconExportAssetsStaleError extends Schema.TaggedError<IconExportAssetsStaleError>()(
  "IconExportAssetsStaleError",
  { paths: Schema.Array(Schema.String) },
) {
  override get message(): string {
    return `Generated icon assets are stale:\n${this.paths.map((path) => `- ${path}`).join("\n")}\nRun \`vp run icons:export\`.`;
  }
}

const outputs = {
  universal: BRAND_ASSET_PATHS.productionLinuxIconPng,
  macos: BRAND_ASSET_PATHS.productionMacIconPng,
  appleTouch: BRAND_ASSET_PATHS.productionWebAppleTouchIconPng,
  favicon16: BRAND_ASSET_PATHS.productionWebFavicon16Png,
  favicon32: BRAND_ASSET_PATHS.productionWebFavicon32Png,
  faviconIco: BRAND_ASSET_PATHS.productionWebFaviconIco,
  windowsIco: BRAND_ASSET_PATHS.productionWindowsIconIco,
};
const image = (path: string, run: () => Promise<Buffer>) =>
  Effect.tryPromise({ try: run, catch: (cause) => new IconExportError({ path, cause }) });

const resize = (path: string, master: Buffer, size: number) =>
  image(path, () =>
    sharp(master)
      .resize(size, size, { kernel: "lanczos3" })
      .png({ compressionLevel: 9 })
      .toBuffer(),
  );

const renderBrandIcons = Effect.fn("iconExport.renderBrandIcons")(function* (
  repositoryRoot: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const read = (relativePath: string) =>
    fs.readFile(path.join(repositoryRoot, relativePath)).pipe(
      Effect.map(Buffer.from),
      Effect.mapError((cause) => new IconExportError({ path: relativePath, cause })),
    );

  const master = yield* resize(
    BRAND_ASSET_PATHS.productionIosIconPng,
    yield* read("assets/app-icon-light.svg"),
    MASTER_SIZE,
  );
  const icoRenditions = yield* Effect.forEach(WINDOWS_ICON_SIZES, (size) =>
    resize(outputs.windowsIco, master, size).pipe(Effect.map((contents) => ({ size, contents }))),
  );
  const ico = yield* Effect.try({
    try: () => encodePngIco(icoRenditions),
    catch: (cause) => new IconExportError({ path: outputs.windowsIco, cause }),
  });
  const macosTile = yield* read(outputs.macos);
  const macosBody = yield* resize(outputs.macos, master, MACOS_BODY_SIZE);
  const macos = yield* image(outputs.macos, () =>
    sharp(macosTile)
      .composite([
        { input: macosBody, left: MACOS_BODY_INSET, top: MACOS_BODY_INSET, blend: "atop" },
      ])
      .png({ compressionLevel: 9 })
      .toBuffer(),
  );

  return new Map<string, Buffer>([
    [BRAND_ASSET_PATHS.productionIosIconPng, master],
    [outputs.universal, master],
    [outputs.macos, macos],
    [outputs.appleTouch, yield* resize(outputs.appleTouch, master, 180)],
    [outputs.favicon16, yield* resize(outputs.favicon16, master, 16)],
    [outputs.favicon32, yield* resize(outputs.favicon32, master, 32)],
    [outputs.faviconIco, ico],
    [outputs.windowsIco, ico],
  ]);
});

export const exportBrandIcons = Effect.fn("exportBrandIcons")(function* (checkOnly: boolean) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const repositoryRoot = path.resolve(import.meta.dirname, "..");

  const generated = yield* renderBrandIcons(repositoryRoot);
  for (const appearance of ["dark", "tinted"] as const) {
    const target = `assets/app-icon-${appearance}-1024.png`;
    const svg = yield* fs.readFile(path.join(repositoryRoot, `assets/app-icon-${appearance}.svg`));
    generated.set(target, yield* resize(target, Buffer.from(svg), MASTER_SIZE));
  }
  const marketingIcon = "apps/marketing/src/assets/icon.webp";
  generated.set(
    marketingIcon,
    yield* image(marketingIcon, () =>
      sharp(generated.get(BRAND_ASSET_PATHS.productionIosIconPng)!)
        .webp({ lossless: true })
        .toBuffer(),
    ),
  );
  const mark = BRAND_ASSET_PATHS.productionMarkSvg;
  const svg = yield* fs.readFile(path.join(repositoryRoot, mark));
  const jpegPath = mark.replace(/\.svg$/, ".jpg");
  generated.set(
    jpegPath,
    yield* image(jpegPath, () =>
      sharp(Buffer.from(svg)).flatten({ background: "#ffffff" }).jpeg({ quality: 100 }).toBuffer(),
    ),
  );
  for (const size of [192, 512]) {
    const target = `apps/web/public/app-icon-${size}.png`;
    generated.set(
      target,
      yield* resize(target, generated.get(BRAND_ASSET_PATHS.productionIosIconPng)!, size),
    );
  }
  for (const override of [
    "apps/web/public",
    "apps/control-plane-site/public",
    "apps/marketing/public",
  ].flatMap(resolveWebIconOverrides)) {
    const contents = generated.get(override.sourceRelativePath);
    if (contents === undefined) {
      return yield* Effect.die(
        new Error(`Generated web icon is missing: ${override.sourceRelativePath}`),
      );
    }
    generated.set(override.targetRelativePath, contents);
  }

  const stale: Array<string> = [];
  for (const [relativePath, contents] of generated) {
    const current = yield* fs
      .readFile(path.join(repositoryRoot, relativePath))
      .pipe(Effect.orElseSucceed(() => new Uint8Array()));
    if (!Buffer.from(current).equals(contents)) stale.push(relativePath);
  }

  if (checkOnly) {
    if (stale.length > 0) return yield* new IconExportAssetsStaleError({ paths: stale });
    yield* Console.log(`All ${generated.size} generated icon assets are current.`);
    return;
  }

  for (const relativePath of stale) {
    yield* fs
      .writeFile(path.join(repositoryRoot, relativePath), generated.get(relativePath)!)
      .pipe(Effect.mapError((cause) => new IconExportError({ path: relativePath, cause })));
    yield* Console.log(`wrote ${relativePath}`);
  }
  yield* Console.log(`${stale.length} of ${generated.size} generated icon assets updated.`);
});

export const exportBrandIconsCommand = Command.make(
  "export-brand-icons",
  {
    check: Flag.Boolean("check").pipe(
      Flag.withDescription("Verify generated icon assets without modifying files."),
      Flag.withDefault(false),
    ),
  },
  ({ check }) => exportBrandIcons(check),
).pipe(Command.withDescription("Export the shared Control Plane icons from the vector app tiles."));

if (import.meta.main) {
  Command.run(exportBrandIconsCommand, { version: "0.0.0" }).pipe(
    Effect.provide(NodeServices.layer),
    NodeRuntime.runMain,
  );
}
