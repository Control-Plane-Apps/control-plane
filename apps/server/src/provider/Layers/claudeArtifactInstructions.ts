import type { HookCallback, SDKMessage, SDKUserMessage } from "@anthropic-ai/claude-agent-sdk";
import * as Effect from "effect/Effect";
import { compareSemverVersions, parseSemver } from "@t3tools/shared/semver";
import { CLAUDE_DESIGN_INSTRUCTIONS } from "../RuntimeInstructions.ts";

/**
 * The SDK reports tools in system/init, after UserPromptSubmit on the first turn.
 * A synthetic shouldQuery:false message obtains that inventory in this same process
 * without running prompt-submit hooks or asking the model to respond.
 */
export function createClaudeArtifactInstructions(probeId: NonNullable<SDKUserMessage["uuid"]>) {
  let hasArtifact = false;
  let stopped = false;
  let delivered = false;
  let finishProbe: (() => void) | undefined;

  async function* prepare(
    source: AsyncIterable<SDKUserMessage>,
    initialize: () => Promise<unknown> | undefined,
  ): AsyncGenerator<SDKUserMessage> {
    let first = true;
    for await (const message of source) {
      if (first) {
        first = false;
        const info = await initialize()?.catch(() => undefined);
        const version =
          info && typeof info === "object" && "claude_code_version" in info
            ? info.claude_code_version
            : undefined;
        // Older CLIs ignore shouldQuery:false and would send an extra model request.
        if (
          typeof version === "string" &&
          parseSemver(version) &&
          compareSemverVersions(version, "2.1.333") >= 0
        ) {
          if (stopped) return;
          const done = Promise.withResolvers<void>();
          finishProbe = done.resolve;
          yield {
            type: "user",
            uuid: probeId,
            parent_tool_use_id: null,
            isSynthetic: true,
            shouldQuery: false,
            message: { role: "user", content: " " },
          };
          // Keep real prompts usable if a future CLI omits the success acknowledgement.
          await Effect.runPromise(
            Effect.promise(() => done.promise).pipe(Effect.timeoutOption("5 seconds")),
          );
          finishProbe = undefined;
        }
      }
      if (stopped) return;
      yield message;
    }
  }

  function consume(message: SDKMessage): boolean {
    if (message.type === "system" && message.subtype === "init") {
      hasArtifact = message.tools?.includes("Artifact") === true;
      return finishProbe !== undefined;
    }
    if (message.type === "system" && message.subtype === "compact_boundary") delivered = false;
    if (message.type === "result" && message.user_message_uuid === probeId) {
      finishProbe?.();
      return true;
    }
    return false;
  }

  const onPrompt: HookCallback = async () => {
    if (stopped || !hasArtifact || delivered) return {};
    delivered = true;
    return {
      hookSpecificOutput: {
        hookEventName: "UserPromptSubmit",
        additionalContext: CLAUDE_DESIGN_INSTRUCTIONS,
      },
    };
  };
  function stop() {
    stopped = true;
    finishProbe?.();
  }
  return { prepare, consume, onPrompt, stop };
}
