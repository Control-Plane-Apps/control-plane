/** Decides whether one message was delivered exactly once or reported as failed. */

export interface Notice {
  /** `failed` says it did not arrive, `unconfirmed` that nobody can tell, `waiting` that it is still being tried. */
  readonly meaning: "failed" | "unconfirmed" | "waiting";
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

const PASSING: ReadonlySet<Outcome> = new Set([
  "delivered once",
  "reported once",
  "unconfirmed (old peer)",
]);
export const passes = (outcome: Outcome) => PASSING.has(outcome);

const WAITING = /keeps (checking|trying|retrying)|will (keep|retry)|\bwaits for it\b/i;
const UNCONFIRMED =
  /unverified|unconfirmed|not (be )?confirm|may (or may not )?have (arrived|been|reached)|(cannot tell|unknown) whether/i;

export function readNotice(via: string, text: string): Notice {
  const meaning = WAITING.test(text)
    ? "waiting"
    : UNCONFIRMED.test(text)
      ? "unconfirmed"
      : via.endsWith(".waiting")
        ? "waiting"
        : "failed";
  return { meaning, via, text };
}

export function judge({ deliveries, notices, pending, oldPeer }: Evidence): Outcome {
  const final = notices.filter((notice) => notice.meaning !== "waiting");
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
