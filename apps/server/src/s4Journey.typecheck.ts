import type {
  JourneyFixture,
  makeRecordingProvider,
} from "../../../packages/client-runtime/src/testing/s4Journey.ts";
import type { ProviderServiceShape } from "./provider/Services/ProviderService.ts";

// Check the dynamic Vitest import here so the web project never compiles server source.
type Compatible<Expected, Actual extends Expected> = Actual;
export type JourneyModuleCheck = Compatible<
  JourneyFixture,
  typeof import("./s4Journey.testHelper.ts")
>;
export type RecordingProviderCheck = Compatible<
  ProviderServiceShape,
  ReturnType<typeof makeRecordingProvider>["service"]
>;
