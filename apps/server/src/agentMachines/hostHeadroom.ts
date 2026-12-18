import * as Schema from "effect/Schema";
import type { Demand } from "./onDemandCapacity.ts";

const sample = Schema.decodeUnknownSync(
  Schema.fromJsonString(
    Schema.Struct({
      boot: Schema.String,
      sampledAt: Schema.Int,
      expiresAt: Schema.Int,
      available: Schema.Struct({ bytes: Schema.Int, millicores: Schema.Int }),
    }),
  ),
);

// Track the largest recent one-interval drop on each axis. Decay old bursts
// over the publication lifetime so a single spike cannot strand capacity.
export function hostHeadroom() {
  let previous: ReturnType<typeof sample> | undefined;
  let margin: Demand = { bytes: 0, millicores: 0 };
  return (raw: string) => {
    const current = sample(raw);
    const last = previous;
    previous = current;
    const axis = (key: keyof Demand) => {
      if (
        !last ||
        last.boot !== current.boot ||
        current.sampledAt >= last.expiresAt ||
        current.sampledAt <= last.sampledAt
      )
        return 0;
      const remaining = (last.expiresAt - current.sampledAt) / (last.expiresAt - last.sampledAt);
      return Math.max(
        last.available[key] - current.available[key],
        Math.floor(margin[key] * remaining),
      );
    };
    margin = { bytes: axis("bytes"), millicores: axis("millicores") };
    return JSON.stringify({ ...JSON.parse(raw), burst: margin });
  };
}
