import * as Schema from "effect/Schema";
import { TrimmedNonEmptyString } from "./baseSchemas.ts";

export const TaskId = TrimmedNonEmptyString.check(Schema.isMaxLength(64)).pipe(
  Schema.brand("TaskId"),
);
export type TaskId = typeof TaskId.Type;
