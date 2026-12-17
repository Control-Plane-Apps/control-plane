import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import { ProjectId, ThreadId, type ProjectAssistant } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";

import { ProjectionProjectRepository } from "../Services/ProjectionProjects.ts";
import { ProjectionProjectRepositoryLive } from "./ProjectionProjects.ts";
import { makeSqlitePersistenceLive } from "./Sqlite.ts";

it.effect(
  "retains legacy and expanded peer limits across SQLite reopen and clears the override on reset",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const workspaceRoot = yield* fs.makeTempDirectoryScoped();
      const dbPath = path.join(workspaceRoot, "state.sqlite");
      const projectId = ProjectId.make("peer-limits");
      const coordinator = {
        coordinatorThreadId: ThreadId.make("coordinator"),
        maxConcurrentAgents: 20,
      };

      // Each operation owns its connection, so reads cannot reuse the writer's session.
      const openProjects = () =>
        ProjectionProjectRepositoryLive.pipe(Layer.provide(makeSqlitePersistenceLive(dbPath)));
      const save = (assistant: ProjectAssistant) =>
        Effect.gen(function* () {
          const projects = yield* ProjectionProjectRepository;
          yield* projects.upsert({
            projectId,
            title: "Peer limits",
            workspaceRoot,
            defaultModelSelection: null,
            defaultThreadEnvMode: null,
            autoPull: false,
            scripts: [],
            createdAt: "2026-12-16T00:00:00.000Z",
            updatedAt: "2026-12-16T00:00:00.000Z",
            deletedAt: null,
            assistant,
          });
        }).pipe(Effect.provide(openProjects()));

      for (const assistant of [
        { ...coordinator, peerMessageLimits: { total: 40, perSender: 12 } },
        { ...coordinator, peerMessageLimits: { total: 1000, perSender: 100 } },
        coordinator,
      ]) {
        yield* save(assistant);
        yield* Effect.gen(function* () {
          const projects = yield* ProjectionProjectRepository;
          const saved = Option.getOrThrow(yield* projects.getById({ projectId }));
          assert.deepEqual(saved.assistant, assistant);
          assert.deepEqual(
            (yield* projects.listAll()).map((row) => row.assistant),
            [assistant],
          );
        }).pipe(Effect.provide(openProjects()));
      }
    }).pipe(Effect.provide(NodeServices.layer)),
);
