import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import { makeSearchSuggestionsService } from "../../preview/searchSuggestions.ts";
import * as IpcChannels from "../channels.ts";
import * as DesktopIpc from "../DesktopIpc.ts";

const searchSuggestions = makeSearchSuggestionsService();

/** Live search suggestions for the address bar. Never fails: no suggestions instead. */
export const getBrowserSearchSuggestions = DesktopIpc.makeIpcMethod({
  channel: IpcChannels.PREVIEW_SEARCH_SUGGESTIONS_CHANNEL,
  payload: Schema.String,
  result: Schema.Array(Schema.String),
  handler: Effect.fn("desktop.ipc.browserSearchSuggestions.get")(function* (query, event) {
    return yield* Effect.promise(() => searchSuggestions(query, event?.sender.id ?? 0));
  }),
});
