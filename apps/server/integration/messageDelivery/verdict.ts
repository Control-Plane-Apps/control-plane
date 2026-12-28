/** Decides whether one message was delivered exactly once or reported as failed. */

export interface Notice {
  /**
   * `failed` says it did not arrive, `unconfirmed` that nobody can tell, `waiting` that it is
   * still being tried, `arrived` that it got there after all.
   */
  readonly meaning: "failed" | "unconfirmed" | "waiting" | "arrived";
  readonly via: string;
  readonly text: string;
}

export interface Evidence {
  readonly deliveries: number;
  readonly notices: ReadonlyArray<Notice>;
  /** The sender's records still hold the message. */
  readonly pending: boolean;
  /** One side ran a released version older than the build under test. */
  readonly oldPeer: boolean;
}

export type Outcome =
  | "delivered once"
  | "reported once"
  | "unconfirmed (old peer)"
  | "duplicate delivery"
  | "delivered and reported as failed"
  | "delivered and reported as unconfirmed"
  | "reported more than once"
  | "silent, still queued"
  | "silent, lost";

/**
 * `unconfirmed` and `known limit` are neither a pass nor a new fault: the first is all an old
 * peer allows, the second is a gap the build under test documents.
 */
export type Grade =
  | "pass"
  | "unconfirmed"
  | "documented behaviour"
  | "accepted old-version limit"
  | "known limit"
  | "FAIL";

export function grade(outcome: Outcome, knownLimits: ReadonlyArray<Outcome> = []): Grade {
  if (outcome === "delivered once" || outcome === "reported once") return "pass";
  if (outcome === "unconfirmed (old peer)") return "unconfirmed";
  return knownLimits.includes(outcome) ? "known limit" : "FAIL";
}

/**
 * The one false failure notice that is accepted: a released home server said itself, in the
 * answer to the send, that it could not reach the machine or got no answer in time, and the
 * message arrived once. Whoever calls this has to know that the home was such a release and
 * the message a direct instruction. A second notice or a duplicate is not this case.
 */
export const isOldHomeNotice = ({
  deliveries,
  notices,
}: Pick<Evidence, "deliveries" | "notices">): boolean =>
  deliveries === 1 &&
  notices.length === 1 &&
  notices[0]!.meaning === "failed" &&
  notices[0]!.via === "tool error" &&
  /^Could not reach [^:\n]+: (Could not reach the linked machine|The linked machine did not answer in time)\.$/.test(
    notices[0]!.text,
  );

/**
 * Documented: a repeat while the other machine is unreachable is answered with "may have
 * arrived", and once it is back one notice says that the message did not arrive.
 */
export const isDoubtThenNotice = ({
  deliveries,
  notices,
}: Pick<Evidence, "deliveries" | "notices">): boolean => {
  const said = notices.filter(({ meaning }) => meaning === "failed" || meaning === "unconfirmed");
  const [answer, notice] = said;
  return (
    deliveries === 0 &&
    said.length === 2 &&
    answer!.via === "tool error" &&
    /may have arrived/.test(answer!.text) &&
    notice!.via === "report" &&
    notice!.meaning === "failed" &&
    /it did not arrive/.test(notice!.text)
  );
};

const GRADES: ReadonlyArray<Grade> = [
  "pass",
  "unconfirmed",
  "documented behaviour",
  "accepted old-version limit",
  "known limit",
  "FAIL",
];
export const worst = (grades: ReadonlyArray<Grade>): Grade =>
  GRADES[Math.max(0, ...grades.map((item) => GRADES.indexOf(item)))]!;

const WAITING = /keeps (checking|trying|retrying)|will (keep|retry)|\bwaits for it\b/i;
const UNCONFIRMED =
  /unverified|unconfirmed|not (be )?confirm|may (or may not )?have (arrived|been|reached)|(cannot tell|unknown) whether/i;

/** The answer to a repeat of words that got there before. The refusal itself says so. */
const ARRIVED = /These words were already delivered to /;

/** What could not be confirmed here is who asked, so the message never left. */
const NOT_SENT = /, so nothing was sent or done: /;

export function readNotice(via: string, text: string): Notice {
  if (ARRIVED.test(text)) return { meaning: "arrived", via, text };
  if (NOT_SENT.test(text)) return { meaning: "failed", via, text };
  const meaning = WAITING.test(text)
    ? "waiting"
    : UNCONFIRMED.test(text)
      ? "unconfirmed"
      : via.endsWith(".waiting")
        ? "waiting"
        : "failed";
  return { meaning, via, text };
}

const DELIVERY_REPORT = /^Delivery report for your earlier /m;
const REPORT = /could not be delivered\.\n|^Unknown delivery: |^Delivery report for your earlier /m;
/** The message in which an agent reads what became of messages it sent. It quotes each of them. */
export const isReport = (text: string) => REPORT.test(text);

/** What such a report says about the message with this marker, or null. */
export function readReport(text: string, marker: string): Notice | null {
  if (!isReport(text)) return null;
  if (DELIVERY_REPORT.test(text)) {
    if (!text.includes(marker)) return null;
    const meaning = /it waits in the agent's queue/.test(text)
      ? "waiting"
      : /: it (arrived|was carried out)/.test(text)
        ? "arrived"
        : /it is unknown whether/.test(text)
          ? "unconfirmed"
          : readNotice("report", text).meaning;
    return { meaning, via: "report", text };
  }
  const [listed = ""] = text.split("\nStill in line and delivered in order.");
  if (!listed.includes(marker)) return null;
  const unknown = listed.search(/^Unknown delivery: /m);
  const uncertain = unknown >= 0 && listed.indexOf(marker) > unknown;
  return { meaning: uncertain ? "unconfirmed" : "failed", via: "report", text };
}

/**
 * A report comes with one entry per message in the sender's conversation. Both
 * are the same notice, so each entry is matched with one report. Anything left over counts.
 */
export function pairReports(
  reports: ReadonlyArray<Notice>,
  entries: ReadonlyArray<Notice>,
): Array<Notice> {
  const spare = [...reports];
  return [
    ...reports,
    ...entries.filter((entry) => {
      const match = spare.findIndex(
        (report) => entry.via === "agent-send.failed" && report.meaning === entry.meaning,
      );
      if (match >= 0) spare.splice(match, 1);
      return match < 0;
    }),
  ];
}

export function judge({ deliveries, notices, pending, oldPeer }: Evidence): Outcome {
  const final = notices.filter(({ meaning }) => meaning === "failed" || meaning === "unconfirmed");
  if (deliveries > 1) return "duplicate delivery";
  if (final.length > 1) return "reported more than once";
  const [notice] = final;
  if (notice?.meaning === "unconfirmed" && oldPeer) return "unconfirmed (old peer)";
  if (deliveries === 1)
    return notice
      ? `delivered and reported as ${notice.meaning === "unconfirmed" ? "unconfirmed" : "failed"}`
      : "delivered once";
  if (notice) return "reported once";
  return pending ? "silent, still queued" : "silent, lost";
}
