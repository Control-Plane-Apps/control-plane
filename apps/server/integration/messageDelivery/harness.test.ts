// @effect-diagnostics nodeBuiltinImport:off globalFetch:off
import * as NodeFS from "node:fs";
import * as NodeHttp from "node:http";
import * as NodeNet from "node:net";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vite-plus/test";

import { LinkProxy } from "./proxy.ts";
import {
  appendRecord,
  brokeOnlyTimeLimit,
  openRecord,
  readRecords,
  type FinishedRow,
  type RecordLine,
} from "./roundRecord.ts";
import { assertSandboxHome, createRunRoot, sandboxEnv, sleep } from "./sandbox.ts";
import { gradeReport, RELEASES, SCENARIOS } from "./scenarios.ts";
import {
  grade,
  isDoubtThenNotice,
  judge,
  pairReports,
  readNotice,
  readReport,
  type Evidence,
} from "./verdict.ts";

describe("sandbox homes", () => {
  let outside: string;
  let root: string;
  beforeEach(() => {
    outside = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "message-delivery-"));
    root = createRunRoot(NodePath.join(outside, "run"));
  });
  afterEach(() => NodeFS.rmSync(outside, { recursive: true }));
  const home = (parent: string, name: string) => {
    const path = NodePath.join(parent, name);
    NodeFS.mkdirSync(NodePath.join(path, "userdata"), { recursive: true });
    return path;
  };

  it("accepts a new home inside the run folder", () => {
    expect(assertSandboxHome(root, home(root, "a"), false)).toBe(NodePath.join(root, "a"));
  });
  it("refuses a home outside it, also through a link", () => {
    const live = home(outside, "live");
    NodeFS.symlinkSync(live, NodePath.join(root, "link"));
    expect(() => assertSandboxHome(root, live, false)).toThrow("outside");
    expect(() => assertSandboxHome(root, NodePath.join(root, "link"), false)).toThrow("outside");
    expect(() => assertSandboxHome(root, root, false)).toThrow("outside");
  });
  it("refuses a home that already holds state unless this run started it", () => {
    const used = home(root, "used");
    NodeFS.writeFileSync(NodePath.join(used, "userdata", "state.sqlite"), "");
    expect(() => assertSandboxHome(root, used, false)).toThrow("already holds state");
    expect(assertSandboxHome(root, used, true)).toBe(used);
  });
  it("refuses a folder that is not a run folder", () => {
    expect(() => assertSandboxHome(outside, home(outside, "a"), false)).toThrow("not a run folder");
  });
  it("inherits nothing from the caller's environment", () => {
    process.env.T3CODE_HOME = "/live";
    try {
      expect(sandboxEnv(home(root, "a"))).not.toHaveProperty("T3CODE_HOME");
    } finally {
      delete process.env.T3CODE_HOME;
    }
  });
});

describe("a link in trouble", () => {
  let arrived: Array<string>;
  let machine: NodeHttp.Server;
  let link: LinkProxy;
  let url: string;
  const portOf = (server: NodeHttp.Server) => (server.address() as NodeNet.AddressInfo).port;
  beforeEach(async () => {
    arrived = [];
    machine = NodeHttp.createServer((req, res) => {
      arrived.push(req.url ?? "");
      res.end("ok");
    });
    await new Promise<void>((resolve) => machine.listen(0, "127.0.0.1", resolve));
    link = new LinkProxy(() => `http://127.0.0.1:${portOf(machine)}`);
    url = await link.listen(0);
  });
  afterEach(() => {
    link.close();
    machine.close();
  });
  const get = async (path: string) => {
    await (await fetch(`${url}${path}`)).text();
    // Until the end of the connection, if there is one, has been noticed.
    await sleep(50);
  };

  it("makes the next request open a new connection until told otherwise", async () => {
    await get("/a");
    await get("/b");
    link.keepConnections(false);
    await get("/c");
    await get("/d");
    link.keepConnections(true);
    await get("/e");
    await get("/f");
    expect(link.seen.map(({ isFirst }) => isFirst)).toEqual([true, false, true, true, true, false]);
    expect(arrived).toEqual(["/a", "/b", "/c", "/d", "/e", "/f"]);
  });
  // Needs the Linux kernel, like the harness itself.
  it.runIf(NodeFS.existsSync("/proc/self"))(
    "neither refuses nor opens a connection to a dead machine",
    async () => {
      await link.die();
      const socket = NodeNet.connect(Number(new URL(url).port), "127.0.0.1");
      const seen = await new Promise<string>((resolve) => {
        socket.once("connect", () => resolve("opened"));
        socket.once("error", (error) => resolve(String(error)));
        void sleep(700).then(() => resolve("nothing"));
      });
      socket.destroy();
      expect(seen).toBe("nothing");
      expect(arrived).toEqual([]);
    },
  );
});

describe("the scenario list", () => {
  it("names every scenario once and only uses releases it knows", () => {
    const ids = SCENARIOS.map(({ id }) => id);
    expect(new Set(ids).size).toBe(ids.length);
    const versions = SCENARIOS.flatMap(({ home, peer, earlier }) => [home, peer, earlier]);
    const known = new Set([undefined, "build", ...Object.keys(RELEASES)]);
    expect(versions.filter((version) => !known.has(version))).toEqual([]);
  });
});

describe("the accepted limit of an older home", () => {
  it("covers one way to stop the machine before it answers, and only from an older home", () => {
    const accepted = SCENARIOS.filter(
      ({ id, oldHomeInstruction }) => id.startsWith("10-") && oldHomeInstruction,
    );
    expect(accepted.map(({ id }) => id)).toEqual(
      Object.keys(RELEASES).map(
        (old) => `10-stopped-before-answer/home-${old}/killed/manager-message`,
      ),
    );
  });
});

describe("verdicts", () => {
  const failed = readNotice("tool error", "Could not send the message.");
  const unsure = readNotice("agent-send.unconfirmed", "It may or may not have arrived.");
  const waiting = readNotice("agent-send.waiting", "It keeps checking.");
  const verdict = (evidence: Partial<Evidence>) =>
    judge({ deliveries: 0, notices: [], pending: false, oldPeer: false, ...evidence });

  it("passes only one delivery or one notice", () => {
    expect(verdict({ deliveries: 1 })).toBe("delivered once");
    expect(verdict({ notices: [failed] })).toBe("reported once");
    expect(verdict({ deliveries: 2 })).toBe("duplicate delivery");
    expect(verdict({ notices: [failed, failed] })).toBe("reported more than once");
    expect(verdict({ deliveries: 1, notices: [failed] })).toBe("delivered and reported as failed");
  });
  it("does not count a message that is still waiting as reported", () => {
    expect(verdict({ notices: [waiting], pending: true })).toBe("silent, still queued");
    expect(verdict({ notices: [waiting] })).toBe("silent, lost");
    expect(verdict({ deliveries: 1, notices: [waiting] })).toBe("delivered once");
  });
  it("excuses an unconfirmed delivery only for an old peer", () => {
    expect(verdict({ deliveries: 1, notices: [unsure], oldPeer: true })).toBe(
      "unconfirmed (old peer)",
    );
    expect(verdict({ deliveries: 1, notices: [unsure] })).toBe(
      "delivered and reported as unconfirmed",
    );
    expect(verdict({ deliveries: 2, notices: [unsure], oldPeer: true })).toBe("duplicate delivery");
  });
  it("grades unconfirmed and documented gaps apart from passes", () => {
    expect(grade("unconfirmed (old peer)")).toBe("unconfirmed");
    const limits = ["delivered and reported as unconfirmed"] as const;
    expect(grade("delivered and reported as unconfirmed", limits)).toBe("known limit");
    expect(grade("delivered and reported as unconfirmed")).toBe("FAIL");
    expect(grade("silent, lost", limits)).toBe("FAIL");
  });
});

describe("documented behaviour", () => {
  const limits = { knownLimits: [], oldHomeInstruction: false };
  const documented = ["answered as a duplicate and not sent"];
  it("is listed apart, and hides neither a failure nor a problem", () => {
    const message = {
      marker: "[[a]]",
      deliveries: 1,
      deliveredAt: null,
      notices: [],
      seconds: null,
      blockedBy: null,
    };
    const once = { ...message, outcome: "delivered once" } as const;
    const twice = { ...message, outcome: "duplicate delivery" } as const;
    expect(gradeReport({ messages: [once], problems: [], documented }, limits)).toBe(
      "documented behaviour",
    );
    expect(gradeReport({ messages: [once], problems: [], documented: [] }, limits)).toBe("pass");
    expect(gradeReport({ messages: [twice], problems: [], documented }, limits)).toBe("FAIL");
    expect(gradeReport({ messages: [once], problems: ["late"], documented }, limits)).toBe("FAIL");
  });
});

describe("the false notice of an older home", () => {
  const text = "Could not reach peer: Could not reach the linked machine.";
  const graded = (
    change: Partial<Evidence> = {},
    oldHomeInstruction = true,
    problems: ReadonlyArray<string> = [],
  ) => {
    const item = {
      deliveries: 1,
      notices: [readNotice("tool error", text)],
      pending: false,
      oldPeer: true,
      ...change,
    };
    const message = {
      ...item,
      outcome: judge(item),
      marker: "[[a]]",
      deliveredAt: null,
      seconds: null,
      blockedBy: null,
    };
    return gradeReport({ messages: [message], problems }, { knownLimits: [], oldHomeInstruction });
  };
  it("is accepted for a direct instruction that arrived once", () => {
    expect(graded()).toBe("accepted old-version limit");
  });
  it("is accepted in the words of a timeout too, under the same conditions", () => {
    const late = "Could not reach peer: The linked machine did not answer in time.";
    const notices = [readNotice("tool error", late)];
    expect(graded({ notices })).toBe("accepted old-version limit");
    expect(graded({ notices }, false)).toBe("FAIL");
    expect(graded({ notices, deliveries: 2 })).toBe("FAIL");
    expect(graded({ notices: [...notices, ...notices] })).toBe("FAIL");
  });
  it("is a failure in every other case", () => {
    expect(graded({}, false)).toBe("FAIL");
    expect(graded({}, true, ["out of order"])).toBe("FAIL");
    expect(graded({ deliveries: 2 })).toBe("FAIL");
    expect(graded({ notices: [readNotice("tool error", text), readNotice("report", text)] })).toBe(
      "FAIL",
    );
    expect(graded({ notices: [readNotice("agent-send.failed", text)] })).toBe("FAIL");
    expect(graded({ deliveries: 0, notices: [] })).toBe("FAIL");
  });
});

describe("reports to the sender", () => {
  it("reads the refusal of a repeat as proof that the message arrived", () => {
    const arrived = 'These words were already delivered to "B" before a restart. Nothing was sent.';
    expect(readNotice("tool error", arrived).meaning).toBe("arrived");
    expect(readNotice("tool error", "They may have arrived. Nothing was sent.").meaning).toBe(
      "unconfirmed",
    );
  });
  it("reads a request that the home could not check as not sent", () => {
    const refused =
      "Could not confirm with B that it sent this request, so nothing was sent or done: B did not answer in time. Nothing was sent; try again.";
    expect(readNotice("tool error", refused).meaning).toBe("failed");
  });
  const report = [
    'A queued message to agent "Demo" (threadId x) could not be delivered.\n',
    "This message did not run. Send it again only if it still applies:",
    "- Queued now. Refused.\n  Message: [[a]]",
    '\nUnknown delivery: a queued message to agent "Demo" (threadId x) may have arrived.',
    "- Queued now. Lost.\n  Message: [[b]]",
    "\nStill in line and delivered in order. Do not send these again:\n- [[c]]",
  ].join("\n");
  it("reads the outcome of each message it lists", () => {
    expect(readReport(report, "[[a]]")?.meaning).toBe("failed");
    expect(readReport(report, "[[b]]")?.meaning).toBe("unconfirmed");
    expect(readReport(report, "[[c]]")).toBeNull();
    expect(readReport("Do [[a]]", "[[a]]")).toBeNull();
  });
  it("reads a delivery report", () => {
    const said = (what: string) =>
      readReport(`Delivery report for your earlier message to B ("[[a]]"): ${what}`, "[[a]]")
        ?.meaning;
    expect(said("it did not arrive and will not be delivered.")).toBe("failed");
    expect(said("it arrived. Do not send it again.")).toBe("arrived");
    expect(said("it is unknown whether it arrived. B cannot confirm it.")).toBe("unconfirmed");
    expect(
      readReport(
        'Delivery report for your earlier message to "B": it may have arrived.\n\nMessage: [[a]]',
        "[[a]]",
      )?.meaning,
    ).toBe("unconfirmed");
  });
  it("accepts a doubt followed by one notice only when nothing arrived", () => {
    const doubt = readNotice("tool error", "Nothing was sent. An earlier one may have arrived.");
    const told = readReport(
      'Delivery report for your earlier message to B ("[[a]]"): it did not arrive and will not be delivered.',
      "[[a]]",
    )!;
    expect(isDoubtThenNotice({ deliveries: 0, notices: [doubt, told] })).toBe(true);
    expect(isDoubtThenNotice({ deliveries: 1, notices: [doubt, told] })).toBe(false);
    expect(isDoubtThenNotice({ deliveries: 0, notices: [doubt, told, told] })).toBe(false);
    expect(isDoubtThenNotice({ deliveries: 0, notices: [told, told] })).toBe(false);
  });
  it("counts a report and its entry once, and anything beyond that again", () => {
    const told = readReport(report, "[[a]]")!;
    const entry = readNotice("agent-send.failed", "Refused.");
    expect(pairReports([told], [entry])).toHaveLength(1);
    expect(pairReports([told], [entry, entry])).toHaveLength(2);
    expect(pairReports([told, told], [entry])).toHaveLength(2);
    expect(pairReports([], [entry])).toHaveLength(1);
  });
});

describe("the record of a round", () => {
  const key = { build: "b1", harness: "h1", deadline: 420, deadMachineLimit: 60 };
  const line = (
    name: string,
    result: FinishedRow["result"] = "pass",
    other: Partial<RecordLine<FinishedRow>> = {},
  ): RecordLine<FinishedRow> => ({
    ...key,
    case: name,
    repeat: 1,
    versions: {},
    host: "one",
    startedAt: "",
    endedAt: "",
    verdict: result,
    onlyTimeLimit: false,
    row: { id: name, result },
    ...other,
  });
  let folder: string;
  const file = (name: string) => NodePath.join(folder, name);
  const write = (name: string, ...lines: Array<RecordLine<FinishedRow>>) => {
    openRecord(file(name));
    for (const item of lines) appendRecord(file(name), item);
    return file(name);
  };
  const names = (...paths: Array<string>) => [...readRecords(paths, key).finished.keys()];
  beforeEach(() => {
    folder = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "message-delivery-"));
  });
  afterEach(() => NodeFS.rmSync(folder, { recursive: true }));

  it("runs a case with a half-written line again and keeps what is appended after it", () => {
    const path = write("a", line("first"));
    const half = JSON.stringify(line("cut off")).slice(0, -20);
    NodeFS.appendFileSync(path, half);
    expect(names(path)).toEqual(["first#1"]);
    write("a", line("next"));
    expect(names(path)).toEqual(["first#1", "next#1"]);
    expect(readRecords([path], key).unreadable).toBe(1);
  });
  it("only takes lines of the same build, harness and limits", () => {
    const path = write(
      "a",
      line("same"),
      line("build", "pass", { build: "b2" }),
      line("harness", "pass", { harness: "h2" }),
      line("deadline", "pass", { deadline: 60 }),
      line("limit", "pass", { deadMachineLimit: 90 }),
    );
    expect(names(path)).toEqual(["same#1"]);
    expect(readRecords([path], key).otherRound).toBe(4);
  });
  it("joins several files and tells repeats apart", () => {
    const one = write("a", line("x"), line("x", "pass", { repeat: 2 }));
    const two = write("b", line("y"));
    expect(names(one, two, one)).toEqual(["x#1", "x#2", "y#1"]);
    expect(readRecords([one, two, one], key).doubled).toEqual([]);
  });
  it("does not let a pass hide a failure of the same case", () => {
    const one = write("a", line("x", "FAIL"), line("y"));
    const two = write("b", line("x"), line("y", "ERROR"));
    const { finished, doubled } = readRecords([one, two], key);
    expect([...finished.values()].map(({ verdict }) => verdict)).toEqual(["FAIL", "ERROR"]);
    expect(doubled).toEqual(["x#1", "y#1"]);
  });
  it("takes only lateness for a time limit, never a lost or doubled message", () => {
    const failed = (outcome: string, ...problems: Array<string>) =>
      brokeOnlyTimeLimit({
        id: "x",
        result: "FAIL",
        report: { messages: [{ outcome }], problems } as unknown as NonNullable<
          FinishedRow["report"]
        >,
      });
    const late = "the failure took 75s, more than 60s";
    expect(failed("reported once", late)).toBe(true);
    expect(failed("silent, still queued", late)).toBe(false);
    expect(failed("duplicate delivery")).toBe(false);
    expect(failed("reported once", late, "2 deliveries in all")).toBe(false);
    const error = (text: string) => brokeOnlyTimeLimit({ id: "x", result: "ERROR", error: text });
    expect(error("Error: Timed out waiting for 3 polls")).toBe(true);
    expect(error("Error: Refusing to start")).toBe(false);
    expect(brokeOnlyTimeLimit({ id: "x", result: "pass" })).toBe(false);
  });
});
