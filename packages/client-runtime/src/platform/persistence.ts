import {
  type EnvironmentId,
  OrchestrationProjectShell,
  OrchestrationShellSnapshot,
  type OrchestrationThreadDetailSnapshot,
  type ServerConfig,
  type ThreadId,
  TrimmedString,
  type VcsListRefsResult,
} from "@cp/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import type * as SchemaAST from "effect/SchemaAST";

import type { ConnectionRegistration } from "../connection/catalog.ts";
import type { ConnectionTarget } from "../connection/model.ts";

export class ConnectionPersistenceError extends Schema.TaggedError<ConnectionPersistenceError>()(
  "ConnectionPersistenceError",
  {
    operation: Schema.Literals([
      "list-targets",
      "list-disabled-targets",
      "register-connection",
      "remove-connection",
      "set-connection-enabled",
      "load-shell",
      "save-shell",
      "load-thread",
      "save-thread",
      "remove-thread",
      "load-server-config",
      "save-server-config",
      "load-vcs-refs",
      "save-vcs-refs",
      "remove-vcs-refs",
      "clear-vcs-refs",
      "clear-environment",
    ]),
    message: Schema.String,
  },
) {}

export class ConnectionTargetStore extends Context.Service<
  ConnectionTargetStore,
  {
    readonly list: Effect.Effect<ReadonlyArray<ConnectionTarget>, ConnectionPersistenceError>;
    /** Saved environments the user switched off. See `ConnectionRegistrationStore.setEnabled`. */
    readonly listDisabled: Effect.Effect<ReadonlyArray<EnvironmentId>, ConnectionPersistenceError>;
  }
>()("@cp/client-runtime/platform/persistence/ConnectionTargetStore") {}

export class ConnectionRegistrationStore extends Context.Service<
  ConnectionRegistrationStore,
  {
    readonly register: (
      registration: ConnectionRegistration,
      labelOnly?: boolean,
    ) => Effect.Effect<void, ConnectionPersistenceError>;
    readonly remove: (target: ConnectionTarget) => Effect.Effect<void, ConnectionPersistenceError>;
    readonly setEnabled: (
      environmentId: EnvironmentId,
      enabled: boolean,
    ) => Effect.Effect<void, ConnectionPersistenceError>;
  }
>()("@cp/client-runtime/platform/persistence/ConnectionRegistrationStore") {}

export class EnvironmentCacheStore extends Context.Service<
  EnvironmentCacheStore,
  {
    readonly loadShell: (
      environmentId: EnvironmentId,
    ) => Effect.Effect<Option.Option<OrchestrationShellSnapshot>, ConnectionPersistenceError>;
    readonly saveShell: (
      environmentId: EnvironmentId,
      snapshot: OrchestrationShellSnapshot,
    ) => Effect.Effect<void, ConnectionPersistenceError>;
    readonly loadThread: (
      environmentId: EnvironmentId,
      threadId: ThreadId,
    ) => Effect.Effect<
      Option.Option<OrchestrationThreadDetailSnapshot>,
      ConnectionPersistenceError
    >;
    readonly saveThread: (
      environmentId: EnvironmentId,
      snapshot: OrchestrationThreadDetailSnapshot,
    ) => Effect.Effect<void, ConnectionPersistenceError>;
    readonly removeThread: (
      environmentId: EnvironmentId,
      threadId: ThreadId,
    ) => Effect.Effect<void, ConnectionPersistenceError>;
    /**
     * The last complete server configuration. This deliberately includes provider
     * metadata so offline task creation can still offer the models a user last saw.
     */
    readonly loadServerConfig: (
      environmentId: EnvironmentId,
    ) => Effect.Effect<Option.Option<ServerConfig>, ConnectionPersistenceError>;
    readonly saveServerConfig: (
      environmentId: EnvironmentId,
      config: ServerConfig,
    ) => Effect.Effect<void, ConnectionPersistenceError>;
    /**
     * The unfiltered branch list for a workspace. Query-specific lists are not
     * cached because they are incomplete and unsafe to present as a full picker.
     */
    readonly loadVcsRefs: (
      environmentId: EnvironmentId,
      cwd: string,
    ) => Effect.Effect<Option.Option<VcsListRefsResult>, ConnectionPersistenceError>;
    readonly saveVcsRefs: (
      environmentId: EnvironmentId,
      cwd: string,
      refs: VcsListRefsResult,
    ) => Effect.Effect<void, ConnectionPersistenceError>;
    readonly removeVcsRefs: (
      environmentId: EnvironmentId,
      cwd: string,
    ) => Effect.Effect<void, ConnectionPersistenceError>;
    /**
     * Removes every persisted branch-list snapshot for an environment. Git ref
     * mutations are repository-wide, and linked worktrees may have cached the
     * same refs under different working-directory keys.
     */
    readonly clearVcsRefs: (
      environmentId: EnvironmentId,
    ) => Effect.Effect<void, ConnectionPersistenceError>;
    readonly clear: (
      environmentId: EnvironmentId,
    ) => Effect.Effect<void, ConnectionPersistenceError>;
  }
>()("@cp/client-runtime/platform/persistence/EnvironmentCacheStore") {}

const encodeProjectShells = Schema.encodeEffect(Schema.Array(OrchestrationProjectShell));

/**
 * Encodes a shell snapshot for `EnvironmentCacheStore.saveShell`. The result
 * equals `Schema.encode(OrchestrationShellSnapshot)`, so the cache format does
 * not change. Walking thousands of threads through Schema blocks the UI
 * thread, and a decoded thread shell is already in its encoded form, so only
 * the projects go through Schema: their icon has a real encode transform.
 */
export const encodeShellSnapshotForCache = (snapshot: OrchestrationShellSnapshot) =>
  Effect.map(
    encodeProjectShells(snapshot.projects),
    (projects) => ({ ...snapshot, projects }) satisfies typeof OrchestrationShellSnapshot.Encoded,
  );

type Accepts = (value: unknown) => boolean;

const NO_OPTIONS: SchemaAST.ParseOptions = {};
// Most strings in a list are trimmed text. Comparing directly, instead of
// running the decoding step for each, saves most of the quick check's time.
const TRIM = TrimmedString.ast.encoding?.[0].transformation;
const isTrimmed: Accepts = (value) => typeof value === "string" && value === value.trim();
const always: Accepts = () => true;
const never: Accepts = () => false;

const kindOf = (value: unknown) =>
  value === null ? "null" : Array.isArray(value) ? "array" : typeof value;

const KIND_BY_TAG: Partial<Record<SchemaAST.AST["_tag"], string>> = {
  String: "string",
  Number: "number",
  Boolean: "boolean",
  Null: "null",
  Undefined: "undefined",
  Arrays: "array",
  Objects: "object",
};

/** The kinds of JSON value a schema may read, or undefined when that is not known. */
function readableKinds(ast: SchemaAST.AST): ReadonlyArray<string> | undefined {
  const own = KIND_BY_TAG[ast._tag];
  if (own === undefined) return undefined;
  const kinds = [own];
  for (const link of ast.encoding ?? []) {
    const source = readableKinds(link.to);
    if (source === undefined) return undefined;
    kinds.push(...source);
  }
  return kinds;
}

/** Whether both are the same value, or objects holding the same values. */
function isSameValue(left: unknown, right: unknown): boolean {
  if (left === right) return true;
  if (kindOf(left) !== "object" || kindOf(right) !== "object") return false;
  const [a, b] = [left as Record<string, unknown>, right as Record<string, unknown>];
  const keys = Object.keys(a);
  return (
    keys.length === Object.keys(b).length &&
    keys.every((key) => Object.hasOwn(b, key) && a[key] === b[key])
  );
}

/** Runs one decoding step on its own. Undefined when it fails or needs to wait. */
function runStep(
  link: SchemaAST.Link,
  input: Option.Option<unknown>,
): Option.Option<unknown> | undefined {
  if (link.transformation._tag !== "Transformation") return undefined;
  // Only a step that is already finished counts, so what it would need is irrelevant.
  // @effect-diagnostics-next-line anyUnknownInErrorContext:off
  const step: unknown = link.transformation.decode.run(input, NO_OPTIONS);
  return Exit.isExit(step) && Exit.isSuccess(step) && Option.isOption(step.value)
    ? step.value
    : undefined;
}

/** Whether decoding leaves out a missing key, instead of rejecting it or filling in a default. */
function acceptsMissingKey(ast: SchemaAST.AST): boolean {
  return (
    ast.context?.isOptional === true &&
    (ast.encoding ?? []).every((link) => {
      const decoded = acceptsMissingKey(link.to) ? runStep(link, Option.none()) : undefined;
      return decoded !== undefined && Option.isNone(decoded);
    })
  );
}

function acceptsObject(ast: SchemaAST.Objects): Accepts {
  if (ast.indexSignatures.length > 0) return never;
  const fields = ast.propertySignatures.map(({ name, type }) => ({
    name,
    accepts: acceptsUnchanged(type),
    mayBeMissing: acceptsMissingKey(type),
  }));
  return (value) => {
    if (kindOf(value) !== "object") return false;
    const record = value as Record<PropertyKey, unknown>;
    let known = 0;
    for (const field of fields) {
      const item = record[field.name];
      if (item === undefined) {
        if (!field.mayBeMissing) return false;
      } else {
        if (!field.accepts(item)) return false;
        known += 1;
      }
    }
    // Decoding drops keys the schema does not have.
    return Object.keys(record).length === known;
  };
}

/** Decoding takes the first member that fits, so only the first one that may read a kind counts. */
function acceptsUnion(ast: SchemaAST.Union): Accepts {
  if (ast.options?.mode === "oneOf") return never;
  const literals = new Set<unknown>();
  const byKind = new Map<string, Accepts>();
  let otherKinds: Accepts | undefined;
  const add = (member: SchemaAST.AST) => {
    if (otherKinds !== undefined) return;
    const isPlain = !member.encoding && !member.checks;
    if (isPlain && member._tag === "Union" && member.options?.mode !== "oneOf") {
      member.types.forEach(add);
    } else if (isPlain && member._tag === "Literal") {
      if (!byKind.has(typeof member.literal)) literals.add(member.literal);
    } else if (isPlain && member._tag === "Unknown") {
      otherKinds = always;
    } else {
      const kinds = readableKinds(member);
      if (kinds === undefined) otherKinds = never;
      const accepts = acceptsUnchanged(member);
      for (const kind of kinds ?? []) if (!byKind.has(kind)) byKind.set(kind, accepts);
    }
  };
  ast.types.forEach(add);
  return (value) =>
    literals.has(value) || (byKind.get(kindOf(value)) ?? otherKinds ?? never)(value);
}

function acceptsType(ast: SchemaAST.AST): Accepts {
  switch (ast._tag) {
    case "String":
    case "Number":
    case "Boolean":
    case "Null":
    case "Undefined": {
      const kind = KIND_BY_TAG[ast._tag];
      return (value) => kindOf(value) === kind;
    }
    case "Unknown":
      return always;
    case "Literal":
      return (value) => value === ast.literal;
    case "Union":
      return acceptsUnion(ast);
    case "Objects":
      return acceptsObject(ast);
    case "Arrays": {
      if (ast.elements.length > 0 || ast.rest.length !== 1) return never;
      const accepts = acceptsUnchanged(ast.rest[0]!);
      return (value) => Array.isArray(value) && value.every((item) => accepts(item));
    }
    default:
      return never;
  }
}

function passesCheck(ast: SchemaAST.AST, check: SchemaAST.Check<any>, value: unknown): boolean {
  return check._tag === "FilterGroup"
    ? check.checks.every((inner) => passesCheck(ast, inner, value))
    : check.run(value, ast, NO_OPTIONS) === undefined;
}

/**
 * Builds a quick check, from the schema itself, for JSON values that decoding
 * would return unchanged. It says no to everything else: invalid values, values
 * that need a default or a transform, unknown keys, and any kind of schema it
 * does not know. So "no" means "decode it", never "it is damaged".
 */
export function acceptsUnchanged(ast: SchemaAST.AST): Accepts {
  if ("encodingChecks" in ast && ast.encodingChecks) return never;
  const type = acceptsType(ast);
  const steps = [type];
  for (const check of ast.checks ?? []) steps.push((value) => passesCheck(ast, check, value));
  for (const link of ast.encoding ?? []) {
    steps.push(
      acceptsUnchanged(link.to),
      link.transformation === TRIM
        ? isTrimmed
        : (value) => {
            const decoded = runStep(link, Option.some(value));
            return (
              decoded !== undefined && Option.isSome(decoded) && isSameValue(value, decoded.value)
            );
          },
    );
  }
  return steps.length === 1 ? type : (value) => steps.every((step) => step(value));
}

let acceptsSavedThreads: Accepts | undefined;

function hasUnchangedThreads(threads: unknown): boolean {
  // A rule on the snapshot as a whole would have to see its threads.
  const { checks, encoding } = OrchestrationShellSnapshot.ast;
  if (checks || encoding) return false;
  try {
    acceptsSavedThreads ??= acceptsUnchanged(OrchestrationShellSnapshot.fields.threads.ast);
    return acceptsSavedThreads(threads);
  } catch {
    // A decoding step that throws leaves the answer to the full decode.
    return false;
  }
}

/**
 * Wraps the decoder of a saved shell record. Walking hundreds of threads
 * through Schema blocks the UI thread at startup, and saved threads normally
 * decode to themselves. Threads that pass the quick check are used as they
 * are. If any does not, for example after an app update, `decode` sees the
 * whole record. It always decodes everything other than the threads.
 */
export const decodeSavedShell =
  <Stored extends { readonly snapshot: OrchestrationShellSnapshot }, E>(
    decode: (record: unknown) => Effect.Effect<Stored, E>,
  ) =>
  (raw: string) =>
    Effect.suspend((): Effect.Effect<Stored, E | ConnectionPersistenceError> => {
      let record: any;
      try {
        // @effect-diagnostics-next-line preferSchemaOverJson:off - the quick check needs the plain value.
        record = JSON.parse(raw);
      } catch {
        // The parser's own message can quote the saved text.
        return Effect.fail(
          new ConnectionPersistenceError({
            operation: "load-shell",
            message: "The saved list is not valid JSON.",
          }),
        );
      }
      const threads = record?.snapshot?.threads;
      if (!hasUnchangedThreads(threads)) return decode(record);
      return Effect.map(
        decode({ ...record, snapshot: { ...record.snapshot, threads: [] } }),
        (stored) => ({ ...stored, snapshot: { ...stored.snapshot, threads } }),
      );
    });

export class EnvironmentOwnedDataCleanup extends Context.Reference<{
  readonly clear: (environmentId: EnvironmentId) => Effect.Effect<void>;
}>("@cp/client-runtime/platform/persistence/EnvironmentOwnedDataCleanup", {
  defaultValue: () => ({
    clear: () => Effect.void,
  }),
}) {}
