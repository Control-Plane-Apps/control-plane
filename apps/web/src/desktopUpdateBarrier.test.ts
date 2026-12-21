import { assert, it } from "@effect/vitest";
import { createSendGuard, refreshIdle, uncertainSubmissions } from "./desktopUiRefresh";
import { ThreadId } from "@t3tools/contracts";
import { makeUpdateBarrier } from "./desktopUpdateBarrier";

function pendingWork() {
  let resolve!: () => void;
  const promise = new Promise<void>((finish) => {
    resolve = finish;
  });
  return { promise, resolve };
}

it("refuses installation across unmounts, uploads and queued messages", async () => {
  let queued = true;
  const barrier = makeUpdateBarrier(() => queued || !refreshIdle());
  assert.equal(barrier.reserve(1), "busy");
  queued = false;
  const attempts = uncertainSubmissions;
  attempts.set("send", ThreadId.make("thread")).set("send", ThreadId.make("thread"));
  assert.equal(barrier.reserve(2), "busy");
  attempts.delete("send");
  const ref = createSendGuard();
  ref.current = true;
  ref.current = true;
  assert.equal(barrier.reserve(3), "busy");
  ref.current = false;
  const upload = pendingWork();
  const sending = barrier.send(() => upload.promise);
  assert.equal(barrier.reserve(4), "busy");
  upload.resolve();
  await sending;
  assert.isTrue(barrier.reserve(5));
  assert.isTrue(barrier.commit(5));
  let calls = 0;
  const submit = async () => {
    calls++;
  };
  await barrier.send(submit);
  assert.equal(calls, 0);
  barrier.release(5);
  await barrier.send(submit);
  assert.equal(calls, 1);
});

it("Send wins a reservation until final commit, including a fast completed send", async () => {
  const barrier = makeUpdateBarrier(() => false);
  let sends = 0;
  const work = pendingWork();
  assert.isTrue(barrier.reserve(1));
  const sending = barrier.send(async () => {
    sends++;
    await work.promise;
  });
  assert.equal(barrier.commit(1), "busy");
  work.resolve();
  await sending;
  assert.equal(barrier.commit(1), "busy");
  assert.equal(sends, 1);
  assert.isTrue(barrier.reserve(2));
  assert.isTrue(barrier.commit(2));
});

it("ignores late reserve, commit and release from a cancelled install", () => {
  const barrier = makeUpdateBarrier(() => false);
  barrier.release(1);
  assert.isFalse(barrier.reserve(1));
  assert.isFalse(barrier.commit(1));
  assert.isTrue(barrier.reserve(2));
  barrier.release(1);
  assert.isTrue(barrier.commit(2));
  barrier.release(1);
  assert.isFalse(barrier.send(async () => {}));
  barrier.release(2);
  assert.isTrue(barrier.reserve(3));
});
