// @effect-diagnostics globalDate:off globalFetch:off nodeBuiltinImport:off - the client under test takes a plain clock and fetch.
import * as NodeCrypto from "node:crypto";
import * as NodeHttp from "node:http";
import type * as NodeNet from "node:net";

import { describe, expect, it, vi } from "vite-plus/test";

import {
  deviceTimeZone,
  makeTaskSyncCloudClient,
  signHandshake,
  TaskSyncCloudError,
} from "./cloudClient.ts";

const SECRET = "a".repeat(64);
const config = { baseUrl: "https://cloud.test", keyId: "cplane-test-1", secret: SECRET };

function fakeFetch(routes: Record<string, (init: RequestInit) => [number, unknown]>) {
  const calls: Array<{ path: string; init: RequestInit }> = [];
  const fetch = async (input: string, init: RequestInit = {}) => {
    const path = input.replace(config.baseUrl, "").split("?")[0]!;
    calls.push({ path, init });
    const route = routes[path];
    const [status, body] = route === undefined ? [404, { error: "not_found" }] : route(init);
    return new Response(JSON.stringify(body), { status });
  };
  return { fetch, calls };
}

describe("task sync cloud client", () => {
  it("treats only a 200 with available: true as Task Sync being on", async () => {
    const answer = async (route: (init: RequestInit) => [number, unknown]) => {
      const { fetch } = fakeFetch({ "/api/task-sync/availability": route });
      return makeTaskSyncCloudClient(config, fetch).availability();
    };
    expect(await answer(() => [200, { available: true }])).toBe(true);
    expect(await answer(() => [200, { available: false }])).toBe(false);
    expect(await answer(() => [200, {}])).toBe(false);
    expect(await answer(() => [503, { available: true }])).toBe(false);
    // Production today: the route doesn't exist yet.
    const { fetch: missing } = fakeFetch({});
    expect(await makeTaskSyncCloudClient(config, missing).availability()).toBe(false);
    const offline = makeTaskSyncCloudClient(config, async () => {
      throw new TypeError("network down");
    });
    // Unreachable is not "off": it throws, so a signed-in device keeps syncing once back online.
    await expect(offline.availability()).rejects.toMatchObject({ reason: "network" });
  });

  it("signs the handshake exactly as the server checks it", () => {
    // Server (lucive cloud/api/client/handshake.ts): createHmac('sha256', key.secret as string)
    // .update(`${keyId}.${ts}.${nonce}`). The key is the secret string, never hex-decoded.
    // Fixed vector computed with that expression.
    const secret = "0".repeat(32) + "f".repeat(32);
    expect(
      signHandshake(secret, "cplane-test-1", 1_800_000_000, "00112233445566778899aabbccddeeff"),
    ).toBe("54d1902f1f7413878230f82225e7bd12e5ae3206328d1a21cbc3ac73682edba0");
  });

  it("proves its client key with a signed handshake before sign-in calls", async () => {
    const { fetch, calls } = fakeFetch({
      "/api/client/handshake": (init) => {
        const body = JSON.parse(String(init.body));
        // Same computation as the server's handshake check (see the fixed-vector test).
        const expected = NodeCrypto.createHmac("sha256", SECRET)
          .update(`${body.keyId}.${body.ts}.${body.nonce}`)
          .digest("hex");
        const ok =
          body.sig === expected &&
          signHandshake(SECRET, body.keyId, body.ts, body.nonce) === expected;
        return ok ? [200, { token: "client-token", expiresIn: 300 }] : [401, {}];
      },
      "/api/auth/request-code": (init) => [
        (init.headers as Record<string, string>)["x-lucive-client"] === "client-token" ? 200 : 401,
        { ok: true },
      ],
      "/api/auth/verify": () => [200, { token: "device-token", user: { email: "n@example.com" } }],
    });
    const client = makeTaskSyncCloudClient(config, fetch, () => 1_800_000_000_000);
    await client.requestCode("n@example.com");
    const signedIn = await client.verify({
      email: "n@example.com",
      code: "123456",
      deviceName: "Mac",
    });
    expect(signedIn).toEqual({ token: "device-token", email: "n@example.com" });
    // One handshake serves both pre-auth calls while its token is fresh.
    expect(calls.filter((call) => call.path === "/api/client/handshake")).toHaveLength(1);
    const verifyBody = JSON.parse(String(calls.at(-1)!.init.body));
    expect(verifyBody.device).toEqual({ name: "Mac", platform: "macos" });
  });

  it("maps a 402 to inactive and a wrong code to invalid-code", async () => {
    const { fetch } = fakeFetch({
      "/api/planning/changes": () => [402, { error: "task_sync_inactive" }],
      "/api/client/handshake": () => [200, { token: "t", expiresIn: 300 }],
      "/api/auth/verify": () => [401, { error: "invalid_code" }],
    });
    const client = makeTaskSyncCloudClient(config, fetch);
    await expect(client.changes("device", 0)).rejects.toMatchObject({ reason: "inactive" });
    await expect(
      client.verify({ email: "n@example.com", code: "000000", deviceName: "Mac" }),
    ).rejects.toBeInstanceOf(TaskSyncCloudError);
  });

  it("opens the billing portal when checkout finds an active subscription", async () => {
    const { fetch } = fakeFetch({
      "/api/entitlements/task-sync/checkout": () => [409, { error: "already_subscribed" }],
      "/api/entitlements/task-sync/portal": () => [200, { url: "https://billing.test/portal" }],
      "/api/entitlements/task-sync": () => [
        200,
        { status: "past_due", active: true, currentPeriodEnd: null, canManage: true },
      ],
    });
    const client = makeTaskSyncCloudClient(config, fetch);
    expect(await client.checkout("device")).toBe("https://billing.test/portal");
    expect(await client.subscription("device")).toEqual({ status: "grace", canManage: true });
  });

  it("sends this device's time zone on planning push and changes only", async () => {
    const ok = () =>
      [200, { tasks: [], periods: [], memberships: [], nextSince: 0, hasMore: false }] as [
        number,
        unknown,
      ];
    const { fetch, calls } = fakeFetch({
      "/api/planning/changes": ok,
      "/api/planning/push": () => [200, {}],
      "/api/entitlements/task-sync": () => [200, { status: "active" }],
    });
    const zone = (path: string) =>
      (calls.find((call) => call.path === path)!.init.headers as Record<string, string>)[
        "x-lucive-time-zone"
      ];
    const client = makeTaskSyncCloudClient(config, fetch, undefined, {
      platform: "macos",
      returnTo: "desktop",
      timeZone: () => "America/Denver",
    });
    await client.changes("device", 0);
    await client.push("device", { tasks: [], periods: [], memberships: [] });
    await client.subscription("device");
    expect(zone("/api/planning/changes")).toBe("America/Denver");
    expect(zone("/api/planning/push")).toBe("America/Denver");
    expect(zone("/api/entitlements/task-sync")).toBeUndefined();

    // By default the runtime's own zone; an unknown zone sends no header.
    const byDefault = fakeFetch({ "/api/planning/changes": ok });
    await makeTaskSyncCloudClient(config, byDefault.fetch).changes("device", 0);
    const sent = (byDefault.calls[0]!.init.headers as Record<string, string>)["x-lucive-time-zone"];
    expect(sent).toBe(Intl.DateTimeFormat().resolvedOptions().timeZone);
    expect(sent).toBe(deviceTimeZone());
    const unknown = fakeFetch({ "/api/planning/changes": ok });
    await makeTaskSyncCloudClient(config, unknown.fetch, undefined, {
      platform: "macos",
      returnTo: "desktop",
      timeZone: () => undefined,
    }).changes("device", 0);
    expect(unknown.calls[0]!.init.headers).not.toHaveProperty("x-lucive-time-zone");
  });
});

const emptyBatch = { tasks: [], periods: [], memberships: [] };

/** A local server that misbehaves as `handler` says, closed again after `run`. */
async function withServer(
  handler: NodeHttp.RequestListener,
  run: (baseUrl: string) => Promise<void>,
) {
  const server = NodeHttp.createServer(handler);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    await run(`http://127.0.0.1:${(server.address() as NodeNet.AddressInfo).port}`);
  } finally {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  }
}

describe("task sync cloud client on a bad connection", () => {
  const stalls: ReadonlyArray<readonly [string, NodeHttp.RequestListener]> = [
    ["never answers", () => undefined],
    [
      "sends headers and then stalls",
      (_request, response) => {
        response.writeHead(200, { "content-type": "application/json" });
        response.write('{"available":');
      },
    ],
    [
      // Read as a real 401 this would sign the device out and drop its outbox.
      "sends a 401 and then stalls",
      (_request, response) => {
        response.writeHead(401, { "content-type": "application/json" });
        response.write('{"error":');
      },
    ],
  ];
  it.each(stalls)("gives up as unreachable when the server %s", async (_name, handler) => {
    await withServer(handler, async (baseUrl) => {
      const client = makeTaskSyncCloudClient(
        { ...config, baseUrl },
        undefined,
        undefined,
        undefined,
        { answerMs: 60, dataMs: 60 },
      );
      for (const request of [
        () => client.availability(),
        () => client.changes("device", 0),
        () => client.push("device", emptyBatch),
        () => client.subscription("device"),
      ]) {
        await expect(request()).rejects.toMatchObject({ reason: "network" });
      }
      // Signing out goes on without the answer.
      await client.revoke("device");
    });
  });

  it("settles even when fetch ignores the abort, and allows a bigger upload more time", async () => {
    vi.useFakeTimers();
    try {
      const client = makeTaskSyncCloudClient(config, () => new Promise(() => undefined));
      const settled: string[] = [];
      const watch = (name: string, request: Promise<unknown>) =>
        void request.catch((error: TaskSyncCloudError) => settled.push(`${name}:${error.reason}`));
      watch("availability", client.availability());
      watch("changes", client.changes("device", 0));
      watch(
        "push",
        client.push("device", { ...emptyBatch, tasks: [{ notes: "x".repeat(300_000) }] }),
      );
      await vi.advanceTimersByTimeAsync(20_000);
      expect(settled).toEqual(["availability:network"]);
      await vi.advanceTimersByTimeAsync(40_000);
      expect(settled).toEqual(["availability:network", "changes:network"]);
      await vi.advanceTimersByTimeAsync(31_000);
      expect(settled).toEqual(["availability:network", "changes:network", "push:network"]);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it("leaves no timer behind after an answer", async () => {
    vi.useFakeTimers();
    try {
      const { fetch } = fakeFetch({ "/api/planning/push": () => [200, {}] });
      await makeTaskSyncCloudClient(config, fetch).push("device", emptyBatch);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it.each([
    ["nothing", ""],
    ["a cut-off answer", '{"remaps":{"per'],
    ["a Wi-Fi sign-in page", "<html>Sign in</html>"],
    ["something that is not an object", "null"],
  ])("does not take a 200 with %s for the service's answer", async (_name, body) => {
    const client = makeTaskSyncCloudClient(config, async () => new Response(body));
    for (const request of [
      () => client.push("device", emptyBatch),
      () => client.changes("device", 0),
      () => client.availability(),
    ]) {
      await expect(request()).rejects.toMatchObject({ reason: "network" });
    }
  });

  it("refuses a page without its cursor or rows", async () => {
    const page = { tasks: [], periods: [], memberships: [], nextSince: 4, hasMore: false };
    const pull = (body: unknown) =>
      makeTaskSyncCloudClient(config, async () => new Response(JSON.stringify(body))).changes(
        "device",
        0,
      );
    expect(await pull(page)).toEqual(page);
    const { nextSince: _cursor, ...noCursor } = page;
    const { tasks: _tasks, ...noTasks } = page;
    await expect(pull(noCursor)).rejects.toMatchObject({ reason: "server" });
    await expect(pull(noTasks)).rejects.toMatchObject({ reason: "server" });
  });

  it("needs only the status when it asks for a sign-in code", async () => {
    const client = makeTaskSyncCloudClient(config, async (input) =>
      input.endsWith("/handshake")
        ? new Response(JSON.stringify({ token: "client-token", expiresIn: 300 }))
        : new Response(""),
    );
    await expect(client.requestCode("fixture@example.invalid")).resolves.toBeUndefined();
  });
});
