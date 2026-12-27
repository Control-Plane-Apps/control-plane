import type { EnvironmentConnectionPhase } from "@cp/client-runtime/connection";
import type { EnvironmentThreadStatus } from "@cp/client-runtime/state/threads";

/**
 * How long a returning chat may stay quiet before loading lines appear below
 * the last message. Most syncs finish inside this window, and then the new
 * messages simply appear with no placeholder at all (Loading-Flow board).
 */
export const CHAT_SYNC_LINES_DELAY_MS = 1_000;

/** Which loading lines the chat shows, if any. */
export type ChatLoadingLinesVariant =
  /** Nothing cached for this chat: lines fill the whole chat. */
  | "fill"
  /** Cached chat is on screen and the sync is slow: lines below the last message. */
  | "tail";

/**
 * The connection line that replaces the composer placeholder (or sits under
 * the title). `shimmer` marks states that resolve on their own; `retry`
 * marks the line as a button that reconnects now, or opens pairing when the
 * sign-in ended.
 */
export interface ChatConnectionLine {
  readonly label: string;
  readonly accessibilityLabel: string;
  readonly shimmer: boolean;
  readonly retry: boolean;
}

export interface ChatLoadingPresentation {
  readonly lines: ChatLoadingLinesVariant | null;
  readonly connection: ChatConnectionLine | null;
}

export function chatLoadingPresentation(input: {
  /** The feed's content kind from projectThreadContentPresentation. */
  readonly contentKind: "ready" | "loading" | "unavailable";
  readonly syncStatus: EnvironmentThreadStatus | undefined;
  /** True once the current sync has run past CHAT_SYNC_LINES_DELAY_MS. */
  readonly syncOverdue: boolean;
  readonly connectionPhase: EnvironmentConnectionPhase;
  /** From useConnectionStatusVisible: false during the 5 second grace window. */
  readonly connectionVisible: boolean;
  readonly environmentLabel: string | null;
  readonly signInEnded?: boolean;
}): ChatLoadingPresentation {
  return {
    lines: chatLoadingLines(input),
    connection: input.connectionVisible
      ? chatConnectionLine(input.connectionPhase, input.environmentLabel, input.signInEnded)
      : null,
  };
}

function chatLoadingLines(input: {
  readonly contentKind: "ready" | "loading" | "unavailable";
  readonly syncStatus: EnvironmentThreadStatus | undefined;
  readonly syncOverdue: boolean;
  readonly connectionPhase: EnvironmentConnectionPhase;
}): ChatLoadingLinesVariant | null {
  if (input.contentKind === "loading") return "fill";
  if (input.contentKind !== "ready") return null;
  // Lines promise that messages are on their way. While the connection is
  // down nothing is on its way, so the connection line speaks instead.
  if (input.connectionPhase !== "connected") return null;
  return input.syncStatus === "synchronizing" && input.syncOverdue ? "tail" : null;
}

export function chatConnectionLine(
  phase: EnvironmentConnectionPhase,
  environmentLabel: string | null,
  signInEnded = false,
): ChatConnectionLine | null {
  const machine = environmentLabel ?? "your computer";
  switch (phase) {
    case "connected":
      return null;
    case "connecting":
    case "reconnecting":
      return {
        label: "Reconnecting",
        accessibilityLabel: `Reconnecting to ${machine}. Retry now`,
        shimmer: true,
        retry: true,
      };
    case "offline":
      return {
        label: "You are offline",
        accessibilityLabel: "You are offline",
        shimmer: false,
        retry: false,
      };
    case "error":
    case "available":
      if (signInEnded) {
        return {
          label: "Sign-in ended. Pair again",
          accessibilityLabel: `Your sign-in to ${machine} has ended. Pair again`,
          shimmer: false,
          retry: true,
        };
      }
      return {
        label: `Can’t reach ${machine}`,
        accessibilityLabel: `Can’t reach ${machine}. Retry now`,
        shimmer: false,
        retry: true,
      };
    case "unsupported":
      return {
        label: "Update Control Plane to connect",
        accessibilityLabel: "Update Control Plane to connect",
        shimmer: false,
        retry: false,
      };
  }
}
