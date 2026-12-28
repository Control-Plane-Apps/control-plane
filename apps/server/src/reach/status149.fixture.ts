// The parts of the 0.0.149 wire that this release retired with the background Status model: the
// setting, the "updating" call, the model as a history author and the write hint. Only those are
// copied, so only those are guarded. Every other field comes from the current schemas and follows
// them, so a later change to one of those cannot fail here.
import {
  IsoDateTime,
  ModelSelection,
  NonNegativeInt,
  ProjectId,
  ProjectSettingsOverrides,
  ServerSettings,
  ServerSettingsPatch,
  TrimmedNonEmptyString,
} from "@cp/contracts";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as Struct from "effect/Struct";
import { Rpc, RpcGroup } from "effect/unstable/rpc";
import { StatusSetInput as CurrentStatusSetInput } from "../mcp/toolkits/agents/tools.ts";

const statusModelSelection = Schema.optionalKey(Schema.NullOr(ModelSelection));
const ProjectOverrides = Schema.Struct({
  ...ProjectSettingsOverrides.fields,
  statusModelSelection,
});

const Settings = Schema.Struct({
  ...ServerSettings.fields,
  statusModelSelection: Schema.NullOr(ModelSelection).pipe(
    Schema.withDecodingDefault(Effect.succeed(null)),
  ),
  projectSettingsOverrides: Schema.Record(ProjectId, ProjectOverrides).pipe(
    Schema.withDecodingDefault(Effect.succeed({})),
  ),
});

const ProjectStatusId = Schema.String.check(Schema.isPattern(/^[a-z0-9-]{1,40}$/));

export const StatusHistoryResult = Schema.Struct({
  updates: Schema.Array(
    Schema.Struct({
      text: TrimmedNonEmptyString,
      at: IsoDateTime,
      actor: Schema.Literals(["coordinator", "assistant", "status-model"]),
    }),
  ),
  before: Schema.optionalKey(NonNegativeInt),
});

/** The calls the 0.0.149 apps make around the setting and the Status card. */
export const ClientRpcs = RpcGroup.make(
  Rpc.make("server.getSettings", {
    payload: Schema.Struct({}),
    success: Settings,
    error: Schema.Unknown,
  }),
  Rpc.make("server.updateSettings", {
    payload: Schema.Struct({
      patch: Schema.Struct({
        ...ServerSettingsPatch.fields,
        statusModelSelection,
        projectSettingsOverrides: Schema.optionalKey(
          Schema.Record(ProjectId, Schema.NullOr(ProjectOverrides)),
        ),
      }),
    }),
    success: Settings,
    error: Schema.Unknown,
  }),
  Rpc.make("subscribeStatusUpdating", {
    payload: Schema.Struct({ projectId: ProjectId }),
    success: Schema.Struct({ ids: Schema.Array(ProjectStatusId) }),
    error: Schema.Unknown,
    stream: true,
  }),
);

/** A linked 0.0.149 machine's `cp_status_set` input: no `revision`, and a hint for the model. */
const StatusSetInput = Schema.Struct({
  ...Struct.omit(CurrentStatusSetInput.fields, ["revision"]),
  clarification: Schema.optionalKey(TrimmedNonEmptyString.check(Schema.isMaxLength(600))),
});
export const decodeWrite = Schema.decodeUnknownSync(StatusSetInput);
