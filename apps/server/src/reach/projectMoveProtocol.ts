import {
  CoordinatorCheckoutOption,
  AgentIntegration,
  ModelSelection,
  ProjectMoveBundle,
} from "@t3tools/contracts";
import * as Schema from "effect/Schema";

import { WorkerRoute } from "./projectMoveAgentRoutes.ts";

export const CheckoutProof = Schema.Struct({
  repository: Schema.String,
  branch: Schema.String,
  commit: Schema.String,
  digest: Schema.String,
  postInstallDigest: Schema.optionalKey(Schema.String),
});
export const CheckoutSelection = Schema.Struct({
  sourceProjectId: Schema.NonEmptyString,
  sourceRoot: Schema.NonEmptyString,
  sourceProjectFilesDigest: Schema.optionalKey(Schema.String),
  destinationProjectId: Schema.NonEmptyString,
  destinationRoot: Schema.NonEmptyString,
});
export const MoveRequirements = Schema.Struct({
  checkout: CheckoutProof,
  checkoutSelection: Schema.optionalKey(CheckoutSelection),
  workers: Schema.Array(WorkerRoute),
  scheduleZone: Schema.NullOr(Schema.String),
  model: ModelSelection,
  integrations: Schema.Array(AgentIntegration),
});
const binding = {
  projectId: Schema.NonEmptyString,
  peerProjectId: Schema.NonEmptyString,
  moveId: Schema.NonEmptyString,
};
const archive = Schema.Struct({ sha256: Schema.String, bytes: Schema.Int });
const chunk = Schema.Struct({ offset: Schema.Int, bytes: Schema.String, sha256: Schema.String });
export const MoveSnapshot = Schema.Struct({
  ...ProjectMoveBundle.fields,
  historyDigest: Schema.String,
  historyCount: Schema.Int,
  archive,
});
export type MoveSnapshot = typeof MoveSnapshot.Type;
export const ProjectMoveStep = Schema.Union([
  Schema.Struct({ action: Schema.Literal("checkoutOptions") }),
  Schema.Struct({ action: Schema.Literal("poll"), token: Schema.NonEmptyString }),
  Schema.Struct({
    ...binding,
    action: Schema.Literal("preflight"),
    transferVersion: Schema.Literal(2),
    requirements: MoveRequirements,
  }),
  Schema.Struct({
    ...binding,
    action: Schema.Literals(["prepare", "stage"]),
    targetDigest: Schema.String,
    requirements: MoveRequirements,
    digest: Schema.String,
    bundle: MoveSnapshot,
  }),
  Schema.Struct({ ...binding, action: Schema.Literal("upload"), digest: Schema.String, chunk }),
  Schema.Struct({ ...binding, action: Schema.Literal("download"), archive, offset: Schema.Int }),
  Schema.Struct({ ...binding, action: Schema.Literal("activationReceipt"), digest: Schema.String }),
  Schema.Struct({ ...binding, action: Schema.Literal("activate"), digest: Schema.String }),
  Schema.Struct({ ...binding, action: Schema.Literal("reversePreflight") }),
  Schema.Struct({
    ...binding,
    action: Schema.Literal("reverse"),
    digest: Schema.optionalKey(Schema.String),
    requirements: Schema.optionalKey(MoveRequirements),
  }),
  Schema.Struct({
    ...binding,
    action: Schema.Literal("finishRollback"),
    returnedDigest: Schema.optionalKey(Schema.String),
  }),
]);
export type ProjectMoveStep = typeof ProjectMoveStep.Type;
export const ProjectMoveReply = Schema.Struct({
  phase: Schema.String,
  token: Schema.optionalKey(Schema.NonEmptyString),
  checkoutSelectionVerified: Schema.optionalKey(Schema.Literal(true)),
  destinationProjects: Schema.optionalKey(Schema.Array(CoordinatorCheckoutOption)),
  detail: Schema.optionalKey(Schema.String),
  requirements: Schema.optionalKey(MoveRequirements),
  digest: Schema.optionalKey(Schema.String),
  bundle: Schema.optionalKey(MoveSnapshot),
  transferVersion: Schema.optionalKey(Schema.Literal(2)),
  offset: Schema.optionalKey(Schema.Int),
  chunk: Schema.optionalKey(chunk),
});
export type ProjectMoveReply = typeof ProjectMoveReply.Type;
