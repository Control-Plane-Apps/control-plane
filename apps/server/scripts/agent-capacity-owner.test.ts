// @effect-diagnostics nodeBuiltinImport:off
import * as NodeChildProcess from "node:child_process";
import { describe, expect, it } from "@effect/vitest";
import { evaluateCapacity } from "../src/agentMachines/admission.ts";

describe("controller owner to destination admission", () => {
  for (const machine of ["Office-1", "Office-2", "Mac16,1"]) {
    it(
      "admits only covered demand from the " + machine + " owner",
      () => {
        const output = NodeChildProcess.execFileSync(
          "python3",
          ["-B", "scripts/test_agent_capacity_owner.py", machine, process.execPath],
          { cwd: new URL("../", import.meta.url), encoding: "utf8", timeout: 8000 },
        );
        const decision: Parameters<typeof evaluateCapacity>[0] = JSON.parse(output);
        const now = Date.now();
        const id = machine.startsWith("Office") ? "test" : "env";
        const evaluate = (project: string, bytes: number) =>
          evaluateCapacity(decision, id, project, now, [], {
            workload: "integrated",
            bytes,
            millicores: 1,
          });
        expect(evaluate("p", 1)).toMatchObject({ peak: { bytes: 2 ** 28, millicores: 250 } });
        expect(evaluate("held", 1)).toHaveProperty("reason");
        expect(evaluate("p", decision.available.bytes + 1)).toHaveProperty("reason");
        expect(evaluateCapacity(decision, id, "p", decision.expiresAt, [])).toHaveProperty(
          "reason",
        );
        expect(
          evaluateCapacity(decision, id, "p", now, [
            {
              thread_id: "t",
              request_id: "r",
              peak_bytes: decision.available.bytes,
              peak_millicores: 1,
            },
          ]),
        ).toHaveProperty("reason");
      },
      10000,
    );
  }
});
