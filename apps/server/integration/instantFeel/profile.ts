// @effect-diagnostics nodeBuiltinImport:off globalTimers:off preferSchemaOverJson:off - talks to the inspector directly.
/** Records a CPU profile of the server through its inspector and names the work in each sample. */

import * as NodeFS from "node:fs";
import * as NodeModule from "node:module";
import * as NodeURL from "node:url";

interface CallFrame {
  readonly functionName: string;
  readonly url: string;
  readonly lineNumber: number;
  readonly columnNumber: number;
}
interface RawProfile {
  readonly nodes: ReadonlyArray<{
    readonly id: number;
    readonly callFrame: CallFrame;
    readonly children?: ReadonlyArray<number>;
  }>;
  readonly startTime: number;
  readonly samples: ReadonlyArray<number>;
  readonly timeDeltas: ReadonlyArray<number>;
}

export interface CpuProfile {
  readonly raw: RawProfile;
  readonly samplesBetween: (
    startUs: number,
    endUs: number,
  ) => Generator<{ readonly work: string; readonly us: number }>;
}

/** Finds where a frame of the built server was written, through the build's source maps. */
function sourceFinder() {
  const maps = new Map<string, NodeModule.SourceMap | null>();
  const mapOf = (url: string) => {
    const known = maps.get(url);
    if (known !== undefined) return known;
    const file = `${NodeURL.fileURLToPath(url)}.map`;
    const map = NodeFS.existsSync(file)
      ? new NodeModule.SourceMap(JSON.parse(NodeFS.readFileSync(file, "utf8")))
      : null;
    maps.set(url, map);
    return map;
  };
  return ({ url, lineNumber, columnNumber }: CallFrame) => {
    if (!url.startsWith("file:")) return null;
    const entry = mapOf(url)?.findEntry(lineNumber, columnNumber);
    if (entry === undefined || !("originalSource" in entry)) return null;
    return { file: entry.originalSource.replace(/^(\.\.\/)+/, ""), line: entry.originalLine + 1 };
  };
}

export function readProfile(raw: RawProfile): CpuProfile {
  const sourceOf = sourceFinder();
  const nodes = new Map(raw.nodes.map((node) => [node.id, node]));
  const parents = new Map<number, number>();
  for (const node of raw.nodes)
    for (const child of node.children ?? []) parents.set(child, node.id);
  const names = new Map<number, string>();
  /**
   * The running function, then the nearest two of the server's own functions that led to it.
   * Library frames in between say how work is run, not what it is.
   */
  const workOf = (id: number) => {
    const known = names.get(id);
    if (known !== undefined) return known;
    const parts: Array<string> = [];
    for (let at: number | undefined = id; at !== undefined; at = parents.get(at)) {
      const { callFrame } = nodes.get(at)!;
      const source = sourceOf(callFrame);
      const isOwn = source !== null && !source.file.includes("node_modules");
      if (at !== id && !isOwn) continue;
      const name = callFrame.functionName || "anonymous";
      parts.push(isOwn ? `${name} (${source.file}:${source.line})` : name);
      if (parts.length > 2) break;
    }
    const name = parts.join(" < ");
    names.set(id, name);
    return name;
  };
  return {
    raw,
    *samplesBetween(startUs, endUs) {
      let at = raw.startTime;
      for (const [index, id] of raw.samples.entries()) {
        const us = raw.timeDeltas[index]!;
        at += us;
        if (at > endUs) return;
        // A delta is the time since the sample before, so it belongs to that sample's work.
        if (at - us >= startUs && index > 0) yield { work: workOf(raw.samples[index - 1]!), us };
        else if (id === undefined) return;
      }
    },
  };
}

/** Starts profiling. The returned function stops it and gives the profile. */
export async function startProfile(inspectorUrl: string): Promise<() => Promise<CpuProfile>> {
  const socket = new WebSocket(inspectorUrl);
  await new Promise<void>((resolve, reject) => {
    socket.addEventListener("open", () => resolve());
    socket.addEventListener("error", () => reject(new Error("The inspector did not answer")));
  });
  const waiting = new Map<number, (result: unknown) => void>();
  socket.addEventListener("message", (event) => {
    const { id, result } = JSON.parse(String(event.data)) as { id?: number; result?: unknown };
    if (id !== undefined) waiting.get(id)?.(result);
  });
  let next = 0;
  const call = (method: string, params: object = {}) =>
    new Promise<unknown>((resolve) => {
      const id = (next += 1);
      waiting.set(id, resolve);
      socket.send(JSON.stringify({ id, method, params }));
    });
  await call("Profiler.enable");
  await call("Profiler.setSamplingInterval", { interval: 1_000 });
  await call("Profiler.start");
  return async () => {
    const { profile } = (await call("Profiler.stop")) as { profile: RawProfile };
    socket.close();
    return readProfile(profile);
  };
}
