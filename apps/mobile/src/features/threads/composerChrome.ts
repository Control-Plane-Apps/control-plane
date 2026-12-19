import { MOBILE_RADII, MOBILE_TYPOGRAPHY } from "../../lib/typography";

/**
 * Height of the collapsed composer on iPad and Android (pill + vertical
 * padding, excluding safe-area inset).
 */
export const COMPOSER_COLLAPSED_CHROME = 60;

/**
 * Height of the expanded composer on iPad and Android (card + toolbar +
 * vertical padding, excluding safe-area inset).
 */
export const COMPOSER_EXPANDED_CHROME = 156;

/**
 * Wrapper paddingTop above the collapsed composer.
 */
export const COMPOSER_COLLAPSED_TOP_PADDING = 6;

/**
 * Wrapper paddingTop above the expanded composer.
 */
export const COMPOSER_EXPANDED_TOP_PADDING = 8;

/**
 * Height of the collapsed iPhone pill composer (top padding 6 + pill height
 * MOBILE_RADII.composer * 2 = 48, excluding bottom safe-area / tab-bar inset).
 */
export const PHONE_COMPOSER_COLLAPSED_CHROME =
  COMPOSER_COLLAPSED_TOP_PADDING + MOBILE_RADII.composer * 2;

/**
 * Height of the expanded iPhone card composer with a single input line (top
 * padding 8 + card paddingTop 15 + 1 line message height 25 + 4pt spacer +
 * 44pt toolbar row + card paddingBottom 10, excluding bottom inset).
 */
export const PHONE_COMPOSER_EXPANDED_CHROME =
  COMPOSER_EXPANDED_TOP_PADDING + 15 + MOBILE_TYPOGRAPHY.message.lineHeight + 4 + 44 + 10;

export function estimateComposerChromeHeight(input: {
  readonly phoneComposer: boolean;
  readonly expanded: boolean;
  readonly hasDraftContent?: boolean;
  readonly hasReplyBar?: boolean;
  readonly hasApprovalPanel?: boolean;
}): number {
  if (input.phoneComposer) {
    const showsToolbarCard =
      input.expanded ||
      input.hasDraftContent === true ||
      input.hasReplyBar === true ||
      input.hasApprovalPanel === true;
    return showsToolbarCard ? PHONE_COMPOSER_EXPANDED_CHROME : PHONE_COMPOSER_COLLAPSED_CHROME;
  }
  return input.expanded ? COMPOSER_EXPANDED_CHROME : COMPOSER_COLLAPSED_CHROME;
}
