import {
  DEFAULT_SERVER_SETTINGS,
  EnvironmentId,
  ProjectId,
  type ProjectAssistant,
  ThreadId,
} from "@cp/contracts";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { afterEach, describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/unstable/sql/SqlClient";

import { ServerConfig } from "../config.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import { ProjectionProjectRepositoryLive } from "../persistence/Layers/ProjectionProjects.ts";
import { SqlitePersistenceMemory } from "../persistence/Layers/Sqlite.ts";
import { ProjectionProjectRepository } from "../persistence/Services/ProjectionProjects.ts";
import { ServerSettingsService } from "../serverSettings.ts";
import {
  setTaskAuthority,
  setTaskAuthorityLiveState,
  taskAuthorityStatus,
} from "./taskAuthority.ts";
import { TaskAuthorityLive } from "./TaskAuthorityLive.ts";
import { makeScriptedReach } from "./testReach.ts";

const AT = "2026-11-21T09:00:00.000Z";
const project = (id: string, assistant: ProjectAssistant | null, deleted = false) => ({
  projectId: ProjectId.make(id),
  title: id,
  workspaceRoot: `/tmp/${id}`,
  defaultModelSelection: null,
  defaultThreadEnvMode: null,
  autoPull: false,
  assistant,
  scripts: [],
  createdAt: AT,
  updatedAt: AT,
  deletedAt: deleted ? AT : null,
});
const global: ProjectAssistant = {
  scope: "global",
  coordinatorThreadId: ThreadId.make("assistant"),
};

// The layer needs no thread list at all: this context has no ProjectionSnapshotQuery.
const Base = ProjectionProjectRepositoryLive.pipe(
  Layer.provideMerge(SqlitePersistenceMemory),
  Layer.provideMerge(makeScriptedReach([]).layer),
  Layer.provideMerge(
    Layer.mock(ServerSettingsService)({ getSettings: Effect.succeed(DEFAULT_SERVER_SETTINGS) }),
  ),
  Layer.provideMerge(
    Layer.mock(ServerEnvironment.ServerEnvironment)({
      getEnvironmentId: Effect.succeed(EnvironmentId.make("env-self")),
    }),
  ),
  Layer.provideMerge(ServerConfig.layerTest(process.cwd(), { prefix: "cp-task-authority-" })),
  Layer.provideMerge(NodeServices.layer),
);

describe("TaskAuthorityLive", () => {
  afterEach(() => {
    setTaskAuthority({ authority: true });
    setTaskAuthorityLiveState(null);
  });

  const hostsAssistant = Effect.gen(function* () {
    yield* Layer.build(TaskAuthorityLive);
    return taskAuthorityStatus(0)?.assistantHere;
  });

  for (const [name, extra, expected] of [
    ["no Assistant", [], false],
    ["an Assistant", [project("home", global)], true],
    ["a deleted Assistant", [project("home", global, true)], false],
    ["an archived Assistant", [project("home", { ...global, archivedAt: AT })], false],
    [
      "a deleted and a live Assistant",
      [project("a-home", global, true), project("home", global)],
      true,
    ],
  ] as const) {
    it.effect(`sees ${name} from the Projects alone`, () =>
      Effect.gen(function* () {
        const projects = yield* ProjectionProjectRepository;
        for (const row of [
          project("plain", null),
          project("acme", { coordinatorThreadId: ThreadId.make("acme-coord") }),
          ...extra,
        ])
          yield* projects.upsert(row);
        expect(yield* hostsAssistant).toBe(expected);
      }).pipe(Effect.scoped, Effect.provide(Base)),
    );
  }

  it.effect("counts as no Assistant when the Projects cannot be read", () =>
    Effect.gen(function* () {
      yield* (yield* ProjectionProjectRepository).upsert(project("home", global));
      yield* (yield* SqlClient.SqlClient)`ALTER TABLE projection_projects RENAME TO gone`;
      expect(yield* hostsAssistant).toBe(false);
    }).pipe(Effect.scoped, Effect.provide(Base)),
  );
});
