// Experiment only. Gives the generated shells realistic width and writes a linked-agent registry.
import * as NodeFS from "node:fs";
import * as NodeSqlite from "node:sqlite";

const [file, stateDir] = process.argv.slice(2) as [string, string];
const db = new NodeSqlite.DatabaseSync(file);
db.exec("BEGIN");
db.exec(`UPDATE projection_threads SET title='Synthetic thread about topic number '||rowid,
  branch='feature/synthetic-'||rowid, worktree_path='/nonexistent/worktrees/synthetic-'||rowid,
  latest_user_message_at=updated_at`);
db.exec("DELETE FROM projection_thread_pull_requests");
const threads = db.prepare("SELECT thread_id id, project_id project, created_at at FROM projection_threads ORDER BY created_at, thread_id").all() as Array<{ id: string; project: string; at: string }>;
const link = db.prepare("INSERT INTO projection_thread_pull_requests (thread_id,host,repository,number,url,source,linked_at,snapshot_json,stack_json) VALUES (?,?,?,?,?,?,?,?,NULL)");
for (const [i, t] of threads.entries())
  for (let n = 0; n < i % 4; n++)
    link.run(t.id, "github.com", "synthetic/repo", i * 4 + n + 1, `https://github.com/synthetic/repo/pull/${i * 4 + n + 1}`, "manual", t.at,
      JSON.stringify({ state: n ? "merged" : "open", title: `Synthetic change ${i}`, headBranch: `feature/synthetic-${i}`, baseBranch: "main", isDraft: false, updatedAt: t.at, syncedAt: t.at, additions: 10, deletions: 5, changedFiles: 3 }));
db.exec("COMMIT");
db.exec("PRAGMA wal_checkpoint(TRUNCATE)");

// 290 records of about 34 KB, the sizes reported for the Mac mini (9.8 MB).
const agents = Array.from({ length: 290 }, (_, i) => {
  const t = threads[i]!;
  return {
    threadId: `linked-${i}`, machineId: `machine-${i % 3}`, machineLabel: "Synthetic machine", peerProjectId: "peer",
    homeProjectId: t.project, title: `Linked agent ${i}`, creatorThreadId: t.id, runtimeMode: "full-access",
    createdAt: t.at, state: i < 12 ? "open" : "settled", endedAt: i < 12 ? null : new Date().toISOString(),
    inFlight: null, queuedSends: [], lastPhase: "idle", lastActivityAt: null, manager: true,
    assignment: { requestId: `request-${i}`, action: "synthetic work item ".repeat(1_680), since: t.at },
  };
});
NodeFS.mkdirSync(stateDir, { recursive: true });
NodeFS.writeFileSync(`${stateDir}/remote-agents.json`, JSON.stringify({ version: 1, agents }));
console.log(threads.length, "threads,", NodeFS.statSync(`${stateDir}/remote-agents.json`).size, "registry bytes,", NodeFS.statSync(file).size, "database bytes");
