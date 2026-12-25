import { START_WAIT_MS } from "@cp/client-runtime/state/turn-progress";
import { MessageId } from "@cp/contracts";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";

import { usePendingSendStore, withPendingSend } from "./pendingSendStore";
import type { ChatMessage } from "./types";

const message = (id: string): ChatMessage => ({
  id: MessageId.make(id),
  role: "user",
  text: id,
  turnId: null,
  streaming: false,
  createdAt: "2026-12-25T12:00:00.000Z",
  updatedAt: "2026-12-25T12:00:00.000Z",
  attachments: [
    {
      type: "image",
      id: "image",
      name: "shot.png",
      mimeType: "image/png",
      sizeBytes: 1,
      previewUrl: "blob:gone-after-a-thread-switch",
    },
  ],
});
const sent = (key: string) => usePendingSendStore.getState().byThreadKey[key];

beforeEach(() => {
  vi.useFakeTimers();
  usePendingSendStore.setState({ byThreadKey: {} });
});
afterEach(() => {
  vi.useRealTimers();
});

it("keeps each thread's send until it finishes, without its blob previews", () => {
  const store = usePendingSendStore.getState();
  store.begin("a", message("first"), null);
  store.begin("b", message("other"), null);
  expect(sent("a")?.acceptedAt).toBeNull();
  expect(sent("a")?.message.attachments?.[0]).not.toHaveProperty("previewUrl");
  store.accept("a", MessageId.make("first"));
  expect(sent("a")?.acceptedAt).not.toBeNull();
  store.finish("a", MessageId.make("first"));
  expect(sent("a")).toBeUndefined();
  expect(sent("b")?.message.text).toBe("other");
});

it("ignores a late answer to an older send", () => {
  const store = usePendingSendStore.getState();
  store.begin("a", message("first"), null);
  store.begin("a", message("second"), null);
  store.accept("a", MessageId.make("first"));
  store.finish("a", MessageId.make("first"));
  expect(sent("a")).toMatchObject({ message: { text: "second" }, acceptedAt: null });
});

it("shows a send again after a thread switch only until it fails", () => {
  const store = usePendingSendStore.getState();
  const own = message("first");
  store.begin("a", own, null);
  expect(withPendingSend([own], sent("a"))).toEqual([own]);
  // The view that sent it is gone, so its own copy is too.
  expect(withPendingSend([], sent("a")).map(({ id }) => id)).toEqual(["first"]);
  store.finish("a", MessageId.make("first"));
  expect(withPendingSend([], sent("a"))).toEqual([]);
});

it("forgets an accepted send whose arrival nobody was there to see", () => {
  const store = usePendingSendStore.getState();
  store.begin("a", message("first"), null);
  store.accept("a", MessageId.make("first"));
  vi.advanceTimersByTime(START_WAIT_MS);
  expect(sent("a")).toBeUndefined();
});
