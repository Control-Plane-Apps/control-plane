import { parseChanges } from "../orchestration/statusModel.ts";
import { type ModelSelection, ProviderInstanceId } from "@cp/contracts";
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

export const statusReply = Effect.fnUntraced(function* (
  provider: StatusProvider,
  modelSelection: Pick<ModelSelection, "model"> & { readonly instanceId: string },
) {
  const session = yield* provider.open({
    modelSelection: {
      ...modelSelection,
      instanceId: ProviderInstanceId.make(modelSelection.instanceId),
    },
    prompt: "",
    instructions: "Shared instructions.",
  });
  return yield* session.generate("Shared board.");
});

export const expectStatusReply = Effect.fnUntraced(function* (
  raw: string,
  progress: readonly string[],
) {
  const { changes } = yield* parseChanges(raw);
  expect(changes.map((change) => change.progress)).toEqual(progress);
});
