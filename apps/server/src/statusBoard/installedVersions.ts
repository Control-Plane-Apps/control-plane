/**
 * Which version of this app runs on this machine and on those linked to it,
 * and the repository this app is built from.
 *
 * @module installedVersions
 */
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { FetchHttpClient } from "effect/unstable/http";

import packageJson from "../../package.json" with { type: "json" };
import { requirePeerIdentity } from "../agentMachines/AgentMachineClient.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as ServerSettings from "../serverSettings.ts";
import { repositoryKey } from "./pullRequestFacts.ts";

export interface InstalledVersion {
  readonly id: string;
  readonly label: string;
  readonly version: string;
}

/** This server's version and, only when asked, those of the machines linked to it. */
export class InstalledVersions extends Context.Service<
  InstalledVersions,
  {
    readonly own: Effect.Effect<InstalledVersion>;
    readonly linkedIds: Effect.Effect<readonly string[]>;
    readonly linked: Effect.Effect<readonly InstalledVersion[]>;
  }
>()("t3/statusBoard/installedVersions") {}

export const installedVersionsLayer = Layer.effect(
  InstalledVersions,
  Effect.gen(function* () {
    const settings = yield* ServerSettings.ServerSettingsService;
    const environment = yield* ServerEnvironment.ServerEnvironment;
    const machines = settings.getSettings.pipe(
      Effect.map((current) => current.agentPlacement.machines),
      Effect.orElseSucceed(() => ({}) as Record<string, { baseUrl: string; label: string }>),
    );
    return {
      own: environment.getDescriptor.pipe(
        Effect.map((descriptor) => ({
          id: descriptor.environmentId,
          label: descriptor.label,
          version: descriptor.serverVersion,
        })),
      ),
      linkedIds: machines.pipe(Effect.map((entries) => Object.keys(entries))),
      linked: Effect.gen(function* () {
        const asked = Object.entries(yield* machines);
        const found = yield* Effect.forEach(
          asked,
          ([id, machine]) =>
            requirePeerIdentity(machine.baseUrl, id).pipe(
              Effect.map((descriptor) => [
                { id, label: machine.label, version: descriptor.serverVersion },
              ]),
              Effect.provide(FetchHttpClient.layer),
              Effect.orElseSucceed(() => []),
            ),
          { concurrency: 4 },
        );
        const current = yield* machines;
        return found.flat().filter((machine) => current[machine.id] !== undefined);
      }),
    } satisfies InstalledVersions["Service"];
  }),
);

/** The repository this app is built from, or undefined when the metadata names none. */
export function appRepository(url: string | undefined): string | undefined {
  const match = /^(?:git\+)?https:\/\/([^/]+)\/([^/]+\/[^/]+?)(?:\.git)?\/?$/.exec(url ?? "");
  return match ? repositoryKey({ host: match[1]!, repository: match[2]! }) : undefined;
}
export const OWN_REPOSITORY = appRepository(packageJson.repository.url);
