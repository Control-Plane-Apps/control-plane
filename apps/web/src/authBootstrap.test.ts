import {
  EnvironmentAuthInvalidError,
  EnvironmentId,
  type AuthBrowserSessionResult,
  type AuthCreatePairingCredentialInput,
  type AuthSessionState,
  type DesktopBridge,
} from "@cp/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import { HttpClientError, HttpClientRequest, HttpClientResponse } from "effect/unstable/http";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { installEnvironmentHttpTest } from "../test/environmentHttpTest";
import { __setPrimaryHttpRunnerForTests, type PrimaryHttpEffectRunner } from "./lib/runtime";

type TestWindow = {
  location: URL;
  history: {
    replaceState: (_data: unknown, _unused: string, url: string) => void;
  };
  desktopBridge?: DesktopBridge;
};

const LOOPBACK_AUTH = {
  policy: "loopback-browser",
  bootstrapMethods: ["one-time-token"],
  sessionMethods: ["browser-session-cookie"],
  sessionCookieName: "t3_session",
} as const;

const DESKTOP_AUTH = {
  policy: "desktop-managed-local",
  bootstrapMethods: ["desktop-bootstrap"],
  sessionMethods: ["browser-session-cookie"],
  sessionCookieName: "t3_session",
} as const;

const SESSION_EXPIRES_AT = DateTime.makeUnsafe("2026-04-05T00:00:00.000Z");
const unauthenticatedSession = (auth: AuthSessionState["auth"]): AuthSessionState => ({
  authenticated: false,
  auth,
});

const authenticatedSession = (auth: AuthSessionState["auth"]): AuthSessionState => ({
  authenticated: true,
  auth,
  sessionMethod: "browser-session-cookie",
  expiresAt: SESSION_EXPIRES_AT,
});

const browserSession = (scopes: AuthBrowserSessionResult["scopes"]): AuthBrowserSessionResult => ({
  authenticated: true,
  scopes,
  sessionMethod: "browser-session-cookie",
  expiresAt: SESSION_EXPIRES_AT,
});

function installTestBrowser(url: string) {
  const testWindow: TestWindow = {
    location: new URL(url),
    history: {
      replaceState: (_data, _unused, nextUrl) => {
        testWindow.location = new URL(nextUrl, testWindow.location.href);
      },
    },
  };

  vi.stubGlobal("window", testWindow);
  vi.stubGlobal("document", { title: "Control Plane" });

  return testWindow;
}

function installDesktopBootstrap() {
  const testWindow = installTestBrowser("http://localhost/");
  testWindow.desktopBridge = {
    getLocalEnvironmentBootstraps: () => [
      {
        id: "primary",
        label: "Local environment",
        httpBaseUrl: "http://localhost:3773",
        wsBaseUrl: "ws://localhost:3773",
        bootstrapToken: "desktop-bootstrap-token",
      },
    ],
  } as unknown as DesktopBridge;
}

const unreachable = () =>
  new HttpClientError.HttpClientError({
    reason: new HttpClientError.TransportError({
      request: HttpClientRequest.get("http://localhost/api/auth/session"),
      cause: new TypeError("Failed to fetch"),
    }),
  });

function sequence<A>(...values: ReadonlyArray<A>) {
  let index = 0;
  return () => values[Math.min(index++, values.length - 1)]!;
}

let disposeHttpTest: (() => Promise<void>) | undefined;

async function installAuthApi(input: {
  readonly session?: () => AuthSessionState;
  readonly browserSession?: (
    credential: string,
  ) => Effect.Effect<AuthBrowserSessionResult, EnvironmentAuthInvalidError>;
  readonly pairingCredential?: (payload: AuthCreatePairingCredentialInput) => Effect.Effect<{
    readonly id: string;
    readonly credential: string;
    readonly label?: string;
    readonly expiresAt: DateTime.Utc;
  }>;
}) {
  const testApi = await installEnvironmentHttpTest({
    ...(input.session ? { session: () => Effect.succeed(input.session!()) } : {}),
    ...(input.browserSession
      ? { browserSession: (payload) => input.browserSession!(payload.credential) }
      : {}),
    ...(input.pairingCredential
      ? { pairingCredential: (payload) => input.pairingCredential!(payload) }
      : {}),
  });
  disposeHttpTest = testApi.dispose;
  return testApi;
}

describe("resolveInitialServerAuthGateState", () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    vi.useRealTimers();
    installTestBrowser("http://localhost/");
  });

  afterEach(async () => {
    await disposeHttpTest?.();
    disposeHttpTest = undefined;
    const { __resetServerAuthBootstrapForTests } = await import("./environments/primary");
    __resetServerAuthBootstrapForTests();
    const { __resetStartupRecoveryForTests } =
      await import("./environments/primary/startupRecovery");
    __resetStartupRecoveryForTests();
    __setPrimaryHttpRunnerForTests();
    vi.unstubAllEnvs();
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it("reuses an in-flight silent bootstrap attempt", async () => {
    const nextSession = sequence(
      unauthenticatedSession(DESKTOP_AUTH),
      authenticatedSession(DESKTOP_AUTH),
    );
    const testApi = await installAuthApi({
      session: nextSession,
      browserSession: () => Effect.succeed(browserSession(["orchestration:read", "access:write"])),
    });

    const testWindow = installTestBrowser("http://localhost/");
    testWindow.desktopBridge = {
      getLocalEnvironmentBootstraps: () => [
        {
          id: "primary",
          label: "Windows",
          httpBaseUrl: "http://localhost:3773",
          wsBaseUrl: "ws://localhost:3773",
          bootstrapToken: "desktop-bootstrap-token",
        },
      ],
    } as unknown as DesktopBridge;

    const { resolveInitialServerAuthGateState } = await import("./environments/primary");

    await Promise.all([resolveInitialServerAuthGateState(), resolveInitialServerAuthGateState()]);

    expect(testApi.calls.session).toBe(2);
    expect(testApi.calls.browserSession).toEqual([{ credential: "desktop-bootstrap-token" }]);
  });

  it("treats the sign-in as ended only when the server says so", async () => {
    const { hasPrimarySession } = await import("./environments/primary/auth");
    const nextSession = sequence(
      authenticatedSession(LOOPBACK_AUTH),
      unauthenticatedSession(LOOPBACK_AUTH),
    );
    await installAuthApi({ session: nextSession });
    await expect(hasPrimarySession()).resolves.toBe(true);
    await expect(hasPrimarySession()).resolves.toBe(false);

    await disposeHttpTest?.();
    const failing = await installEnvironmentHttpTest({ session: () => Effect.die("starting") });
    disposeHttpTest = failing.dispose;
    await expect(hasPrimarySession()).resolves.toBe(true);
    expect(failing.calls.session).toBe(1);

    __setPrimaryHttpRunnerForTests(() => Promise.reject(new Error("connection refused")));
    await expect(hasPrimarySession()).resolves.toBe(true);
  });

  it("uses https urls when the primary environment uses wss", async () => {
    await installAuthApi({ session: () => unauthenticatedSession(LOOPBACK_AUTH) });
    vi.stubEnv("VITE_HTTP_URL", "https://remote.example.com");
    vi.stubEnv("VITE_WS_URL", "wss://remote.example.com");

    const { resolveInitialServerAuthGateState, resolvePrimaryEnvironmentHttpUrl } =
      await import("./environments/primary");

    await expect(resolveInitialServerAuthGateState()).resolves.toEqual({
      status: "requires-auth",
      auth: LOOPBACK_AUTH,
    });
    expect(resolvePrimaryEnvironmentHttpUrl("/api/auth/session")).toBe(
      "https://remote.example.com/api/auth/session",
    );
  });

  it("uses the current origin as an auth proxy base for local dev environments", async () => {
    await installAuthApi({ session: () => unauthenticatedSession(LOOPBACK_AUTH) });
    installTestBrowser("http://localhost:5735/");

    const { resolveInitialServerAuthGateState, resolvePrimaryEnvironmentHttpUrl } =
      await import("./environments/primary");

    await expect(resolveInitialServerAuthGateState()).resolves.toEqual({
      status: "requires-auth",
      auth: LOOPBACK_AUTH,
    });
    expect(resolvePrimaryEnvironmentHttpUrl("/api/auth/session")).toBe(
      "http://localhost:5735/api/auth/session",
    );
  });

  it("uses the vite proxy for desktop-managed loopback auth requests during local dev", async () => {
    await installAuthApi({ session: () => unauthenticatedSession(DESKTOP_AUTH) });
    vi.stubEnv("VITE_DEV_SERVER_URL", "http://127.0.0.1:5733");

    const testWindow = installTestBrowser("http://127.0.0.1:5733/");
    testWindow.desktopBridge = {
      getLocalEnvironmentBootstraps: () => [
        {
          id: "primary",
          label: "Windows",
          httpBaseUrl: "http://127.0.0.1:3773",
          wsBaseUrl: "ws://127.0.0.1:3773",
        },
      ],
    } as unknown as DesktopBridge;

    const { resolveInitialServerAuthGateState, resolvePrimaryEnvironmentHttpUrl } =
      await import("./environments/primary");

    await expect(resolveInitialServerAuthGateState()).resolves.toEqual({
      status: "requires-auth",
      auth: DESKTOP_AUTH,
    });
    expect(resolvePrimaryEnvironmentHttpUrl("/api/auth/session")).toBe(
      "http://127.0.0.1:5733/api/auth/session",
    );
  });

  it("returns a requires-auth state instead of throwing when no bootstrap credential exists", async () => {
    await installAuthApi({ session: () => unauthenticatedSession(LOOPBACK_AUTH) });
    const { resolveInitialServerAuthGateState } = await import("./environments/primary");

    await expect(resolveInitialServerAuthGateState()).resolves.toEqual({
      status: "requires-auth",
      auth: LOOPBACK_AUTH,
    });
  });

  it("retries transient auth session bootstrap failures after restart", async () => {
    vi.useFakeTimers();
    let attempts = 0;
    const request = HttpClientRequest.get("http://localhost/api/auth/session");
    const response = HttpClientResponse.fromWeb(
      request,
      new Response("Bad Gateway", { status: 502 }),
    );
    const runner: PrimaryHttpEffectRunner = async <A>() => {
      attempts += 1;
      if (attempts < 4) {
        throw new HttpClientError.HttpClientError({
          reason: new HttpClientError.StatusCodeError({ request, response }),
        });
      }
      return unauthenticatedSession(LOOPBACK_AUTH) as A;
    };
    __setPrimaryHttpRunnerForTests(runner);

    const { resolveInitialServerAuthGateState } = await import("./environments/primary");

    const gateStatePromise = resolveInitialServerAuthGateState();
    await vi.advanceTimersByTimeAsync(2_000);

    await expect(gateStatePromise).resolves.toEqual({
      status: "requires-auth",
      auth: LOOPBACK_AUTH,
    });
    expect(attempts).toBe(4);
  });

  it("keeps trying while the server cannot be reached at startup", async () => {
    vi.useFakeTimers();
    let attempts = 0;
    __setPrimaryHttpRunnerForTests(async <A>() => {
      attempts += 1;
      if (attempts < 4) throw unreachable();
      return authenticatedSession(LOOPBACK_AUTH) as A;
    });
    const { resolveInitialServerAuthGateState } = await import("./environments/primary");

    const gateStatePromise = resolveInitialServerAuthGateState();
    await vi.advanceTimersByTimeAsync(2_000);

    await expect(gateStatePromise).resolves.toEqual({ status: "authenticated" });
    expect(attempts).toBe(4);
  });

  it("gives up on one session check only when it was sent with a limit", async () => {
    await installAuthApi({ session: () => authenticatedSession(LOOPBACK_AUTH) });
    const { requestSessionState } = await import("./environments/primary/auth");
    await expect(requestSessionState({ limitMs: 10_000 })).resolves.toMatchObject({
      authenticated: true,
    });

    await disposeHttpTest?.();
    const silent = await installEnvironmentHttpTest({ session: () => Effect.never });
    disposeHttpTest = silent.dispose;
    vi.useFakeTimers();
    const limited = vi.fn();
    const unlimited = vi.fn();
    void requestSessionState({ limitMs: 10_000 }).catch(limited);
    void requestSessionState().catch(unlimited);
    await vi.advanceTimersByTimeAsync(9_000);
    expect(limited).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(limited).toHaveBeenCalledTimes(1);
    expect(unlimited).not.toHaveBeenCalled();
  });

  it("asks less often once the server has been away for two seconds", async () => {
    vi.useFakeTimers();
    let requests = 0;
    __setPrimaryHttpRunnerForTests((() => {
      requests += 1;
      return Promise.reject(unreachable());
    }) as PrimaryHttpEffectRunner);
    const { fetchSessionState } = await import("./environments/primary/auth");

    const failed = fetchSessionState().catch((error: unknown) => error);
    await vi.advanceTimersByTimeAsync(2_000);
    expect(requests).toBe(5);
    await vi.advanceTimersByTimeAsync(30_000);
    expect(requests).toBe(12);
    await failed;
  });

  it("does not call the desktop signed out when the server goes away during sign-in", async () => {
    vi.useFakeTimers();
    installDesktopBootstrap();
    let calls = 0;
    __setPrimaryHttpRunnerForTests(async <A>() => {
      calls += 1;
      if (calls > 1) throw unreachable();
      return unauthenticatedSession(DESKTOP_AUTH) as A;
    });
    const { resolveInitialServerAuthGateState } = await import("./environments/primary");

    const outcome = resolveInitialServerAuthGateState().then(
      (state) => state,
      (error: unknown) => error,
    );
    await vi.advanceTimersByTimeAsync(16_000);

    expect(await outcome).toMatchObject({ operation: "exchange-bootstrap-credential" });
  });

  it("recovers a failed startup once the server answers again", async () => {
    vi.useFakeTimers();
    let reachable = false;
    __setPrimaryHttpRunnerForTests(async <A>() => {
      if (!reachable) throw unreachable();
      return authenticatedSession(LOOPBACK_AUTH) as A;
    });
    const { resolveInitialServerAuthGateState } = await import("./environments/primary");
    const { recoverWhenServerAnswers } = await import("./environments/primary/startupRecovery");

    const failed = resolveInitialServerAuthGateState().then(
      () => null,
      (error: unknown) => error,
    );
    await vi.advanceTimersByTimeAsync(16_000);
    const error = await failed;
    expect(error).toMatchObject({ operation: "fetch-session-state" });

    const onAnswer = vi.fn();
    const onCancelled = vi.fn();
    recoverWhenServerAnswers(error, onAnswer);
    recoverWhenServerAnswers(error, onCancelled)();
    await vi.advanceTimersByTimeAsync(40_000);
    expect(onAnswer).not.toHaveBeenCalled();

    reachable = true;
    await vi.advanceTimersByTimeAsync(5_000);
    expect(onAnswer).toHaveBeenCalledTimes(1);
    expect(onCancelled).not.toHaveBeenCalled();
  });

  it("keeps content from an earlier sign-in hidden after startup recovers", async () => {
    vi.useFakeTimers();
    let reachable = false;
    __setPrimaryHttpRunnerForTests(async <A>() => {
      if (!reachable) throw unreachable();
      return authenticatedSession(LOOPBACK_AUTH) as A;
    });
    const { resolveInitialServerAuthGateState } = await import("./environments/primary");
    const { recoverWhenServerAnswers } = await import("./environments/primary/startupRecovery");
    const { createSignInMark, openSaved, sealSaved } =
      await import("./environments/primary/signInMark");
    const { createStartupCheck } = await import("./environments/primary/startupCheck");
    const { rememberPrimary } = await import("./environments/primary/rememberedPrimary");

    const values = new Map<string, string>();
    const storage = {
      getItem: (key: string) => values.get(key) ?? null,
      setItem: (key: string, value: string) => void values.set(key, value),
      removeItem: (key: string) => void values.delete(key),
    };
    const server = "http://localhost/";
    const home = { environmentId: EnvironmentId.make("env-home"), label: "Home" };
    const load = () => {
      const mark = createSignInMark(() => storage);
      const phases: string[] = [];
      const check = createStartupCheck({
        storage: () => storage,
        signIn: mark.page,
        checkSignIn: resolveInitialServerAuthGateState,
        checkIdentity: () => Promise.resolve(home),
        isRefusal: () => false,
        publish: (state) => phases.push(state.phase),
      });
      return { mark, check, phases };
    };

    // The earlier sign-in saved content, then this browser paired anew.
    const earlier = load();
    const saved = sealSaved(earlier.mark.page, "earlier chat");
    rememberPrimary(storage, { server, ...home, signIn: earlier.mark.page });
    earlier.mark.begin().accepted();

    const page = load();
    expect(page.check.begin(server)).toBe(false);
    const failed = resolveInitialServerAuthGateState().catch((error: unknown) => error);
    await vi.advanceTimersByTimeAsync(20_000);

    // Startup runs again after recovery, the same way the root route does it.
    let restarted: Promise<void> | undefined;
    recoverWhenServerAnswers(await failed, () => {
      expect(page.check.begin(server)).toBe(false);
      restarted = resolveInitialServerAuthGateState().then((state) => {
        page.check.signInChecked(state);
        page.check.identified(server, home);
      });
    });
    reachable = true;
    await vi.advanceTimersByTimeAsync(5_000);
    expect(restarted).toBeDefined();
    await restarted;

    expect(page.phases).toEqual([]);
    expect(openSaved(page.mark.page, saved)).toBeNull();
    // The next load starts from what the new sign-in saves, and still not from the old.
    const next = load();
    expect(next.check.begin(server)).toBe(true);
    expect(openSaved(next.mark.page, sealSaved(page.mark.page, "new chat"))).toBe("new chat");
    expect(openSaved(next.mark.page, saved)).toBeNull();
    await vi.advanceTimersByTimeAsync(0);
  });

  describe("recovery from a server that takes requests without answering", () => {
    type Request = { readonly answer: (value: unknown) => void };

    async function startRecovery() {
      vi.useFakeTimers();
      const requests: Request[] = [];
      __setPrimaryHttpRunnerForTests(
        <A>() =>
          new Promise<A>((resolve) => {
            requests.push({ answer: (value) => resolve(value as A) });
          }),
      );
      const { onLateStartupRefusal, PrimaryEnvironmentRequestError } =
        await import("./environments/primary/auth");
      const { recoverWhenServerAnswers } = await import("./environments/primary/startupRecovery");
      const onLateRefusal = vi.fn();
      onLateStartupRefusal(onLateRefusal);
      const onAnswer = vi.fn();
      const error = PrimaryEnvironmentRequestError.fromCause({
        operation: "fetch-session-state",
        cause: unreachable(),
      });
      const cancel = recoverWhenServerAnswers(error, onAnswer);
      await vi.advanceTimersByTimeAsync(1_000);
      expect(requests).toHaveLength(1);
      return { requests, onAnswer, onLateRefusal, cancel };
    }

    afterEach(async () => {
      const { onLateStartupRefusal } = await import("./environments/primary/auth");
      onLateStartupRefusal(() => {});
    });

    it("asks again, and starts again once the repeat is answered", async () => {
      const { requests, onAnswer } = await startRecovery();
      await vi.advanceTimersByTimeAsync(10_000);
      expect(requests).toHaveLength(2);
      requests[1]!.answer(authenticatedSession(LOOPBACK_AUTH));
      await vi.advanceTimersByTimeAsync(0);
      expect(onAnswer).toHaveBeenCalledTimes(1);
    });

    it("starts again on a late answer to the first request", async () => {
      const { requests, onAnswer } = await startRecovery();
      await vi.advanceTimersByTimeAsync(15_000);
      expect(requests).toHaveLength(2);
      requests[0]!.answer(authenticatedSession(LOOPBACK_AUTH));
      await vi.advanceTimersByTimeAsync(0);
      expect(onAnswer).toHaveBeenCalledTimes(1);
    });

    it("reports a late refusal after the repeat was accepted", async () => {
      const { requests, onAnswer, onLateRefusal } = await startRecovery();
      await vi.advanceTimersByTimeAsync(10_000);
      requests[1]!.answer(authenticatedSession(LOOPBACK_AUTH));
      await vi.advanceTimersByTimeAsync(0);
      requests[0]!.answer(unauthenticatedSession(LOOPBACK_AUTH));
      await vi.advanceTimersByTimeAsync(0);
      expect(onLateRefusal).toHaveBeenCalledTimes(1);
      expect(onAnswer).toHaveBeenCalledTimes(1);
    });

    it("sends no repeat once cancelled", async () => {
      const { requests, onAnswer, cancel } = await startRecovery();
      cancel();
      await vi.advanceTimersByTimeAsync(120_000);
      expect(requests).toHaveLength(1);
      expect(onAnswer).not.toHaveBeenCalled();
    });

    it("reports a late refusal of the check right after pairing", async () => {
      const { requests, onLateRefusal, cancel } = await startRecovery();
      cancel();
      const { submitServerAuthCredential } = await import("./environments/primary");
      const paired = submitServerAuthCredential("code");
      requests.at(-1)!.answer(browserSession([]));
      await vi.advanceTimersByTimeAsync(10_000);
      const [first, repeat] = requests.slice(-2);
      repeat!.answer(authenticatedSession(LOOPBACK_AUTH));
      await paired;
      expect(onLateRefusal).not.toHaveBeenCalled();

      first!.answer(unauthenticatedSession(LOOPBACK_AUTH));
      await vi.advanceTimersByTimeAsync(0);
      expect(onLateRefusal).toHaveBeenCalledTimes(1);
    });

    it("does not count a refusal from before the desktop signed in again", async () => {
      const { requests, onLateRefusal, cancel } = await startRecovery();
      cancel();
      installDesktopBootstrap();
      const { resolveInitialServerAuthGateState } = await import("./environments/primary");
      const started = resolveInitialServerAuthGateState();
      for (const answer of [
        unauthenticatedSession(DESKTOP_AUTH),
        browserSession([]),
        authenticatedSession(DESKTOP_AUTH),
      ]) {
        requests.at(-1)!.answer(answer);
        await vi.advanceTimersByTimeAsync(0);
      }
      await expect(started).resolves.toEqual({ status: "authenticated" });

      requests[0]!.answer(unauthenticatedSession(DESKTOP_AUTH));
      await vi.advanceTimersByTimeAsync(0);
      expect(onLateRefusal).not.toHaveBeenCalled();
    });
  });

  it("stops asking the server as soon as recovery is cancelled", async () => {
    vi.useFakeTimers();
    let requests = 0;
    __setPrimaryHttpRunnerForTests(async () => {
      requests += 1;
      throw unreachable();
    });
    const { recoverWhenServerAnswers } = await import("./environments/primary/startupRecovery");
    const { requestSessionState } = await import("./environments/primary/auth");
    const error = await requestSessionState().catch((failure: unknown) => failure);

    const cancel = recoverWhenServerAnswers(error, vi.fn());
    // After 1, 3, 7, 12 and 17 seconds, on top of the request above.
    await vi.advanceTimersByTimeAsync(20_000);
    expect(requests).toBe(6);
    cancel();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(requests).toBe(6);
  });

  it.each([
    new TypeError("Cannot read properties of undefined"),
    new TypeError("Failed to fetch dynamically imported module"),
    new DOMException("aborted", "AbortError"),
  ])("leaves the error page alone after a crash: $message", async (crash) => {
    vi.useFakeTimers();
    let requests = 0;
    __setPrimaryHttpRunnerForTests(async <A>() => {
      requests += 1;
      return authenticatedSession(LOOPBACK_AUTH) as A;
    });
    const { recoverWhenServerAnswers } = await import("./environments/primary/startupRecovery");

    const onAnswer = vi.fn();
    recoverWhenServerAnswers(crash, onAnswer);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(onAnswer).not.toHaveBeenCalled();
    expect(requests).toBe(0);
  });

  it("stops restarting when the app keeps failing against a server that answers", async () => {
    vi.useFakeTimers();
    let requests = 0;
    __setPrimaryHttpRunnerForTests(async <A>() => {
      requests += 1;
      return authenticatedSession(LOOPBACK_AUTH) as A;
    });
    const { PrimaryEnvironmentRequestError } = await import("./environments/primary/auth");
    const { recoverWhenServerAnswers } = await import("./environments/primary/startupRecovery");

    // Like the error page: every restart fails again with a lost connection.
    let restarts = 0;
    const showErrorPage = () => {
      const error = PrimaryEnvironmentRequestError.fromCause({
        operation: "fetch-session-state",
        cause: unreachable(),
      });
      recoverWhenServerAnswers(error, () => {
        restarts += 1;
        showErrorPage();
      });
    };
    showErrorPage();
    await vi.advanceTimersByTimeAsync(600_000);
    expect(restarts).toBe(3);
    expect(requests).toBe(3);
  });

  it("sends a pairing code only once when no response comes back", async () => {
    vi.useFakeTimers();
    installTestBrowser("http://localhost/pair");
    let sent = 0;
    __setPrimaryHttpRunnerForTests(async () => {
      sent += 1;
      throw unreachable();
    });
    const { submitServerAuthCredential } = await import("./environments/primary");

    const failure = submitServerAuthCredential("one-time-code").catch((error: unknown) => error);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(await failure).toMatchObject({ operation: "exchange-bootstrap-credential" });
    expect(sent).toBe(1);
  });

  it("does not retry a startup error the server decided", async () => {
    vi.useFakeTimers();
    let attempts = 0;
    const request = HttpClientRequest.get("http://localhost/api/auth/session");
    __setPrimaryHttpRunnerForTests(async () => {
      attempts += 1;
      throw new HttpClientError.HttpClientError({
        reason: new HttpClientError.StatusCodeError({
          request,
          response: HttpClientResponse.fromWeb(request, new Response("", { status: 500 })),
        }),
      });
    });
    const { resolveInitialServerAuthGateState } = await import("./environments/primary");
    const { recoverWhenServerAnswers } = await import("./environments/primary/startupRecovery");

    const error = await resolveInitialServerAuthGateState().catch((failure: unknown) => failure);
    const onAnswer = vi.fn();
    recoverWhenServerAnswers(error, onAnswer);
    await vi.advanceTimersByTimeAsync(20_000);

    expect(attempts).toBe(1);
    expect(onAnswer).not.toHaveBeenCalled();
  });

  it("takes a pairing token from the location hash and strips it immediately", async () => {
    const testWindow = installTestBrowser("http://localhost/#token=pairing-token");
    const { takePairingTokenFromUrl } = await import("./environments/primary");

    expect(takePairingTokenFromUrl()).toBe("pairing-token");
    expect(testWindow.location.hash).toBe("");
    expect(testWindow.location.searchParams.get("token")).toBeNull();
  });

  it("accepts query-string pairing tokens as a backward-compatible fallback", async () => {
    const testWindow = installTestBrowser("http://localhost/?token=pairing-token");
    const { takePairingTokenFromUrl } = await import("./environments/primary");

    expect(takePairingTokenFromUrl()).toBe("pairing-token");
    expect(testWindow.location.searchParams.get("token")).toBeNull();
  });

  it("allows manual token submission after the initial auth check requires pairing", async () => {
    const nextSession = sequence(
      unauthenticatedSession(LOOPBACK_AUTH),
      authenticatedSession(LOOPBACK_AUTH),
    );
    const testApi = await installAuthApi({
      session: nextSession,
      browserSession: () => Effect.succeed(browserSession(["orchestration:read"])),
    });
    const { resolveInitialServerAuthGateState, submitServerAuthCredential } =
      await import("./environments/primary");

    await expect(resolveInitialServerAuthGateState()).resolves.toEqual({
      status: "requires-auth",
      auth: LOOPBACK_AUTH,
    });
    await expect(submitServerAuthCredential("retry-token")).resolves.toBeUndefined();
    await expect(resolveInitialServerAuthGateState()).resolves.toEqual({
      status: "authenticated",
    });
    expect(testApi.calls.browserSession).toEqual([{ credential: "retry-token" }]);
    expect(testApi.calls.session).toBe(2);
  });

  it("keeps manual token submission pending until the session is authenticated", async () => {
    vi.useFakeTimers();
    let authenticated = false;
    let settled = false;
    try {
      const testApi = await installAuthApi({
        session: () =>
          authenticated
            ? authenticatedSession(LOOPBACK_AUTH)
            : unauthenticatedSession(LOOPBACK_AUTH),
        browserSession: () => Effect.succeed(browserSession(["orchestration:read"])),
      });
      const { submitServerAuthCredential } = await import("./environments/primary");

      const submission = submitServerAuthCredential("retry-token").finally(() => {
        settled = true;
      });
      await vi.advanceTimersByTimeAsync(0);

      expect(testApi.calls.browserSession).toEqual([{ credential: "retry-token" }]);
      expect(testApi.calls.session).toBe(1);
      expect(settled).toBe(false);

      authenticated = true;
      await vi.advanceTimersByTimeAsync(100);
      await expect(submission).resolves.toBeUndefined();
      expect(testApi.calls.session).toBe(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it("fails manual token submission when the session is not established", async () => {
    vi.useFakeTimers();
    try {
      const testApi = await installAuthApi({
        session: () => unauthenticatedSession(LOOPBACK_AUTH),
        browserSession: () => Effect.succeed(browserSession(["orchestration:read"])),
      });
      const { PrimaryEnvironmentAuthSessionTimeoutError, submitServerAuthCredential } =
        await import("./environments/primary/auth");

      const submission = submitServerAuthCredential("retry-token");
      const failure = submission.then(
        () => null,
        (error: unknown) => error,
      );
      await vi.advanceTimersByTimeAsync(2_000);

      await expect(failure).resolves.toBeInstanceOf(PrimaryEnvironmentAuthSessionTimeoutError);
      expect(testApi.calls.browserSession).toEqual([{ credential: "retry-token" }]);
      expect(testApi.calls.session).toBeGreaterThan(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it("rejects a blank pairing token with a structured validation error", async () => {
    const { PrimaryEnvironmentPairingCredentialRequiredError, submitServerAuthCredential } =
      await import("./environments/primary/auth");

    const error = await submitServerAuthCredential("   ").then(
      () => null,
      (failure: unknown) => failure,
    );

    expect(error).toBeInstanceOf(PrimaryEnvironmentPairingCredentialRequiredError);
    expect(error).toMatchObject({
      _tag: "PrimaryEnvironmentPairingCredentialRequiredError",
      providedLength: 3,
      message: "Enter a pairing token to continue.",
    });
  });

  it("surfaces a friendly error message when an invalid pairing token is submitted", async () => {
    const cause = new EnvironmentAuthInvalidError({
      code: "auth_invalid",
      reason: "invalid_credential",
      traceId: "trace-invalid-credential",
    });
    const testApi = await installAuthApi({
      browserSession: () => Effect.fail(cause),
    });

    const { isPrimaryEnvironmentPairingCredentialRejectedError, submitServerAuthCredential } =
      await import("./environments/primary");

    const error = await submitServerAuthCredential("bad-token").then(
      () => null,
      (failure: unknown) => failure,
    );
    expect(error).toMatchObject({
      _tag: "PrimaryEnvironmentPairingCredentialRejectedError",
      providedLength: 9,
      message: "Invalid pairing token. Check the token and try again.",
    });
    expect(isPrimaryEnvironmentPairingCredentialRejectedError(error)).toBe(true);
    if (!isPrimaryEnvironmentPairingCredentialRejectedError(error)) {
      throw new Error("Expected a structured rejected pairing credential error.");
    }
    expect(error.cause).toMatchObject({
      _tag: "EnvironmentAuthInvalidError",
      code: "auth_invalid",
      reason: "invalid_credential",
      traceId: "trace-invalid-credential",
    });
    expect(testApi.calls.browserSession).toEqual([{ credential: "bad-token" }]);
  });

  it("derives primary request messages from structural request context", async () => {
    const cause = new Error("private transport detail");
    const { PrimaryEnvironmentRequestError } = await import("./environments/primary");
    const error = PrimaryEnvironmentRequestError.fromCause({
      operation: "list-pairing-links",
      cause,
    });

    expect(error.status).toBe(500);
    expect(error.cause).toBe(cause);
    expect(error.message).toBe(
      "Primary environment request failed during list-pairing-links (HTTP 500).",
    );
    expect(error.message).not.toContain(cause.message);
  });

  it("waits for the authenticated session to become observable after silent desktop bootstrap", async () => {
    vi.useFakeTimers();
    const nextSession = sequence(
      unauthenticatedSession(DESKTOP_AUTH),
      unauthenticatedSession(DESKTOP_AUTH),
      authenticatedSession(DESKTOP_AUTH),
    );
    const testApi = await installAuthApi({
      session: nextSession,
      browserSession: () => Effect.succeed(browserSession(["orchestration:read", "access:write"])),
    });

    const testWindow = installTestBrowser("http://localhost/");
    testWindow.desktopBridge = {
      getLocalEnvironmentBootstraps: () => [
        {
          id: "primary",
          label: "Windows",
          httpBaseUrl: "http://localhost:3773",
          wsBaseUrl: "ws://localhost:3773",
          bootstrapToken: "desktop-bootstrap-token",
        },
      ],
    } as unknown as DesktopBridge;

    const { resolveInitialServerAuthGateState } = await import("./environments/primary");

    const gateStatePromise = resolveInitialServerAuthGateState();
    await vi.advanceTimersByTimeAsync(100);

    await expect(gateStatePromise).resolves.toEqual({ status: "authenticated" });
    expect(testApi.calls.session).toBe(3);
  });

  it("preserves the timeout message when a bootstrapped session never becomes observable", async () => {
    vi.useFakeTimers();
    const testApi = await installAuthApi({
      session: () => unauthenticatedSession(DESKTOP_AUTH),
      browserSession: () => Effect.succeed(browserSession(["orchestration:read", "access:write"])),
    });

    installDesktopBootstrap();

    const { resolveInitialServerAuthGateState } = await import("./environments/primary");

    const gateStatePromise = resolveInitialServerAuthGateState();
    await vi.advanceTimersByTimeAsync(2_000);

    await expect(gateStatePromise).resolves.toEqual({
      status: "requires-auth",
      auth: DESKTOP_AUTH,
      errorMessage: "Timed out waiting for authenticated session after bootstrap.",
    });
    expect(testApi.calls.browserSession).toEqual([{ credential: "desktop-bootstrap-token" }]);
  });

  it("memoizes the authenticated gate state after the first successful read", async () => {
    const testApi = await installAuthApi({
      session: sequence(authenticatedSession(LOOPBACK_AUTH), unauthenticatedSession(LOOPBACK_AUTH)),
    });
    const { resolveInitialServerAuthGateState } = await import("./environments/primary");

    await expect(resolveInitialServerAuthGateState()).resolves.toEqual({
      status: "authenticated",
    });
    await expect(resolveInitialServerAuthGateState()).resolves.toEqual({
      status: "authenticated",
    });
    expect(testApi.calls.session).toBe(1);
  });

  it("exchanges a URL token when the browser already has a session", async () => {
    const testApi = await installAuthApi({
      session: () => authenticatedSession(LOOPBACK_AUTH),
      browserSession: () => Effect.succeed(browserSession(["orchestration:read", "access:write"])),
    });
    const testWindow = installTestBrowser("http://localhost/#token=reusable-token");
    const { resolveInitialServerAuthGateState } = await import("./environments/primary");

    await expect(resolveInitialServerAuthGateState()).resolves.toEqual({
      status: "authenticated",
    });

    expect(testApi.calls.browserSession).toEqual([{ credential: "reusable-token" }]);
    expect(testWindow.location.hash).toBe("");
  });

  it("exchanges an explicit pair link after caching an authenticated state", async () => {
    const testApi = await installAuthApi({
      session: () => authenticatedSession(LOOPBACK_AUTH),
      browserSession: () => Effect.succeed(browserSession(["orchestration:read", "access:write"])),
    });
    const testWindow = installTestBrowser("http://localhost/");
    const { resolveInitialServerAuthGateState } = await import("./environments/primary");

    await expect(resolveInitialServerAuthGateState()).resolves.toEqual({
      status: "authenticated",
    });
    testWindow.location = new URL("http://localhost/pair#token=reusable-token");

    await Promise.all([resolveInitialServerAuthGateState(), resolveInitialServerAuthGateState()]);

    expect(testApi.calls.browserSession).toEqual([{ credential: "reusable-token" }]);
    expect(testApi.calls.session).toBe(3);
  });

  it("makes later callers wait for a URL token that arrives during bootstrap", async () => {
    let releaseExchange!: () => void;
    const exchangeRelease = new Promise<void>((resolve) => {
      releaseExchange = resolve;
    });
    let markExchangeStarted!: () => void;
    const exchangeStarted = new Promise<void>((resolve) => {
      markExchangeStarted = resolve;
    });
    const nextSession = sequence(
      authenticatedSession(LOOPBACK_AUTH),
      authenticatedSession(LOOPBACK_AUTH),
    );
    const testApi = await installAuthApi({
      session: nextSession,
      browserSession: () => {
        markExchangeStarted();
        return Effect.promise(() => exchangeRelease).pipe(
          Effect.andThen(
            Effect.fail(
              new EnvironmentAuthInvalidError({
                code: "auth_invalid",
                reason: "invalid_credential",
                traceId: "trace-rejected-queued-credential",
              }),
            ),
          ),
        );
      },
    });
    const testWindow = installTestBrowser("http://localhost/");
    const { resolveInitialServerAuthGateState } = await import("./environments/primary");

    const initialBootstrap = resolveInitialServerAuthGateState();
    testWindow.location = new URL("http://localhost/pair#token=reusable-token");
    const explicitPairing = resolveInitialServerAuthGateState();
    const laterCaller = resolveInitialServerAuthGateState();
    let laterCallerSettled = false;
    void laterCaller.then(() => {
      laterCallerSettled = true;
    });

    try {
      await expect(initialBootstrap).resolves.toEqual({ status: "authenticated" });
      await exchangeStarted;
      expect(laterCallerSettled).toBe(false);
    } finally {
      releaseExchange();
    }

    const rejectedState = {
      status: "requires-auth",
      auth: LOOPBACK_AUTH,
      errorMessage: "Invalid pairing token. Check the token and try again.",
    } as const;
    await expect(explicitPairing).resolves.toEqual(rejectedState);
    await expect(laterCaller).resolves.toEqual(rejectedState);
    expect(testApi.calls.browserSession).toEqual([{ credential: "reusable-token" }]);
    expect(testApi.calls.session).toBe(2);
  });

  it("does not exchange a token during an ordinary authenticated load", async () => {
    const testApi = await installAuthApi({
      session: () => authenticatedSession(LOOPBACK_AUTH),
      browserSession: () => Effect.succeed(browserSession(["orchestration:read"])),
    });
    const { resolveInitialServerAuthGateState } = await import("./environments/primary");

    await expect(resolveInitialServerAuthGateState()).resolves.toEqual({
      status: "authenticated",
    });

    expect(testApi.calls.browserSession).toEqual([]);
  });

  it("changes the sign-in mark for a new pairing, but not when the code is refused", async () => {
    let outcome: "accept" | "refuse" = "refuse";
    await installAuthApi({
      session: () => authenticatedSession(LOOPBACK_AUTH),
      browserSession: () =>
        outcome === "accept"
          ? Effect.succeed(browserSession(["orchestration:read", "access:write"]))
          : Effect.fail(
              new EnvironmentAuthInvalidError({
                code: "auth_invalid",
                reason: "invalid_credential",
                traceId: "trace-mark",
              }),
            ),
    });
    installTestBrowser("http://localhost/pair");
    const { submitServerAuthCredential } = await import("./environments/primary");
    const { signInMark } = await import("./environments/primary/signInMark");

    const accepted = vi.fn();
    const refused = vi.fn();
    const begin = vi.spyOn(signInMark, "begin").mockReturnValue({ accepted, refused });

    await expect(submitServerAuthCredential("wrong")).rejects.toThrow("Invalid pairing token");
    expect([begin, refused, accepted].map((call) => call.mock.calls.length)).toEqual([1, 1, 0]);

    outcome = "accept";
    await submitServerAuthCredential("right");
    expect([begin, refused, accepted].map((call) => call.mock.calls.length)).toEqual([2, 1, 1]);
    begin.mockRestore();
  });

  it("reports a rejected URL token without caching false success", async () => {
    const cause = new EnvironmentAuthInvalidError({
      code: "auth_invalid",
      reason: "invalid_credential",
      traceId: "trace-invalid-url-credential",
    });
    const nextSession = sequence(
      authenticatedSession(LOOPBACK_AUTH),
      unauthenticatedSession(LOOPBACK_AUTH),
    );
    const testApi = await installAuthApi({
      session: nextSession,
      browserSession: () => Effect.fail(cause),
    });
    installTestBrowser("http://localhost/#token=rejected-token");
    const { resolveInitialServerAuthGateState } = await import("./environments/primary");

    await expect(resolveInitialServerAuthGateState()).resolves.toEqual({
      status: "requires-auth",
      auth: LOOPBACK_AUTH,
      errorMessage: "Invalid pairing token. Check the token and try again.",
    });
    await expect(resolveInitialServerAuthGateState()).resolves.toEqual({
      status: "requires-auth",
      auth: LOOPBACK_AUTH,
    });
    expect(testApi.calls.browserSession).toEqual([{ credential: "rejected-token" }]);
  });

  it("creates a pairing credential from the authenticated auth endpoint", async () => {
    const testApi = await installAuthApi({
      pairingCredential: (payload) =>
        Effect.succeed({
          id: "pairing-link-1",
          credential: "pairing-token",
          ...(payload.label === undefined ? {} : { label: payload.label }),
          expiresAt: SESSION_EXPIRES_AT,
        }),
    });
    const { createServerPairingCredential } = await import("./environments/primary");

    const credential = await createServerPairingCredential({
      label: "Julius iPhone",
      scopes: ["orchestration:read"],
    });
    expect(credential).toMatchObject({
      id: "pairing-link-1",
      credential: "pairing-token",
      label: "Julius iPhone",
    });
    expect(DateTime.formatIso(credential.expiresAt)).toBe("2026-04-05T00:00:00.000Z");
    expect(testApi.calls.pairingCredential).toEqual([
      { label: "Julius iPhone", scopes: ["orchestration:read"] },
    ]);
  });
});
