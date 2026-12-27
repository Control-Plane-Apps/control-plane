// Experiment only. Writes the made-up database the read worker measurements use.
import * as NodeSqlite from "node:sqlite";
import * as Effect from "effect/Effect";
import { FIXTURE_SHAPES, generateFixture } from "../../integration/LargeDatabaseFixture.integration.ts";

const file = process.argv[2]!;
Object.assign(FIXTURE_SHAPES.mini, { otherThreads: 840, otherEvents: 443_000, otherEventBytes: 700, projects: 40 });
const started = performance.now();
const manifest = await Effect.runPromise(generateFixture(file, "mini", Number(process.argv[3] ?? 1)));
const db = new NodeSqlite.DatabaseSync(file);
db.exec("PRAGMA journal_mode = WAL");
console.log(manifest.counts, `${((performance.now() - started) / 1000).toFixed(1)} s`);
console.log(db.prepare("SELECT count(*) n, sum(archived_at IS NOT NULL) archived, sum(deleted_at IS NOT NULL) deleted, sum(settled_at IS NOT NULL) settled FROM projection_threads").get());
console.log(db.prepare("SELECT count(*) n, sum(assistant_json IS NOT NULL) assistants FROM projection_projects").get());
db.close();
