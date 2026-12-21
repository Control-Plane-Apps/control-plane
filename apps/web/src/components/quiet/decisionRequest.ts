import type { QuietDecision } from "@t3tools/contracts";
import { create } from "zustand";

export interface DecisionRequest {
  readonly threadKey: string;
  readonly automatic?: boolean;
  readonly target: QuietDecision;
  readonly order: readonly QuietDecision[];
}

export const useDecisionRequest = create<DecisionRequest | null>(() => null);

export function requestDecision(request: DecisionRequest) {
  useDecisionRequest.setState(request, true);
}

export function clearDecisionRequest(request: DecisionRequest) {
  if (useDecisionRequest.getState() === request) useDecisionRequest.setState(null, true);
}
