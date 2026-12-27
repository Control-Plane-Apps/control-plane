import { expect, it } from "vite-plus/test";

import { useWaitingAgents, whileAgentWaits } from "./waitingAgents";

const waiting = () => useWaitingAgents.getState().countByTabId;

const deferred = () => {
  let resolve!: () => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<void>((done, fail) => {
    resolve = done;
    reject = fail;
  });
  return { promise, resolve, reject };
};

it("counts each waiting action until it ends, also when it fails", async () => {
  const first = deferred();
  const second = deferred();
  const firstWait = whileAgentWaits("tab-1", () => first.promise);
  const secondWait = whileAgentWaits("tab-1", () => second.promise);
  expect(waiting()).toEqual({ "tab-1": 2 });

  first.resolve();
  await firstWait;
  expect(waiting()).toEqual({ "tab-1": 1 });

  second.reject(new Error("timed out"));
  await expect(secondWait).rejects.toThrow("timed out");
  expect(waiting()).toEqual({});
});
