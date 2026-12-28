import * as Schema from "effect/Schema";

export class RemoteAgentStoreError extends Schema.TaggedError<RemoteAgentStoreError>()(
  "RemoteAgentStoreError",
  { detail: Schema.String, cause: Schema.optional(Schema.Defect()) },
) {}

export const isRemoteAgentStoreError = Schema.is(RemoteAgentStoreError);

/** The failure with its innermost reason: "Could not write" alone helps nobody. */
export const describeFailure = (error: unknown): string => {
  let inner = error;
  for (let depth = 0; depth < 10; depth++) {
    if (typeof inner !== "object" || inner === null) break;
    const next =
      ("cause" in inner ? inner.cause : undefined) ??
      ("reason" in inner ? inner.reason : undefined);
    if (next === undefined || next === null) break;
    inner = next;
  }
  const reason = inner instanceof Error ? inner.message : String(inner);
  if (!isRemoteAgentStoreError(error)) return reason;
  return inner === error || reason === error.detail ? error.detail : `${error.detail} (${reason})`;
};

export const storeFailure = (detail: string) => (cause: unknown) =>
  new RemoteAgentStoreError({ detail, cause });
