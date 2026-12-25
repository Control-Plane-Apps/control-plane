import { MessageId } from "@cp/contracts";
import { beforeEach, expect, it } from "vite-plus/test";

import { usePendingSendStore } from "./pendingSendStore";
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

beforeEach(() => usePendingSendStore.setState({ byThreadKey: {} }));

it("keeps each thread's send until it finishes, without its blob previews", () => {
  const store = usePendingSendStore.getState();
  store.begin("a", message("first"));
  store.begin("b", message("other"));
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
  store.begin("a", message("first"));
  store.begin("a", message("second"));
  store.accept("a", MessageId.make("first"));
  store.finish("a", MessageId.make("first"));
  expect(sent("a")).toMatchObject({ message: { text: "second" }, acceptedAt: null });
});
