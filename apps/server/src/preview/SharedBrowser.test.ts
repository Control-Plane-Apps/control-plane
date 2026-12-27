import {
  AuthAdministrativeScopes,
  AuthOrchestrationOperateScope,
  AuthOrchestrationReadScope,
  AuthStandardClientScopes,
  AuthTerminalOperateScope,
  EnvironmentId,
} from "@cp/contracts";
import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as SharedBrowser from "./SharedBrowser.ts";

const app = { subject: "desktop-bootstrap", scopes: AuthAdministrativeScopes };
const phone = { subject: "one-time-token", scopes: AuthStandardClientScopes };
const linkedMachine = {
  subject: "agent-link",
  scopes: [AuthOrchestrationReadScope, AuthOrchestrationOperateScope],
};

const load = (sharedBrowser: boolean) =>
  SharedBrowser.SharedBrowser.pipe(
    Effect.provide(
      SharedBrowser.layer.pipe(
        Layer.provide(
          Layer.mock(ServerEnvironment.ServerEnvironment)({
            getDescriptor: Effect.succeed({
              environmentId: EnvironmentId.make("environment-sample"),
              label: "Sample desktop",
              platform: { os: "darwin", arch: "arm64" },
              serverVersion: "0.0.0-test",
              capabilities: {
                repositoryIdentity: true,
                ...(sharedBrowser ? { sharedBrowser } : {}),
              },
            }),
          }),
        ),
      ),
    ),
  );

it.effect("makes the machine's own app the owner and lets full clients watch", () =>
  Effect.gen(function* () {
    const shared = yield* load(true);
    expect(shared.machine).toBe("Sample desktop");
    expect(shared.isOwner(app)).toBe(true);
    // An administrator on another machine is still not the owner.
    expect(shared.isOwner({ ...phone, scopes: AuthAdministrativeScopes })).toBe(false);
    expect(shared.mayWatch(phone)).toBe(true);
    expect(shared.mayWatch(linkedMachine)).toBe(false);
    expect(shared.mayWatch({ ...phone, scopes: [AuthTerminalOperateScope] })).toBe(false);
  }),
);

it.effect("has no owner and nothing to watch on a server without a desktop app", () =>
  Effect.gen(function* () {
    const shared = yield* load(false);
    expect(shared.enabled).toBe(false);
    expect(shared.isOwner(app)).toBe(false);
    expect(shared.mayWatch(phone)).toBe(false);
  }),
);
