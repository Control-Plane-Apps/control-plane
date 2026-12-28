import { ClientOrchestrationCommand } from "@cp/contracts";
import { expect, it } from "@effect/vitest";
import * as Schema from "effect/Schema";
import * as Release149 from "../../../reach/status149.fixture.ts";
import { StatusSetInput } from "./tools.ts";

const isClientCommand = Schema.is(ClientOrchestrationCommand);
const decodeStatusInput = Schema.decodeUnknownSync(StatusSetInput);

it("keeps status writes private to the server and strips MCP actor claims", () => {
  const forged = {
    type: "project.status.set",
    commandId: "fake",
    projectId: "project",
    createdAt: "2026-12-21T00:00:00.000Z",
    change: { kind: "upsert", id: "work", summary: "Ready", title: "Work" },
  };
  for (const claims of [
    {},
    { actor: "status-model", expectedRevision: null },
    { actorThreadId: "owner" },
  ]) {
    expect(isClientCommand({ ...forged, ...claims })).toBe(false);
    expect(decodeStatusInput({ id: "work", kind: "in-progress", ...claims })).toEqual({
      id: "work",
      kind: "in-progress",
    });
  }
});

it("sends a linked 0.0.149 machine a write it can read", () => {
  const input = decodeStatusInput({
    id: "work",
    kind: "in-progress",
    summary: "Ready",
    revision: "2026-12-21T00:00:00.000Z",
  });
  // That release has no revision check, so the write lands without one.
  expect(Release149.decodeWrite(input)).toEqual({
    id: "work",
    kind: "in-progress",
    summary: "Ready",
  });
});
