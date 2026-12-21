import type {
  AntigravityAuthMethod,
  ServerProviderUsageLimits,
  ServerProviderUsageWindow,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { HttpClient, HttpClientRequest, HttpClientResponse } from "effect/unstable/http";
import { resolveAntigravityTokenPath } from "../antigravityAuthSupport.ts";
import {
  clampPercent,
  makeUnavailableUsageLimits,
  makeUsageLimits,
} from "../providerUsageLimits.ts";

const DEFAULT_OAUTH_TOKEN_URL = "https://oauth2.googleapis.com/token";
const DEFAULT_USERINFO_URL = "https://www.googleapis.com/oauth2/v2/userinfo";
const DEFAULT_CLOUD_CODE_BASE_URL = "https://cloudcode-pa.googleapis.com";
const CLOUD_CODE_USER_AGENT = "antigravity";
const ACCESS_TOKEN_REFRESH_MARGIN_MS = 2 * 60 * 1000;
const FIVE_HOUR_MINS = 5 * 60;
const DAY_MINS = 24 * 60;
const WEEK_MINS = 7 * 24 * 60;
const MONTH_MINS = 30 * 24 * 60;
const GEMINI_SPLIT_THRESHOLD = 0.005;

const AntigravityStoredToken = Schema.Struct({
  token_uri: Schema.optional(Schema.String),
  client_id: Schema.optional(Schema.String),
  client_secret: Schema.optional(Schema.String),
  refresh_token: Schema.optional(Schema.String),
  project_id: Schema.optional(Schema.NullOr(Schema.String)),
});
const decodeStoredToken = Schema.decodeEffect(Schema.fromJsonString(AntigravityStoredToken));

const OAuthTokenSuccess = Schema.Struct({
  access_token: Schema.String,
  expires_in: Schema.optional(Schema.Number),
});

const OAuthTokenError = Schema.Struct({
  error: Schema.optional(Schema.String),
});

const GoogleUserInfo = Schema.Struct({
  email: Schema.optional(Schema.String),
});

const CloudCodeTier = Schema.Struct({
  id: Schema.optional(Schema.String),
  name: Schema.optional(Schema.String),
});

const CloudCodeLoadResponse = Schema.Struct({
  cloudaicompanionProject: Schema.optional(Schema.NullOr(Schema.String)),
  paidTier: Schema.optional(Schema.NullOr(CloudCodeTier)),
  currentTier: Schema.optional(Schema.NullOr(CloudCodeTier)),
});

export const AntigravityQuotaBucket = Schema.Struct({
  modelId: Schema.optional(Schema.String),
  remainingFraction: Schema.optional(Schema.Number),
  remainingAmount: Schema.optional(Schema.String),
  resetTime: Schema.optional(Schema.String),
  tokenType: Schema.optional(Schema.String),
});

export const AntigravityRetrieveUserQuotaResponse = Schema.Struct({
  buckets: Schema.optional(Schema.Array(AntigravityQuotaBucket)),
});

export const AntigravityQuotaSummaryBucket = Schema.Struct({
  bucketId: Schema.optional(Schema.String),
  displayName: Schema.optional(Schema.String),
  window: Schema.optional(Schema.String),
  remainingFraction: Schema.optional(Schema.Number),
  remainingAmount: Schema.optional(Schema.String),
  resetTime: Schema.optional(Schema.String),
  disabled: Schema.optional(Schema.Boolean),
});

export const AntigravityQuotaSummaryGroup = Schema.Struct({
  displayName: Schema.optional(Schema.String),
  description: Schema.optional(Schema.String),
  buckets: Schema.optional(Schema.Array(AntigravityQuotaSummaryBucket)),
});

export const AntigravityRetrieveUserQuotaSummaryResponse = Schema.Struct({
  groups: Schema.optional(Schema.Array(AntigravityQuotaSummaryGroup)),
});

export interface AntigravityUsageLimitsReadResult {
  readonly usageLimits: ServerProviderUsageLimits;
  readonly email?: string;
  readonly plan?: string;
}

export interface AntigravityUsageLimitsEndpoints {
  readonly oauthTokenUrl?: string;
  readonly userInfoUrl?: string;
  readonly cloudCodeBaseUrl?: string;
}

interface NormalizedModelBucket {
  readonly modelId: string;
  readonly remainingFraction: number;
  readonly resetsAt?: string;
}

interface CachedOAuthSession {
  readonly cacheKey: string;
  readonly accessToken: string;
  readonly expiresAtMs: number;
  readonly email?: string;
  readonly plan?: string;
  readonly projectId?: string;
}

class AntigravityInvalidGrantError {
  readonly _tag = "AntigravityInvalidGrantError";
}

class AntigravityUnauthorizedError {
  readonly _tag = "AntigravityUnauthorizedError";
}

class AntigravityProbeFailureError {
  readonly _tag = "AntigravityProbeFailureError";
}

function nonEmptyTrimmed(value: string | null | undefined): string | undefined {
  const trimmed = value?.trim();
  return trimmed ? trimmed : undefined;
}

function parseResetIso(value: string | undefined): string | undefined {
  if (!value) return undefined;
  const parsed = DateTime.make(value);
  return Option.isSome(parsed) ? DateTime.formatIso(parsed.value) : undefined;
}

function normalizeFraction(
  remainingFraction: number | undefined,
  resetTime: string | undefined,
  remainingAmount: string | undefined,
): number | undefined {
  if (remainingFraction !== undefined && Number.isFinite(remainingFraction)) {
    return Math.min(1, Math.max(0, remainingFraction));
  }
  // Proto3 JSON omits a zero remainingFraction. A bucket with a resetTime and
  // no explicit remainingAmount represents a depleted (0% remaining) window.
  if (resetTime !== undefined && remainingAmount === undefined) {
    return 0;
  }
  return undefined;
}

function usedPercentFromRemaining(remainingFraction: number): number {
  const used = (1 - remainingFraction) * 100;
  // Round to 2 decimals so floating-point subtraction (e.g. 1 - 0.88) stays clean.
  return clampPercent(Math.round(used * 100) / 100);
}

function isIgnoredModelId(modelId: string): boolean {
  return modelId.toLowerCase().startsWith("tab_");
}

function isGeminiModelId(modelId: string): boolean {
  return modelId.toLowerCase().startsWith("gemini-");
}

function isGeminiFlashModelId(modelId: string): boolean {
  return /flash/i.test(modelId);
}

function formatGroupShortName(displayName: string | undefined): string | undefined {
  const trimmed = nonEmptyTrimmed(displayName);
  if (!trimmed) return undefined;
  const withoutSuffix = trimmed.replace(/\s+models$/i, "").trim();
  return withoutSuffix.replace(/\s+and\s+/i, " & ");
}

function slugifyIdPart(value: string): string {
  const slug = value
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "");
  return slug || "quota";
}

function classifySummaryWindow(
  windowText: string | undefined,
  bucketId: string | undefined,
  displayName: string | undefined,
): {
  readonly kind: ServerProviderUsageWindow["kind"];
  readonly prefix: string;
  readonly windowDurationMins?: number;
} {
  const combined = `${windowText ?? ""} ${bucketId ?? ""} ${displayName ?? ""}`.toLowerCase();
  if (/\b5h\b|5-?hour|five\s+hour/.test(combined)) {
    return { kind: "session", prefix: "Session", windowDurationMins: FIVE_HOUR_MINS };
  }
  if (/\bweekly\b|\b7d\b|seven\s+day/.test(combined)) {
    return { kind: "weekly", prefix: "Weekly", windowDurationMins: WEEK_MINS };
  }
  if (/\bmonthly\b|\b30d\b/.test(combined)) {
    return { kind: "monthly", prefix: "Monthly", windowDurationMins: MONTH_MINS };
  }
  if (/\bdaily\b|\b24h\b/.test(combined)) {
    return { kind: "other", prefix: "Daily", windowDurationMins: DAY_MINS };
  }
  return {
    kind: "other",
    prefix: nonEmptyTrimmed(displayName) ?? "Quota",
  };
}

function aggregateModelBuckets(buckets: readonly NormalizedModelBucket[]):
  | {
      readonly remainingFraction: number;
      readonly resetsAt?: string;
    }
  | undefined {
  if (buckets.length === 0) return undefined;
  let minRemaining = Number.POSITIVE_INFINITY;
  let earliestResetMs = Number.POSITIVE_INFINITY;
  let earliestResetIso: string | undefined;
  for (const bucket of buckets) {
    if (bucket.remainingFraction < minRemaining) {
      minRemaining = bucket.remainingFraction;
    }
    if (bucket.resetsAt !== undefined) {
      const ms = Date.parse(bucket.resetsAt);
      if (Number.isFinite(ms) && ms < earliestResetMs) {
        earliestResetMs = ms;
        earliestResetIso = bucket.resetsAt;
      }
    }
  }
  if (!Number.isFinite(minRemaining)) return undefined;
  return {
    remainingFraction: minRemaining,
    ...(earliestResetIso !== undefined ? { resetsAt: earliestResetIso } : {}),
  };
}

export function antigravityQuotaToLimits(input: {
  readonly checkedAt: string;
  readonly quota?: typeof AntigravityRetrieveUserQuotaResponse.Type | undefined;
  readonly summary?: typeof AntigravityRetrieveUserQuotaSummaryResponse.Type | undefined;
}): ServerProviderUsageLimits {
  const modelBuckets: NormalizedModelBucket[] = [];
  for (const bucket of input.quota?.buckets ?? []) {
    const modelId = nonEmptyTrimmed(bucket.modelId);
    if (!modelId || isIgnoredModelId(modelId)) continue;
    const resetsAt = parseResetIso(bucket.resetTime);
    const remainingFraction = normalizeFraction(
      bucket.remainingFraction,
      bucket.resetTime,
      bucket.remainingAmount,
    );
    if (remainingFraction === undefined) continue;
    modelBuckets.push({
      modelId,
      remainingFraction,
      ...(resetsAt !== undefined ? { resetsAt } : {}),
    });
  }

  const geminiBuckets = modelBuckets.filter((bucket) => isGeminiModelId(bucket.modelId));
  const thirdPartyBuckets = modelBuckets.filter((bucket) => !isGeminiModelId(bucket.modelId));
  const geminiAggregate = aggregateModelBuckets(geminiBuckets);
  const thirdPartyAggregate = aggregateModelBuckets(thirdPartyBuckets);

  const windows: ServerProviderUsageWindow[] = [];
  const seenIds = new Set<string>();
  let hasSummaryGeminiSession = false;
  let hasSummaryThirdPartySession = false;

  for (const group of input.summary?.groups ?? []) {
    const groupShortName = formatGroupShortName(group.displayName);
    const groupLooksGemini = /\bgemini\b/i.test(group.displayName ?? "");
    const groupLooksThirdParty =
      !groupLooksGemini &&
      /claude|gpt|third|3p/i.test(`${group.displayName ?? ""} ${group.description ?? ""}`);

    for (const bucket of group.buckets ?? []) {
      if (bucket.disabled === true) continue;
      const remainingFraction = normalizeFraction(
        bucket.remainingFraction,
        bucket.resetTime,
        bucket.remainingAmount,
      );
      if (remainingFraction === undefined) continue;

      const classification = classifySummaryWindow(
        bucket.window,
        bucket.bucketId,
        bucket.displayName,
      );
      const rawId = nonEmptyTrimmed(bucket.bucketId);
      // Normalize leading "3p-" to "third_party_" so Gemini windows sort ahead
      // of third-party windows under makeUsageLimits's id ordering.
      const id = rawId
        ? rawId.replace(/^3p[-_]/i, "third_party_")
        : `${slugifyIdPart(groupShortName ?? "quota")}_${slugifyIdPart(classification.prefix)}`;
      if (seenIds.has(id)) continue;
      seenIds.add(id);

      const isGeminiBucket = groupLooksGemini || /^gemini/i.test(id);
      const isThirdPartyBucket =
        !isGeminiBucket && (groupLooksThirdParty || /^(3p|third_party)/i.test(id));
      if (classification.kind === "session") {
        if (isGeminiBucket) hasSummaryGeminiSession = true;
        if (isThirdPartyBucket) hasSummaryThirdPartySession = true;
      }

      let resetsAt = parseResetIso(bucket.resetTime);
      if (resetsAt === undefined && classification.kind === "session") {
        if (isGeminiBucket) {
          resetsAt = geminiAggregate?.resetsAt;
        } else if (isThirdPartyBucket) {
          resetsAt = thirdPartyAggregate?.resetsAt;
        }
      }

      const label = groupShortName
        ? `${classification.prefix} · ${groupShortName}`
        : classification.prefix;

      windows.push({
        id,
        kind: classification.kind,
        label,
        usedPercent: usedPercentFromRemaining(remainingFraction),
        ...(classification.windowDurationMins !== undefined
          ? { windowDurationMins: classification.windowDurationMins }
          : {}),
        ...(resetsAt !== undefined ? { resetsAt } : {}),
      });
    }
  }

  if (!hasSummaryGeminiSession && geminiBuckets.length > 0) {
    const flashBuckets = geminiBuckets.filter((bucket) => isGeminiFlashModelId(bucket.modelId));
    const proBuckets = geminiBuckets.filter((bucket) => !isGeminiFlashModelId(bucket.modelId));
    const flashAgg = aggregateModelBuckets(flashBuckets);
    const proAgg = aggregateModelBuckets(proBuckets);

    const poolsDiverge =
      flashAgg !== undefined &&
      proAgg !== undefined &&
      (Math.abs(flashAgg.remainingFraction - proAgg.remainingFraction) > GEMINI_SPLIT_THRESHOLD ||
        flashAgg.resetsAt !== proAgg.resetsAt);

    if (poolsDiverge) {
      windows.push({
        id: "gemini_pro_5h",
        kind: "session",
        label: "Session · Gemini Pro",
        usedPercent: usedPercentFromRemaining(proAgg.remainingFraction),
        windowDurationMins: FIVE_HOUR_MINS,
        ...(proAgg.resetsAt !== undefined ? { resetsAt: proAgg.resetsAt } : {}),
      });
      windows.push({
        id: "gemini_flash_5h",
        kind: "session",
        label: "Session · Gemini Flash",
        usedPercent: usedPercentFromRemaining(flashAgg.remainingFraction),
        windowDurationMins: FIVE_HOUR_MINS,
        ...(flashAgg.resetsAt !== undefined ? { resetsAt: flashAgg.resetsAt } : {}),
      });
    } else if (geminiAggregate !== undefined) {
      windows.push({
        id: "gemini_5h",
        kind: "session",
        label: "Session · Gemini",
        usedPercent: usedPercentFromRemaining(geminiAggregate.remainingFraction),
        windowDurationMins: FIVE_HOUR_MINS,
        ...(geminiAggregate.resetsAt !== undefined ? { resetsAt: geminiAggregate.resetsAt } : {}),
      });
    }
  }

  if (!hasSummaryThirdPartySession && thirdPartyAggregate !== undefined) {
    windows.push({
      id: "third_party_5h",
      kind: "session",
      label: "Session · Claude & GPT",
      usedPercent: usedPercentFromRemaining(thirdPartyAggregate.remainingFraction),
      windowDurationMins: FIVE_HOUR_MINS,
      ...(thirdPartyAggregate.resetsAt !== undefined
        ? { resetsAt: thirdPartyAggregate.resetsAt }
        : {}),
    });
  }

  if (windows.length === 0) {
    return makeUnavailableUsageLimits({ checkedAt: input.checkedAt, reason: "unsupported" });
  }

  return makeUsageLimits({ checkedAt: input.checkedAt, windows });
}

function isOAuthAuthMethod(authMethod: AntigravityAuthMethod): boolean {
  return authMethod === "oauth-personal" || authMethod === "oauth-business";
}

function resolveTokenUrl(
  storedTokenUri: string | undefined,
  overrideUrl: string | undefined,
): string | undefined {
  if (overrideUrl !== undefined) return overrideUrl;
  const candidate = nonEmptyTrimmed(storedTokenUri) ?? DEFAULT_OAUTH_TOKEN_URL;
  try {
    const parsed = new URL(candidate);
    return parsed.protocol === "https:" ? candidate : undefined;
  } catch {
    return undefined;
  }
}

export function makeAntigravityUsageLimitsReader(input: {
  readonly profileDirectory: string;
  readonly authMethod: AntigravityAuthMethod;
  readonly endpoints?: AntigravityUsageLimitsEndpoints;
  readonly readCliQuota?: (
    email: string,
  ) => Effect.Effect<readonly (typeof AntigravityQuotaSummaryBucket.Type)[]>;
}) {
  let cachedSession: CachedOAuthSession | undefined;

  const invalidateCache = Effect.sync(() => {
    cachedSession = undefined;
  });

  const refreshOAuthSession = Effect.fn("refreshAntigravityOAuthSession")(function* (params: {
    readonly client: HttpClient.HttpClient;
    readonly tokenUrl: string;
    readonly clientId: string;
    readonly clientSecret: string;
    readonly refreshToken: string;
    readonly storedProjectId: string | undefined;
    readonly cacheKey: string;
    readonly nowMs: number;
    readonly userInfoUrl: string;
    readonly cloudCodeBaseUrl: string;
    readonly previousMetadata?: {
      readonly email?: string;
      readonly plan?: string;
      readonly projectId?: string;
    };
  }) {
    const tokenResponse = yield* params.client
      .execute(
        HttpClientRequest.post(params.tokenUrl).pipe(
          HttpClientRequest.bodyUrlParams({
            client_id: params.clientId,
            client_secret: params.clientSecret,
            refresh_token: params.refreshToken,
            grant_type: "refresh_token",
          }),
        ),
      )
      .pipe(Effect.mapError(() => new AntigravityProbeFailureError()));

    if (tokenResponse.status === 400 || tokenResponse.status === 401) {
      const errorBody = yield* HttpClientResponse.schemaBodyJson(OAuthTokenError)(
        tokenResponse,
      ).pipe(Effect.orElseSucceed(() => undefined));
      if (errorBody?.error === "invalid_grant") {
        cachedSession = undefined;
        return yield* Effect.fail(new AntigravityInvalidGrantError());
      }
      return yield* Effect.fail(new AntigravityProbeFailureError());
    }

    const tokenBody = yield* HttpClientResponse.filterStatusOk(tokenResponse).pipe(
      Effect.flatMap(HttpClientResponse.schemaBodyJson(OAuthTokenSuccess)),
      Effect.mapError(() => new AntigravityProbeFailureError()),
    );

    const accessToken = nonEmptyTrimmed(tokenBody.access_token);
    if (!accessToken) {
      return yield* Effect.fail(new AntigravityProbeFailureError());
    }

    const expiresInSecs =
      tokenBody.expires_in !== undefined && Number.isFinite(tokenBody.expires_in)
        ? Math.max(0, tokenBody.expires_in)
        : 3600;
    const expiresAtMs = params.nowMs + expiresInSecs * 1000;

    let email = params.previousMetadata?.email;
    let plan = params.previousMetadata?.plan;
    let projectId = params.storedProjectId ?? params.previousMetadata?.projectId;

    const shouldFetchUserInfo = email === undefined;
    const shouldLoadCodeAssist = plan === undefined || projectId === undefined;

    const [fetchedEmail, loadedCodeAssist] = yield* Effect.all(
      [
        shouldFetchUserInfo
          ? params.client
              .execute(
                HttpClientRequest.get(params.userInfoUrl).pipe(
                  HttpClientRequest.bearerToken(accessToken),
                ),
              )
              .pipe(
                Effect.flatMap(HttpClientResponse.filterStatusOk),
                Effect.flatMap(HttpClientResponse.schemaBodyJson(GoogleUserInfo)),
                Effect.map((body) => nonEmptyTrimmed(body.email)),
                Effect.orElseSucceed(() => undefined),
              )
          : Effect.succeed(undefined),
        shouldLoadCodeAssist
          ? params.client
              .execute(
                HttpClientRequest.post(`${params.cloudCodeBaseUrl}/v1internal:loadCodeAssist`).pipe(
                  HttpClientRequest.bearerToken(accessToken),
                  HttpClientRequest.setHeader("user-agent", CLOUD_CODE_USER_AGENT),
                  HttpClientRequest.bodyJsonUnsafe({ metadata: { ideType: "ANTIGRAVITY" } }),
                ),
              )
              .pipe(
                Effect.flatMap(HttpClientResponse.filterStatusOk),
                Effect.flatMap(HttpClientResponse.schemaBodyJson(CloudCodeLoadResponse)),
                Effect.orElseSucceed(() => undefined),
              )
          : Effect.succeed(undefined),
      ],
      { concurrency: 2 },
    );

    if (fetchedEmail !== undefined) {
      email = fetchedEmail;
    }
    if (loadedCodeAssist !== undefined) {
      const discoveredPlan =
        nonEmptyTrimmed(loadedCodeAssist.paidTier?.name) ??
        nonEmptyTrimmed(loadedCodeAssist.currentTier?.name);
      if (discoveredPlan !== undefined) {
        plan = discoveredPlan;
      }
      if (projectId === undefined) {
        projectId = nonEmptyTrimmed(loadedCodeAssist.cloudaicompanionProject);
      }
    }

    const session: CachedOAuthSession = {
      cacheKey: params.cacheKey,
      accessToken,
      expiresAtMs,
      ...(email !== undefined ? { email } : {}),
      ...(plan !== undefined ? { plan } : {}),
      ...(projectId !== undefined ? { projectId } : {}),
    };
    cachedSession = session;
    return session;
  });

  const fetchQuotaWithToken = Effect.fn("fetchAntigravityQuotaWithToken")(function* (params: {
    readonly client: HttpClient.HttpClient;
    readonly cloudCodeBaseUrl: string;
    readonly accessToken: string;
    readonly projectId: string | undefined;
  }) {
    const payload = params.projectId !== undefined ? { project: params.projectId } : {};

    const executeEndpoint = <A>(
      path: string,
      schema: Schema.Decoder<A>,
    ): Effect.Effect<A, AntigravityUnauthorizedError | AntigravityProbeFailureError> =>
      params.client
        .execute(
          HttpClientRequest.post(`${params.cloudCodeBaseUrl}${path}`).pipe(
            HttpClientRequest.bearerToken(params.accessToken),
            HttpClientRequest.setHeader("user-agent", CLOUD_CODE_USER_AGENT),
            HttpClientRequest.bodyJsonUnsafe(payload),
          ),
        )
        .pipe(
          Effect.mapError(() => new AntigravityProbeFailureError()),
          Effect.flatMap(
            (
              response,
            ): Effect.Effect<A, AntigravityUnauthorizedError | AntigravityProbeFailureError> => {
              if (response.status === 401) {
                return Effect.fail(new AntigravityUnauthorizedError());
              }
              return HttpClientResponse.filterStatusOk(response).pipe(
                Effect.flatMap(HttpClientResponse.schemaBodyJson(schema)),
                Effect.mapError(() => new AntigravityProbeFailureError()),
              );
            },
          ),
        );

    const [quotaResult, summaryResult] = yield* Effect.all(
      [
        Effect.result(
          executeEndpoint("/v1internal:retrieveUserQuota", AntigravityRetrieveUserQuotaResponse),
        ),
        Effect.result(
          executeEndpoint(
            "/v1internal:retrieveUserQuotaSummary",
            AntigravityRetrieveUserQuotaSummaryResponse,
          ),
        ),
      ],
      { concurrency: 2 },
    );

    if (
      (quotaResult._tag === "Failure" &&
        quotaResult.failure._tag === "AntigravityUnauthorizedError") ||
      (summaryResult._tag === "Failure" &&
        summaryResult.failure._tag === "AntigravityUnauthorizedError")
    ) {
      return yield* Effect.fail(new AntigravityUnauthorizedError());
    }

    if (quotaResult._tag === "Failure" && summaryResult._tag === "Failure") {
      return yield* Effect.fail(new AntigravityProbeFailureError());
    }

    return {
      quota: quotaResult._tag === "Success" ? quotaResult.success : undefined,
      summary: summaryResult._tag === "Success" ? summaryResult.success : undefined,
    };
  });

  const read: Effect.Effect<
    AntigravityUsageLimitsReadResult | undefined,
    never,
    FileSystem.FileSystem | HttpClient.HttpClient
  > = Effect.gen(function* () {
    const now = yield* DateTime.now;
    const nowMs = DateTime.toEpochMillis(now);
    const checkedAt = DateTime.formatIso(now);

    if (!isOAuthAuthMethod(input.authMethod)) {
      return {
        usageLimits: makeUnavailableUsageLimits({ checkedAt, reason: "unsupported" }),
      };
    }

    const fs = yield* FileSystem.FileSystem;
    const tokenPath = resolveAntigravityTokenPath(input.profileDirectory);
    const rawToken = yield* fs.readFileString(tokenPath).pipe(
      Effect.map((text) => Option.some(text)),
      Effect.catchTags({
        PlatformError: (error) =>
          error.reason._tag === "NotFound" ? Effect.succeed(Option.none()) : Effect.fail(error),
      }),
      Effect.mapError(() => new AntigravityProbeFailureError()),
    );

    if (Option.isNone(rawToken)) {
      cachedSession = undefined;
      return undefined;
    }

    const stored = yield* decodeStoredToken(rawToken.value).pipe(
      Effect.mapError(() => new AntigravityProbeFailureError()),
    );
    const refreshToken = nonEmptyTrimmed(stored.refresh_token);
    const clientId = nonEmptyTrimmed(stored.client_id);
    const clientSecret = nonEmptyTrimmed(stored.client_secret);
    const tokenUrl = resolveTokenUrl(stored.token_uri, input.endpoints?.oauthTokenUrl);
    if (!refreshToken || !clientId || !clientSecret || !tokenUrl) {
      cachedSession = undefined;
      return undefined;
    }

    const storedProjectId = nonEmptyTrimmed(stored.project_id);
    const userInfoUrl = input.endpoints?.userInfoUrl ?? DEFAULT_USERINFO_URL;
    const cloudCodeBaseUrl = (
      input.endpoints?.cloudCodeBaseUrl ?? DEFAULT_CLOUD_CODE_BASE_URL
    ).replace(/\/$/, "");
    const cacheKey = `${tokenUrl}\0${clientId}\0${refreshToken}`;

    const client = yield* HttpClient.HttpClient;
    let session =
      cachedSession !== undefined &&
      cachedSession.cacheKey === cacheKey &&
      cachedSession.expiresAtMs - nowMs > ACCESS_TOKEN_REFRESH_MARGIN_MS
        ? cachedSession
        : yield* refreshOAuthSession({
            client,
            tokenUrl,
            clientId,
            clientSecret,
            refreshToken,
            storedProjectId,
            cacheKey,
            nowMs,
            userInfoUrl,
            cloudCodeBaseUrl,
            ...(cachedSession?.cacheKey === cacheKey
              ? {
                  previousMetadata: {
                    ...(cachedSession.email !== undefined ? { email: cachedSession.email } : {}),
                    ...(cachedSession.plan !== undefined ? { plan: cachedSession.plan } : {}),
                    ...(cachedSession.projectId !== undefined
                      ? { projectId: cachedSession.projectId }
                      : {}),
                  },
                }
              : {}),
          });

    const quotaPayload = yield* fetchQuotaWithToken({
      client,
      cloudCodeBaseUrl,
      accessToken: session.accessToken,
      projectId: session.projectId,
    }).pipe(
      Effect.catchTag("AntigravityUnauthorizedError", () =>
        Effect.gen(function* () {
          session = yield* refreshOAuthSession({
            client,
            tokenUrl,
            clientId,
            clientSecret,
            refreshToken,
            storedProjectId,
            cacheKey,
            nowMs,
            userInfoUrl,
            cloudCodeBaseUrl,
            previousMetadata: {
              ...(session.email !== undefined ? { email: session.email } : {}),
              ...(session.plan !== undefined ? { plan: session.plan } : {}),
              ...(session.projectId !== undefined ? { projectId: session.projectId } : {}),
            },
          });
          return yield* fetchQuotaWithToken({
            client,
            cloudCodeBaseUrl,
            accessToken: session.accessToken,
            projectId: session.projectId,
          });
        }),
      ),
    );

    const usageLimits = antigravityQuotaToLimits({ checkedAt, ...quotaPayload });
    return {
      usageLimits,
      ...(session.email !== undefined ? { email: session.email } : {}),
      ...(session.plan !== undefined ? { plan: session.plan } : {}),
    };
  }).pipe(
    Effect.timeout("10 seconds"),
    Effect.catch((error) =>
      Effect.gen(function* () {
        const checkedAt = DateTime.formatIso(yield* DateTime.now);
        const message =
          typeof error === "object" &&
          error !== null &&
          "_tag" in error &&
          error._tag === "AntigravityInvalidGrantError"
            ? "Antigravity sign-in expired. Sign in again to read usage limits."
            : "Antigravity could not read usage limits.";
        return {
          usageLimits: makeUnavailableUsageLimits({
            checkedAt,
            reason: "probeFailed",
            message,
          }),
        };
      }),
    ),
  );

  const readWithGroupedQuota = read.pipe(
    Effect.flatMap((result) => {
      if (!result?.email || !input.readCliQuota || input.authMethod !== "oauth-personal") {
        return Effect.succeed(result);
      }
      const windows = result.usageLimits.windows;
      const reported = (kind: "session" | "weekly") =>
        windows.some((window) => window.kind === kind && /^gemini[-_]/i.test(window.id));
      if (reported("session") && reported("weekly")) return Effect.succeed(result);
      return input.readCliQuota(result.email).pipe(
        Effect.map((buckets) => {
          // cli usage is a grouped account snapshot. Keep the model probe for a
          // window the CLI omits, and preserve unrelated windows for other readers.
          const grouped = antigravityQuotaToLimits({
            checkedAt: result.usageLimits.checkedAt,
            summary: { groups: [{ displayName: "Gemini Models", buckets }] },
          }).windows;
          if (!grouped.length) return result;
          const supplemented = grouped.map((group) => {
            if (group.resetsAt) return group;
            const native = windows.filter(
              (window) => /^gemini[-_]/i.test(window.id) && window.kind === group.kind,
            );
            const matching =
              native.length === 1 && native[0]?.usedPercent === group.usedPercent
                ? native[0]
                : undefined;
            return matching?.resetsAt ? { ...group, resetsAt: matching.resetsAt } : group;
          });
          const rest = windows.filter(
            (window) =>
              !/^gemini[-_]/i.test(window.id) ||
              !grouped.some((group) => group.kind === window.kind),
          );
          return {
            ...result,
            usageLimits: makeUsageLimits({
              checkedAt: result.usageLimits.checkedAt,
              windows: [...supplemented, ...rest],
            }),
          };
        }),
      );
    }),
  );

  return {
    read: readWithGroupedQuota,
    invalidateCache,
  } as const;
}
