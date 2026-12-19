#!/usr/bin/env node

// Renders the Android launcher, splash, and notification artwork, and the iOS splash
// icons, from the Control Plane mark SVGs.
//
// Android masks the central 72dp of a 108dp adaptive canvas, so the iOS tiles cannot be
// used as a foreground: their square gets framed again. The launcher uses a transparent
// foreground with the color mark inside the safe zone, over the cream background color set
// in apps/mobile/app.config.ts, matching the light iOS tile.
//
// The Android 12+ splash screen masks its icon to a circle covering the central two thirds
// of a 288dp canvas, the same proportion the launcher crops, so the splash is the
// foreground rendered at the full splash canvas.
//
// iOS draws its splash image unmasked over the splash background color, so the square iOS
// tiles would show as a box. It gets the transparent mark instead.
//
// The color mark is overlapping shapes, so painting it one flat color would merge them into
// a blob. The themed icon and status bar icon use the separate one-color drawing.

import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import sharp from "sharp";

import { BRAND_ASSET_PATHS } from "./lib/release-brand-assets.ts";

// 108dp at xxxhdpi. Expo's prebuild derives every launcher density bucket from this.
const ADAPTIVE_CANVAS = 432;
// 288dp at xxxhdpi: the full Android 12+ splash canvas, so the icon needs no upscaling.
const SPLASH_CANVAS = 1152;
// Above 3x the 220pt imageWidth in apps/mobile/app.config.ts, so iPhones never upscale it.
const IOS_SPLASH_CANVAS = 1024;
// 24dp at xxxhdpi, the status bar icon size.
const NOTIFICATION_CANVAS = 96;

const DARK_MARK_SVG = "assets/prod/control-plane-mark-dark.svg";
const MONO_MARK_SVG = "assets/prod/control-plane-mark-mono.svg";

interface Bounds {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
}
// The mark's bounds inside the 1024 viewBox of the color SVGs.
const COLOR_BOUNDS: Bounds = { x: 102.4, y: 118.8, width: 819.2, height: 786.4 };
// The mark's bounds inside the one-color SVG, which is drawn on a 24 unit grid.
const MONO_BOUNDS: Bounds = { x: 2.2, y: 2.4, width: 20, height: 19.2 };

// Mark width as a fraction of the 108dp canvas. Keeps the square left corners inside the
// 66dp circle that every launcher shape is guaranteed to show.
const LAUNCHER_MARK_FRACTION = 0.41;
// Matches the mark's size inside the iOS tiles.
const IOS_SPLASH_MARK_FRACTION = 0.62;
// Status bar icons are cropped by nothing, so the mark fills most of the canvas.
const NOTIFICATION_MARK_FRACTION = 0.92;
const OUTPUT_DIRECTORY = "apps/mobile/assets";

export class AndroidIconRenderError extends Schema.TaggedError<AndroidIconRenderError>()(
  "AndroidIconRenderError",
  { layer: Schema.String, cause: Schema.Defect() },
) {}

interface Mark {
  readonly paths: ReadonlyArray<string>;
  readonly bounds: Bounds;
}

// Centers the mark on a transparent square canvas at the given width fraction.
const markSvg = ({ paths, bounds }: Mark, size: number, fraction: number) => {
  const scale = (size * fraction) / bounds.width;
  const tx = (size - bounds.width * scale) / 2 - bounds.x * scale;
  const ty = (size - bounds.height * scale) / 2 - bounds.y * scale;
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${size}" height="${size}" viewBox="0 0 ${size} ${size}" fill="none"><g transform="translate(${tx.toFixed(3)} ${ty.toFixed(3)}) scale(${scale.toFixed(5)})">${paths.join("")}</g></svg>`;
};

const rasterize = (layer: string, svg: string) =>
  Effect.tryPromise({
    try: () => sharp(Buffer.from(svg)).png({ compressionLevel: 9 }).toBuffer(),
    catch: (cause) => new AndroidIconRenderError({ layer, cause }),
  });

const readPaths = Effect.fn("androidIcons.readPaths")(function* (
  repositoryRoot: string,
  relativePath: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const svg = yield* fs.readFileString(path.join(repositoryRoot, relativePath));
  return svg.match(/<path[^>]*\/>/g) ?? [];
});

const exportAndroidIcons = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const repositoryRoot = path.resolve(import.meta.dirname, "..");
  const color: Mark = {
    paths: yield* readPaths(repositoryRoot, BRAND_ASSET_PATHS.productionMarkSvg),
    bounds: COLOR_BOUNDS,
  };
  const dark: Mark = {
    paths: yield* readPaths(repositoryRoot, DARK_MARK_SVG),
    bounds: COLOR_BOUNDS,
  };
  const monoPaths = yield* readPaths(repositoryRoot, MONO_MARK_SVG);
  const mono: Mark = {
    paths: monoPaths.map((markPath) => markPath.replace(/fill="[^"]*"/, 'fill="#FFFFFF"')),
    bounds: MONO_BOUNDS,
  };
  const renditions: ReadonlyArray<readonly [string, Mark, number, number]> = [
    ["android-icon-foreground-prod.png", color, ADAPTIVE_CANVAS, LAUNCHER_MARK_FRACTION],
    ["android-splash-icon-prod.png", color, SPLASH_CANVAS, LAUNCHER_MARK_FRACTION],
    ["android-splash-icon-dark-prod.png", dark, SPLASH_CANVAS, LAUNCHER_MARK_FRACTION],
    ["ios-splash-icon-prod.png", color, IOS_SPLASH_CANVAS, IOS_SPLASH_MARK_FRACTION],
    ["ios-splash-icon-dark-prod.png", dark, IOS_SPLASH_CANVAS, IOS_SPLASH_MARK_FRACTION],
    ["android-icon-mark.png", mono, ADAPTIVE_CANVAS, LAUNCHER_MARK_FRACTION],
    ["android-notification-icon.png", mono, NOTIFICATION_CANVAS, NOTIFICATION_MARK_FRACTION],
  ];
  for (const [name, mark, size, fraction] of renditions) {
    const contents = yield* rasterize(name, markSvg(mark, size, fraction));
    yield* fs.writeFile(path.join(repositoryRoot, OUTPUT_DIRECTORY, name), contents);
    yield* Console.log(`wrote ${OUTPUT_DIRECTORY}/${name}`);
  }
});

if (import.meta.main) {
  exportAndroidIcons.pipe(Effect.provide(NodeServices.layer), NodeRuntime.runMain);
}
