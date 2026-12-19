import { EnvironmentId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { AgentAdmission } from "./admission.ts";

/** An admission that always launches, for tests that do not exercise the check. */
export const allowAllAdmission = (environmentId = "local") =>
  Layer.mock(AgentAdmission)({
    environmentId: EnvironmentId.make(environmentId),
    launch: () => Effect.succeed(null),
  });
