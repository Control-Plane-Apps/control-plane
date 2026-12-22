import { parseChanges } from "../orchestration/statusModel.ts";
import { ProviderInstanceId, TextGenerationError } from "@cp/contracts";
import * as Effect from "effect/Effect";
import { expect } from "vite-plus/test";
import type { StatusProvider } from "./TextGeneration.ts";

const good = '{"id":"maps","title":"Maps","progress":"Maps load.","statusKind":"in-progress"}';
/** What fast models really send. Every provider has to accept the same replies. */
export const statusReplies = {
  plain: { text: `{"changes":[${good}]}`, progress: ["Maps load."] },
  fenced: {
    text: `Here is the board:\n\`\`\`json\n{"changes":[${good}]}\n\`\`\`\nDone.`,
    progress: ["Maps load."],
  },
  "loose wording": {
    text: '{"changes":[{"id":"maps","title":"Maps","progress":"Maps load.","statusKind":"In Progress","signal":"The team is on it."}],"notes":"none"}',
    progress: ["Maps load."],
  },
  "one bad change": {
    text: `{"changes":[{"id":"x","statusKind":"finished"},${good}]}`,
    progress: ["Maps load."],
  },
  "no change": { text: '{"changes":[]}', progress: [] },
};

const failed = (cause: unknown) =>
  new TextGenerationError({ operation: "generateThreadTitle", detail: "Failed.", cause });
/** One update through a provider, opened the way the status board opens it. */
export const statusReply = <E, R>(
  provider: Effect.Effect<StatusProvider, E, R>,
  selection: { readonly instanceId: string; readonly model: string },
) => {
  const modelSelection = {
    ...selection,
    instanceId: ProviderInstanceId.make(selection.instanceId),
  };
  return provider.pipe(
    Effect.mapError(failed),
    Effect.flatMap((p) =>
      p
        .open({ modelSelection, prompt: "", instructions: "Shared instructions." })
        .pipe(Effect.mapError(failed)),
    ),
    Effect.flatMap((session) => session.generate("Shared board.").pipe(Effect.mapError(failed))),
  );
};

export const expectStatusReply = Effect.fnUntraced(function* (
  raw: string,
  progress: readonly string[],
) {
  const { changes } = yield* parseChanges(raw);
  expect(changes.map((change) => change.progress)).toEqual(progress);
});
