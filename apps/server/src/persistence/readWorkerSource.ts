// Experiment only. Plain JavaScript so it starts from any bundle without its own file:
// `new Worker(source, { eval: true })` for a thread, `node -e source` for a process.
export const READ_WORKER_SOURCE = `
"use strict";
const { DatabaseSync } = require("node:sqlite");
const { parentPort, workerData } = require("node:worker_threads");
const thread = parentPort !== null;
const filename = thread ? workerData.filename : process.env.CP_READ_WORKER_DB;
const send = thread ? (m) => parentPort.postMessage(m) : (m) => process.send(m);
const db = new DatabaseSync(filename, { readOnly: true });
db.exec("PRAGMA busy_timeout = 5000; PRAGMA query_only = ON");
const cache = new Map();
const prepare = (sql) => {
  let statement = cache.get(sql);
  if (statement === undefined) {
    if (cache.size >= 200) cache.delete(cache.keys().next().value);
    statement = db.prepare(sql);
    cache.set(sql, statement);
  }
  return statement;
};
const onMessage = (m) => {
  const at = performance.now();
  try {
    if (m.crash) process.exit(9);
    if (m.begin) db.exec("BEGIN");
    const statement = prepare(m.sql);
    statement.setReturnArrays(m.arrays === true);
    statement.setReadBigInts(m.bigints === true);
    const rows = statement.all(...m.params);
    send({ id: m.id, rows, ms: performance.now() - at });
  } catch (cause) {
    send({ id: m.id, error: { message: String(cause && cause.message), errcode: cause && cause.errcode, code: cause && cause.code } });
  }
};
if (thread) parentPort.on("message", onMessage);
else { process.on("message", onMessage); process.on("disconnect", () => process.exit(0)); }
send({ ready: true });
`;
