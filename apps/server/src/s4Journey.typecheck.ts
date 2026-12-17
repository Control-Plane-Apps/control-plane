import type { JourneyFixture } from "../../web/src/components/s4Journey.contract.ts";
import type { makeRecordingProvider } from "../../web/src/components/s4RecordingProvider.testHelper.ts";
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
