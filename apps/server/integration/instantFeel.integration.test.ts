import { expect, it } from "@effect/vitest";

import { readProfile } from "./instantFeel/profile.ts";
import {
  cpuWork,
  describeStalls,
  judge,
  latency,
  latencyByType,
  readSpans,
  spread,
} from "./instantFeel/report.ts";

const sample = (ms: number, type = "rpc", error: string | null = null) => ({
  type,
  isClient: true,
  ms,
  error,
});

it("reports nearest-rank percentiles whatever the order of the answers", () => {
  const samples = Array.from({ length: 100 }, (_, index) => sample(100 - index));
  expect(latency(samples)).toEqual({ count: 100, failed: 0, p50: 50, p95: 95, p99: 99, max: 100 });
  expect(spread([3, 1, 2])).toEqual({ min: 1, median: 2, max: 3 });
});

it("fails a slow kind of request that many fast ones would hide", () => {
  const samples = [
    ...Array.from({ length: 500 }, () => sample(2)),
    ...Array.from({ length: 5 }, () => sample(400, "shell")),
  ];
  expect(judge(latencyByType(samples), []).requests).toEqual({ pass: false, slow: ["shell"] });
});

it("fails a kind of request that did not always get its answer, and a run without any", () => {
  const samples = [sample(2), sample(3, "rpc", "503")];
  expect(judge(latencyByType(samples), []).requests).toEqual({ pass: false, slow: ["rpc"] });
  expect(judge({}, []).requests.pass).toBe(false);
});

it("lists stalls of the measured time with the work that ran wholly inside them", () => {
  const span = (name: string, startMs: number, durationMs: number, sql?: string) =>
    JSON.stringify({
      name,
      startTimeUnixNano: String(startMs * 1e6),
      durationMs,
      attributes: sql === undefined ? {} : { "db.query.text": sql },
    });
  const stalls = describeStalls({
    ticks: [
      { lateMs: 900, cpuMs: 800, endUs: 0, endMs: 900 },
      { lateMs: 400, cpuMs: 380, endUs: 0, endMs: 2_500 },
      { lateMs: 200, cpuMs: 190, endUs: 0, endMs: 3_000 },
    ],
    startMs: 1_000,
    endMs: 5_000,
    spans: readSpans([
      span("sql.execute", 2_150, 120, "SELECT\n  1"),
      span("sql.execute", 2_300, 80, "SELECT 1"),
      span("http.server GET", 1_500, 1_500),
      "",
    ]),
    profile: null,
  });
  expect(stalls).toEqual([
    {
      ms: 400,
      cpuMs: 380,
      atSeconds: 1.1,
      spans: [{ name: "sql.execute: SELECT 1", count: 2, ms: 200 }],
      cpu: [],
    },
  ]);
  expect(judge(latencyByType([sample(1)]), stalls).stalls).toEqual({
    pass: false,
    count: 1,
    longestMs: 400,
  });
});

it("gives CPU time to the work that was running, within the asked part of a profile", () => {
  const frame = (functionName: string) => ({
    functionName,
    url: "node:fs",
    lineNumber: 0,
    columnNumber: 0,
  });
  const profile = readProfile({
    nodes: [
      { id: 1, callFrame: frame("(root)"), children: [2, 3] },
      { id: 2, callFrame: frame("readFileSync") },
      { id: 3, callFrame: frame("writeFileSync") },
    ],
    startTime: 1_000,
    samples: [2, 2, 3, 3, 2],
    timeDeltas: [0, 100, 100, 300, 500],
  });
  expect(cpuWork(profile, 1_000, 1_500)).toEqual([
    { work: "writeFileSync", percent: 60 },
    { work: "readFileSync", percent: 40 },
  ]);
});
