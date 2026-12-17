import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import { describe, expect, it } from "@effect/vitest";
import { afterEach, vi } from "vite-plus/test";
import { ProjectId } from "@t3tools/contracts";
import { HostProcessPlatform } from "@t3tools/shared/hostProcess";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";
import { ChildProcess, ChildProcessSpawner } from "effect/unstable/process";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { layerTest as configLayerTest } from "../config.ts";
import { ProjectionSnapshotQuery } from "../orchestration/Services/ProjectionSnapshotQuery.ts";
import * as Setup from "../project/ProjectSetupScriptRunner.ts";
import * as ServerSettings from "../serverSettings.ts";
import { TerminalManager } from "../terminal/Manager.ts";
import { makeGitVcsDriverCore } from "../vcs/GitVcsDriverCore.ts";
import { AgentAdmission, evaluateCapacity } from "./admission.ts";
import { assertOnlyPrerequisiteReads, type Observation } from "./checkoutObservations.ts";
import { AutomaticCheckout, OfficeLaunchPreflight } from "./officeLaunch.ts";

const hostname = vi.hoisted(() => vi.fn(() => "office-1"));
afterEach(() => {
  hostname.mockReset();
});
vi.mock("node:os", async (original) => ({
  ...(await original<typeof import("node:os")>()),
  hostname,
}));

const demand = { bytes: 2 ** 30, millicores: 500 };
const checkout = { cwd: "/synthetic/repo", path: "/synthetic/checkout", refName: "feature" };
const setup = { threadId: "thread", projectId: "project", worktreePath: checkout.path };
function fixture(machine: string) {
  const inspect = vi.fn((id: string) =>
    Effect.sync(() =>
      evaluateCapacity(
        {
          environmentId: "host",
          machine,
          execution: { worker: true, manager: true, standing: true },
          state: "admit",
          sampledAt: 100,
          expiresAt: 200,
          available: demand,
          projects: { project: demand },
          accounted: {},
        },
        "host",
        id,
        150,
        [],
      ),
    ),
  );
  const launches: Observation[] = [];
  const spawner = ChildProcessSpawner.make((command) =>
    Effect.sync(() => {
      if (!ChildProcess.isStandardCommand(command)) throw new Error("Unexpected pipeline");
      launches.push({ command: command.command, args: command.args });
      return ChildProcessSpawner.makeHandle({
        pid: ChildProcessSpawner.ProcessId(1),
        exitCode: Effect.succeed(ChildProcessSpawner.ExitCode(0)),
        isRunning: Effect.succeed(false),
        kill: () => Effect.void,
        unref: Effect.succeed(Effect.void),
        stdin: Sink.drain,
        stdout: Stream.empty,
        stderr: Stream.empty,
        all: Stream.empty,
        getInputFd: () => Sink.drain,
        getOutputFd: () => Stream.empty,
      });
    }),
  );

  const open = vi.fn(() => Effect.die("Unexpected terminal"));
  const write = vi.fn(() => Effect.die("Unexpected setup command"));
  const layer = Layer.mergeAll(
    Layer.succeed(HostProcessPlatform, "linux"),
    Layer.mock(AgentAdmission)({
      inspect,
      refill: { notify: Effect.void, retry: (attempt) => attempt },
    }),
    Layer.succeed(ChildProcessSpawner.ChildProcessSpawner, spawner),
    Layer.mock(TerminalManager)({ open, write }),
    Layer.mock(ProjectionSnapshotQuery)({
      getProjectShellById: () =>
        Effect.succeed(
          Option.some({
            id: ProjectId.make("project"),
            title: "Project",
            workspaceRoot: checkout.cwd,
            defaultModelSelection: null,
            scripts: [
              {
                id: "install",
                name: "Setup",
                command: "synthetic-install",
                icon: "configure" as const,
                runOnWorktreeCreate: true,
              },
            ],
            createdAt: "2026-01-01T00:00:00.000Z",
            updatedAt: "2026-01-01T00:00:00.000Z",
            deletedAt: null,
          }),
        ),
    }),
    ServerSettings.layerTest(),
    configLayerTest("/synthetic", { prefix: "checkout-test" }).pipe(
      Layer.provide(NodeServices.layer),
    ),
    NodeCrypto.layer,
    Path.layer,
    FileSystem.layerNoop({}),
  );
  return { layer, inspect, launches, open, write };
}

describe("Office automatic launch prerequisites", () => {
  for (const host of ["office-1", "office-2", "nickpc"]) {
    const machine = host === "office-1" ? "Office-1" : "Office-2";
    const prefix = host === "office-1" ? "office1" : "nickpc";
    const directory = `/usr/local/lib/${prefix}-memory`;
    const paths = {
      launcher: `${directory}/office_launch.py`,
      "broker hook": `${directory}/office_launch_broker.py`,
      "broker socket": `/run/${prefix}-reserve.sock`,
      "owner package": `${directory}/agent_capacity_office.py`,
    };
    for (const [missing, path] of Object.entries(paths)) {
      for (const phase of ["checkout", "setup"] as const) {
        it.effect(`${host} refuses ${phase} before launch without the ${missing}`, () => {
          hostname.mockReturnValue(host);
          const f = fixture(machine);
          const inventory = new Set(Object.values(paths));
          inventory.delete(path);
          const refusal = new Error(`Missing ${path}`);
          return Effect.gen(function* () {
            if (phase === "checkout") {
              const git = yield* makeGitVcsDriverCore();
              const result = yield* git
                .createWorktree(checkout)
                .pipe(
                  Effect.provideService(AutomaticCheckout, { projectId: setup.projectId }),
                  Effect.result,
                );
              expect(result).toMatchObject({
                _tag: "Failure",
                failure: { _tag: "GitCommandError", cause: refusal },
              });
            } else {
              const runner = yield* Setup.make;
              const result = yield* Effect.result(runner.runForThread(setup));
              expect(result).toMatchObject({
                _tag: "Failure",
                failure: {
                  _tag: "ProjectSetupScriptOperationError",
                  operation: "admitSetup",
                  cause: refusal,
                },
              });
            }
            expect(f.inspect).toHaveBeenCalledTimes(1);
            if (phase === "checkout") assertOnlyPrerequisiteReads(f.launches);
            else expect(f.launches).toEqual([]);
            expect(f.open).not.toHaveBeenCalled();
            expect(f.write).not.toHaveBeenCalled();
          }).pipe(
            Effect.provideService(OfficeLaunchPreflight, (profile) => {
              expect(profile).toMatchObject({
                machine,
                launcher: paths.launcher,
                socket: paths["broker socket"],
              });
              return Object.values(paths).every((entry) => inventory.has(entry))
                ? Effect.void
                : Effect.fail(refusal);
            }),
            Effect.provide(f.layer),
          );
        });
      }
    }
  }
});
