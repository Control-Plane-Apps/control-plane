// @effect-diagnostics nodeBuiltinImport:off - incremental digest of the portable history.
import * as NodeCrypto from "node:crypto";
import { HistoricalOrchestrationEvent, ProjectMoveBundle, ProjectId } from "@t3tools/contracts";
import * as Data from "effect/Data";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { maxRecordBytes } from "./projectMoveRead.ts";

export type MoveManifest = ProjectMoveBundle & {
  readonly historyDigest: string;
  readonly historyCount: number;
};
export type EmitHistory = (index: number, text: string) => Effect.Effect<void, Error>;
export type ReadHistory = (index: number) => Effect.Effect<string, Error>;

export const portableId = ProjectId.make("portable-project");
export const normalize = (
  event: HistoricalOrchestrationEvent,
  projectId: ProjectId,
): HistoricalOrchestrationEvent =>
  event.type === "thread.created"
    ? { ...event, sequence: 0, payload: { ...event.payload, projectId } }
    : { ...event, sequence: 0 };

export const canonicalJson = (value: unknown) =>
  JSON.stringify(value, (_key, item: unknown) =>
    item && typeof item === "object" && !Array.isArray(item)
      ? Object.fromEntries(Object.entries(item).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)))
      : item,
  );

const HistoryPage = Schema.Union([
  Schema.Struct({ events: Schema.Array(HistoricalOrchestrationEvent), deleted: Schema.Boolean }),
  Schema.Struct({ receipts: ProjectMoveBundle.fields.receipts }),
]);
type HistoryPage = typeof HistoryPage.Type;
const decode = Schema.decodeUnknownEffect(Schema.fromJsonString(HistoryPage));
const encode = Schema.encodeEffect(HistoryPage);
class RecordError extends Data.TaggedError("MoveRecordError")<{ message: string }> {}
const invalid = () => new RecordError({ message: "Invalid Project history record." });
const blockBytes = 512 * 1024;
export const historyWriter = (emit?: EmitHistory) => {
  const hash = NodeCrypto.createHash("sha256");
  let count = 0;
  const append = (text: string) => {
    hash.update(text).update("\n");
    const index = count++;
    return emit ? emit(index, text) : Effect.void;
  };
  const page = Effect.fnUntraced(function* (input: HistoryPage) {
    const bytes = Buffer.from(canonicalJson(yield* encode(input)));
    if (bytes.length > maxRecordBytes) return yield* invalid();
    for (let offset = 0; offset < bytes.length; offset += blockBytes) {
      const end = offset + blockBytes;
      yield* append(
        (end < bytes.length ? "+" : ".") + bytes.subarray(offset, end).toString("base64"),
      );
    }
  });
  return {
    append,
    page,
    finish: () => ({ historyDigest: hash.digest("hex"), historyCount: count }),
  };
};

export const historyReader = (
  manifest: Pick<MoveManifest, "historyCount" | "historyDigest">,
  read?: ReadHistory,
) => {
  let index = 0;
  const hash = NodeCrypto.createHash("sha256");
  const next = Effect.fnUntraced(function* () {
    if (!read || index >= manifest.historyCount) return yield* invalid();
    const text = yield* read(index++);
    if (text.length > 1024 * 1024) return yield* invalid();
    hash.update(text).update("\n");
    return text;
  });
  const page = Effect.fnUntraced(function* () {
    const blocks: Buffer[] = [];
    let size = 0;
    for (;;) {
      const text = yield* next();
      const block = Buffer.from(text.slice(1), "base64");
      size += block.length;
      if (
        size > maxRecordBytes ||
        !block.length ||
        block.length > blockBytes ||
        block.toString("base64") !== text.slice(1)
      )
        return yield* invalid();
      blocks.push(block);
      if (text[0] === ".") break;
      if (text[0] !== "+" || block.length !== blockBytes) return yield* invalid();
    }
    return yield* decode(Buffer.concat(blocks).toString("utf8"));
  });
  return {
    next,
    page,
    more: () => index < manifest.historyCount,
    verify: () =>
      index === manifest.historyCount && hash.digest("hex") === manifest.historyDigest
        ? Effect.void
        : Effect.fail(invalid()),
  };
};
