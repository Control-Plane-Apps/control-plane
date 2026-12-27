import {
  CommandId,
  EventId,
  ProjectId,
  ProviderDriverKind,
  ThreadId,
  type OrchestrationEvent,
} from "@cp/contracts";
import * as Effect from "effect/Effect";
import { it as effectIt } from "@effect/vitest";
import { describe, expect, it } from "vite-plus/test";

import {
  createCommandReadModelStore,
  createEmptyReadModel,
  projectCommandReadModelEvent,
  projectEvent,
} from "./projector.ts";

function makeEvent(input: {
  sequence: number;
  type: OrchestrationEvent["type"];
  occurredAt: string;
  aggregateKind: OrchestrationEvent["aggregateKind"];
  aggregateId: string;
  commandId: string | null;
  metadata?: OrchestrationEvent["metadata"];
  payload: unknown;
}): OrchestrationEvent {
  return {
    sequence: input.sequence,
    eventId: EventId.make(`event-${input.sequence}`),
    type: input.type,
    aggregateKind: input.aggregateKind,
    aggregateId:
      input.aggregateKind === "project"
        ? ProjectId.make(input.aggregateId)
        : ThreadId.make(input.aggregateId),
    occurredAt: input.occurredAt,
    commandId: input.commandId === null ? null : CommandId.make(input.commandId),
    causationEventId: null,
    correlationId: null,
    metadata: input.metadata ?? {},
    payload: input.payload as never,
  } as OrchestrationEvent;
}

describe("orchestration projector", () => {
  it("applies thread.created events", async () => {
    const now = "2026-01-01T00:00:00.000Z";
    const model = createEmptyReadModel(now);

    const next = await Effect.runPromise(
      projectEvent(
        model,
        makeEvent({
          sequence: 1,
          type: "thread.created",
          aggregateKind: "thread",
          aggregateId: "thread-1",
          occurredAt: now,
          commandId: "cmd-thread-create",
          payload: {
            threadId: "thread-1",
            projectId: "project-1",
            title: "demo",
            modelSelection: {
              provider: ProviderDriverKind.make("codex"),
              model: "gpt-5-codex",
            },
            runtimeMode: "full-access",
            branch: null,
            worktreePath: null,
            createdAt: now,
            updatedAt: now,
          },
        }),
      ),
    );

    expect(next.snapshotSequence).toBe(1);
    expect(next.threads).toEqual([
      {
        id: "thread-1",
        projectId: "project-1",
        title: "demo",
        modelSelection: {
          instanceId: "codex",
          model: "gpt-5-codex",
        },
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: null,
        worktreePath: null,
        pullRequests: [],
        branchPullRequest: null,
        latestTurn: null,
        createdAt: now,
        updatedAt: now,
        archivedAt: null,
        activeOrderKey: null,
        settledOverride: null,
        settledAt: null,
        unsettledAt: null,
        snoozedUntil: null,
        snoozedAt: null,
        deletedAt: null,
        messages: [],
        proposedPlans: [],
        activities: [],
        checkpoints: [],
        session: null,
      },
    ]);
  });

  effectIt.effect("sets and clears branch pull requests without changing manual links", () =>
    Effect.gen(function* () {
      const now = "2026-01-01T00:00:00.000Z";
      const eventFields = {
        aggregateKind: "thread" as const,
        aggregateId: "thread-1",
        occurredAt: now,
        commandId: null,
      };
      let model = yield* projectEvent(
        {
          ...createEmptyReadModel(now),
          projects: [
            {
              id: ProjectId.make("project-1"),
              title: "Control Plane",
              workspaceRoot: "/repo",
              defaultModelSelection: null,
              scripts: [],
              createdAt: now,
              updatedAt: now,
              deletedAt: null,
              repositoryIdentity: {
                canonicalKey: "github.com/pingdotgg/t3code",
                provider: "github",
                displayName: "pingdotgg/t3code",
                locator: {
                  source: "git-remote",
                  remoteName: "origin",
                  remoteUrl: "https://github.com/pingdotgg/t3code.git",
                },
              },
            },
          ],
        },
        makeEvent({
          ...eventFields,
          sequence: 1,
          type: "thread.created",
          payload: {
            threadId: "thread-1",
            projectId: "project-1",
            title: "Pull request thread",
            modelSelection: { provider: "codex", model: "gpt-5-codex" },
            runtimeMode: "full-access",
            branch: "feature",
            worktreePath: null,
            createdAt: now,
            updatedAt: now,
          },
        }),
      );
      const linkedPullRequest = {
        projectId: "project-1",
        repository: "pingdotgg/t3code",
        number: 42,
        url: "https://github.com/pingdotgg/t3code/pull/42",
      };
      const branchPullRequest = {
        ...linkedPullRequest,
        number: 43,
        url: "https://github.com/pingdotgg/t3code/pull/43",
      };
      const updates = [
        { payload: { linkedPullRequest, branchPullRequest }, expected: branchPullRequest },
        { payload: { title: "Renamed thread" }, expected: branchPullRequest },
        { payload: { branchPullRequest: null }, expected: null },
      ];

      for (const [index, update] of updates.entries()) {
        model = yield* projectEvent(
          model,
          makeEvent({
            ...eventFields,
            sequence: index + 2,
            type: "thread.meta-updated",
            payload: { threadId: "thread-1", updatedAt: now, ...update.payload },
          }),
        );
        expect(model.threads[0]?.branchPullRequest).toEqual(update.expected);
        expect(model.threads[0]?.linkedPullRequest).toEqual(linkedPullRequest);
      }
    }),
  );

  it("fails when event payload cannot be decoded by runtime schema", async () => {
    const now = "2026-01-01T00:00:00.000Z";
    const model = createEmptyReadModel(now);

    await expect(
      Effect.runPromise(
        projectEvent(
          model,
          makeEvent({
            sequence: 1,
            type: "thread.created",
            aggregateKind: "thread",
            aggregateId: "thread-1",
            occurredAt: now,
            commandId: "cmd-invalid",
            payload: {
              // missing required threadId
              projectId: "project-1",
              title: "demo",
              modelSelection: {
                provider: ProviderDriverKind.make("codex"),
                model: "gpt-5-codex",
              },
              branch: null,
              worktreePath: null,
              createdAt: now,
              updatedAt: now,
            },
          }),
        ),
      ),
    ).rejects.toBeDefined();
  });

  it("applies thread.archived and thread.unarchived events", async () => {
    const now = "2026-01-01T00:00:00.000Z";
    const later = "2026-01-01T00:00:01.000Z";
    const created = await Effect.runPromise(
      projectEvent(
        createEmptyReadModel(now),
        makeEvent({
          sequence: 1,
          type: "thread.created",
          aggregateKind: "thread",
          aggregateId: "thread-1",
          occurredAt: now,
          commandId: "cmd-thread-create",
          payload: {
            threadId: "thread-1",
            projectId: "project-1",
            title: "demo",
            modelSelection: {
              provider: ProviderDriverKind.make("codex"),
              model: "gpt-5-codex",
            },
            runtimeMode: "full-access",
            interactionMode: "default",
            branch: null,
            worktreePath: null,
            createdAt: now,
            updatedAt: now,
          },
        }),
      ),
    );

    const archived = await Effect.runPromise(
      projectEvent(
        created,
        makeEvent({
          sequence: 2,
          type: "thread.archived",
          aggregateKind: "thread",
          aggregateId: "thread-1",
          occurredAt: later,
          commandId: "cmd-thread-archive",
          payload: {
            threadId: "thread-1",
            archivedAt: later,
            updatedAt: later,
          },
        }),
      ),
    );
    expect(archived.threads[0]?.archivedAt).toBe(later);

    const unarchived = await Effect.runPromise(
      projectEvent(
        archived,
        makeEvent({
          sequence: 3,
          type: "thread.unarchived",
          aggregateKind: "thread",
          aggregateId: "thread-1",
          occurredAt: later,
          commandId: "cmd-thread-unarchive",
          payload: {
            threadId: "thread-1",
            updatedAt: later,
          },
        }),
      ),
    );
    expect(unarchived.threads[0]?.archivedAt).toBeNull();
  });

  it("keeps projector forward-compatible for unhandled event types", async () => {
    const now = "2026-01-01T00:00:00.000Z";
    const model = createEmptyReadModel(now);

    const next = await Effect.runPromise(
      projectEvent(
        model,
        makeEvent({
          sequence: 7,
          type: "thread.turn-start-requested",
          aggregateKind: "thread",
          aggregateId: "thread-1",
          occurredAt: "2026-01-01T00:00:00.000Z",
          commandId: "cmd-unhandled",
          payload: {
            threadId: "thread-1",
            messageId: "message-1",
            runtimeMode: "approval-required",
            createdAt: "2026-01-01T00:00:00.000Z",
          },
        }),
      ),
    );

    expect(next.snapshotSequence).toBe(7);
    expect(next.updatedAt).toBe("2026-01-01T00:00:00.000Z");
    expect(next.threads).toEqual([]);
  });

  effectIt.effect.each([
    ["ready", "completed"],
    ["interrupted", "interrupted"],
  ] as const)(
    "preserves the turn state after a %s session captures its checkpoint",
    ([status, state]) =>
      Effect.gen(function* () {
        const createdAt = "2026-02-23T08:00:00.000Z";
        const startedAt = "2026-02-23T08:00:05.000Z";
        const model = createEmptyReadModel(createdAt);

        const afterCreate = yield* projectEvent(
          model,
          makeEvent({
            sequence: 1,
            type: "thread.created",
            aggregateKind: "thread",
            aggregateId: "thread-1",
            occurredAt: createdAt,
            commandId: "cmd-create",
            payload: {
              threadId: "thread-1",
              projectId: "project-1",
              title: "demo",
              modelSelection: {
                provider: ProviderDriverKind.make("codex"),
                model: "gpt-5.3-codex",
              },
              runtimeMode: "full-access",
              branch: null,
              worktreePath: null,
              createdAt,
              updatedAt: createdAt,
            },
          }),
        );

        const settledAt = "2026-02-23T08:01:00.000Z";
        const [afterRunning, afterReady] = yield* Effect.flatMap(
          projectEvent(
            afterCreate,
            makeEvent({
              sequence: 2,
              type: "thread.session-set",
              aggregateKind: "thread",
              aggregateId: "thread-1",
              occurredAt: startedAt,
              commandId: "cmd-running",
              payload: {
                threadId: "thread-1",
                session: {
                  threadId: "thread-1",
                  status: "running",
                  providerName: "codex",
                  providerSessionId: "session-1",
                  providerThreadId: "provider-thread-1",
                  runtimeMode: "approval-required",
                  activeTurnId: "turn-1",
                  lastError: null,
                  updatedAt: startedAt,
                },
              },
            }),
          ),
          (running) =>
            Effect.map(
              projectEvent(
                running,
                makeEvent({
                  sequence: 3,
                  type: "thread.session-set",
                  aggregateKind: "thread",
                  aggregateId: "thread-1",
                  occurredAt: settledAt,
                  commandId: "cmd-ready",
                  payload: {
                    threadId: "thread-1",
                    session: {
                      threadId: "thread-1",
                      status,
                      providerName: "codex",
                      providerSessionId: "session-1",
                      providerThreadId: "provider-thread-1",
                      runtimeMode: "approval-required",
                      activeTurnId: null,
                      lastError: null,
                      updatedAt: settledAt,
                    },
                  },
                }),
              ),
              (ready) => [running, ready] as const,
            ),
        );

        const thread = afterRunning.threads[0];
        expect(thread?.latestTurn?.turnId).toBe("turn-1");
        expect(thread?.session?.status).toBe("running");

        // Leaving the "running" session status settles the running turn with the
        // session timestamp as the turn end.
        const settledThread = afterReady.threads[0];
        expect(settledThread?.latestTurn?.turnId).toBe("turn-1");
        expect(settledThread?.latestTurn?.state).toBe(state);
        expect(settledThread?.latestTurn?.completedAt).toBe(settledAt);

        const captured = yield* projectEvent(
          afterReady,
          makeEvent({
            sequence: 4,
            type: "thread.turn-diff-completed",
            aggregateKind: "thread",
            aggregateId: "thread-1",
            occurredAt: settledAt,
            commandId: "cmd-final-checkpoint",
            payload: {
              threadId: "thread-1",
              turnId: "turn-1",
              checkpointTurnCount: 1,
              checkpointRef: "refs/t3/checkpoints/thread-1/turn/1",
              status: "ready",
              files: [],
              assistantMessageId: "assistant:turn-1",
              completedAt: settledAt,
            },
          }),
        );
        expect(captured.threads[0]?.latestTurn?.state).toBe(state);
        expect(captured.threads[0]?.checkpoints[0]?.status).toBe("ready");
      }),
  );

  effectIt.effect.each([null, "ready", "interrupted", "stopped"] as const)(
    "replaces a missing checkpoint without inventing interruption for a %s session",
    (sessionStatus) =>
      Effect.gen(function* () {
        const now = "2026-09-04T23:00:00.000Z";
        const threadId = "thread-placeholder";
        const event = (sequence: number, type: OrchestrationEvent["type"], payload: unknown) =>
          makeEvent({
            sequence,
            type,
            payload,
            aggregateKind: "thread",
            aggregateId: threadId,
            occurredAt: now,
            commandId: `placeholder-${sequence}`,
          });
        let model = yield* projectEvent(
          createEmptyReadModel(now),
          event(1, "thread.created", {
            threadId,
            projectId: "project-1",
            title: "Placeholder",
            modelSelection: { instanceId: "codex", model: "test" },
            runtimeMode: "full-access",
            interactionMode: "default",
            branch: null,
            worktreePath: null,
            createdAt: now,
            updatedAt: now,
          }),
        );
        const checkpoint = {
          threadId,
          turnId: "turn-placeholder",
          checkpointTurnCount: 1,
          checkpointRef: "provider-diff:placeholder",
          files: [],
          assistantMessageId: "assistant:placeholder",
          completedAt: now,
        };
        if (sessionStatus === "interrupted" || sessionStatus === "stopped") {
          model = yield* projectEvent(
            model,
            event(2, "thread.session-set", {
              threadId,
              session: {
                threadId,
                status: "running",
                providerName: "codex",
                runtimeMode: "full-access",
                activeTurnId: "turn-placeholder",
                lastError: null,
                updatedAt: now,
              },
            }),
          );
        }
        model = yield* projectEvent(
          model,
          event(3, "thread.turn-diff-completed", {
            ...checkpoint,
            status: "missing",
          }),
        );
        if (sessionStatus !== null) {
          model = yield* projectEvent(
            model,
            event(4, "thread.session-set", {
              threadId,
              session: {
                threadId,
                status: sessionStatus,
                providerName: "codex",
                runtimeMode: "full-access",
                activeTurnId: null,
                lastError: null,
                updatedAt: now,
              },
            }),
          );
        }
        model = yield* projectEvent(
          model,
          event(5, "thread.turn-diff-completed", {
            ...checkpoint,
            status: "ready",
            checkpointRef: "refs/t3/checkpoints/thread-placeholder/turn/1",
          }),
        );
        expect(model.threads[0]?.latestTurn?.state).toBe(
          sessionStatus === "interrupted" || sessionStatus === "stopped"
            ? "interrupted"
            : "completed",
        );
      }),
  );

  it("updates canonical thread runtime mode from thread.runtime-mode-set", async () => {
    const createdAt = "2026-02-23T08:00:00.000Z";
    const updatedAt = "2026-02-23T08:00:05.000Z";
    const model = createEmptyReadModel(createdAt);

    const afterCreate = await Effect.runPromise(
      projectEvent(
        model,
        makeEvent({
          sequence: 1,
          type: "thread.created",
          aggregateKind: "thread",
          aggregateId: "thread-1",
          occurredAt: createdAt,
          commandId: "cmd-create",
          payload: {
            threadId: "thread-1",
            projectId: "project-1",
            title: "demo",
            modelSelection: {
              provider: ProviderDriverKind.make("codex"),
              model: "gpt-5.3-codex",
            },
            runtimeMode: "full-access",
            branch: null,
            worktreePath: null,
            createdAt,
            updatedAt: createdAt,
          },
        }),
      ),
    );

    const afterUpdate = await Effect.runPromise(
      projectEvent(
        afterCreate,
        makeEvent({
          sequence: 2,
          type: "thread.runtime-mode-set",
          aggregateKind: "thread",
          aggregateId: "thread-1",
          occurredAt: updatedAt,
          commandId: "cmd-runtime-mode-set",
          payload: {
            threadId: "thread-1",
            runtimeMode: "approval-required",
            updatedAt,
          },
        }),
      ),
    );

    expect(afterUpdate.threads[0]?.runtimeMode).toBe("approval-required");
    expect(afterUpdate.threads[0]?.updatedAt).toBe(updatedAt);
  });

  it("marks assistant messages completed with non-streaming updates", async () => {
    const createdAt = "2026-02-23T09:00:00.000Z";
    const deltaAt = "2026-02-23T09:00:01.000Z";
    const completeAt = "2026-02-23T09:00:03.500Z";
    const model = createEmptyReadModel(createdAt);

    const afterCreate = await Effect.runPromise(
      projectEvent(
        model,
        makeEvent({
          sequence: 1,
          type: "thread.created",
          aggregateKind: "thread",
          aggregateId: "thread-1",
          occurredAt: createdAt,
          commandId: "cmd-create",
          payload: {
            threadId: "thread-1",
            projectId: "project-1",
            title: "demo",
            modelSelection: {
              provider: ProviderDriverKind.make("codex"),
              model: "gpt-5.3-codex",
            },
            runtimeMode: "full-access",
            branch: null,
            worktreePath: null,
            createdAt,
            updatedAt: createdAt,
          },
        }),
      ),
    );

    const afterDelta = await Effect.runPromise(
      projectEvent(
        afterCreate,
        makeEvent({
          sequence: 2,
          type: "thread.message-sent",
          aggregateKind: "thread",
          aggregateId: "thread-1",
          occurredAt: deltaAt,
          commandId: "cmd-delta",
          payload: {
            threadId: "thread-1",
            messageId: "assistant:msg-1",
            role: "assistant",
            text: "hello",
            turnId: "turn-1",
            streaming: true,
            createdAt: deltaAt,
            updatedAt: deltaAt,
          },
        }),
      ),
    );

    const afterComplete = await Effect.runPromise(
      projectEvent(
        afterDelta,
        makeEvent({
          sequence: 3,
          type: "thread.message-sent",
          aggregateKind: "thread",
          aggregateId: "thread-1",
          occurredAt: completeAt,
          commandId: "cmd-complete",
          payload: {
            threadId: "thread-1",
            messageId: "assistant:msg-1",
            role: "assistant",
            text: "",
            turnId: "turn-1",
            streaming: false,
            createdAt: completeAt,
            updatedAt: completeAt,
          },
        }),
      ),
    );

    const message = afterComplete.threads[0]?.messages[0];
    expect(message?.id).toBe("assistant:msg-1");
    expect(message?.text).toBe("hello");
    expect(message?.streaming).toBe(false);
    expect(message?.updatedAt).toBe(completeAt);
  });

  it("prunes reverted turn messages from in-memory thread snapshot", async () => {
    const createdAt = "2026-02-23T10:00:00.000Z";
    const model = createEmptyReadModel(createdAt);

    const afterCreate = await Effect.runPromise(
      projectEvent(
        model,
        makeEvent({
          sequence: 1,
          type: "thread.created",
          aggregateKind: "thread",
          aggregateId: "thread-1",
          occurredAt: createdAt,
          commandId: "cmd-create",
          payload: {
            threadId: "thread-1",
            projectId: "project-1",
            title: "demo",
            modelSelection: {
              provider: ProviderDriverKind.make("codex"),
              model: "gpt-5.3-codex",
            },
            runtimeMode: "full-access",
            branch: null,
            worktreePath: null,
            createdAt,
            updatedAt: createdAt,
          },
        }),
      ),
    );

    const events: ReadonlyArray<OrchestrationEvent> = [
      makeEvent({
        sequence: 2,
        type: "thread.message-sent",
        aggregateKind: "thread",
        aggregateId: "thread-1",
        occurredAt: "2026-02-23T10:00:01.000Z",
        commandId: "cmd-user-1",
        payload: {
          threadId: "thread-1",
          messageId: "user-msg-1",
          role: "user",
          text: "First edit",
          turnId: null,
          streaming: false,
          createdAt: "2026-02-23T10:00:01.000Z",
          updatedAt: "2026-02-23T10:00:01.000Z",
        },
      }),
      makeEvent({
        sequence: 3,
        type: "thread.message-sent",
        aggregateKind: "thread",
        aggregateId: "thread-1",
        occurredAt: "2026-02-23T10:00:02.000Z",
        commandId: "cmd-assistant-1",
        payload: {
          threadId: "thread-1",
          messageId: "assistant-msg-1",
          role: "assistant",
          text: "Updated README to v2.\n",
          turnId: "turn-1",
          streaming: false,
          createdAt: "2026-02-23T10:00:02.000Z",
          updatedAt: "2026-02-23T10:00:02.000Z",
        },
      }),
      makeEvent({
        sequence: 4,
        type: "thread.turn-diff-completed",
        aggregateKind: "thread",
        aggregateId: "thread-1",
        occurredAt: "2026-02-23T10:00:02.500Z",
        commandId: "cmd-turn-1-complete",
        payload: {
          threadId: "thread-1",
          turnId: "turn-1",
          checkpointTurnCount: 1,
          checkpointRef: "refs/t3/checkpoints/thread-1/turn/1",
          status: "ready",
          files: [],
          assistantMessageId: "assistant-msg-1",
          completedAt: "2026-02-23T10:00:02.500Z",
        },
      }),
      makeEvent({
        sequence: 5,
        type: "thread.activity-appended",
        aggregateKind: "thread",
        aggregateId: "thread-1",
        occurredAt: "2026-02-23T10:00:02.750Z",
        commandId: "cmd-activity-1",
        payload: {
          threadId: "thread-1",
          activity: {
            id: "activity-1",
            tone: "tool",
            kind: "tool.started",
            summary: "Edit file started",
            payload: { toolKind: "command" },
            turnId: "turn-1",
            createdAt: "2026-02-23T10:00:02.750Z",
          },
        },
      }),
      makeEvent({
        sequence: 6,
        type: "thread.message-sent",
        aggregateKind: "thread",
        aggregateId: "thread-1",
        occurredAt: "2026-02-23T10:00:03.000Z",
        commandId: "cmd-user-2",
        payload: {
          threadId: "thread-1",
          messageId: "user-msg-2",
          role: "user",
          text: "Second edit",
          turnId: null,
          streaming: false,
          createdAt: "2026-02-23T10:00:03.000Z",
          updatedAt: "2026-02-23T10:00:03.000Z",
        },
      }),
      makeEvent({
        sequence: 7,
        type: "thread.message-sent",
        aggregateKind: "thread",
        aggregateId: "thread-1",
        occurredAt: "2026-02-23T10:00:04.000Z",
        commandId: "cmd-assistant-2",
        payload: {
          threadId: "thread-1",
          messageId: "assistant-msg-2",
          role: "assistant",
          text: "Updated README to v3.\n",
          turnId: "turn-2",
          streaming: false,
          createdAt: "2026-02-23T10:00:04.000Z",
          updatedAt: "2026-02-23T10:00:04.000Z",
        },
      }),
      makeEvent({
        sequence: 8,
        type: "thread.turn-diff-completed",
        aggregateKind: "thread",
        aggregateId: "thread-1",
        occurredAt: "2026-02-23T10:00:04.500Z",
        commandId: "cmd-turn-2-complete",
        payload: {
          threadId: "thread-1",
          turnId: "turn-2",
          checkpointTurnCount: 2,
          checkpointRef: "refs/t3/checkpoints/thread-1/turn/2",
          status: "ready",
          files: [],
          assistantMessageId: "assistant-msg-2",
          completedAt: "2026-02-23T10:00:04.500Z",
        },
      }),
      makeEvent({
        sequence: 9,
        type: "thread.activity-appended",
        aggregateKind: "thread",
        aggregateId: "thread-1",
        occurredAt: "2026-02-23T10:00:04.750Z",
        commandId: "cmd-activity-2",
        payload: {
          threadId: "thread-1",
          activity: {
            id: "activity-2",
            tone: "tool",
            kind: "tool.completed",
            summary: "Edit file complete",
            payload: { toolKind: "command" },
            turnId: "turn-2",
            createdAt: "2026-02-23T10:00:04.750Z",
          },
        },
      }),
      makeEvent({
        sequence: 10,
        type: "thread.reverted",
        aggregateKind: "thread",
        aggregateId: "thread-1",
        occurredAt: "2026-02-23T10:00:05.000Z",
        commandId: "cmd-revert",
        payload: {
          threadId: "thread-1",
          turnCount: 1,
        },
      }),
    ];

    const afterRevert = await events.reduce<Promise<ReturnType<typeof createEmptyReadModel>>>(
      (statePromise, event) =>
        statePromise.then((state) => Effect.runPromise(projectEvent(state, event))),
      Promise.resolve(afterCreate),
    );

    const thread = afterRevert.threads[0];
    expect(thread?.messages.map((message) => ({ role: message.role, text: message.text }))).toEqual(
      [
        { role: "user", text: "First edit" },
        { role: "assistant", text: "Updated README to v2.\n" },
      ],
    );
    expect(
      thread?.activities.map((activity) => ({ id: activity.id, turnId: activity.turnId })),
    ).toEqual([{ id: "activity-1", turnId: "turn-1" }]);
    expect(thread?.checkpoints.map((checkpoint) => checkpoint.checkpointTurnCount)).toEqual([1]);
    expect(thread?.latestTurn?.turnId).toBe("turn-1");
  });

  it("does not fallback-retain messages tied to removed turn IDs", async () => {
    const createdAt = "2026-02-26T12:00:00.000Z";
    const model = createEmptyReadModel(createdAt);

    const afterCreate = await Effect.runPromise(
      projectEvent(
        model,
        makeEvent({
          sequence: 1,
          type: "thread.created",
          aggregateKind: "thread",
          aggregateId: "thread-revert",
          occurredAt: createdAt,
          commandId: "cmd-create-revert",
          payload: {
            threadId: "thread-revert",
            projectId: "project-1",
            title: "demo",
            modelSelection: {
              provider: ProviderDriverKind.make("codex"),
              model: "gpt-5.3-codex",
            },
            runtimeMode: "full-access",
            branch: null,
            worktreePath: null,
            createdAt,
            updatedAt: createdAt,
          },
        }),
      ),
    );

    const events: ReadonlyArray<OrchestrationEvent> = [
      makeEvent({
        sequence: 2,
        type: "thread.turn-diff-completed",
        aggregateKind: "thread",
        aggregateId: "thread-revert",
        occurredAt: "2026-02-26T12:00:01.000Z",
        commandId: "cmd-turn-1",
        payload: {
          threadId: "thread-revert",
          turnId: "turn-1",
          checkpointTurnCount: 1,
          checkpointRef: "refs/t3/checkpoints/thread-revert/turn/1",
          status: "ready",
          files: [],
          assistantMessageId: "assistant-keep",
          completedAt: "2026-02-26T12:00:01.000Z",
        },
      }),
      makeEvent({
        sequence: 3,
        type: "thread.message-sent",
        aggregateKind: "thread",
        aggregateId: "thread-revert",
        occurredAt: "2026-02-26T12:00:01.100Z",
        commandId: "cmd-assistant-keep",
        payload: {
          threadId: "thread-revert",
          messageId: "assistant-keep",
          role: "assistant",
          text: "kept",
          turnId: "turn-1",
          streaming: false,
          createdAt: "2026-02-26T12:00:01.100Z",
          updatedAt: "2026-02-26T12:00:01.100Z",
        },
      }),
      makeEvent({
        sequence: 4,
        type: "thread.turn-diff-completed",
        aggregateKind: "thread",
        aggregateId: "thread-revert",
        occurredAt: "2026-02-26T12:00:02.000Z",
        commandId: "cmd-turn-2",
        payload: {
          threadId: "thread-revert",
          turnId: "turn-2",
          checkpointTurnCount: 2,
          checkpointRef: "refs/t3/checkpoints/thread-revert/turn/2",
          status: "ready",
          files: [],
          assistantMessageId: "assistant-remove",
          completedAt: "2026-02-26T12:00:02.000Z",
        },
      }),
      makeEvent({
        sequence: 5,
        type: "thread.message-sent",
        aggregateKind: "thread",
        aggregateId: "thread-revert",
        occurredAt: "2026-02-26T12:00:02.050Z",
        commandId: "cmd-user-remove",
        payload: {
          threadId: "thread-revert",
          messageId: "user-remove",
          role: "user",
          text: "removed",
          turnId: "turn-2",
          streaming: false,
          createdAt: "2026-02-26T12:00:02.050Z",
          updatedAt: "2026-02-26T12:00:02.050Z",
        },
      }),
      makeEvent({
        sequence: 6,
        type: "thread.message-sent",
        aggregateKind: "thread",
        aggregateId: "thread-revert",
        occurredAt: "2026-02-26T12:00:02.100Z",
        commandId: "cmd-assistant-remove",
        payload: {
          threadId: "thread-revert",
          messageId: "assistant-remove",
          role: "assistant",
          text: "removed",
          turnId: "turn-2",
          streaming: false,
          createdAt: "2026-02-26T12:00:02.100Z",
          updatedAt: "2026-02-26T12:00:02.100Z",
        },
      }),
      makeEvent({
        sequence: 7,
        type: "thread.reverted",
        aggregateKind: "thread",
        aggregateId: "thread-revert",
        occurredAt: "2026-02-26T12:00:03.000Z",
        commandId: "cmd-revert",
        payload: {
          threadId: "thread-revert",
          turnCount: 1,
        },
      }),
    ];

    const afterRevert = await events.reduce<Promise<ReturnType<typeof createEmptyReadModel>>>(
      (statePromise, event) =>
        statePromise.then((state) => Effect.runPromise(projectEvent(state, event))),
      Promise.resolve(afterCreate),
    );

    const thread = afterRevert.threads[0];
    expect(
      thread?.messages.map((message) => ({
        id: message.id,
        role: message.role,
        turnId: message.turnId,
      })),
    ).toEqual([{ id: "assistant-keep", role: "assistant", turnId: "turn-1" }]);
  });

  it("caps message and checkpoint retention for long-lived threads", async () => {
    const createdAt = "2026-03-01T10:00:00.000Z";
    const model = createEmptyReadModel(createdAt);

    const afterCreate = await Effect.runPromise(
      projectEvent(
        model,
        makeEvent({
          sequence: 1,
          type: "thread.created",
          aggregateKind: "thread",
          aggregateId: "thread-capped",
          occurredAt: createdAt,
          commandId: "cmd-create-capped",
          payload: {
            threadId: "thread-capped",
            projectId: "project-1",
            title: "capped",
            modelSelection: {
              provider: ProviderDriverKind.make("codex"),
              model: "gpt-5-codex",
            },
            runtimeMode: "full-access",
            branch: null,
            worktreePath: null,
            createdAt,
            updatedAt: createdAt,
          },
        }),
      ),
    );

    const messageEvents: ReadonlyArray<OrchestrationEvent> = Array.from(
      { length: 2_100 },
      (_, index) =>
        makeEvent({
          sequence: index + 2,
          type: "thread.message-sent",
          aggregateKind: "thread",
          aggregateId: "thread-capped",
          occurredAt: `2026-03-01T10:00:${String(index % 60).padStart(2, "0")}.000Z`,
          commandId: `cmd-message-${index}`,
          payload: {
            threadId: "thread-capped",
            messageId: `msg-${index}`,
            role: "assistant",
            text: `message-${index}`,
            turnId: `turn-${index}`,
            streaming: false,
            createdAt: `2026-03-01T10:00:${String(index % 60).padStart(2, "0")}.000Z`,
            updatedAt: `2026-03-01T10:00:${String(index % 60).padStart(2, "0")}.000Z`,
          },
        }),
    );
    const afterMessages = await messageEvents.reduce<
      Promise<ReturnType<typeof createEmptyReadModel>>
    >(
      (statePromise, event) =>
        statePromise.then((state) => Effect.runPromise(projectEvent(state, event))),
      Promise.resolve(afterCreate),
    );

    const checkpointEvents: ReadonlyArray<OrchestrationEvent> = Array.from(
      { length: 600 },
      (_, index) =>
        makeEvent({
          sequence: index + 2_102,
          type: "thread.turn-diff-completed",
          aggregateKind: "thread",
          aggregateId: "thread-capped",
          occurredAt: `2026-03-01T10:30:${String(index % 60).padStart(2, "0")}.000Z`,
          commandId: `cmd-checkpoint-${index}`,
          payload: {
            threadId: "thread-capped",
            turnId: `turn-${index}`,
            checkpointTurnCount: index + 1,
            checkpointRef: `refs/t3/checkpoints/thread-capped/turn/${index + 1}`,
            status: "ready",
            files: [],
            assistantMessageId: `msg-${index}`,
            completedAt: `2026-03-01T10:30:${String(index % 60).padStart(2, "0")}.000Z`,
          },
        }),
    );
    const finalState = await checkpointEvents.reduce<
      Promise<ReturnType<typeof createEmptyReadModel>>
    >(
      (statePromise, event) =>
        statePromise.then((state) => Effect.runPromise(projectEvent(state, event))),
      Promise.resolve(afterMessages),
    );

    const thread = finalState.threads[0];
    expect(thread?.messages).toHaveLength(2_000);
    expect(thread?.messages[0]?.id).toBe("msg-100");
    expect(thread?.messages.at(-1)?.id).toBe("msg-2099");
    expect(thread?.checkpoints).toHaveLength(500);
    expect(thread?.checkpoints[0]?.turnId).toBe("turn-100");
    expect(thread?.checkpoints.at(-1)?.turnId).toBe("turn-599");
  });

  effectIt.effect("keeps the worktree setup record past the activity retention cap", () =>
    Effect.gen(function* () {
      const createdAt = "2026-03-01T10:00:00.000Z";
      const threadId = "thread-setup-retained";
      const afterCreate = yield* projectEvent(
        createEmptyReadModel(createdAt),
        makeEvent({
          sequence: 1,
          type: "thread.created",
          aggregateKind: "thread",
          aggregateId: threadId,
          occurredAt: createdAt,
          commandId: "cmd-create-setup-retained",
          payload: {
            threadId,
            projectId: "project-1",
            title: "setup retained",
            modelSelection: {
              provider: ProviderDriverKind.make("codex"),
              model: "gpt-5-codex",
            },
            runtimeMode: "full-access",
            branch: null,
            worktreePath: null,
            createdAt,
            updatedAt: createdAt,
          },
        }),
      );
      const activityEvent = (sequence: number, id: string, kind: string) =>
        makeEvent({
          sequence,
          type: "thread.activity-appended",
          aggregateKind: "thread",
          aggregateId: threadId,
          occurredAt: `2026-03-01T10:${String(Math.floor(sequence / 60) % 60).padStart(2, "0")}:${String(sequence % 60).padStart(2, "0")}.000Z`,
          commandId: `cmd-activity-${sequence}`,
          payload: {
            threadId,
            activity: {
              id,
              tone: "info",
              kind,
              summary: kind,
              payload: {},
              turnId: null,
              createdAt: `2026-03-01T10:${String(Math.floor(sequence / 60) % 60).padStart(2, "0")}:${String(sequence % 60).padStart(2, "0")}.000Z`,
            },
          },
        });
      let model = yield* projectEvent(
        afterCreate,
        activityEvent(2, `worktree-setup:${threadId}`, "worktree-setup"),
      );
      for (let index = 0; index < 600; index += 1) {
        model = yield* projectEvent(
          model,
          activityEvent(3 + index, `tool-${index}`, "tool.completed"),
        );
      }
      const thread = model.threads.find((entry) => entry.id === threadId);
      expect(thread?.activities).toHaveLength(501);
      expect(thread?.activities[0]?.id).toBe(`worktree-setup:${threadId}`);
    }),
  );
});

describe("command read model projection & O(1) store", () => {
  const makeThreadCreated = (sequence: number, threadId: string, createdAt: string) =>
    makeEvent({
      sequence,
      type: "thread.created",
      aggregateKind: "thread",
      aggregateId: threadId,
      occurredAt: createdAt,
      commandId: `cmd-create-${threadId}`,
      payload: {
        threadId,
        projectId: "project-1",
        title: threadId,
        modelSelection: {
          provider: ProviderDriverKind.make("codex"),
          model: "gpt-5-codex",
        },
        runtimeMode: "full-access",
        branch: null,
        worktreePath: null,
        createdAt,
        updatedAt: createdAt,
      },
    });

  effectIt.effect(
    "drops assistant/system/historyImport messages, strips normal user bodies, and preserves peer window + pending messages",
    () =>
      Effect.gen(function* () {
        const createdAt = "2026-04-01T00:00:00.000Z";
        const threadId = "thread-cmd-messages";
        let model = yield* projectCommandReadModelEvent(
          createEmptyReadModel(createdAt),
          makeThreadCreated(1, threadId, createdAt),
        );

        let sequence = 2;
        const apply = (event: OrchestrationEvent) =>
          Effect.gen(function* () {
            model = yield* projectCommandReadModelEvent(model, event);
          });

        // Assistant & system messages are dropped completely.
        yield* apply(
          makeEvent({
            sequence: sequence++,
            type: "thread.message-sent",
            aggregateKind: "thread",
            aggregateId: threadId,
            occurredAt: "2026-04-01T00:00:01.000Z",
            commandId: null,
            payload: {
              threadId,
              messageId: "assistant-1",
              role: "assistant",
              text: "x".repeat(10_000),
              turnId: "turn-1",
              streaming: true,
              createdAt: "2026-04-01T00:00:01.000Z",
              updatedAt: "2026-04-01T00:00:01.000Z",
            },
          }),
        );
        yield* apply(
          makeEvent({
            sequence: sequence++,
            type: "thread.message-sent",
            aggregateKind: "thread",
            aggregateId: threadId,
            occurredAt: "2026-04-01T00:00:02.000Z",
            commandId: null,
            payload: {
              threadId,
              messageId: "system-1",
              role: "system",
              text: "system note",
              turnId: null,
              streaming: false,
              createdAt: "2026-04-01T00:00:02.000Z",
              updatedAt: "2026-04-01T00:00:02.000Z",
            },
          }),
        );
        // History-imported user messages are dropped so backfill never sees blank stubs.
        yield* apply(
          makeEvent({
            sequence: sequence++,
            type: "thread.message-sent",
            aggregateKind: "thread",
            aggregateId: threadId,
            occurredAt: "2026-04-01T00:00:03.000Z",
            commandId: null,
            metadata: { historyImport: true },
            payload: {
              threadId,
              messageId: "imported-user-1",
              role: "user",
              text: "imported history prompt",
              turnId: "turn-old",
              streaming: false,
              createdAt: "2026-04-01T00:00:03.000Z",
              updatedAt: "2026-04-01T00:00:03.000Z",
            },
          }),
        );
        expect(model.threads[0]?.messages).toEqual([]);

        // Normal user message has text stripped and attachments/context omitted.
        yield* apply(
          makeEvent({
            sequence: sequence++,
            type: "thread.message-sent",
            aggregateKind: "thread",
            aggregateId: threadId,
            occurredAt: "2026-04-01T00:00:04.000Z",
            commandId: "cmd-user-1",
            payload: {
              threadId,
              messageId: "user-1",
              role: "user",
              text: "secret large prompt",
              attachments: [
                {
                  type: "image",
                  id: "att-1",
                  name: "shot.png",
                  mimeType: "image/png",
                  sizeBytes: 1024,
                },
              ],
              context: {
                version: 1,
                records: [
                  {
                    version: 1,
                    contextId: "ctx_1",
                    kind: "skill",
                    label: "$pinchtab",
                    name: "pinchtab",
                  },
                ],
              },
              turnId: "turn-1",
              streaming: false,
              createdAt: "2026-04-01T00:00:04.000Z",
              updatedAt: "2026-04-01T00:00:04.000Z",
            },
          }),
        );
        expect(model.threads[0]?.messages).toHaveLength(1);
        expect(model.threads[0]?.messages[0]).toMatchObject({
          id: "user-1",
          role: "user",
          text: "",
          turnId: "turn-1",
        });
        expect(model.threads[0]?.messages[0]?.attachments).toBeUndefined();
        expect(model.threads[0]?.messages[0]?.context).toBeUndefined();

        // Peer delivery in active peer window keeps text + source for peer budget & dedupe checks.
        yield* apply(
          makeEvent({
            sequence: sequence++,
            type: "thread.message-sent",
            aggregateKind: "thread",
            aggregateId: threadId,
            occurredAt: "2026-04-01T00:00:05.000Z",
            commandId: "cmd-peer-1",
            payload: {
              threadId,
              messageId: "cp-send:thread-cmd-messages:peer:peer-thread-1:msg-1",
              role: "user",
              text: "peer note body",
              source: {
                kind: "agent",
                threadId: "peer-thread-1",
              },
              turnId: "turn-2",
              streaming: false,
              createdAt: "2026-04-01T00:00:05.000Z",
              updatedAt: "2026-04-01T00:00:05.000Z",
            },
          }),
        );
        expect(model.threads[0]?.messages.at(-1)).toMatchObject({
          id: "cp-send:thread-cmd-messages:peer:peer-thread-1:msg-1",
          text: "peer note body",
          source: { kind: "agent", threadId: "peer-thread-1" },
        });

        // A queued pending message (turnId: null) survives subsequent adopted user messages.
        yield* apply(
          makeEvent({
            sequence: sequence++,
            type: "thread.message-sent",
            aggregateKind: "thread",
            aggregateId: threadId,
            occurredAt: "2026-04-01T00:00:06.000Z",
            commandId: "cmd-queued-1",
            payload: {
              threadId,
              messageId: "queued-user-1",
              role: "user",
              text: "queued body",
              turnId: null,
              streaming: false,
              createdAt: "2026-04-01T00:00:06.000Z",
              updatedAt: "2026-04-01T00:00:06.000Z",
            },
          }),
        );

        // Newer normal user message supersedes the peer window so the adopted peer delivery is compacted.
        for (let index = 0; index < 40; index += 1) {
          yield* apply(
            makeEvent({
              sequence: sequence++,
              type: "thread.message-sent",
              aggregateKind: "thread",
              aggregateId: threadId,
              occurredAt: `2026-04-01T00:01:${String(index).padStart(2, "0")}.000Z`,
              commandId: `cmd-adopted-${index}`,
              payload: {
                threadId,
                messageId: `adopted-${index}`,
                role: "user",
                text: `adopted text ${index}`,
                turnId: `turn-adopted-${index}`,
                streaming: false,
                createdAt: `2026-04-01T00:01:${String(index).padStart(2, "0")}.000Z`,
                updatedAt: `2026-04-01T00:01:${String(index).padStart(2, "0")}.000Z`,
              },
            }),
          );
        }

        const retainedMessages = model.threads[0]?.messages ?? [];
        // Pending message is preserved, plus at most 32 recent adopted user stubs.
        expect(retainedMessages.some((m) => m.id === "queued-user-1" && m.turnId === null)).toBe(
          true,
        );
        expect(retainedMessages.length).toBeLessThanOrEqual(33);
        expect(retainedMessages.every((m) => m.text === "")).toBe(true);
      }),
  );

  effectIt.effect(
    "retains only open approvals, user-input requests, and handoff fences in command mode",
    () =>
      Effect.gen(function* () {
        const createdAt = "2026-04-01T00:00:00.000Z";
        const threadId = "thread-cmd-activities";
        let model = yield* projectCommandReadModelEvent(
          createEmptyReadModel(createdAt),
          makeThreadCreated(1, threadId, createdAt),
        );

        let sequence = 2;
        const appendActivity = (activity: {
          id: string;
          kind: string;
          summary?: string;
          payload?: Record<string, unknown>;
          turnId?: string | null;
        }) =>
          Effect.gen(function* () {
            const occurredAt = `2026-04-01T00:00:${String(sequence).padStart(2, "0")}.000Z`;
            model = yield* projectCommandReadModelEvent(
              model,
              makeEvent({
                sequence: sequence++,
                type: "thread.activity-appended",
                aggregateKind: "thread",
                aggregateId: threadId,
                occurredAt,
                commandId: null,
                payload: {
                  threadId,
                  activity: {
                    id: activity.id,
                    tone: "info",
                    kind: activity.kind,
                    summary: activity.summary ?? "large summary",
                    payload: activity.payload ?? { big: "x".repeat(2048) },
                    turnId: activity.turnId ?? "turn-1",
                    createdAt: occurredAt,
                  },
                },
              }),
            );
          });

        // Raw runtime activities are dropped while still advancing updatedAt.
        yield* appendActivity({ id: "tool-1", kind: "tool.started" });
        yield* appendActivity({ id: "tool-2", kind: "tool.completed" });
        expect(model.threads[0]?.activities).toEqual([]);
        expect(model.threads[0]?.updatedAt).toBe("2026-04-01T00:00:03.000Z");

        // Open approval request is retained minimally and cleared when resolved.
        yield* appendActivity({
          id: "apr-open-1",
          kind: "approval.requested",
          payload: { requestId: "req-1", detail: "huge command payload" },
        });
        expect(model.threads[0]?.activities).toHaveLength(1);
        expect(model.threads[0]?.activities[0]).toMatchObject({
          id: "apr-open-1",
          kind: "approval.requested",
          summary: "",
          payload: { requestId: "req-1" },
        });

        // Non-stale failure keeps the open approval request.
        yield* appendActivity({
          id: "apr-fail-transient",
          kind: "provider.approval.respond.failed",
          payload: { requestId: "req-1", detail: "temporary network timeout" },
        });
        expect(model.threads[0]?.activities).toHaveLength(1);

        // Stale failure clears the open approval request without storing the failure entry.
        yield* appendActivity({
          id: "apr-fail-stale",
          kind: "provider.approval.respond.failed",
          payload: { requestId: "req-1", detail: "Unknown pending approval request: req-1" },
        });
        expect(model.threads[0]?.activities).toEqual([]);

        // User-input requested preserves responseMode and clears on user-input.resolved.
        yield* appendActivity({
          id: "ui-open-1",
          kind: "user-input.requested",
          payload: { requestId: "ui-1", responseMode: "structured", questions: [{ text: "q" }] },
        });
        expect(model.threads[0]?.activities).toHaveLength(1);
        expect(model.threads[0]?.activities[0]?.payload).toEqual({
          requestId: "ui-1",
          responseMode: "structured",
        });
        yield* appendActivity({
          id: "ui-resolved-1",
          kind: "user-input.resolved",
          payload: { requestId: "ui-1" },
        });
        expect(model.threads[0]?.activities).toEqual([]);

        // Handoff fence is cleared by matching release and release history is capped at 16.
        yield* appendActivity({
          id: "cp-handoff-fence:wait-1",
          kind: "agent.handoff.fenced",
          payload: { waitId: "wait-1" },
          turnId: null,
        });
        expect(model.threads[0]?.activities).toHaveLength(1);
        yield* appendActivity({
          id: "cp-handoff-release:wait-1",
          kind: "agent.handoff.released",
          payload: { waitId: "wait-1" },
          turnId: null,
        });
        expect(model.threads[0]?.activities.map((a) => a.id)).toEqual([
          "cp-handoff-release:wait-1",
        ]);

        for (let i = 2; i <= 25; i += 1) {
          yield* appendActivity({
            id: `cp-handoff-release:wait-${i}`,
            kind: "agent.handoff.released",
            payload: { waitId: `wait-${i}` },
            turnId: null,
          });
        }
        expect(model.threads[0]?.activities).toHaveLength(16);
        expect(model.threads[0]?.activities.at(-1)?.id).toBe("cp-handoff-release:wait-25");
      }),
  );

  effectIt.effect(
    "strips checkpoint files & planMarkdown, caps checkpoints at 64, and clears retained state on archive/delete",
    () =>
      Effect.gen(function* () {
        const createdAt = "2026-04-01T00:00:00.000Z";
        const threadId = "thread-cmd-lifecycle";
        let model = yield* projectCommandReadModelEvent(
          createEmptyReadModel(createdAt),
          makeThreadCreated(1, threadId, createdAt),
        );

        // Emit 80 checkpoints with file lists; command mode strips files and caps at 64.
        let sequence = 2;
        for (let turn = 1; turn <= 80; turn += 1) {
          model = yield* projectCommandReadModelEvent(
            model,
            makeEvent({
              sequence: sequence++,
              type: "thread.turn-diff-completed",
              aggregateKind: "thread",
              aggregateId: threadId,
              occurredAt: "2026-04-01T00:01:00.000Z",
              commandId: null,
              payload: {
                threadId,
                turnId: `turn-${turn}`,
                checkpointTurnCount: turn,
                checkpointRef: `refs/t3/checkpoints/${threadId}/turn/${turn}`,
                status: "ready",
                files: [
                  { path: `src/file-${turn}.ts`, kind: "modified", additions: 10, deletions: 2 },
                ],
                assistantMessageId: `assistant-${turn}`,
                completedAt: "2026-04-01T00:01:00.000Z",
              },
            }),
          );
        }
        expect(model.threads[0]?.checkpoints).toHaveLength(64);
        expect(model.threads[0]?.checkpoints[0]?.checkpointTurnCount).toBe(17);
        expect(model.threads[0]?.checkpoints.every((c) => c.files.length === 0)).toBe(true);

        // Proposed plan strips planMarkdown to "".
        model = yield* projectCommandReadModelEvent(
          model,
          makeEvent({
            sequence: sequence++,
            type: "thread.proposed-plan-upserted",
            aggregateKind: "thread",
            aggregateId: threadId,
            occurredAt: "2026-04-01T00:02:00.000Z",
            commandId: null,
            payload: {
              threadId,
              proposedPlan: {
                id: "plan-1",
                turnId: "turn-80",
                planMarkdown: "# Huge plan\n" + "step\n".repeat(5_000),
                implementedAt: null,
                implementationThreadId: null,
                createdAt: "2026-04-01T00:02:00.000Z",
                updatedAt: "2026-04-01T00:02:00.000Z",
              },
            },
          }),
        );
        expect(model.threads[0]?.proposedPlans).toEqual([
          {
            id: "plan-1",
            turnId: "turn-80",
            planMarkdown: "",
            implementedAt: null,
            implementationThreadId: null,
            createdAt: "2026-04-01T00:02:00.000Z",
            updatedAt: "2026-04-01T00:02:00.000Z",
          },
        ]);

        // Add a user message & open approval before archiving.
        model = yield* projectCommandReadModelEvent(
          model,
          makeEvent({
            sequence: sequence++,
            type: "thread.message-sent",
            aggregateKind: "thread",
            aggregateId: threadId,
            occurredAt: "2026-04-01T00:02:05.000Z",
            commandId: null,
            payload: {
              threadId,
              messageId: "u-pre-archive",
              role: "user",
              text: "hello",
              turnId: null,
              streaming: false,
              createdAt: "2026-04-01T00:02:05.000Z",
              updatedAt: "2026-04-01T00:02:05.000Z",
            },
          }),
        );
        model = yield* projectCommandReadModelEvent(
          model,
          makeEvent({
            sequence: sequence++,
            type: "thread.activity-appended",
            aggregateKind: "thread",
            aggregateId: threadId,
            occurredAt: "2026-04-01T00:02:06.000Z",
            commandId: null,
            payload: {
              threadId,
              activity: {
                id: "apr-pre-archive",
                tone: "approval",
                kind: "approval.requested",
                summary: "approve",
                payload: { requestId: "req-pre-archive" },
                turnId: "turn-80",
                createdAt: "2026-04-01T00:02:06.000Z",
              },
            },
          }),
        );

        // Archiving clears messages, activities, checkpoints, but preserves stripped proposedPlans.
        model = yield* projectCommandReadModelEvent(
          model,
          makeEvent({
            sequence: sequence++,
            type: "thread.archived",
            aggregateKind: "thread",
            aggregateId: threadId,
            occurredAt: "2026-04-01T00:03:00.000Z",
            commandId: "cmd-archive",
            payload: {
              threadId,
              archivedAt: "2026-04-01T00:03:00.000Z",
              updatedAt: "2026-04-01T00:03:00.000Z",
            },
          }),
        );
        expect(model.threads[0]?.messages).toEqual([]);
        expect(model.threads[0]?.activities).toEqual([]);
        expect(model.threads[0]?.checkpoints).toEqual([]);
        expect(model.threads[0]?.proposedPlans).toHaveLength(1);
        expect(model.threads[0]?.proposedPlans[0]?.planMarkdown).toBe("");

        // Deleting clears proposedPlans as well.
        model = yield* projectCommandReadModelEvent(
          model,
          makeEvent({
            sequence: sequence++,
            type: "thread.deleted",
            aggregateKind: "thread",
            aggregateId: threadId,
            occurredAt: "2026-04-01T00:04:00.000Z",
            commandId: "cmd-delete",
            payload: {
              threadId,
              deletedAt: "2026-04-01T00:04:00.000Z",
            },
          }),
        );
        expect(model.threads[0]?.messages).toEqual([]);
        expect(model.threads[0]?.activities).toEqual([]);
        expect(model.threads[0]?.checkpoints).toEqual([]);
        expect(model.threads[0]?.proposedPlans).toEqual([]);
      }),
  );

  effectIt.effect(
    "updates O(1) staged command store in place without cloning threads array and keeps rollback isolation",
    () =>
      Effect.gen(function* () {
        const createdAt = "2026-04-01T00:00:00.000Z";
        const store = createCommandReadModelStore(createEmptyReadModel(createdAt));
        const threadsRef = store.getReadModel().threads;
        const projectsRef = store.getReadModel().projects;

        let sequence = 1;
        const commitEvents = (events: ReadonlyArray<OrchestrationEvent>) =>
          Effect.gen(function* () {
            const stage = store.beginStage();
            for (const event of events) {
              yield* store.stageEvent(stage, event);
            }
            store.commitStage(stage);
          });

        // Create 40 threads.
        for (let i = 0; i < 40; i += 1) {
          yield* commitEvents([makeThreadCreated(sequence++, `thread-${i}`, createdAt)]);
        }
        expect(store.getReadModel().threads).toBe(threadsRef);
        expect(store.getReadModel().projects).toBe(projectsRef);
        expect(store.getReadModel().threads).toHaveLength(40);

        // Abandoned stage must not mutate committed store.
        const abortedStage = store.beginStage();
        yield* store.stageEvent(
          abortedStage,
          makeEvent({
            sequence: sequence++,
            type: "thread.meta-updated",
            aggregateKind: "thread",
            aggregateId: "thread-0",
            occurredAt: "2026-04-01T00:05:00.000Z",
            commandId: "cmd-aborted",
            payload: {
              threadId: "thread-0",
              title: "SHOULD NOT COMMIT",
              updatedAt: "2026-04-01T00:05:00.000Z",
            },
          }),
        );
        expect(store.getThread("thread-0")?.title).toBe("thread-0");

        // Sustained workload across 40 threads: streaming assistant deltas, raw activities,
        // checkpoints, and large plans, plus archiving 15 and deleting 15.
        const bigChunk = "A".repeat(4_096);
        for (let i = 0; i < 40; i += 1) {
          const tid = `thread-${i}`;
          const batch: OrchestrationEvent[] = [];
          for (let step = 0; step < 25; step += 1) {
            batch.push(
              makeEvent({
                sequence: sequence++,
                type: "thread.message-sent",
                aggregateKind: "thread",
                aggregateId: tid,
                occurredAt: "2026-04-01T00:10:00.000Z",
                commandId: null,
                payload: {
                  threadId: tid,
                  messageId: `assistant-${i}-${step}`,
                  role: "assistant",
                  text: bigChunk,
                  turnId: `turn-${step}`,
                  streaming: step < 24,
                  createdAt: "2026-04-01T00:10:00.000Z",
                  updatedAt: "2026-04-01T00:10:00.000Z",
                },
              }),
              makeEvent({
                sequence: sequence++,
                type: "thread.activity-appended",
                aggregateKind: "thread",
                aggregateId: tid,
                occurredAt: "2026-04-01T00:10:01.000Z",
                commandId: null,
                payload: {
                  threadId: tid,
                  activity: {
                    id: `act-${i}-${step}`,
                    tone: "tool",
                    kind: "tool.completed",
                    summary: "tool output",
                    payload: { output: bigChunk },
                    turnId: `turn-${step}`,
                    createdAt: "2026-04-01T00:10:01.000Z",
                  },
                },
              }),
            );
          }
          batch.push(
            makeEvent({
              sequence: sequence++,
              type: "thread.proposed-plan-upserted",
              aggregateKind: "thread",
              aggregateId: tid,
              occurredAt: "2026-04-01T00:10:02.000Z",
              commandId: null,
              payload: {
                threadId: tid,
                proposedPlan: {
                  id: `plan-${i}`,
                  turnId: "turn-24",
                  planMarkdown: bigChunk.repeat(4),
                  implementedAt: null,
                  implementationThreadId: null,
                  createdAt: "2026-04-01T00:10:02.000Z",
                  updatedAt: "2026-04-01T00:10:02.000Z",
                },
              },
            }),
          );
          if (i < 15) {
            batch.push(
              makeEvent({
                sequence: sequence++,
                type: "thread.archived",
                aggregateKind: "thread",
                aggregateId: tid,
                occurredAt: "2026-04-01T00:11:00.000Z",
                commandId: `cmd-arch-${i}`,
                payload: {
                  threadId: tid,
                  archivedAt: "2026-04-01T00:11:00.000Z",
                  updatedAt: "2026-04-01T00:11:00.000Z",
                },
              }),
            );
          } else if (i < 30) {
            batch.push(
              makeEvent({
                sequence: sequence++,
                type: "thread.deleted",
                aggregateKind: "thread",
                aggregateId: tid,
                occurredAt: "2026-04-01T00:11:00.000Z",
                commandId: `cmd-del-${i}`,
                payload: { threadId: tid, deletedAt: "2026-04-01T00:11:00.000Z" },
              }),
            );
          }
          yield* commitEvents(batch);
        }

        // Same backing array identity: zero O(N) array cloning per event.
        expect(store.getReadModel().threads).toBe(threadsRef);

        // Total retained heavy fields across all 40 threads must remain strictly zero/bounded.
        let totalMessages = 0;
        let totalActivities = 0;
        let totalPlanChars = 0;
        for (const thread of store.getReadModel().threads) {
          totalMessages += thread.messages.length;
          totalActivities += thread.activities.length;
          for (const plan of thread.proposedPlans) {
            totalPlanChars += plan.planMarkdown.length;
          }
        }
        expect(totalMessages).toBe(0);
        expect(totalActivities).toBe(0);
        expect(totalPlanChars).toBe(0);
      }),
  );
});
