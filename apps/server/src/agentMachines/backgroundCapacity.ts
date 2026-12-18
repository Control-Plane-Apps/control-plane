import { hostHeadroom } from "./hostHeadroom.ts";
import {
  HostProcessEnvironment,
  HostProcessHostname,
  HostProcessPlatform,
} from "@t3tools/shared/hostProcess";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/unstable/sql/SqlClient";
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { ServerConfig } from "../config.ts";
import { ServerEnvironment } from "../environment/ServerEnvironment.ts";
import { CapacityPublications } from "./admissionRefill.ts";
import { configuredController, initialDemand, trustedController } from "./onDemandCapacity.ts";

const decodeWriter = Schema.decodeUnknownSync(
  Schema.fromJsonString(Schema.Struct({ writer: Schema.Tuple([Schema.Int, Schema.Int]) })),
);

const decodeTime = Schema.decodeUnknownEffect(
  Schema.fromJsonString(
    Schema.Struct({
      sampledAt: Schema.Int,
      expiresAt: Schema.Int,
    }),
  ),
);

// One scoped producer per server. A read never starts or waits for a probe.
// Pin the inputs across the measurement and again at the point of use.
export const sampleCapacity = Effect.fnUntraced(function* (
  probe: Effect.Effect<string, unknown>,
  inputs: Effect.Effect<string, unknown>,
  annotate: (raw: string) => string = (raw) => raw,
) {
  const publications = yield* CapacityPublications;
  let latest: { raw: string; stamp: string; sampledAt: number; expiresAt: number } | undefined;
  const refresh = Effect.gen(function* () {
    const stamp = yield* inputs;
    const started = yield* Clock.currentTimeMillis;
    const raw = yield* probe;
    const { sampledAt, expiresAt } = yield* decodeTime(raw);
    if (
      sampledAt < started ||
      sampledAt > (yield* Clock.currentTimeMillis) ||
      expiresAt <= sampledAt ||
      expiresAt - sampledAt > 6000 ||
      stamp !== (yield* inputs) ||
      expiresAt <= (yield* Clock.currentTimeMillis)
    )
      return;
    return { raw: yield* Effect.try(() => annotate(raw)), stamp, sampledAt, expiresAt };
  }).pipe(Effect.orElseSucceed(() => undefined));
  yield* Effect.gen(function* () {
    latest = yield* refresh;
    if (latest && publications) yield* publications.published;
    yield* Effect.sleep(1000);
  }).pipe(Effect.forever, Effect.forkScoped);
  return Effect.gen(function* () {
    const current = latest;
    if (!current || current.stamp !== (yield* inputs) || latest !== current) return;
    const now = yield* Clock.currentTimeMillis;
    if (current.sampledAt <= now && now < current.expiresAt) return current.raw;
  }).pipe(Effect.orElseSucceed(() => undefined));
});

async function fingerprint(paths: string[]) {
  return Promise.all(
    paths.map(async (path) => {
      const stat = await NodeFSP.lstat(path, { bigint: true });
      return [path, String(stat.dev), String(stat.ino), String(stat.ctimeNs)];
    }),
  );
}

export async function macInputs(root: string, helper: string) {
  const entries = await NodeFSP.readdir(root);
  if (entries.some((name) => name === "hold" || name.startsWith("slot")))
    throw new Error("Mac admission requires detailed inspection");
  return fingerprint([
    root,
    helper,
    ...entries
      .filter((name) => name.startsWith("peak-"))
      .sort()
      .map((name) => NodePath.join(root, name)),
  ]);
}

export const makeBackgroundCapacity = Effect.gen(function* () {
  const platform = yield* HostProcessPlatform;
  const hostname = yield* HostProcessHostname;
  const file = (yield* HostProcessEnvironment).T3CODE_AGENT_CAPACITY_CONTROLLER;
  const controller = configuredController(platform, hostname, file);
  if (!file || !controller || NodePath.basename(file) !== "agent_capacity_check.py")
    return Effect.succeed(undefined);
  const { dbPath: ledger } = yield* ServerConfig;
  const environmentId = yield* (yield* ServerEnvironment).getEnvironmentId;
  const sql = yield* SqlClient.SqlClient;
  const directory = NodePath.dirname(file);
  const inputs = Effect.gen(function* () {
    const files = yield* Effect.tryPromise(async () => {
      await trustedController(file);
      const adapter = await fingerprint([file, directory]);
      if (platform === "darwin")
        return [
          adapter,
          await macInputs(
            `/tmp/hometrace-test-slots-${process.getuid?.()}`,
            NodePath.join(NodeOS.homedir(), "Projects/hometrace/tools/mac-check-capacity.py"),
          ),
        ];
      const key =
        directory === "/usr/local/lib/office1-memory"
          ? "office1"
          : directory === "/usr/local/lib/nickpc-memory"
            ? "nickpc"
            : undefined;
      if (platform !== "linux" || !key) throw new Error("Unknown capacity authority");
      const prefix = "/run/" + key;
      try {
        await NodeFSP.lstat(prefix + "-release-hold");
        throw new Error("Office release hold");
      } catch (error) {
        if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) throw error;
      }
      const ledgerStat = await NodeFSP.lstat(ledger, { bigint: true });
      const { writer } = decodeWriter(
        await NodeFSP.readFile(prefix + "-memory/status.json", "utf8"),
      );
      const proc = await NodeFSP.readFile(`/proc/${writer[0]}/stat`, "utf8");
      const fields = proc.slice(proc.lastIndexOf(")") + 2).split(" ");
      if (!["R", "S", "D", "I"].includes(fields[0] ?? "") || Number(fields[19]) !== writer[1])
        throw new Error("Office publisher changed");
      return [
        adapter,
        String(ledgerStat.dev),
        String(ledgerStat.ino),
        writer,
        await fingerprint([
          prefix + "-memory/status.json",
          prefix + "-host.json",
          prefix + "-other.json",
          prefix + "-reserve.sock",
          `/etc/${key}-memory/active`,
          `/var/lib/${key}-ci/admit.lock`,
          directory + "/allocator.json",
          directory + "/broker.py",
          directory + "/demand.py",
          "/home/cpagent/tools/memcap",
        ]),
      ];
    });
    // A new broker booking can precede its first inventory publication.
    const jobs =
      platform === "linux"
        ? yield* sql`SELECT * FROM office_admission ORDER BY boot,pid,birth`
        : [];
    return JSON.stringify([files, jobs]);
  });
  return yield* sampleCapacity(
    controller({
      environmentId,
      projectId: "",
      role: "discovery",
      demand: initialDemand,
      launch: false,
      phase: "dispatch",
      ledger,
    }),
    inputs,
    hostHeadroom(),
  );
});
