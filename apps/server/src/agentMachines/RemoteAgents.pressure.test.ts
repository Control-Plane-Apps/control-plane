import { expect, it } from "@effect/vitest";
import { MessageId, ThreadId } from "@cp/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import { SqlitePersistenceMemory } from "../persistence/Layers/Sqlite.ts";
import { PeerError } from "./AgentMachineClient.ts";
import { AgentMachines } from "./AgentMachines.ts";
import { RemoteAgents, RemoteAgentsLive } from "./RemoteAgents.ts";
import { RemoteAgentStore } from "./RemoteAgentStore.ts";
import {
  MemoryRemoteAgentStore,
  makeFakePeer,
  makePeerThread,
  makeRecord,
} from "./testFixtures.ts";

for (const stop of [false, true]) {
  it.effect(
    stop
      ? "keeps a pressure-delayed peer request stopped across stale refill callbacks"
      : "resumes one linked request with its result route intact across competing refills",
    () => {
      const peer = makeFakePeer();
      const record = makeRecord();
      const idle = makePeerThread(record.threadId);
      const busy = makePeerThread(record.threadId, { hasPendingApprovals: true });
      peer.threads.set(record.threadId, busy);
      let pressure = true;
      const refused: string[] = [];
      const machines = Layer.succeed(AgentMachines, {
        ...peer.service,
        dispatch: (...args) => {
          const command = args[1];
          if (pressure && command.type === "thread.turn.start") {
            refused.push(command.message.messageId);
            return Effect.fail(
              new PeerError({ kind: "deferred", detail: "capacity controller: unsafe" }),
            );
          }
          return peer.service.dispatch(...args);
        },
      });
      const layer = RemoteAgentsLive.pipe(
        Layer.provideMerge(SqlitePersistenceMemory),
        Layer.provideMerge(machines),
        Layer.provideMerge(MemoryRemoteAgentStore),
      );
      return Effect.gen(function* () {
        const remote = yield* RemoteAgents;
        const store = yield* RemoteAgentStore;
        yield* store.put(record);
        const read = store.get(record.threadId).pipe(Effect.map(Option.getOrThrow));
        const sender = { id: record.creatorThreadId, title: "Acme" };
        const replyPath = [ThreadId.make("prior"), ThreadId.make(sender.id)];
        const send = remote.send(record, {
          peer: true,
          sender,
          replyTo: sender.id,
          replyPath,
          runtimeMode: record.runtimeMode,
          text: "Check the linked result.",
        });
        const { messageId, queued: accepted } = yield* send;
        expect(accepted).toBe(true);
        expect(messageId).toBeTruthy();
        const queued = yield* read;
        expect(queued.queuedSends).toHaveLength(1);
        yield* remote.startQueued(queued, busy);
        expect(refused).toEqual([]);
        peer.threads.set(record.threadId, idle);
        const retry = remote.startQueued(queued, idle);
        expect((yield* Effect.flip(retry)).capacityDeferred).toBe(true);
        expect(yield* send).toMatchObject({ queued: true, duplicate: true, messageId });
        expect(refused).toEqual([messageId]);
        const parked = yield* read;
        expect(parked.queuedSends).toHaveLength(1);
        expect(parked.peerReceipts).toHaveLength(1);
        expect(parked.inFlight).toBeNull();
        const previous = {
          createdAt: record.createdAt,
          updatedAt: record.createdAt,
          turnId: null,
          streaming: false,
        };
        peer.details.set(record.threadId, {
          messages: [
            { ...previous, id: MessageId.make("request"), role: "user", text: "Check prior work." },
            {
              ...previous,
              id: MessageId.make("result"),
              role: "assistant",
              text: "Prior work passed.",
            },
          ],
        });
        expect((yield* remote.read(parked, 1)).turns).toMatchObject([
          { request: "Check prior work.", result: "Prior work passed." },
        ]);
        const linked = yield* remote.find({
          projectId: record.homeProjectId,
          ref: record.threadId,
        });
        expect(linked).toEqual([parked]);
        if (stop) {
          expect(yield* remote.stop(parked, { archive: false })).toMatchObject({ stopped: true });
        }
        pressure = false;
        yield* Effect.all([retry, remote.startQueued(parked, idle)], { concurrency: 2 });
        const final = yield* read;
        // A stopped request stays only until its sender was told.
        expect(final.queuedSends).toMatchObject(
          stop ? [{ messageId, superseded: true, failure: { notice: messageId } }] : [],
        );
        const starts = peer.commands.filter((command) => command.type === "thread.turn.start");
        if (stop) {
          expect(starts).toEqual([]);
          expect(final.inFlight).toBeNull();
        } else {
          expect(starts).toHaveLength(1);
          expect(starts[0]).toMatchObject({
            commandId: messageId,
            message: { messageId, source: { replyPath } },
          });
          expect(final.inFlight).toMatchObject({ messageId, replyTo: sender.id, replyPath });
        }
      }).pipe(Effect.provide(layer));
    },
  );
}
