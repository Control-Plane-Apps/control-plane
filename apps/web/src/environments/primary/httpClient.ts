import { makeEnvironmentHttpApiClient } from "@cp/client-runtime/rpc";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { FetchHttpClient } from "effect/unstable/http";

import { resolvePrimaryEnvironmentHttpUrl } from "./target";

export class PrimaryEnvironmentHttpClient extends Context.Service<
  PrimaryEnvironmentHttpClient,
  Effect.Success<ReturnType<typeof makeEnvironmentHttpApiClient>>
>()("@cp/web/environments/primary/httpClient/PrimaryEnvironmentHttpClient") {}

const make = Effect.suspend(() =>
  makeEnvironmentHttpApiClient(resolvePrimaryEnvironmentHttpUrl("/")),
);

/**
 * Sends a request past the browser's cache. Otherwise the browser holds it back
 * while an earlier request for the same address is still unanswered. This is
 * set on the request, because the fetch client reads it from the caller and
 * `runPrimaryHttp` does not pass on what the HTTP layer sets.
 */
export const pastBrowserCache = Effect.provideService(FetchHttpClient.RequestInit, {
  cache: "no-store",
});

export const layer = Layer.effect(PrimaryEnvironmentHttpClient, make);
