import type { MemoryInboxInput, MemoryProposalView } from "@t3tools/contracts";
import { WS_METHODS } from "@t3tools/contracts";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import { useCallback, useEffect, useState } from "react";

import { usePrimaryEnvironment } from "~/state/environments";
import { serverEnvironment } from "~/state/server";
import { useAtomCommand } from "~/state/use-atom-command";

const REFRESH_MS = 60_000;

export type MemoryInboxState =
  | { readonly phase: "loading" }
  /** The server predates the Memory Ledger inbox, or is not connected. */
  | { readonly phase: "unavailable" }
  | { readonly phase: "failed"; readonly error: string }
  | { readonly phase: "ready"; readonly proposals: ReadonlyArray<MemoryProposalView> };

export function memoryInboxErrorMessage(failure: unknown): string {
  const text =
    failure instanceof Error
      ? failure.message
      : typeof failure === "object" && failure !== null && "detail" in failure
        ? String((failure as { detail: unknown }).detail)
        : String(failure);
  return text.includes(`Unknown request tag: ${WS_METHODS.serverMemoryInbox}`)
    ? "This server is older than the memory inbox. Update Control Plane on it."
    : text;
}

function isUnsupported(failure: unknown): boolean {
  return memoryInboxErrorMessage(failure).startsWith("This server is older");
}

/**
 * The Memory Ledger inbox on this machine's server. The ledger syncs across
 * linked machines, so a Keep or Drop here reaches the others within minutes.
 */
export function useMemoryInbox(
  options: {
    readonly poll?: boolean;
    /** False skips the list request. */ readonly enabled?: boolean;
  } = {},
) {
  const enabled = options.enabled ?? true;
  const environment = usePrimaryEnvironment();
  const connected =
    environment !== null &&
    environment.connection.phase === "connected" &&
    environment.serverConfig !== null;
  const environmentId = environment?.environmentId ?? null;
  const memoryInbox = useAtomCommand(serverEnvironment.memoryInbox, { reportFailure: false });
  const [state, setState] = useState<MemoryInboxState>({ phase: "loading" });
  const [busyId, setBusyId] = useState<string | null>(null);

  const run = useCallback(
    async (input: MemoryInboxInput): Promise<string | null> => {
      if (environmentId === null) return "Not connected.";
      const result = await memoryInbox({ environmentId, input });
      if (result._tag === "Success") {
        setState({ phase: "ready", proposals: result.value.proposals });
        return null;
      }
      if (isAtomCommandInterrupted(result)) return null;
      const failure = squashAtomCommandFailure(result);
      if (input.action === "list") {
        setState(
          isUnsupported(failure)
            ? { phase: "unavailable" }
            : { phase: "failed", error: memoryInboxErrorMessage(failure) },
        );
      }
      return memoryInboxErrorMessage(failure);
    },
    [environmentId, memoryInbox],
  );

  const refresh = useCallback(() => void run({ action: "list" }), [run]);

  useEffect(() => {
    if (!connected || !enabled) return;
    // oxlint-disable-next-line react/set-state-in-effect -- The list RPC is the external system; its state lands only after the await.
    refresh();
    if (!options.poll) return;
    const timer = setInterval(refresh, REFRESH_MS);
    return () => clearInterval(timer);
  }, [connected, enabled, options.poll, refresh]);

  const decide = useCallback(
    async (input: Extract<MemoryInboxInput, { action: "keep" | "drop" }>) => {
      setBusyId(input.id);
      const error = await run(input);
      setBusyId(null);
      return error;
    },
    [run],
  );

  return {
    state: connected ? state : ({ phase: "unavailable" } as const),
    busyId,
    refresh,
    keep: (id: string) => decide({ action: "keep", id }),
    drop: (id: string) => decide({ action: "drop", id }),
  };
}
