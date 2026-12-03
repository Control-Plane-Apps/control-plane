import * as Schema from "effect/Schema";
import { AgentPhase } from "./agentPhase.ts";

export const MACHINE_PROJECT_LIST_PATH = "/api/agent-machine/project-list";
export const MACHINE_PROJECT_LIST_TTL = 24 * 60 * 60 * 1000;
export const MACHINE_PROJECT_LIST_REFRESH = 5 * 60 * 1000;
const Id = Schema.String.check(Schema.isPattern(/^[A-Za-z0-9._:-]{1,128}$/));
const Title = Schema.String.check(Schema.isMaxLength(256));
export const MachineProjectList = Schema.Struct({
  projects: Schema.Array(
    Schema.Struct({
      id: Id,
      name: Title,
      mark: Schema.NullOr(Id),
    }),
  ).check(Schema.isMaxLength(128)),
  threads: Schema.Array(
    Schema.Struct({
      id: Id,
      projectId: Id,
      title: Title,
      phase: AgentPhase,
      role: Schema.Literals(["coordinator", "agent"]),
      lastActivity: Schema.String.check(
        Schema.isPattern(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?Z$/),
      ),
    }),
  ).check(Schema.isMaxLength(1024)),
});
export type MachineProjectList = typeof MachineProjectList.Type;
export const MachineProjectUpdate = Schema.Struct({
  version: Schema.Literal(1),
  sender: Id,
  revision: Schema.Int.check(
    Schema.isGreaterThan(0),
    Schema.isLessThanOrEqualTo(Number.MAX_SAFE_INTEGER),
  ),
  list: Schema.NullOr(MachineProjectList),
});
export type MachineProjectUpdate = typeof MachineProjectUpdate.Type;

export const MachineProjectListJson = Schema.fromJsonString(MachineProjectList);
