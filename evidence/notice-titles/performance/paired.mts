/** Copy to apps/server and run with Node 24 --experimental-transform-types. */
import { DatabaseSync } from "node:sqlite";
import { writeFileSync } from "node:fs";
import { performance } from "node:perf_hooks";
import os from "node:os";
import { Worker, isMainThread, parentPort, workerData } from "node:worker_threads";
import { setTimeout as delay } from "node:timers/promises";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as SqlClient from "effect/unstable/sql/SqlClient";
import { ThreadId } from "@t3tools/contracts";
import { makeSqlitePersistenceLive } from "./src/persistence/Layers/Sqlite.ts";
import { OrchestrationProjectionSnapshotQueryLive } from "./src/orchestration/Layers/ProjectionSnapshotQuery.ts";
import { ProjectionSnapshotQuery } from "./src/orchestration/Services/ProjectionSnapshotQuery.ts";
import * as Background from "./src/orchestration/ThreadBackgroundLiveness.ts";
import * as Progress from "./src/orchestration/ThreadPlanProgress.ts";
import * as Identity from "./src/project/RepositoryIdentityResolver.ts";
const root = process.env.BENCH_DB!;
const t0 = "2026-12-02T01:00:00.000Z";
const reply = "Hi Nick!\n\n## Summary\n\n**Verified the report for PROJECT.**\n\n" +
  Array.from({length:140},(_,i)=>`- Step ${i}: inspected [the record](https://example.test/${i}) and checked \`report-${i}\` on disk.`).join("\n");
function id(t:number){return 'thread-'+String(t).padStart(4,'0')}
function seed(db: DatabaseSync) {
 if (db.prepare("SELECT 1 FROM projection_projects LIMIT 1").get()) return;
 const pr = db.prepare("INSERT INTO projection_projects(project_id,title,workspace_root,assistant_json,scripts_json,created_at,updated_at) VALUES (?,?,?,?,'[]',?,?)");
 const th = db.prepare("INSERT INTO projection_threads(thread_id,project_id,title,model_selection_json,latest_turn_id,pending_user_input_count,created_at,updated_at) VALUES (?,?,?,'{\"provider\":\"codex\",\"model\":\"gpt-5-codex\"}',?,?,?,?)");
 const tu = db.prepare("INSERT INTO projection_turns(thread_id,turn_id,assistant_message_id,state,requested_at,started_at,completed_at,checkpoint_files_json) VALUES (?,?,?,?,?,?,?,'[]')");
 const me = db.prepare("INSERT INTO projection_thread_messages(message_id,thread_id,turn_id,role,text,is_streaming,created_at,updated_at) VALUES (?,?,?,'assistant',?,?,?,?)");
 const se = db.prepare("INSERT INTO projection_thread_sessions(thread_id,status,updated_at) VALUES (?,?,?)");
 const ac = db.prepare("INSERT INTO projection_thread_activities(activity_id,thread_id,turn_id,tone,kind,summary,payload_json,sequence,created_at) VALUES (?,?,?,'info',?,'progress',?,?,?)");
 db.exec("BEGIN");
 for (let p=0;p<60;p++) {
  const pid='project-'+p;
  pr.run(pid,'Project '+p,'/tmp/notice-bench/'+p,JSON.stringify({coordinatorThreadId:id(p*25)}),t0,t0);
  for(let j=0;j<25;j++){
   const n=p*25+j,thread=id(n), turn='turn-'+n, msg='reply-'+n;
   const running = n===0 || (n%25===1);
   th.run(thread,pid,thread,turn,n===0?1:0,t0,t0);
   tu.run(thread,turn,msg,running?'running':'completed',t0,t0,running?null:t0);
   me.run(msg,thread,turn,reply.replace('PROJECT',pid),running?1:0,t0,t0);
   se.run(thread,running?'running':'ready',t0);
  }
 }
 for(let i=0;i<20_000;i++){
  const lifecycle = i%10<2;
  const kind = lifecycle ? (i%10===0?'user-input.requested':'user-input.resolved'):'tool.progress';
  const payload = lifecycle ? {requestId:'prior-'+Math.floor(i/10),questions:[{question:"Historical question?"}]} : {detail:'Inspecting repository file '+i};
  ac.run('act-'+i,id(0),'prior-turn',kind,JSON.stringify(payload),i,new Date(Date.parse(t0)+i).toISOString());
 }
 ac.run('latest-question',id(0),'turn-0','user-input.requested',JSON.stringify({requestId:'current',questions:[{id:'ask',header:'Review',question:'Which report should we publish?',options:[]}]}),20001,new Date(Date.parse(t0)+20001).toISOString());
 db.exec("COMMIT; PRAGMA wal_checkpoint(TRUNCATE)");
}
const count = (v:string,n:number)=>Number(process.env[v]??n);
async function writer() {
 const db=new DatabaseSync(root);
 db.exec("PRAGMA busy_timeout=5000; PRAGMA journal_mode=WAL;");
 const m=db.prepare("UPDATE projection_thread_messages SET text=?, updated_at=? WHERE thread_id=? AND message_id=?");
 const t=db.prepare("UPDATE projection_threads SET updated_at=? WHERE thread_id=?");
 let stop=false, commits=0; const lat:number[]=[];
 parentPort!.on('message',()=>stop=true);
 parentPort!.postMessage('ready');
 const begin=performance.now();
 while(!stop){
  const start=performance.now();db.exec("BEGIN IMMEDIATE");
  const now=new Date().toISOString();
  for(let j=0;j<4;j++){
   const n=25*((commits*4+j)%60)+1;
   m.run(reply.slice(0,1024+(commits%128)*23),now,id(n),'reply-'+n);
   t.run(now,id(n));
  }
  db.exec("COMMIT");lat.push(performance.now()-start);commits++;await delay(5);
 }
 parentPort!.postMessage({commits,hz:commits*1000/(performance.now()-begin),latencies:lat});
 db.close();parentPort!.close();
}
async function run(){
 const baselinePath=process.env.BENCH_BASE;
 const alt=baselinePath ? await import(baselinePath+"/apps/server/src/orchestration/Layers/ProjectionSnapshotQuery.ts") : null;
 const makeLayer=(src:any)=>src.pipe(Layer.provide(Background.layer),Layer.provide(Progress.layer), Layer.provide(Layer.succeed(Identity.RepositoryIdentityResolver,{resolve:()=>Effect.succeed(null)})),Layer.provideMerge(makeSqlitePersistenceLive(root)),Layer.provideMerge(NodeServices.layer));
 const otherKey=(await import("effect/Context")).Service<any>("benchmark/alternate-query");
 const altLayer=alt ? Layer.effect(otherKey,ProjectionSnapshotQuery).pipe(Layer.provide(makeLayer(alt.OrchestrationProjectionSnapshotQueryLive))) : Layer.succeed(otherKey,null);
 const result=await Effect.runPromise(Effect.gen(function*(){
  const q=yield* ProjectionSnapshotQuery;
  const other=yield* otherKey;
  const db=new DatabaseSync(root);seed(db);
  const versions=db.prepare("SELECT sqlite_version() AS sqlite").all();
  const idx=db.prepare("SELECT name FROM pragma_index_info('idx_projection_thread_activities_thread_kind') ORDER BY seqno").all();
  let worker:Worker|undefined;
  if(process.env.BENCH_WRITES==='1'){
    worker=new Worker(new URL(import.meta.url),{workerData:'writer'});yield* Effect.promise(()=>new Promise<void>((ok,fail)=>{worker!.once('message',()=>ok());worker!.once('error',fail)}));
  }
  const empty=()=>({ordinary:[],streaming:[],completion:[],input:[],snapshot:[],changedCompletion:[]} as Record<string,number[]>);
  const data={candidate:empty(),base:empty()}, cases=other?["base","candidate"]:["candidate"];
  let sampleInput='',sampleCompletion='',threads=0;
  const order:Record<string,number>={};
  const cold: Record<string,number>={};
  const coldBytes:Record<string,number>={};
  const read=function*(kind:string,k:number,record:boolean){
    let n=kind==='input'?0:kind==='streaming'?(k%60)*25+1:(kind==='ordinary'?(k*103%60)*25+2+(k%23):25*(1+k%59));
    if(kind==='changedCompletion'){
      const x='reply-new-'+k; const updated=new Date(Date.parse(t0)+k).toISOString();
      db.exec("BEGIN IMMEDIATE");
      db.prepare("INSERT OR REPLACE INTO projection_thread_messages (message_id,thread_id,turn_id,role,text,is_streaming,created_at,updated_at) VALUES (?,?,?,'assistant',?,0,?,?)").run(x,id(n),'turn-'+n,reply.replace('PROJECT','revision '+k),updated,updated);
      db.prepare("UPDATE projection_turns SET assistant_message_id=? WHERE thread_id=? AND turn_id=?").run(x,id(n),'turn-'+n);
      db.exec("COMMIT");
    }
    order[kind]=(order[kind]??Number(process.env.BENCH_REVERSE??0))+1;
    for(const label of ((order[kind] & 1)? cases : [...cases].reverse())){
      const service=label==="base"?other:q;
      const start=performance.now();
      if(kind==='snapshot'){
        const shell=yield* service.getShellSnapshot();
        if(!Object.hasOwn(cold,label)){cold[label]=performance.now()-start;coldBytes[label]=Buffer.byteLength(JSON.stringify(shell));}
        threads=shell.threads.length;
      } else {
        const row=Option.getOrThrow(yield* service.getThreadShellById(ThreadId.make(id(n))));
        if(label==="candidate"&&kind==="input")sampleInput=row.noticePreview?.text??"";
        if(label==="candidate"&&kind==="completion")sampleCompletion=row.noticePreview?.text??"";
      }
      if(record)data[label][kind].push(performance.now()-start);
    }
  };
  db.exec("PRAGMA busy_timeout=5000");
  yield* read("snapshot",0,false);
  for(let i=0;i<8;i++){ for(const kind of ['ordinary','streaming','input','completion','snapshot'])yield* read(kind,i,false) }
  for(let i=0;i<count('BENCH_ROUNDS',40);i++){
   for(let j=0;j<count('BENCH_POINTS',8);j++) for(const kind of ['ordinary','streaming','completion','input']) yield* read(kind,i*8+j,true);
   yield* read('snapshot',i,true);
   yield* read('changedCompletion',i,true);
  }
  let writerStats=null;
  if(worker){const w=worker;writerStats=yield* Effect.promise(()=>new Promise(ok=>{w.once('message',ok);w.postMessage('stop')}));}
  db.close(); return {versions,idx,threads,cold,coldBytes,sampleInput,sampleCompletion,writerStats,data,loadAverage:os.loadavg(),logicalCpu:os.cpus().length};
 }).pipe(Effect.provide(Layer.merge(makeLayer(OrchestrationProjectionSnapshotQueryLive),altLayer))));
 writeFileSync(process.env.BENCH_OUTPUT!,JSON.stringify(result));
}
if (isMainThread) await run(); else await writer();
