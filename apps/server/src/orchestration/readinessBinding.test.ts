import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import { AuthSessionId, EnvironmentHttpApi } from "@t3tools/contracts";
import { HostProcessEnvironment, HostProcessHomeDirectory } from "@t3tools/shared/hostProcess";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import {
  HttpClient,
  HttpClientResponse,
  HttpRouter,
  HttpPlatform,
  Etag,
} from "effect/unstable/http";
import * as HttpApi from "effect/unstable/httpapi/HttpApi";
import * as HttpApiBuilder from "effect/unstable/httpapi/HttpApiBuilder";
import { fetchPeerReadiness } from "../agentMachines/AgentMachineClient.ts";
import { linkTokenSubject, UNTAGGED_LINK_SUBJECT } from "../agentMachines/linkToken.ts";
import { peerProject } from "../agentMachines/testFixtures.ts";
import {
  EnvironmentAuth,
  ServerAuthInvalidCredentialError,
  type AuthenticatedSession,
} from "../auth/EnvironmentAuth.ts";
import { environmentAuthenticatedAuthLayer } from "../auth/http.ts";
import { ServerConfig } from "../config.ts";
import { SqlitePersistenceMemory } from "../persistence/Layers/Sqlite.ts";
import { ProjectCloneTracker } from "../project/ProjectCloneTracker.ts";
import { ProviderRegistry } from "../provider/Services/ProviderRegistry.ts";
import { GitVcsDriver } from "../vcs/GitVcsDriver.ts";
import * as WorkspacePaths from "../workspace/WorkspacePaths.ts";
import { orchestrationHttpApiLayer } from "./http.ts";
import { OrchestrationEngineService } from "./Services/OrchestrationEngine.ts";
import { ProjectionSnapshotQuery } from "./Services/ProjectionSnapshotQuery.ts";

class PeerApi extends HttpApi.make("environment").add(EnvironmentHttpApi.groups.orchestration) {}

it.effect(
  "returns only the current authenticated machine binding through the readiness client",
  () =>
    Effect.gen(function* () {
      const root = yield* (yield* FileSystem.FileSystem).makeTempDirectoryScoped();
      const linked: AuthenticatedSession = {
        sessionId: AuthSessionId.make("fixture"),
        method: "bearer-access-token",
        scopes: ["orchestration:read", "orchestration:operate"],
        subject: linkTokenSubject("home-a"),
      };
      let principal: AuthenticatedSession | null = linked;
      const routes = HttpApiBuilder.layer(PeerApi).pipe(
        Layer.provide(orchestrationHttpApiLayer),
        Layer.provide(environmentAuthenticatedAuthLayer),
        Layer.provide(
          Layer.mock(EnvironmentAuth)({
            authenticateHttpRequest: () =>
              principal
                ? Effect.succeed(principal)
                : Effect.fail(new ServerAuthInvalidCredentialError({})),
          }),
        ),
        Layer.provide(Layer.mock(OrchestrationEngineService)({})),
        Layer.provide(Layer.mock(ProjectCloneTracker)({})),
        Layer.provide(Layer.mock(ProviderRegistry)({ getProviders: Effect.succeed([]) })),
        Layer.provide(Layer.mock(GitVcsDriver)({})),
        Layer.provide(
          Layer.mock(ProjectionSnapshotQuery)({
            getProjectShellById: () =>
              Effect.succeed(Option.some({ ...peerProject, workspaceRoot: root })),
          }),
        ),
        Layer.provide(SqlitePersistenceMemory),
        Layer.provideMerge(WorkspacePaths.layer),
        Layer.provideMerge(ServerConfig.layerTest(root, root)),
        Layer.provide(HttpPlatform.layer),
        Layer.provide(Etag.layerWeak),
        Layer.provideMerge(NodeServices.layer),
        Layer.provide(Layer.succeed(HostProcessEnvironment, {})),
        Layer.provide(Layer.succeed(HostProcessHomeDirectory, root)),
      );
      const web = HttpRouter.toWebHandler(routes, { disableLogger: true });
      yield* Effect.addFinalizer(() => Effect.promise(() => web.dispose()));
      const client = HttpClient.make((request, url) =>
        Effect.promise(async () => {
          url.searchParams.set("boundHomeEnvironmentId", "untrusted");
          const response = await web.handler(new Request(url, { headers: request.headers }));
          if (response.ok) expect(response.headers.get("cache-control")).toBe("no-store");
          return HttpClientResponse.fromWeb(request, response);
        }),
      );
      const probe = fetchPeerReadiness(
        "http://localhost",
        "fixture",
        peerProject.id,
        "synthetic",
      ).pipe(Effect.provideService(HttpClient.HttpClient, client));
      expect((yield* probe).boundHomeEnvironmentId).toBe("home-a");
      const insufficient: Partial<AuthenticatedSession>[] = [
        { subject: UNTAGGED_LINK_SUBJECT },
        { subject: "ordinary" },
        { subject: linkTokenSubject("bad holder") },
        { method: "browser-session-cookie" },
        { method: "dpop-access-token" },
        { scopes: ["orchestration:operate"] },
        { scopes: [...linked.scopes, "access:write"] },
      ];
      for (const change of insufficient) {
        principal = { ...linked, ...change };
        expect(yield* probe).not.toHaveProperty("boundHomeEnvironmentId");
      }
      principal = { ...linked, scopes: ["orchestration:read"] };
      expect((yield* Effect.flip(probe)).kind).toBe("unauthorized");
      principal = null;
      expect((yield* Effect.flip(probe)).kind).toBe("unauthorized");
      principal = { ...linked, subject: linkTokenSubject("home-b") };
      expect((yield* probe).boundHomeEnvironmentId).toBe("home-b");
    }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect("decodes an older peer without deriving a binding from its capacity descriptor", () => {
  const client = HttpClient.make((request) =>
    Effect.succeed(
      HttpClientResponse.fromWeb(
        request,
        Response.json({
          checkout: true,
          gh: false,
          provider: true,
          sentry: false,
          readReplica: false,
          eas: false,
          vercel: false,
          posthog: false,
          mcp: false,
          capacity: {
            environmentId: "destination",
            expiresAt: 123,
            headroom: 1,
            machine: "home-a",
          },
        }),
      ),
    ),
  );
  return Effect.gen(function* () {
    const result = yield* fetchPeerReadiness(
      "http://localhost",
      "fixture",
      peerProject.id,
      "synthetic",
    );
    expect(result.capacity?.environmentId).toBe("destination");
    expect(result).not.toHaveProperty("boundHomeEnvironmentId");
  }).pipe(Effect.provideService(HttpClient.HttpClient, client));
});
