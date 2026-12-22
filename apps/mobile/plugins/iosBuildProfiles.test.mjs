import * as NodeFS from "node:fs";
import { expect, it } from "vitest";

const { build } = JSON.parse(NodeFS.readFileSync(new URL("../eas.json", import.meta.url), "utf8"));

// SDK 57's automatic image uses the iOS 26 SDK. Check inherited profiles too.
// https://docs.expo.dev/build-reference/infrastructure/#ios-server-images
it.each(Object.keys(build))("pins %s to an explicit Xcode 27 or newer image", (name) => {
  let profile = build[name];
  const seen = new Set();
  while (profile.ios?.image === undefined && profile.extends) {
    if (seen.has(profile)) throw new Error(`Cyclic EAS profile inheritance for ${name}`);
    seen.add(profile);
    profile = build[profile.extends];
  }
  const image = profile.ios?.image ?? "";
  const match = /^macos-[\w.-]+-xcode-(\d+)(?:\.\d+)*$/.exec(image);
  expect(Number(match?.[1]), image).toBeGreaterThanOrEqual(27);
});
