import { expect, it } from "@effect/vitest";

import { decodeServicePreflightResult, runServicePreflight } from "./servicePreflight.ts";
import { SERVICE_LAUNCHER_CAPABILITY, SERVICE_LAUNCHER_PROTOCOL } from "./serviceProtocol.ts";

it.each([1, 2, 3, 4])(
  "blocks a launcher without the capability on protocol %i",
  (launcherProtocol) => {
    expect(
      runServicePreflight({
        databasePath: "/missing/state.sqlite",
        launcherProtocol,
        version: "1.2.3",
      }),
    ).toEqual({
      status: "blocked",
      version: "1.2.3",
      reason:
        "This release requires a newer Control Plane service launcher. Update it on the server machine.",
    });
  },
);

it("rejects a ready response from a protocol 3 target", () => {
  expect(
    decodeServicePreflightResult({ status: "ready", version: "1.2.3", launcherProtocol: 3 }),
  ).toBeUndefined();
});

it("accepts the current launcher protocol", () => {
  expect(
    runServicePreflight({
      databasePath: "/missing/state.sqlite",
      launcherProtocol: SERVICE_LAUNCHER_PROTOCOL,
      launcherCapability: SERVICE_LAUNCHER_CAPABILITY,
      version: "1.2.3",
    }),
  ).toEqual({
    status: "ready",
    version: "1.2.3",
    launcherProtocol: SERVICE_LAUNCHER_PROTOCOL,
    readerCapability: SERVICE_LAUNCHER_CAPABILITY,
  });
});
