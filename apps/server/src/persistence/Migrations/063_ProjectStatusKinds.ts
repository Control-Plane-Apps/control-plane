import { ProjectStatus, withStatusKind } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/unstable/sql/SqlClient";

const markerCodec = Schema.fromJsonString(Schema.Record(Schema.String, Schema.Unknown));
const decodeMarker = Schema.decodeUnknownOption(markerCodec);
const encodeMarker = Schema.encodeSync(markerCodec);
const isStatus = Schema.is(ProjectStatus);

// The event log is immutable. Legacy events and imported snapshots use the same
// mapping when read. Work on the original JSON so unknown keys survive.
export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const rows = yield* sql<{
    project_id: string;
    assistant_json: string;
  }>`SELECT project_id, assistant_json FROM projection_projects WHERE assistant_json IS NOT NULL`;
  for (const row of rows) {
    const parsed = decodeMarker(row.assistant_json);
    if (Option.isNone(parsed)) continue;
    const marker = parsed.value;
    if (!Array.isArray(marker.statuses)) continue;
    let changed = false;
    const statuses = marker.statuses.map((status: unknown) => {
      if (!isStatus(status)) return status;
      const next = withStatusKind(status);
      if (next !== status) changed = true;
      return next;
    });
    if (changed) {
      yield* sql`UPDATE projection_projects SET assistant_json = ${encodeMarker({ ...marker, statuses })} WHERE project_id = ${row.project_id}`;
    }
  }
});
