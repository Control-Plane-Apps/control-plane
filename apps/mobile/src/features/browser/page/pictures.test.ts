import { describe, expect, it } from "vite-plus/test";

import { samplePicture } from "@cp/shared/testing/browserStream";

import { LineSpeed } from "./lineSpeed.ts";
import { PictureQueue, type Picture } from "./pictureQueue.ts";

const settle = async () => {
  for (let turn = 0; turn < 10; turn += 1) await Promise.resolve();
};
const picture = (seq: number) => samplePicture("signIn", { seq, view: 1 }) as Picture;

describe("pictures", () => {
  const start = () => {
    const drawn: number[] = [];
    const acknowledged: number[] = [];
    const decoding: Array<() => void> = [];
    const queue = new PictureQueue(
      async ({ details }, isCurrent) => {
        await new Promise<void>((done) => decoding.push(done));
        if (isCurrent()) drawn.push(details.seq);
      },
      ({ seq }) => acknowledged.push(seq),
    );
    const decode = async () => {
      decoding.shift()?.();
      await settle();
    };
    return { queue, drawn, acknowledged, decode };
  };

  it("draws the newest and acknowledges every one once", async () => {
    const { queue, drawn, acknowledged, decode } = start();
    for (const seq of [1, 2, 3]) queue.add(picture(seq));
    await decode();
    await decode();
    expect(drawn).toEqual([1, 3]);
    expect(acknowledged.toSorted()).toEqual([1, 2, 3]);
  });

  it("does not draw an old picture after a change of tab", async () => {
    const { queue, drawn, acknowledged, decode } = start();
    queue.add(picture(7));
    queue.reset();
    queue.add(picture(1));
    await decode();
    await decode();
    expect(drawn).toEqual([1]);
    expect(acknowledged).toEqual([1]);
  });
});

describe("line speed", () => {
  it("goes low after two slow answers and back only after a steady half minute", () => {
    const line = new LineSpeed();
    line.answered(900, 0);
    line.answered(100, 4_000);
    line.answered(900, 8_000);
    expect(line.mode).toBe("normal");
    line.answered(900, 12_000);
    expect(line.mode).toBe("low");
    line.answered(100, 16_000);
    line.answered(100, 45_000);
    expect(line.mode).toBe("low");
    line.answered(100, 46_000);
    expect(line.mode).toBe("normal");
  });

  it("stays low on cellular however fast it is", () => {
    const line = new LineSpeed();
    line.cellular = true;
    line.answered(10, 0);
    line.answered(10, 1_000_000);
    expect(line.mode).toBe("low");
  });
});
