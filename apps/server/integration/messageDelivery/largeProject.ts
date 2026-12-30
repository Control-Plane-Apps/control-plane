// @effect-diagnostics nodeBuiltinImport:off globalDate:off - Fills a made-up database before the test begins.
/**
 * A Project that has been in use for months: its thread list is what a home reads before each
 * send, and its size decides how long that takes on a slow link.
 */
import * as NodeCrypto from "node:crypto";
import * as NodeSqlite from "node:sqlite";

import type { SandboxServer } from "./sandbox.ts";

const DO = "Fix|Add|Review|Move|Check|Rename|Speed up|Document|Remove|Test|Split up|Explain".split(
  "|",
);
const WHAT =
  "the invoice list|photo uploads|calendar sync|the search index|the settings page|sign-in|the PDF export|push notifications|the nightly backup|address lookup|the payment form|report templates|unread counters|the start screen|time zones".split(
    "|",
  );
const WHERE =
  "on the phone|in the web app|for new accounts|after an update|for large teams|without a connection|on a tablet|in the sidebar|for shared projects|after a restart|in dark mode".split(
    "|",
  );

const MINUTE = 60_000;
const AT_ONCE = 8;
/** One in this many threads still has its last turn on record. The older ones only have a session. */
const WITH_TURN = 4;

/** The same threads in every run, so that runs can be compared. */
function planThread(index: number) {
  const digest = NodeCrypto.createHash("sha256").update(`made-up thread ${index}`).digest();
  const pick = (words: ReadonlyArray<string>, at: number) =>
    words[digest.readUInt16BE(at) % words.length]!;
  const id = (name: string) => {
    const hex = NodeCrypto.createHash("sha256").update(`${name} ${index}`).digest("hex");
    return [8, 12, 16, 20, 32]
      .map((end, part) => hex.slice([0, 8, 12, 16, 20][part], end))
      .join("-");
  };
  const title = `${pick(DO, 0)} ${pick(WHAT, 2)} ${pick(WHERE, 4)}`;
  const slug = `${title.toLowerCase().replaceAll(" ", "-")}-${index}`;
  const requested = Date.now() - (index + 1) * 200 * MINUTE - digest.readUInt32BE(6) / 1e6;
  const later = (minutes: number) => new Date(requested + minutes * MINUTE).toISOString();
  return {
    threadId: id("thread"),
    turnId: id("turn"),
    requestId: id("request"),
    title,
    branch: `agent/${slug}`,
    worktree: `.worktrees/${slug}`,
    requestedAt: later(0),
    completedAt: later(3 + (digest[12]! % 40)),
  };
}

/** Creates the threads the way the app does, then gives them a past and settles them. */
export async function fillProject(server: SandboxServer, projectId: string, count: number) {
  const threads = Array.from({ length: count }, (_, index) => planThread(index));
  const workspace = server.query<{ workspace_root: string }>(
    "SELECT workspace_root FROM projection_projects WHERE project_id = ?",
    projectId,
  )[0]!.workspace_root;
  const queue = [...threads];
  await Promise.all(
    Array.from({ length: AT_ONCE }, async () => {
      for (let next = queue.shift(); next; next = queue.shift())
        await server.dispatch({
          type: "thread.create",
          threadId: next.threadId,
          projectId,
          title: next.title,
          modelSelection: {
            instanceId: "codex",
            model: "harness-model",
            options: [{ id: "reasoningEffort", value: "medium" }],
          },
          runtimeMode: "full-access",
          interactionMode: "default",
          branch: next.branch,
          worktreePath: `${workspace}/${next.worktree}`,
          createdAt: next.requestedAt,
        });
    }),
  );
  await server.kill("SIGTERM");
  const db = new NodeSqlite.DatabaseSync(server.userdata("state.sqlite"));
  try {
    db.exec("BEGIN");
    const addTurn = db.prepare(`INSERT INTO projection_turns
      (thread_id, turn_id, pending_message_id, assistant_message_id, state, requested_at,
       started_at, completed_at, checkpoint_files_json)
      VALUES (?, ?, ?, ?, 'completed', ?, ?, ?, '[]')`);
    const addSession = db.prepare(`INSERT INTO projection_thread_sessions
      (thread_id, status, provider_name, updated_at) VALUES (?, 'stopped', 'codex', ?)`);
    const close = db.prepare(`UPDATE projection_threads
      SET latest_turn_id = ?, updated_at = ?, settled_override = 'settled', settled_at = ?
      WHERE thread_id = ?`);
    for (const [index, thread] of threads.entries()) {
      const { threadId, turnId, requestId, requestedAt, completedAt } = thread;
      const hasTurn = index % WITH_TURN === 0;
      if (hasTurn)
        addTurn.run(
          threadId,
          turnId,
          requestId,
          `assistant:${turnId}`,
          requestedAt,
          requestedAt,
          completedAt,
        );
      addSession.run(threadId, completedAt);
      close.run(hasTurn ? turnId : null, completedAt, completedAt, threadId);
    }
    db.exec("COMMIT");
  } finally {
    db.close();
  }
  await server.start();
}
