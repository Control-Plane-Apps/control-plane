import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import * as Effect from 'effect/Effect';
import * as Sql from 'effect/unstable/sql/SqlClient';
import { layerMemory } from '@t3tools/shared/nodeSqliteClient';
import { runMigrations } from './src/persistence/Migrations.ts';
const results=[];
for (const from of [0,56,62,63]) {
 results.push(await Effect.runPromise(Effect.gen(function*(){
  const sql=yield* Sql.SqlClient;
  if (from) yield* runMigrations({toMigrationInclusive:from});
  if(from) yield* sql`INSERT INTO projection_thread_activities(activity_id,thread_id,turn_id,tone,kind,summary,payload_json,created_at) VALUES ('old-a','t','turn','info','user-input.requested','Question','{"requestId":"q"}','2026-12-01T00:00:00Z')`;
  const columns=(name:string)=>sql`SELECT name FROM pragma_index_info(${name}) ORDER BY seqno`.pipe(Effect.map(rows=>rows.map(r=>r.name)));
  const check=()=>Effect.gen(function*(){return {activityKind:yield* columns('idx_projection_thread_activities_thread_kind'), activityDate:yield* columns('idx_projection_thread_activities_thread_created'), messages:yield* columns('idx_projection_thread_messages_thread_turn'),turns:yield* columns('idx_projection_turns_thread_row')}});
  const before=yield* check();const applied=yield* runMigrations();const after=yield* check();
  assert.deepEqual(after,{activityKind:['thread_id','kind'],activityDate:['thread_id','created_at'],messages:['thread_id','turn_id'],turns:['thread_id','row_id']});
  const rows=yield* sql`SELECT activity_id FROM projection_thread_activities INDEXED BY idx_projection_thread_activities_thread_created WHERE thread_id='t' ORDER BY created_at DESC LIMIT 1`;assert.equal(rows.length,Number(from!==0));
  return {from,applied,before,after,oldRowSurvived:rows[0]?.activity_id??null};
 }).pipe(Effect.provide(layerMemory()))));
}
writeFileSync(process.env.MIGRATION_OUTPUT!,JSON.stringify(results,null,2));
