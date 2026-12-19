import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vite-plus/test";

import { ComposerPrimaryActions } from "./ComposerPrimaryActions";

function renderPendingActions(isRunning: boolean) {
  return renderToStaticMarkup(
    createElement(ComposerPrimaryActions, {
      compact: true,
      pendingAction: {
        questionIndex: 0,
        isLastQuestion: true,
        canAdvance: true,
        isResponding: false,
        isComplete: true,
      },
      isRunning,
      showPlanFollowUpPrompt: false,
      promptHasText: false,
      isSendBusy: false,
      sendDisabledReason: null,
      isConnecting: false,
      isEnvironmentUnavailable: false,
      isPreparingWorktree: false,
      hasSendableContent: false,
      onPreviousPendingQuestion: () => {},
      onInterrupt: () => {},
      onImplementPlanInNewThread: () => {},
    }),
  );
}

function renderRunningActions(hasSendableContent: boolean) {
  return renderToStaticMarkup(
    createElement(ComposerPrimaryActions, {
      compact: true,
      pendingAction: null,
      isRunning: true,
      showPlanFollowUpPrompt: false,
      promptHasText: hasSendableContent,
      isSendBusy: false,
      sendDisabledReason: null,
      isConnecting: false,
      isEnvironmentUnavailable: false,
      isPreparingWorktree: false,
      hasSendableContent,
      onPreviousPendingQuestion: () => {},
      onInterrupt: () => {},
      onImplementPlanInNewThread: () => {},
    }),
  );
}

function renderSendButton(sendDisabledReason: string | null = null) {
  return renderToStaticMarkup(
    createElement(ComposerPrimaryActions, {
      compact: true,
      pendingAction: null,
      isRunning: false,
      showPlanFollowUpPrompt: false,
      promptHasText: true,
      isSendBusy: false,
      sendDisabledReason,
      isConnecting: false,
      isEnvironmentUnavailable: false,
      isPreparingWorktree: false,
      hasSendableContent: true,
      onPreviousPendingQuestion: () => {},
      onInterrupt: () => {},
      onImplementPlanInNewThread: () => {},
    }),
  );
}

function renderReconnecting(input: { isRunning: boolean; pending?: boolean }) {
  return renderToStaticMarkup(
    createElement(ComposerPrimaryActions, {
      compact: true,
      pendingAction: input.pending
        ? {
            questionIndex: 0,
            isLastQuestion: true,
            canAdvance: true,
            isResponding: false,
            isComplete: true,
          }
        : null,
      isRunning: input.isRunning,
      showPlanFollowUpPrompt: false,
      promptHasText: true,
      isSendBusy: false,
      sendDisabledReason: null,
      isConnecting: false,
      isEnvironmentUnavailable: false,
      isEnvironmentReconnecting: true,
      isPreparingWorktree: false,
      hasSendableContent: true,
      onPreviousPendingQuestion: () => {},
      onInterrupt: () => {},
      onImplementPlanInNewThread: () => {},
    }),
  );
}

function buttonTag(markup: string, ariaLabel: string): string {
  const index = markup.indexOf(`aria-label="${ariaLabel}"`);
  expect(index).toBeGreaterThanOrEqual(0);
  const start = markup.lastIndexOf("<button", index);
  return markup.slice(start, markup.indexOf(">", index) + 1);
}

describe("ComposerPrimaryActions", () => {
  it("keeps Send enabled while reconnecting so the draft queues", () => {
    const tag = buttonTag(renderReconnecting({ isRunning: false }), "Queue until reconnected");
    expect(tag).not.toMatch(/\sdisabled(=""|\s|>)/);
  });

  it("disables Stop generation while reconnecting but keeps Send enabled", () => {
    const markup = renderReconnecting({ isRunning: true });
    expect(buttonTag(markup, "Stop generation")).toMatch(/\sdisabled(=""|\s|>)/);
    expect(buttonTag(markup, "Queue until reconnected")).not.toMatch(/\sdisabled(=""|\s|>)/);
  });

  it("disables answering a pending question while reconnecting", () => {
    const markup = renderReconnecting({ isRunning: false, pending: true });
    const submitStart = markup.indexOf('type="submit"');
    const submitTag = markup.slice(
      markup.lastIndexOf("<button", submitStart),
      markup.indexOf(">", submitStart) + 1,
    );
    expect(submitTag).toMatch(/\sdisabled(=""|\s|>)/);
  });

  it("still disables Send when the environment is truly unavailable", () => {
    const markup = renderToStaticMarkup(
      createElement(ComposerPrimaryActions, {
        compact: true,
        pendingAction: null,
        isRunning: false,
        showPlanFollowUpPrompt: false,
        promptHasText: true,
        isSendBusy: false,
        sendDisabledReason: null,
        isConnecting: false,
        isEnvironmentUnavailable: true,
        isPreparingWorktree: false,
        hasSendableContent: true,
        onPreviousPendingQuestion: () => {},
        onInterrupt: () => {},
        onImplementPlanInNewThread: () => {},
      }),
    );
    expect(buttonTag(markup, "Environment disconnected")).toMatch(/\sdisabled(=""|\s|>)/);
  });

  it("disables and labels the send button while feedback is uploading", () => {
    const markup = renderSendButton("Sending feedback");

    expect(markup).toContain("disabled");
    expect(markup).toContain('aria-label="Sending feedback"');
  });

  it("offers Stop generation while a running turn is waiting for user input", () => {
    expect(renderPendingActions(true)).toContain('aria-label="Stop generation"');
  });

  it("does not offer Stop generation for a pending request without a running turn", () => {
    expect(renderPendingActions(false)).not.toContain('aria-label="Stop generation"');
  });

  it("uses a solid primary circle for Send", () => {
    const markup = renderSendButton();
    expect(markup).toContain("bg-(--primary)");
    expect(markup).toContain("text-(--on-primary)");
    expect(markup).toContain("rounded-full");
  });

  it("renders a queue action alongside stop while running with a sendable draft", () => {
    const markup = renderRunningActions(true);

    expect(markup).toContain('aria-label="Stop generation"');
    expect(markup).toContain('aria-label="Queue message"');
    expect(markup).toContain('type="submit"');
  });

  it("keeps stop as the only action while running with an empty composer", () => {
    const markup = renderRunningActions(false);

    expect(markup).toContain('aria-label="Stop generation"');
    expect(markup).not.toContain('aria-label="Queue message"');
  });
});
