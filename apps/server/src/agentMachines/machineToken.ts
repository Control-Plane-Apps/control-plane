import * as Schema from "effect/Schema";

export const TokenSecret = Schema.Struct({
  token: Schema.String,
  expiresAt: Schema.String,
  /** Absent on tokens stored before renewal (0.0.91): their lifetime is assumed to be 30 days. */
  issuedAt: Schema.optionalKey(Schema.String),
  renewedAt: Schema.optionalKey(Schema.String),
  /**
   * The issuer is known to have tagged this token with this machine's id (it
   * renewed, or the issuer said it was too early to). Until then the token is
   * renewed at once, so a link from a general machine link or from 0.0.91 gets
   * a tag the issuer's unlink can revoke.
   */
  tagged: Schema.optionalKey(Schema.Boolean),
});
export type TokenSecret = typeof TokenSecret.Type;
const TokenSecretJson = Schema.fromJsonString(TokenSecret);
export const decodeTokenSecret = Schema.decodeUnknownOption(TokenSecretJson);
export const encodeTokenSecret = Schema.encodeSync(TokenSecretJson);
/** Encoded like `usageLimitSourceSecretName`: the id comes from the peer and names a file. */
export const agentMachineSecretName = (machineId: string): string =>
  `agent-machine-token-${Buffer.from(machineId, "utf8").toString("base64url")}`;
