/**
 * Counts the copies of `remote-agents.json` for older releases: how many and how large, never
 * what is in them. While the file is still in charge it works out which copies this server would
 * have made, from the saves it makes anyway. Nothing is written but one log line an hour.
 *
 * @module linkedAgentCopyCount
 */
import type { RemoteAgentRecord } from "@cp/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";

import { urgentChange } from "./linkedAgentCopy.ts";

const HOUR_MS = 60 * 60 * 1000;
const MINUTE_MS = 60_000;

export const makeCopyCounter = (made: "written" | "would-write") => {
  let since: number | null = null;
  let counts: Record<string, { copies: number; bytes: number }> = {};

  const count = (reason: string, bytes: number) => {
    const entry = (counts[reason] ??= { copies: 0, bytes: 0 });
    entry.copies++;
    entry.bytes += bytes;
  };
  const report = Effect.suspend(() => {
    const all = Object.values(counts);
    if (since === null || all.length === 0) return Effect.void;
    const from = DateTime.formatIso(DateTime.makeUnsafe(since));
    const reasons = counts;
    counts = {};
    since = null;
    return Effect.logInfo("linked-agent copies for older versions", {
      made,
      from,
      copies: all.reduce((sum, entry) => sum + entry.copies, 0),
      bytes: all.reduce((sum, entry) => sum + entry.bytes, 0),
      reasons,
    });
  });
  const add = Effect.fnUntraced(function* (reasons: readonly string[], bytes: number) {
    const now = DateTime.toEpochMillis(yield* DateTime.now);
    since ??= now;
    for (const reason of reasons) count(reason, bytes);
    if (now - since >= HOUR_MS) yield* report;
  });

  let started = false;
  let lastCopy = 0;
  let waiting = false;
  /** One save while the file is in charge. `bytes` is the size of the whole list. */
  const onFileSave = Effect.fnUntraced(function* (
    before: readonly RemoteAgentRecord[],
    after: readonly RemoteAgentRecord[],
    bytes: number,
  ) {
    const now = DateTime.toEpochMillis(yield* DateTime.now);
    const reasons: string[] = [];
    if (!started) {
      started = true;
      reasons.push("start");
      lastCopy = now;
    } else if (waiting && now - lastCopy >= MINUTE_MS) {
      reasons.push("minute");
      lastCopy += MINUTE_MS;
    }
    // Unchanged agents are the same objects, so only the changed ones are looked at.
    const same = new Set(before);
    const changed = after.filter((record) => !same.has(record));
    const previous =
      changed.length === 0
        ? []
        : before.filter((old) => changed.some((r) => r.threadId === old.threadId));
    const urgent = changed.flatMap(
      (record) =>
        urgentChange(
          previous.find((old) => old.threadId === record.threadId),
          record,
        ) ?? [],
    );
    waiting = urgent.length === 0;
    if (!waiting) {
      reasons.push(urgent[0]!);
      lastCopy = now;
    }
    yield* add(reasons, bytes);
  });

  return { onCopy: (reason: string, bytes: number) => add([reason], bytes), onFileSave, report };
};
