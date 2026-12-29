// @effect-diagnostics nodeBuiltinImport:off preferSchemaOverJson:off - A command line tool.
/** One line per finished case, so that an interrupted round goes on where it stopped. */
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import type { Report } from "./scenarios.ts";
import type { Grade } from "./verdict.ts";

export interface FinishedRow {
  readonly id: string;
  readonly result: Grade | "ERROR";
  readonly report?: Report;
  readonly error?: string;
}

/** Results only belong to one round if all of this is the same. */
export interface RoundKey {
  /** Full commit of the build under test. */
  readonly build: string;
  /** Full commit of this harness, which also fixes the older releases. */
  readonly harness: string;
  readonly deadline: number;
  readonly deadMachineLimit: number;
}

export interface RecordLine<Row extends FinishedRow> extends RoundKey {
  /** The scenario without its repeat number. */
  readonly case: string;
  readonly repeat: number;
  /** Commits of the older releases this run had ready. */
  readonly versions: Readonly<Record<string, string>>;
  readonly host: string;
  readonly startedAt: string;
  readonly endedAt: string;
  readonly verdict: Row["result"];
  readonly onlyTimeLimit: boolean;
  readonly row: Row;
}

export const caseKey = (line: { readonly case: string; readonly repeat: number }) =>
  `${line.case}#${line.repeat}`;

export const isBad = ({ result }: Pick<FinishedRow, "result">) =>
  result === "FAIL" || result === "ERROR";

const TOOK_TOO_LONG = /^the (failure|notice) took \d+s/;
/**
 * Something came too late, but no message was lost, doubled or misreported. That can be a busy
 * machine, so it is worth one repeat. A silent message is not this case. The verdict stays.
 */
export const brokeOnlyTimeLimit = ({ result, report, error }: FinishedRow): boolean =>
  result === "ERROR"
    ? !!error?.startsWith("Error: Timed out waiting for ")
    : result === "FAIL" &&
      !!report?.problems.length &&
      report.problems.every((problem) => TOOK_TOO_LONG.test(problem)) &&
      report.messages.every(
        ({ outcome }) => outcome === "delivered once" || outcome === "reported once",
      );

/** Makes the file ready to append to. A half-written last line gets closed off. */
export function openRecord(path: string) {
  NodeFS.mkdirSync(NodePath.dirname(path), { recursive: true });
  NodeFS.closeSync(NodeFS.openSync(path, "a"));
  const text = NodeFS.readFileSync(path, "utf8");
  if (text && !text.endsWith("\n")) NodeFS.appendFileSync(path, "\n", { flush: true });
}

export const appendRecord = <Row extends FinishedRow>(path: string, line: RecordLine<Row>) =>
  NodeFS.appendFileSync(path, `${JSON.stringify(line)}\n`, { flush: true });

function parse<Row extends FinishedRow>(text: string): RecordLine<Row> | null {
  try {
    const line = JSON.parse(text) as RecordLine<Row>;
    return typeof line.case === "string" && typeof line.row?.result === "string" ? line : null;
  } catch {
    return null;
  }
}

/**
 * The cases that already finished in this round, by `caseKey`. A case recorded more than once is
 * named in `doubled` and keeps its worst line, so that a failure cannot hide behind a pass.
 */
export function readRecords<Row extends FinishedRow>(paths: ReadonlyArray<string>, key: RoundKey) {
  const finished = new Map<string, RecordLine<Row>>();
  const doubled = new Set<string>();
  let unreadable = 0;
  let otherRound = 0;
  for (const path of new Set(paths.map((item) => NodeFS.realpathSync(item)))) {
    for (const text of NodeFS.readFileSync(path, "utf8").split("\n")) {
      if (!text) continue;
      const line = parse<Row>(text);
      if (!line) {
        unreadable += 1;
      } else if (
        line.build !== key.build ||
        line.harness !== key.harness ||
        line.deadline !== key.deadline ||
        line.deadMachineLimit !== key.deadMachineLimit
      ) {
        otherRound += 1;
      } else {
        const name = caseKey(line);
        const known = finished.get(name);
        if (known) doubled.add(name);
        if (!known || (isBad(line.row) && !isBad(known.row))) finished.set(name, line);
      }
    }
  }
  return { finished, doubled: [...doubled], unreadable, otherRound };
}
