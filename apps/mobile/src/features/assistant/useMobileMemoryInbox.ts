import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId, MemoryInboxInput, MemoryProposalView } from "@t3tools/contracts";
import { useCallback, useEffect, useState } from "react";

import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";

// Fork-owned. The Memory Ledger inbox on the Assistant's machine, for the
// "Review N memories" row on Summary and the page it opens. The ledger syncs
// across linked machines, so a Keep or Drop here reaches the others. A server
// older than the inbox (or one that can't be reached) reads as no proposals,
// so the row is left out rather than shown empty.

export function useMobileMemoryInbox(environmentId: EnvironmentId) {
  const command = useAtomCommand(serverEnvironment.memoryInbox, {
    reportFailure: false,
    reportDefect: false,
  });
  const [proposals, setProposals] = useState<ReadonlyArray<MemoryProposalView>>([]);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const run = useCallback(
    async (input: MemoryInboxInput) => {
      const result = await command({ environmentId, input });
      if (result._tag === "Success") {
        setProposals(result.value.proposals);
        setError(null);
        return;
      }
      if (isAtomCommandInterrupted(result) || input.action === "list") return;
      const failure = squashAtomCommandFailure(result);
      setError(failure instanceof Error ? failure.message : "That didn't go through. Try again.");
    },
    [command, environmentId],
  );

  useEffect(() => {
    // oxlint-disable-next-line react/set-state-in-effect -- The list RPC is the external system; its state lands only after the await.
    void run({ action: "list" });
  }, [run]);

  const decide = async (input: Extract<MemoryInboxInput, { action: "keep" | "drop" }>) => {
    setBusyId(input.id);
    await run(input);
    setBusyId(null);
  };

  return {
    proposals,
    busyId,
    error,
    keep: (id: string) => decide({ action: "keep", id }),
    drop: (id: string) => decide({ action: "drop", id }),
  };
}
