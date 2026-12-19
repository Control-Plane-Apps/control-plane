import { describe, expect, it } from "vite-plus/test";
import {
  COMPOSER_COLLAPSED_CHROME,
  COMPOSER_EXPANDED_CHROME,
  estimateComposerChromeHeight,
  PHONE_COMPOSER_COLLAPSED_CHROME,
  PHONE_COMPOSER_EXPANDED_CHROME,
} from "./composerChrome";

describe("estimateComposerChromeHeight", () => {
  it("matches the resting iPhone pill height when collapsed with no draft, reply, or approval", () => {
    expect(PHONE_COMPOSER_COLLAPSED_CHROME).toBe(54);
    expect(
      estimateComposerChromeHeight({
        phoneComposer: true,
        expanded: false,
        hasDraftContent: false,
        hasReplyBar: false,
        hasApprovalPanel: false,
      }),
    ).toBe(PHONE_COMPOSER_COLLAPSED_CHROME);
  });

  it("uses the expanded iPhone card estimate when expanded or carrying a draft, reply, or approval", () => {
    expect(PHONE_COMPOSER_EXPANDED_CHROME).toBe(106);
    expect(
      estimateComposerChromeHeight({
        phoneComposer: true,
        expanded: true,
      }),
    ).toBe(PHONE_COMPOSER_EXPANDED_CHROME);
    expect(
      estimateComposerChromeHeight({
        phoneComposer: true,
        expanded: false,
        hasDraftContent: true,
      }),
    ).toBe(PHONE_COMPOSER_EXPANDED_CHROME);
    expect(
      estimateComposerChromeHeight({
        phoneComposer: true,
        expanded: false,
        hasReplyBar: true,
      }),
    ).toBe(PHONE_COMPOSER_EXPANDED_CHROME);
    expect(
      estimateComposerChromeHeight({
        phoneComposer: true,
        expanded: false,
        hasApprovalPanel: true,
      }),
    ).toBe(PHONE_COMPOSER_EXPANDED_CHROME);
  });

  it("keeps iPad and Android collapsed and expanded estimates unchanged", () => {
    expect(
      estimateComposerChromeHeight({
        phoneComposer: false,
        expanded: false,
        hasDraftContent: true,
        hasReplyBar: true,
        hasApprovalPanel: true,
      }),
    ).toBe(COMPOSER_COLLAPSED_CHROME);
    expect(
      estimateComposerChromeHeight({
        phoneComposer: false,
        expanded: true,
      }),
    ).toBe(COMPOSER_EXPANDED_CHROME);
  });
});
