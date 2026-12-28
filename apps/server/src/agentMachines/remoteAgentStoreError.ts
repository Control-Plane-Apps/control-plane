import * as Schema from "effect/Schema";

export class RemoteAgentStoreError extends Schema.TaggedError<RemoteAgentStoreError>()(
  "RemoteAgentStoreError",
  { detail: Schema.String, cause: Schema.optional(Schema.Defect()) },
) {}

export const isRemoteAgentStoreError = Schema.is(RemoteAgentStoreError);

export const storeFailure = (detail: string) => (cause: unknown) =>
  new RemoteAgentStoreError({ detail, cause });
