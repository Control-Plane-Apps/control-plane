import { PROVIDER_SEND_TURN_MAX_INPUT_CHARS } from "@t3tools/contracts";
import type {
  OrchestrationAgentMessageSource,
  OrchestrationMessageSource,
  OrchestrationThreadDetailSnapshot,
  ProjectId,
  RemoteAgentRecord,
  ThreadId,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import type { ProjectionThreadMessage } from "../persistence/Services/ProjectionThreadMessages.ts";
import { agentPushId } from "../orchestration/agentProtocol.ts";
import { openMessageRequests } from "../orchestration/agentPushes.ts";
import type { AgentMachinesShape } from "./AgentMachines.ts";
import type { RemoteAgentStoreShape } from "./RemoteAgentStore.ts";

type Binding = NonNullable<OrchestrationAgentMessageSource["linkedResult"]>;

export function linkedQuestions(
  worker: string,
  binding: Binding,
  detail: OrchestrationThreadDetailSnapshot,
) {
  const { thread, page } = detail;
  const request = thread.messages.findLast((m) => m.role === "user");
  const evidence = page?.agentTurns?.filter((turn) => turn.requestId === binding.requestId);
  if (
    thread.id !== worker ||
    thread.projectId !== binding.projectId ||
    thread.createdAt !== binding.peerCreatedAt ||
    thread.deletedAt ||
    thread.archivedAt ||
    thread.settledAt ||
    thread.latestTurn?.turnId !== binding.turnId ||
    thread.latestTurn.state !== "completed" ||
    request?.id !== binding.requestId ||
    request.source?.kind !== "agent" ||
    request.source.threadId !== binding.recipient ||
    (request.source.replyTo !== undefined && request.source.replyTo !== binding.recipient) ||
    (request.turnId != null && request.turnId !== binding.turnId) ||
    evidence?.length !== 1 ||
    evidence[0]?.turnId !== binding.turnId ||
    evidence[0].state !== "completed"
  )
    return [];
  // A resolution may be turnless or belong to a later turn. Fold the complete
  // lifecycle before selecting the requests made in this assignment.
  return [
    ...new Set(
      // ProjectionSnapshotQuery already orders by sequence before timestamp and ID.
      openMessageRequests(thread.activities)
        .filter(({ activity }) => activity.turnId === binding.turnId)
        .flatMap(({ questions }) => questions),
    ),
  ];
}

export function resultWithoutQuestions(
  text: string,
  source: OrchestrationMessageSource | undefined,
) {
  if (source?.kind !== "agent") return text;
  const snapshot = source.linkedQuestions;
  return snapshot ? text.slice(0, snapshot.resultLength) : text;
}

export function matchesQuestionPlacement(
  current: RemoteAgentRecord | undefined,
  source: OrchestrationAgentMessageSource,
  project: ProjectId,
  recipient: ThreadId,
) {
  const worker = source.threadId;
  const binding = source.linkedResult;
  const snapshot = source.linkedQuestions;
  return (
    !!snapshot &&
    !!binding &&
    !!current &&
    current.threadId === worker &&
    current.state === "open" &&
    !current.stoppingAt &&
    !current.handoff &&
    current.createdAt === snapshot.workerCreatedAt &&
    current.creatorThreadId === snapshot.creator &&
    current.homeProjectId === project &&
    current.machineId === binding.machineId &&
    current.peerProjectId === binding.projectId &&
    (current.peerCreatedAt ?? current.createdAt) === binding.peerCreatedAt &&
    (!current.inFlight ||
      (current.inFlight.messageId === binding.requestId &&
        current.inFlight.replyTo === recipient &&
        !current.inFlight.suppressed &&
        !current.inFlight.noResult))
  );
}

const refreshQuestions = Effect.fnUntraced(function* (
  machines: Pick<AgentMachinesShape, "thread">,
  placements: Pick<RemoteAgentStoreShape, "get">,
  project: ProjectId,
  recipient: ThreadId,
  messageId: string,
  source: OrchestrationAgentMessageSource,
) {
  const worker = source.threadId;
  const binding = source.linkedResult;
  const snapshot = source.linkedQuestions;
  if (
    !worker ||
    !snapshot ||
    !binding?.peerCreatedAt ||
    binding.recipient !== recipient ||
    messageId !== agentPushId(worker, binding.requestId)
  )
    return "";
  const matches = placements.get(worker).pipe(
    Effect.map(Option.getOrUndefined),
    Effect.map((current) => matchesQuestionPlacement(current, source, project, recipient)),
  );
  if (!(yield* matches)) return "";
  const detail = Option.getOrUndefined(yield* machines.thread(binding.machineId, worker, 2));
  if (!detail || !(yield* matches)) return "";
  const open = linkedQuestions(worker, binding, detail);
  // Keep each question separate so a large sibling cannot hide it in a
  // truncated block or splice the text of two different questions together.
  return open.map((question) => `Questions for the user from ${worker}:\n- ${question}`);
});

// A completed result survives an idle Stop. Suppress it only on positive
// archive evidence for the original placement, never a replacement or an
// ordinary settlement. The durable append and start receipts stay intact.
export function archivedResult(
  item: Pick<ProjectionThreadMessage, "threadId" | "messageId" | "source">,
  project: ProjectId,
  records: readonly RemoteAgentRecord[],
) {
  const source = item.source;
  if (source?.kind !== "agent" || !source.threadId) return false;
  const binding = source.linkedResult;
  if (
    !binding?.peerCreatedAt ||
    binding.recipient !== item.threadId ||
    item.messageId !== agentPushId(source.threadId, binding.requestId)
  )
    return false;
  const snapshot = source.linkedQuestions;
  return records.some(
    (record) =>
      record.archiveConfirmed &&
      record.state === "settled" &&
      record.threadId === source.threadId &&
      record.homeProjectId === project &&
      record.machineId === binding.machineId &&
      record.peerProjectId === binding.projectId &&
      (record.peerCreatedAt ?? record.createdAt) === binding.peerCreatedAt &&
      (!snapshot ||
        (record.createdAt === snapshot.workerCreatedAt &&
          record.creatorThreadId === snapshot.creator)),
  );
}

// Each deadline covers both placement reads and the peer RPC. One stalled
// machine must not consume another result's opportunity to refresh.
export function refreshQuestionsByMessage(
  machines: Pick<AgentMachinesShape, "thread">,
  placements: Pick<RemoteAgentStoreShape, "get">,
  project: ProjectId,
  recipient: ThreadId,
  results: ReadonlyArray<Pick<ProjectionThreadMessage, "threadId" | "messageId" | "source">>,
) {
  const seen = new Set<string>();
  const candidates = results.flatMap(({ threadId, messageId, source }) => {
    if (
      threadId !== recipient ||
      source?.kind !== "agent" ||
      !source.linkedQuestions ||
      seen.has(messageId)
    )
      return [];
    seen.add(messageId);
    return [{ messageId, source }];
  });
  return Effect.forEach(
    candidates,
    ({ messageId, source }) =>
      refreshQuestions(machines, placements, project, recipient, messageId, source).pipe(
        Effect.timeout("2 seconds"),
        Effect.orElseSucceed(() => ""),
        Effect.map((questions) => ({ messageId, source, questions })),
      ),
    { concurrency: "unbounded" },
  );
}

export function refreshBatchQuestions(...args: Parameters<typeof refreshQuestionsByMessage>) {
  return refreshQuestionsByMessage(...args).pipe(
    Effect.map((groups) => groups.flatMap((group) => group.questions)),
  );
}

const omission = "\n[Middle omitted. Verify the full text before acting.]\n";

function fitSection(text: string, limit: number) {
  if (text.length <= limit) return text;
  if (limit <= omission.length) return "";
  const available = limit - omission.length;
  const head = Math.ceil(available / 2);
  return (
    text.slice(0, head) +
    omission +
    text.slice(text.length - (available - head))
  ).toWellFormed();
}

// A refreshed question can be much longer than its queued snapshot. Count the
// final correction and all separators before sharing space among questions.
export function linkedResultInput(
  body: string,
  withoutDigest: string,
  questions: readonly string[],
  note: string,
) {
  const sections = questions.filter(Boolean);
  const budget = PROVIDER_SEND_TURN_MAX_INPUT_CHARS - (note ? note.length + 2 : 0);
  const needed = sections.reduce((sum, section) => sum + 2 + section.length, 0);
  if (body.length + needed <= budget) return [body, ...sections, note].filter(Boolean).join("\n\n");
  // Count only separators for questions actually included. Even a very large
  // queue must leave room for the result and the final Status instruction.
  const result = fitSection(withoutDigest, Math.max(Math.floor(budget / 2), budget - needed));
  const byLength = sections
    .map((text, index) => ({ text, index }))
    .sort((a, b) => a.text.length - b.text.length);
  let remaining = budget - result.length;
  for (const [position, { text, index }] of byLength.entries()) {
    const limit = Math.floor(remaining / (sections.length - position)) - 2;
    const bullet = text.indexOf("\n- ");
    const heading = bullet < 0 ? 0 : bullet + 3;
    // A split needs the entire heading and some question text on both
    // sides of the marker. Otherwise keep whole questions in original order.
    if (text.length > limit && limit - omission.length < 2 * (heading + 1)) {
      const notice = "[Additional questions omitted. Verify the full text before acting.]";
      let space = budget - result.length - notice.length - 2;
      sections.fill("");
      for (const question of byLength) {
        if (question.text.length + 2 > space) break;
        sections[question.index] = question.text;
        space -= question.text.length + 2;
      }
      return [result, ...sections, notice, note].filter(Boolean).join("\n\n");
    }
    const section = fitSection(text, limit);
    sections[index] = section;
    remaining -= section.length + 2;
  }
  return [result, ...sections, note].filter(Boolean).join("\n\n");
}
