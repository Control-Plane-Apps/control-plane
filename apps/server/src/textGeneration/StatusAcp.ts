import * as Effect from "effect/Effect";
import { AcpRequestError } from "effect-acp/errors";
import type { AcpSessionRuntime } from "../provider/acp/AcpSessionRuntime.ts";

// Never delegate interactive requests from a background generation to a chat thread.
export const denyStatusTools = Effect.fnUntraced(function* (runtime: AcpSessionRuntime["Service"]) {
  let attempted = false;
  const reject = () => {
    attempted = true;
    return Effect.fail(
      new AcpRequestError({ code: -32601, errorMessage: "No tools in status updates." }),
    );
  };
  yield* runtime.handleRequestPermission(() => {
    attempted = true;
    return Effect.succeed({ outcome: { outcome: "cancelled" as const } });
  });
  yield* runtime.handleElicitation(() => {
    attempted = true;
    return Effect.succeed({ action: { action: "decline" as const } });
  });
  yield* runtime.handleReadTextFile(reject);
  yield* runtime.handleWriteTextFile(reject);
  yield* runtime.handleCreateTerminal(reject);
  yield* runtime.handleTerminalOutput(reject);
  yield* runtime.handleTerminalWaitForExit(reject);
  yield* runtime.handleTerminalKill(reject);
  yield* runtime.handleTerminalRelease(reject);
  yield* runtime.handleUnknownExtRequest(reject);
  return () => attempted;
});
