import { createHash } from "node:crypto";
import {
  MACHINE_PROJECT_LIST_PATH,
  MACHINE_PROJECT_LIST_TTL,
  MachineProjectUpdate,
  MachineProjectListJson,
} from "@t3tools/contracts";
import * as ByteSize from "effect/ByteSize";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { HttpIncomingMessage, HttpRouter, HttpServerResponse } from "effect/unstable/http";
import * as SqlClient from "effect/unstable/sql/SqlClient";
import { authenticateLinkToken } from "./linkTokenRoute.ts";
import { linkSubjectHolder } from "./linkToken.ts";

const decode = Schema.decodeUnknownOption(Schema.fromJsonString(MachineProjectUpdate), {
  onExcessProperty: "error",
});

export const receiveProjectList = Effect.gen(function* () {
  const verified = yield* authenticateLinkToken;
  if ("reject" in verified) return verified.reject;
  const holder = linkSubjectHolder(verified.session.subject);
  if (!holder) return HttpServerResponse.empty({ status: 403 });
  const raw = yield* verified.request.text.pipe(
    Effect.provideService(HttpIncomingMessage.MaxBodySize, ByteSize.kibibytes(2048)),
    Effect.orElseSucceed(() => ""),
  );
  const update = decode(raw);
  if (Option.isNone(update)) return HttpServerResponse.empty({ status: 400 });
  const { sender, revision, list } = update.value;
  if (sender !== holder) return HttpServerResponse.empty({ status: 403 });
  const sql = yield* SqlClient.SqlClient;
  const now = (yield* DateTime.now).epochMilliseconds;
  // The original session is assigned here. Two links can claim the same holder label.
  const accepted = yield* sql`
    WITH RECURSIVE chain(id) AS (
      SELECT ${verified.session.sessionId} UNION ALL
      SELECT parent_session_id FROM agent_machine_link_renewals JOIN chain ON child_session_id = chain.id
    )
    INSERT INTO machine_project_inbox(caller, revision, accepted, list)
    SELECT id, ${revision}, ${now}, ${list === null ? null : Schema.encodeSync(MachineProjectListJson)(list)} FROM chain
    WHERE NOT EXISTS (SELECT 1 FROM agent_machine_link_renewals WHERE child_session_id = chain.id)
    ON CONFLICT(caller) DO UPDATE SET revision=excluded.revision, accepted=excluded.accepted, list=excluded.list
    WHERE excluded.revision > machine_project_inbox.revision RETURNING revision
  `;
  return accepted.length
    ? HttpServerResponse.jsonUnsafe({ accepted: true })
    : HttpServerResponse.empty({ status: 409 });
}).pipe(Effect.catch(() => Effect.succeed(HttpServerResponse.empty({ status: 500 }))));

export const projectListRoute = HttpRouter.add(
  "POST",
  MACHINE_PROJECT_LIST_PATH,
  receiveProjectList,
);

export const expireProjectLists = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const cutoff = (yield* DateTime.now).epochMilliseconds - MACHINE_PROJECT_LIST_TTL;
  yield* sql`UPDATE machine_project_inbox SET list=NULL WHERE list IS NOT NULL AND accepted <= ${cutoff}`;
});

export const readProjectLists = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const cutoff = (yield* DateTime.now).epochMilliseconds - MACHINE_PROJECT_LIST_TTL;
  const rows = yield* sql<{ caller: string; list: string; accepted: number }>`
    SELECT caller,list,accepted FROM machine_project_inbox WHERE list IS NOT NULL AND accepted > ${cutoff} ORDER BY caller
  `;
  return rows.map((row) => ({
    key: createHash("sha256").update(row.caller).digest("base64url"),
    accepted: row.accepted,
    list: Schema.decodeUnknownSync(MachineProjectListJson)(row.list),
  }));
});
