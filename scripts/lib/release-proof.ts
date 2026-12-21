// @effect-diagnostics nodeBuiltinImport:off - Standalone release supervisor.
import * as NodeCrypto from "node:crypto";
import type { Reply, Request } from "../release-job.ts";

// Transport signs the final receipt after verification. Acquisition tokens are
// deliberately excluded so a restart can inspect the same approved work.
export function proofBytes({ scope, phase }: Pick<Request, "scope" | "phase">, reply: Reply) {
  const { signature: _signature, ...receipt } = reply;
  return Buffer.from(JSON.stringify(["control-plane-release-v1", scope, phase, receipt]));
}

export function verifyProof(request: Pick<Request, "scope" | "phase">, reply: Reply) {
  const policy = request.scope.independent;
  if (policy === undefined) return;
  const key = NodeCrypto.createPublicKey(policy.publicKey);
  if (
    key.asymmetricKeyType !== "ed25519" ||
    !reply.signature ||
    !NodeCrypto.verify(null, proofBytes(request, reply), key, Buffer.from(reply.signature, "base64"))
  )
    throw Error("Invalid release proof for " + request.phase);
}
