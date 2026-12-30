// @effect-diagnostics nodeBuiltinImport:off - Shapes loopback traffic with the kernel's own tools.
/**
 * Makes everything to and from one loopback address take time, in the kernel (`tc netem`). So
 * connections open slowly, large answers need several round trips, and a sender hears late
 * that the other side is gone, as on a real link. Only for the run's own network namespace.
 */
import * as NodeChildProcess from "node:child_process";
import * as NodeOS from "node:os";

/** The round trips a link can have. The first band of the queue is for traffic without a delay. */
const ROUND_TRIPS_MS = [750, 1500] as const;
export type RoundTripMs = (typeof ROUND_TRIPS_MS)[number];

const tc = (...args: Array<string>) =>
  void NodeChildProcess.execFileSync("tc", args, { stdio: "pipe" });

let addresses = 0;
/** An address of its own for the links of one pair of servers, so that pairs differ in speed. */
export const newAddress = () => {
  addresses += 1;
  return `127.1.${addresses >> 8}.${addresses & 255}`;
};

let prepared = false;
function prepare() {
  if (prepared) return;
  // Lists the interfaces that are up. The kernel may add unused ones to every namespace.
  const inUse = Object.values(NodeOS.networkInterfaces()).flat();
  if (inUse.some((address) => !address?.internal))
    throw new Error("Only slows down a network namespace in which nothing but loopback is up.");
  const bands = String(ROUND_TRIPS_MS.length + 2);
  const toFirstBand = Array.from({ length: 16 }, () => "0");
  tc(..."qdisc add dev lo root handle 1: prio bands".split(" "), bands, "priomap", ...toFirstBand);
  ROUND_TRIPS_MS.forEach((ms, index) =>
    tc(
      ...`qdisc add dev lo parent 1:${index + 2} handle ${index + 2}0:`.split(" "),
      ...`netem delay ${ms / 2}ms limit 100000`.split(" "),
    ),
  );
  prepared = true;
}

/** The rule of each slowed address, by its priority. */
const rules = new Map<string, number>();
let priority = 0;

/** Half of the round trip each way, for all connections of this address. `null` is fast again. */
export function setRoundTrip(address: string, ms: RoundTripMs | null) {
  const previous = rules.get(address);
  if (ms !== null) {
    prepare();
    priority += 1;
    const band = `1:${ROUND_TRIPS_MS.indexOf(ms) + 2}`;
    for (const side of ["dst", "src"])
      tc(
        ...`filter add dev lo parent 1: protocol ip prio ${priority} u32`.split(" "),
        ...`match ip ${side} ${address}/32 flowid ${band}`.split(" "),
      );
    rules.set(address, priority);
  }
  if (previous === undefined) return;
  tc(..."filter del dev lo parent 1: protocol ip prio".split(" "), String(previous));
  if (ms === null) rules.delete(address);
}
