import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as TestClock from "effect/testing/TestClock";
import { HttpClient, HttpClientResponse } from "effect/unstable/http";
import { readMatchedGeminiQuota } from "../antigravityQuotaCli.ts";
import { resolveAntigravityTokenPath } from "../antigravityAuthSupport.ts";
import {
  antigravityQuotaToLimits,
  makeAntigravityUsageLimitsReader,
} from "./antigravityUsageLimits.ts";

const CHECKED_AT = "2026-12-10T15:00:00.000Z";
const encodeJsonString = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));

function jsonResponse(
  request: Parameters<typeof HttpClientResponse.fromWeb>[0],
  body: unknown,
  status = 200,
) {
  return HttpClientResponse.fromWeb(
    request,
    new Response(JSON.stringify(body), {
      status,
      headers: { "content-type": "application/json" },
    }),
  );
}

describe("antigravityQuotaToLimits", () => {
  it("combines Gemini buckets from retrieveUserQuota with third-party summary windows and enriches 5h resetTime", () => {
    const limits = antigravityQuotaToLimits({
      checkedAt: CHECKED_AT,
      quota: {
        buckets: [
          {
            modelId: "gemini-3-flash",
            remainingFraction: 0.8756229,
            resetTime: "2026-12-10T19:38:24Z",
            tokenType: "REQUESTS",
          },
          {
            modelId: "gemini-4-hydrogen-sonar",
            remainingFraction: 0.8756229,
            resetTime: "2026-12-10T19:38:24Z",
            tokenType: "REQUESTS",
          },
          {
            modelId: "claude-opus-5-5-thinking",
            remainingFraction: 1,
            resetTime: "2026-12-10T20:02:25Z",
            tokenType: "REQUESTS",
          },
          {
            modelId: "tab_flash_lite_preview",
            remainingFraction: 1,
            tokenType: "REQUESTS",
          },
        ],
      },
      summary: {
        groups: [
          {
            displayName: "Claude and GPT models",
            description: "Shared quota for third-party models",
            buckets: [
              {
                bucketId: "3p-weekly",
                displayName: "Weekly Limit Remaining",
                window: "weekly",
                remainingFraction: 0.9,
              },
              {
                bucketId: "3p-5h",
                displayName: "Five Hour Limit Remaining",
                window: "5h",
                remainingFraction: 1,
              },
            ],
          },
        ],
      },
    });

    expect(limits).toEqual({
      checkedAt: CHECKED_AT,
      windows: [
        {
          id: "gemini_5h",
          kind: "session",
          label: "Session · Gemini",
          usedPercent: 12.44,
          windowDurationMins: 300,
          resetsAt: "2026-12-10T19:38:24.000Z",
        },
        {
          id: "third_party_5h",
          kind: "session",
          label: "Session · Claude & GPT",
          usedPercent: 0,
          windowDurationMins: 300,
          resetsAt: "2026-12-10T20:02:25.000Z",
        },
        {
          id: "third_party_weekly",
          kind: "weekly",
          label: "Weekly · Claude & GPT",
          usedPercent: 10,
          windowDurationMins: 10080,
        },
      ],
    });
  });

  it("splits Gemini Pro and Gemini Flash when their pools diverge", () => {
    const limits = antigravityQuotaToLimits({
      checkedAt: CHECKED_AT,
      quota: {
        buckets: [
          {
            modelId: "gemini-3.1-pro-high",
            remainingFraction: 0.4,
            resetTime: "2026-12-10T18:00:00Z",
          },
          {
            modelId: "gemini-3-flash",
            remainingFraction: 0.95,
            resetTime: "2026-12-10T19:00:00Z",
          },
        ],
      },
    });

    expect(limits).toEqual({
      checkedAt: CHECKED_AT,
      windows: [
        {
          id: "gemini_flash_5h",
          kind: "session",
          label: "Session · Gemini Flash",
          usedPercent: 5,
          windowDurationMins: 300,
          resetsAt: "2026-12-10T19:00:00.000Z",
        },
        {
          id: "gemini_pro_5h",
          kind: "session",
          label: "Session · Gemini Pro",
          usedPercent: 60,
          windowDurationMins: 300,
          resetsAt: "2026-12-10T18:00:00.000Z",
        },
      ],
    });
  });

  it("treats omitted remainingFraction with resetTime as depleted (100% used) and skips disabled summary buckets", () => {
    const limits = antigravityQuotaToLimits({
      checkedAt: CHECKED_AT,
      quota: {
        buckets: [
          {
            modelId: "gemini-3-flash",
            resetTime: "2026-12-10T18:30:00Z",
          },
        ],
      },
      summary: {
        groups: [
          {
            displayName: "Claude and GPT models",
            buckets: [
              {
                bucketId: "3p-5h",
                window: "5h",
                remainingFraction: 0.5,
                disabled: true,
              },
            ],
          },
        ],
      },
    });

    expect(limits).toEqual({
      checkedAt: CHECKED_AT,
      windows: [
        {
          id: "gemini_5h",
          kind: "session",
          label: "Session · Gemini",
          usedPercent: 100,
          windowDurationMins: 300,
          resetsAt: "2026-12-10T18:30:00.000Z",
        },
      ],
    });
  });

  it("avoids duplicating Gemini when retrieveUserQuotaSummary includes a Gemini 5h group", () => {
    const limits = antigravityQuotaToLimits({
      checkedAt: CHECKED_AT,
      quota: {
        buckets: [
          {
            modelId: "gemini-3-flash",
            remainingFraction: 0.7,
            resetTime: "2026-12-10T19:00:00Z",
          },
        ],
      },
      summary: {
        groups: [
          {
            displayName: "Gemini models",
            buckets: [
              {
                bucketId: "gemini-5h",
                window: "5h",
                remainingFraction: 0.7,
              },
            ],
          },
        ],
      },
    });

    expect(limits.windows).toEqual([
      {
        id: "gemini-5h",
        kind: "session",
        label: "Session · Gemini",
        usedPercent: 30,
        windowDurationMins: 300,
        resetsAt: "2026-12-10T19:00:00.000Z",
      },
    ]);
  });
});

const cliReport = JSON.stringify({
  status: "SUCCESS",
  command: {
    name: "usage",
    data: {
      groups: [
        {
          name: "Gemini Models",
          buckets: [
            {
              id: "gemini-weekly",
              window: "weekly",
              remaining_fraction: 0.69731205701828,
              reset_time: "2026-12-17T14:38:24Z",
            },
            {
              id: "gemini-5h",
              window: "5h",
              remaining_fraction: 0,
              reset_time: "2026-12-11T19:27:15Z",
            },
          ],
        },
        {
          name: "Claude and GPT models",
          buckets: [{ id: "3p-weekly", window: "weekly", remaining_fraction: 1 }],
        },
      ],
    },
  },
});

describe("account-matched CLI quotas", () => {
  it.effect("reads both Gemini windows and their resets from the official usage output", () =>
    Effect.gen(function* () {
      const buckets = yield* readMatchedGeminiQuota("person@example.com", (args) =>
        Effect.succeed(
          args[0] === "login" ? "Signed in as PERSON@example.com (Google OAuth)." : cliReport,
        ),
      );
      const limits = antigravityQuotaToLimits({
        checkedAt: CHECKED_AT,
        summary: { groups: [{ displayName: "Gemini Models", buckets }] },
      });
      expect(
        limits.windows.map(({ id, usedPercent, resetsAt }) => [id, usedPercent, resetsAt]),
      ).toEqual([
        ["gemini-5h", 100, "2026-12-11T19:27:15.000Z"],
        ["gemini-weekly", 30.27, "2026-12-17T14:38:24.000Z"],
      ]);
    }),
  );

  it.effect("skips the quota read on a mismatch and discards it after an account switch", () =>
    Effect.gen(function* () {
      for (const accounts of [["other"], ["person", "other"]]) {
        let statusCalls = 0;
        let quotaCalls = 0;
        const buckets = yield* readMatchedGeminiQuota("person@example.com", (args) =>
          Effect.sync(() => {
            if (args[0] === "login")
              return `Signed in as ${accounts[statusCalls++]}@example.com (Google OAuth).`;
            quotaCalls++;
            return cliReport;
          }),
        );
        expect(buckets).toEqual([]);
        expect(quotaCalls).toBe(accounts.length - 1);
      }
    }),
  );
});

it.layer(NodeServices.layer)("makeAntigravityUsageLimitsReader", (it) => {
  it.effect("returns unsupported for API key and Vertex AI modes without HTTP requests", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const requests: string[] = [];
        const client = HttpClient.make((request) => {
          requests.push(request.url);
          return Effect.die("unexpected HTTP call");
        });
        const fs = yield* FileSystem.FileSystem;
        const dir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-agy-limits-apikey-" });

        const apiKeyReader = makeAntigravityUsageLimitsReader({
          profileDirectory: dir,
          authMethod: "gemini-api-key",
        });
        const vertexReader = makeAntigravityUsageLimitsReader({
          profileDirectory: dir,
          authMethod: "agent-platform",
        });

        const first = yield* apiKeyReader.read.pipe(
          Effect.provideService(HttpClient.HttpClient, client),
        );
        const second = yield* vertexReader.read.pipe(
          Effect.provideService(HttpClient.HttpClient, client),
        );
        expect(first?.usageLimits.unavailable?.reason).toBe("unsupported");
        expect(second?.usageLimits.unavailable?.reason).toBe("unsupported");
        expect(requests).toEqual([]);
      }),
    ),
  );

  it.effect("returns undefined when acp_token.json does not exist yet", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const requests: string[] = [];
        const client = HttpClient.make((request) => {
          requests.push(request.url);
          return Effect.die("unexpected HTTP call");
        });
        const fs = yield* FileSystem.FileSystem;
        const dir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-agy-limits-missing-" });
        const reader = makeAntigravityUsageLimitsReader({
          profileDirectory: dir,
          authMethod: "oauth-personal",
        });

        const result = yield* reader.read.pipe(
          Effect.provideService(HttpClient.HttpClient, client),
        );
        expect(result).toBeUndefined();
        expect(requests).toEqual([]);
      }),
    ),
  );

  it.effect("refreshes OAuth token, caches across probes, and retries once on 401", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const dir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-agy-limits-cache-" });
        const tokenPath = resolveAntigravityTokenPath(dir);
        yield* fs.makeDirectory(path.dirname(tokenPath), { recursive: true });
        yield* fs.writeFileString(
          tokenPath,
          yield* encodeJsonString({
            token_uri: "https://oauth2.googleapis.com/token",
            client_id: "test-client",
            client_secret: "test-secret",
            refresh_token: "test-refresh",
          }),
        );

        let tokenCalls = 0;
        let userInfoCalls = 0;
        let loadCodeAssistCalls = 0;
        let quotaCalls = 0;
        let failNextQuotaWith401 = false;

        const client = HttpClient.make((request) => {
          if (request.url === "https://oauth2.googleapis.com/token") {
            tokenCalls += 1;
            return Effect.succeed(
              jsonResponse(request, {
                access_token: `access-${tokenCalls}`,
                expires_in: 3600,
              }),
            );
          }
          if (request.url === "https://www.googleapis.com/oauth2/v2/userinfo") {
            userInfoCalls += 1;
            return Effect.succeed(jsonResponse(request, { email: "nick@example.com" }));
          }
          if (request.url.includes("cloudcode-pa.googleapis.com")) {
            expect(request.headers["user-agent"]).toBe("antigravity");
          }
          if (request.url.endsWith("/v1internal:loadCodeAssist")) {
            loadCodeAssistCalls += 1;
            return Effect.succeed(
              jsonResponse(request, {
                cloudaicompanionProject: "discovered-project-123",
                paidTier: { id: "g1-ultra-lite-tier", name: "Google AI Ultra" },
              }),
            );
          }
          if (request.url.endsWith("/v1internal:retrieveUserQuota")) {
            quotaCalls += 1;
            if (failNextQuotaWith401) {
              failNextQuotaWith401 = false;
              return Effect.succeed(jsonResponse(request, { error: "unauthorized" }, 401));
            }
            return Effect.succeed(
              jsonResponse(request, {
                buckets: [
                  {
                    modelId: "gemini-3-flash",
                    remainingFraction: 0.75,
                    resetTime: "2026-12-10T19:00:00Z",
                  },
                ],
              }),
            );
          }
          if (request.url.endsWith("/v1internal:retrieveUserQuotaSummary")) {
            return Effect.succeed(jsonResponse(request, { groups: [] }));
          }
          return Effect.die(`unexpected url ${request.url}`);
        });

        let hasCliWeek = false;
        let hasCliSession = false;
        const reader = makeAntigravityUsageLimitsReader({
          profileDirectory: dir,
          authMethod: "oauth-personal",
          readCliQuota: (email) =>
            Effect.sync(() => {
              expect(email).toBe("nick@example.com");
              return hasCliWeek
                ? [
                    { bucketId: "gemini-weekly", window: "weekly", remainingFraction: 0.7 },
                    ...(hasCliSession
                      ? [{ bucketId: "gemini-5h", window: "5h", remainingFraction: 0.75 }]
                      : []),
                  ]
                : [];
            }),
        });

        const first = yield* reader.read.pipe(Effect.provideService(HttpClient.HttpClient, client));
        expect(first?.email).toBe("nick@example.com");
        expect(first?.plan).toBe("Google AI Ultra");
        expect(first?.usageLimits.windows).toHaveLength(1);
        expect(first?.usageLimits.windows[0]?.usedPercent).toBe(25);
        expect(tokenCalls).toBe(1);
        expect(userInfoCalls).toBe(1);
        expect(loadCodeAssistCalls).toBe(1);

        // Second probe within TTL reuses cached access token and metadata.
        yield* TestClock.adjust("60 seconds");
        const second = yield* reader.read.pipe(
          Effect.provideService(HttpClient.HttpClient, client),
        );
        expect(second?.usageLimits.windows[0]?.usedPercent).toBe(25);
        expect(tokenCalls).toBe(1);
        expect(userInfoCalls).toBe(1);
        expect(loadCodeAssistCalls).toBe(1);

        // A 401 triggers one fresh token exchange and retries quota.
        failNextQuotaWith401 = true;
        const third = yield* reader.read.pipe(Effect.provideService(HttpClient.HttpClient, client));
        expect(third?.usageLimits.windows[0]?.usedPercent).toBe(25);
        expect(tokenCalls).toBe(2);
        expect(quotaCalls).toBe(4);

        // A partial grouped report supplements the valid per-model session.
        hasCliWeek = true;
        const partial = yield* reader.read.pipe(
          Effect.provideService(HttpClient.HttpClient, client),
        );
        expect(partial?.usageLimits.windows.map((entry) => [entry.id, entry.usedPercent])).toEqual([
          ["gemini_5h", 25],
          ["gemini-weekly", 30],
        ]);

        hasCliSession = true;
        const both = yield* reader.read.pipe(Effect.provideService(HttpClient.HttpClient, client));
        expect(both?.usageLimits.windows[0]).toMatchObject({
          id: "gemini-5h",
          usedPercent: 25,
          resetsAt: "2026-12-10T19:00:00.000Z",
        });
      }),
    ),
  );

  it.effect("returns a clean sign-in-expired error on invalid_grant without leaking secrets", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const dir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-agy-limits-grant-" });
        const tokenPath = resolveAntigravityTokenPath(dir);
        yield* fs.makeDirectory(path.dirname(tokenPath), { recursive: true });
        yield* fs.writeFileString(
          tokenPath,
          yield* encodeJsonString({
            token_uri: "https://oauth2.googleapis.com/token",
            client_id: "secret-client-id",
            client_secret: "super-secret-value",
            refresh_token: "super-secret-refresh",
          }),
        );

        const client = HttpClient.make((request) =>
          Effect.succeed(
            jsonResponse(
              request,
              { error: "invalid_grant", error_description: "Token has been expired or revoked." },
              400,
            ),
          ),
        );

        const reader = makeAntigravityUsageLimitsReader({
          profileDirectory: dir,
          authMethod: "oauth-personal",
        });

        const result = yield* reader.read.pipe(
          Effect.provideService(HttpClient.HttpClient, client),
        );
        expect(result?.usageLimits.unavailable?.reason).toBe("probeFailed");
        expect(result?.usageLimits.unavailable?.message).toContain("Sign in again");
        expect(result?.usageLimits.unavailable?.message).not.toContain("super-secret");
      }),
    ),
  );
});
