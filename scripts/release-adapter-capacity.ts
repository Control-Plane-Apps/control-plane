// @effect-diagnostics nodeBuiltinImport:off - External release controller.
import * as DateTime from "effect/DateTime";
import * as NodeSqlite from "node:sqlite";
import type { Transport } from "./release-adapter.ts";

interface Snapshot {
  state: "admit" | "unsafe" | "hold" | "drain";
  sampledAt: number;
  expiresAt: number;
  available: { bytes: number; millicores: number };
  // Usage already excluded from available, attributed by the trusted host
  // sampler to an exact acquisition. Never infer this from runner RSS.
  accounted?: Readonly<Record<string, { bytes: number; millicores: number }>>;
  reason?: string;
}

// Use one file per allocation authority across release jobs. The host sampler
// excludes resident use and non-release commitments. Never credit an unrelated
// Project peak or release another acquisition, even on delayed duplicate calls.
export function releaseCapacity(
  file: string,
  sample: (estimate: Parameters<Transport["capacity"]>[1]) => Promise<Snapshot>,
): Transport["capacity"] {
  return async ({ action, acquisition, directory, phase }, estimate) => {
    const db = new NodeSqlite.DatabaseSync(file, { timeout: 5000 });
    try {
      db.exec(
        "BEGIN IMMEDIATE; CREATE TABLE IF NOT EXISTS claims(token TEXT PRIMARY KEY, job TEXT, phase TEXT, bytes INTEGER, cpu INTEGER, released INTEGER)",
      );
      const prior = db.prepare("SELECT * FROM claims WHERE token=?").get(acquisition);
      if (prior && (prior.job !== directory || prior.phase !== phase))
        throw Error("Token identity conflict");
      if (action === "release") {
        db.prepare(
          "INSERT INTO claims VALUES(?,?,?,0,0,1) ON CONFLICT(token) DO UPDATE SET released=1",
        ).run(acquisition, directory, phase);
        db.exec("COMMIT");
        return { status: "done", acquisition };
      }
      if (action !== "acquire" || prior?.released) throw Error("Invalid or retired acquisition");
      if (prior) return { status: "done", acquisition };
      const claims = db.prepare("SELECT token,bytes,cpu FROM claims WHERE released=0").all();
      const start = DateTime.toEpochMillis(DateTime.nowUnsafe());
      const s = await sample(estimate);
      const now = DateTime.toEpochMillis(DateTime.nowUnsafe());
      let pendingBytes = 0;
      let pendingCpu = 0;
      for (const claim of claims) {
        const token = String(claim.token);
        const usage =
          s.accounted && Object.hasOwn(s.accounted, token) ? s.accounted[token] : undefined;
        const matched =
          usage && [usage.bytes, usage.millicores].every((n) => Number.isSafeInteger(n) && n >= 0)
            ? usage
            : undefined;
        pendingBytes += Math.max(0, Number(claim.bytes) - (matched?.bytes ?? 0));
        pendingCpu += Math.max(0, Number(claim.cpu) - (matched?.millicores ?? 0));
      }
      const availableBytes = s.available.bytes;
      const evidence = { acquisition, pendingBytes, availableBytes };
      if (
        ![
          s.sampledAt,
          s.expiresAt,
          availableBytes,
          s.available.millicores,
          estimate.bytes,
          estimate.millicores,
        ].every((n) => Number.isSafeInteger(n) && n >= 0) ||
        s.sampledAt < start ||
        s.sampledAt > now ||
        s.expiresAt <= now ||
        s.expiresAt - s.sampledAt > 15000 ||
        s.state !== "admit"
      )
        return {
          ...evidence,
          status: "waiting",
          reason: s.reason || "Stale or unsafe capacity decision",
        };
      if (
        pendingBytes + estimate.bytes > availableBytes ||
        pendingCpu + estimate.millicores > s.available.millicores
      )
        return {
          ...evidence,
          status: "waiting",
          reason:
            pendingBytes + estimate.bytes > availableBytes
              ? "Insufficient memory"
              : "Insufficient CPU",
        };
      db.prepare("INSERT INTO claims VALUES(?,?,?,?,?,0)").run(
        acquisition,
        directory,
        phase,
        estimate.bytes,
        estimate.millicores,
      );
      db.exec("COMMIT");
      return { ...evidence, status: "done" };
    } finally {
      db.close();
    }
  };
}
