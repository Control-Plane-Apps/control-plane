// @effect-diagnostics nodeBuiltinImport:off - Disposable release ledger.
import * as DateTime from "effect/DateTime";
import { expect, it } from "@effect/vitest";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { releaseCapacity } from "./release-adapter-capacity.ts";
import type { Request, Scope } from "./release-job.ts";

const GiB = 2 ** 30;
const small = { bytes: GiB, millicores: 500 };
const build = { bytes: 2 * GiB, millicores: 1000 };

for (const dimension of ["bytes", "millicores"] as const) {
  it("credits only verified " + dimension + " for the matching live acquisition", async () => {
    const directory = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "phase-attribution-"));
    try {
      const scope: Scope = {
        approval: "synthetic",
        commit: "a".repeat(40),
        base: "a".repeat(40),
        testedTree: "a".repeat(40),
        notes: "fixture",
        recovery: "fixture",
        destinations: ["fixture"],
        version: "0.0.126",
        adapter: "/fixture",
        linux: true,
        peaks: {
          checks: small,
          build,
          prepareLinux: small,
          upload: small,
          verify: small,
          distribute: small,
          install: small,
        },
      };
      const available = { bytes: 3 * GiB, millicores: 1500 };
      const accounted: Record<string, typeof small> = {};
      const reserve = releaseCapacity(NodePath.join(directory, "claims.sqlite"), async () => ({
        state: "admit",
        sampledAt: DateTime.toEpochMillis(DateTime.nowUnsafe()),
        expiresAt: DateTime.toEpochMillis(DateTime.nowUnsafe()) + 5000,
        available,
        accounted,
      }));
      const call = (
        phase: "build" | "prepareLinux",
        acquisition: string,
        action: Request["action"] = "acquire",
      ) => {
        const peak = scope.peaks[phase];
        return reserve(
          {
            directory,
            scope,
            phase,
            acquisition,
            action,
            residentBytes: 0,
            incrementalBytes: peak.bytes,
          },
          { ...peak, workload: "release:" + phase },
        );
      };
      expect((await call("build", "first")).status).toBe("done");
      // One GiB or 500m is now reflected in host usage. The sample cannot
      // distinguish our nested job from a competing Project consuming that amount.
      available[dimension] -= small[dimension];
      expect(await call("prepareLinux", "second")).toMatchObject({
        status: "waiting",
        pendingBytes: build.bytes,
        reason: dimension === "bytes" ? "Insufficient memory" : "Insufficient CPU",
      });
      accounted.unrelated = build;
      accounted.first = { ...small, [dimension]: NaN };
      expect((await call("prepareLinux", "second")).status).toBe("waiting");
      accounted.first = { bytes: 0, millicores: 0, [dimension]: small[dimension] };
      expect(await call("prepareLinux", "second")).toMatchObject({
        status: "done",
        pendingBytes: dimension === "bytes" ? GiB : build.bytes,
      });
      // Excess usage cannot offset another live claim, even by one unit.
      accounted.first = { bytes: 4 * GiB, millicores: 2000 };
      available[dimension] -= 1;
      expect((await call("prepareLinux", "third")).status).toBe("waiting");
      available[dimension] += 1;
      await call("build", "first", "release");
      expect(await call("prepareLinux", "third")).toMatchObject({
        status: "done",
        pendingBytes: small.bytes,
      });
      await call("prepareLinux", "second", "release");
      await call("prepareLinux", "third", "release");
      expect(await call("prepareLinux", "fourth")).toMatchObject({
        status: "done",
        pendingBytes: 0,
      });
    } finally {
      NodeFS.rmSync(directory, { recursive: true, force: true });
    }
  });
}
