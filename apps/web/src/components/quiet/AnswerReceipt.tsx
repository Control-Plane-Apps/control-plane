import { createContext, use } from "react";
import { quietReceiptLabel, type QuietThreadState } from "@t3tools/contracts";
export const RetryAnswer = createContext<((id: string) => void) | undefined>(undefined);
export const AnswerReceipts = createContext<QuietThreadState["answerReceipts"]>(undefined);
export function AnswerReceipt({ messageId }: { messageId: string }) {
  const retry = use(RetryAnswer);
  const receipt = quietReceiptLabel(use(AnswerReceipts), messageId);
  return receipt ? (
    <div
      role="status"
      className={
        receipt.failed
          ? "text-right text-xs text-(--bad-text)"
          : "text-right text-xs text-(--text-3)"
      }
    >
      {receipt.text}
      {receipt.retryable && retry ? (
        <button
          type="button"
          className="ms-2 cursor-pointer font-medium text-(--text) focus-visible:outline-2 focus-visible:outline-offset-2"
          onClick={() => retry(messageId)}
        >
          Try again
        </button>
      ) : null}
    </div>
  ) : null;
}
