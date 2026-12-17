import * as NodeServices from "@effect/platform-node/NodeServices";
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
import { ServerConfig } from "../config.ts";
import { ProjectionSnapshotQuery } from "../orchestration/Services/ProjectionSnapshotQuery.ts";
import * as Setup from "../project/ProjectSetupScriptRunner.ts";
import * as ServerSettings from "../serverSettings.ts";
import { TerminalManager } from "../terminal/Manager.ts";
import { makeGitVcsDriverCore } from "../vcs/GitVcsDriverCore.ts";
import { AgentAdmission, evaluateCapacity } from "./admission.ts";
import { AutomaticCheckout, officeLaunch } from "./officeLaunch.ts";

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
const refusals = [
  "missing",
  "stale",
  "unsafe",
  "changed destination",
  "broker denied",
  "generation changed",
] as const;

function fixture(refusal: (typeof refusals)[number], machine = "Office-1") {
  let recovered = false;
  const atBroker = refusal === "broker denied" || refusal === "generation changed";
  const inspect = (id: string) =>
    Effect.sync(() => {
      const state = recovered ? "fresh" : refusal;
      if (state === "missing") return { reason: "capacity controller unavailable" };
      return evaluateCapacity(
        {
          environmentId: "host",
          machine: state === "changed destination" ? "Office-2" : machine,
          execution: { worker: true, manager: true, standing: true },
          state: state === "unsafe" ? "unsafe" : "admit",
          sampledAt: 100,
          expiresAt: state === "stale" ? 150 : 200,
          available: demand,
          projects: { project: demand },
          accounted: {},
        },
        "host",
        id,
        150,
        [],
      );
    });

  const mutations: string[] = [];
  const attempts: string[] = [];
  const spawner = ChildProcessSpawner.make((command) =>
    Effect.sync(() => {
      if (!ChildProcess.isStandardCommand(command)) throw new Error("Unexpected pipeline");
      const { args } = command;
      const wrapped = command.command === "/usr/bin/python3";
      if (wrapped) {
        expect(args.slice(0, 2)).toEqual(["-IB", "/usr/local/lib/office1-memory/office_launch.py"]);
        expect(args.slice(2, 7)).toEqual(["checkout", "1", "5", "--", "/usr/bin/git"]);
        attempts.push("checkout");
      }
      const denied = wrapped && !recovered && atBroker;
      if (!denied && args.includes("worktree") && args.includes("add")) {
        mutations.push(wrapped ? "guarded" : "manual");
      }
      return ChildProcessSpawner.makeHandle({
        pid: ChildProcessSpawner.ProcessId(1),
        exitCode: Effect.succeed(ChildProcessSpawner.ExitCode(denied ? 1 : 0)),
        isRunning: Effect.succeed(false),
        kill: () => Effect.void,
        unref: Effect.succeed(Effect.void),
        stdin: Sink.drain,
        stdout: Stream.empty,
        stderr: denied ? Stream.encodeText(Stream.make(refusal)) : Stream.empty,
        all: Stream.empty,
        getInputFd: () => Sink.drain,
        getOutputFd: () => Stream.empty,
      });
    }),
  );
  const scripts: string[] = [];
  // No shell runs. A raw command bypasses the broker. A wrapped command can
  // reach the script only if the simulated broker grants that attempt.
  const write = vi.fn(({ data }: { data: string }) =>
    Effect.sync(() => {
      if (data === "synthetic-install\r") scripts.push("direct");
      else {
        expect(data).not.toContain("synthetic-install");
        const encoded = /'([A-Za-z0-9+/=]+)'\r$/.exec(data)?.[1];
        if (!encoded) throw new Error("Missing setup launch payload");
        const argv: unknown = JSON.parse(Buffer.from(encoded, "base64").toString("utf8"));
        expect(argv).toEqual([
          "/usr/bin/python3",
          "-IB",
          "/usr/local/lib/office1-memory/office_launch.py",
          "setup",
          "1",
          "30",
          "--",
          expect.any(String),
          "-c",
          "synthetic-install",
        ]);
        if (recovered || !atBroker) scripts.push("guarded");
      }
    }),
  );
  const open = vi.fn(() =>
    Effect.succeed({
      threadId: setup.threadId,
      terminalId: "setup-install",
      cwd: checkout.path,
      worktreePath: checkout.path,
      status: "running" as const,
      pid: 1,
      history: "",
      exitCode: null,
      exitSignal: null,
      label: "setup-install",
      updatedAt: "2026-01-01T00:00:00.000Z",
    }),
  );
  const layer = Layer.mergeAll(
    Layer.succeed(HostProcessPlatform, "linux"),
    Layer.mock(AgentAdmission)({ inspect }),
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
    ServerConfig.layerTest(process.cwd(), { prefix: "automatic-refusal-" }),
  ).pipe(Layer.provideMerge(NodeServices.layer));
  return {
    layer,
    scripts,
    attempts,
    mutations,
    write,
    open,
    atBroker,
    recover: () => {
      recovered = true;
    },
  };
}

describe("Office launch command construction", () => {
  for (const phase of ["checkout", "setup"] as const) {
    it.effect(`constructs a guarded ${phase} command without invoking the broker`, () => {
      const f = fixture("broker denied");
      return Effect.gen(function* () {
        const launch = yield* officeLaunch(
          phase,
          "/synthetic/tool",
          ["two words"],
          setup.projectId,
        );
        expect(launch).toEqual({
          executable: "/usr/bin/python3",
          args: [
            "-IB",
            "/usr/local/lib/office1-memory/office_launch.py",
            phase,
            "1",
            phase === "setup" ? "30" : "5",
            "--",
            "/synthetic/tool",
            "two words",
          ],
        });
        expect(f.attempts).toEqual([]);
        expect(f.write).not.toHaveBeenCalled();
      }).pipe(Effect.provide(f.layer));
    });
  }
});

describe("Office automatic launch boundaries", () => {
  for (const host of ["office-2", "nickpc"]) {
    it.effect(`fails closed on ${host} without a supported broker even with a fresh offer`, () => {
      hostname.mockReturnValue(host);
      const f = fixture("missing", "Office-2");
      f.recover();
      return Effect.gen(function* () {
        const git = yield* makeGitVcsDriverCore();
        const runner = yield* Setup.make;
        const checkoutResult = yield* git
          .createWorktree(checkout)
          .pipe(
            Effect.provideService(AutomaticCheckout, { projectId: setup.projectId }),
            Effect.result,
          );
        const setupResult = yield* Effect.result(runner.runForThread(setup));
        expect(checkoutResult).toMatchObject({
          _tag: "Failure",
          failure: { _tag: "GitCommandError" },
        });
        expect(setupResult).toMatchObject({
          _tag: "Failure",
          failure: { _tag: "ProjectSetupScriptOperationError" },
        });
        expect(f.mutations).toEqual([]);
        expect(f.attempts).toEqual([]);
        expect(f.open).not.toHaveBeenCalled();
        expect(f.write).not.toHaveBeenCalled();
        expect(f.scripts).toEqual([]);
        yield* git.createWorktree(checkout);
        expect(f.mutations).toEqual(["manual"]);
      }).pipe(Effect.provide(f.layer));
    });
  }

  for (const refusal of refusals) {
    it.effect(`refuses checkout on ${refusal} and permits a fresh request once`, () => {
      const f = fixture(refusal);
      return Effect.gen(function* () {
        const git = yield* makeGitVcsDriverCore();
        const automatic = git
          .createWorktree(checkout)
          .pipe(Effect.provideService(AutomaticCheckout, { projectId: setup.projectId }));
        const result = yield* Effect.result(automatic);
        expect(f.mutations).toEqual([]);
        expect(result).toMatchObject({ _tag: "Failure", failure: { _tag: "GitCommandError" } });
        expect(f.attempts).toEqual(f.atBroker ? ["checkout"] : []);
        f.recover();
        yield* automatic;
        expect(f.mutations).toEqual(["guarded"]);
      }).pipe(Effect.provide(f.layer));
    });

    it.effect(`blocks the setup script on ${refusal} and permits a fresh request once`, () => {
      const f = fixture(refusal);
      return Effect.gen(function* () {
        const runner = yield* Setup.make;
        const result = yield* Effect.result(runner.runForThread(setup));
        expect(f.scripts).toEqual([]);
        // Late refusal happens inside the terminal after the wrapper is sent.
        expect(f.write).toHaveBeenCalledTimes(f.atBroker ? 1 : 0);
        expect(f.open).toHaveBeenCalledTimes(f.atBroker ? 1 : 0);
        expect(result).toMatchObject(
          f.atBroker
            ? { _tag: "Success", success: { status: "started" } }
            : {
                _tag: "Failure",
                failure: { _tag: "ProjectSetupScriptOperationError", operation: "admitSetup" },
              },
        );
        f.recover();
        expect(yield* runner.runForThread(setup)).toMatchObject({ status: "started" });
        expect(f.write).toHaveBeenCalledTimes(f.atBroker ? 2 : 1);
        expect(f.scripts).toEqual(["guarded"]);
      }).pipe(Effect.provide(f.layer));
    });
  }
  it.effect("leaves setup outside Office hosts unchanged", () => {
    const f = fixture("missing");
    return Effect.gen(function* () {
      const runner = yield* Setup.make;
      yield* runner.runForThread(setup);
      expect(f.scripts).toEqual(["direct"]);
    }).pipe(Effect.provideService(HostProcessPlatform, "darwin"), Effect.provide(f.layer));
  });
  it.effect("keeps manual worktree creation available without a controller", () => {
    const f = fixture("missing");
    return Effect.gen(function* () {
      const git = yield* makeGitVcsDriverCore();
      yield* git.createWorktree(checkout);
      expect(f.mutations).toEqual(["manual"]);
      expect(f.attempts).toEqual([]);
    }).pipe(Effect.provide(f.layer));
  });
});
