/** Whether a sent message is taller than `lines` lines and folds behind Show more. */
export function userMessageFolds(
  contentHeight: number,
  lineHeight: number,
  lines: number,
): boolean {
  // Half a line of slack: paragraph spacing alone must not fold a message that fits.
  return lineHeight > 0 && contentHeight > lineHeight * (lines + 0.5);
}

export interface UserMessageFoldMeasurement {
  readonly key: string;
  readonly height: number;
}

/**
 * Update the recorded unclipped content height from an `onLayout` callback.
 *
 * When `UserMessageFold` clips its container with `maxHeight`, Yoga propagates
 * that cap as a `FitContent` constraint to `T3MarkdownTextShadowNode`, which
 * clamps the inner view's measured height down to the fold limit. Writing that
 * clamped height back into state flips `userMessageFolds` to false, removes
 * `maxHeight`, re-measures the full height, and oscillates on every frame.
 *
 * Ignore measurements taken while clipped, and for a fixed `key` (lineHeight,
 * width, content) keep the largest unclipped height so a stale clipped
 * `onLayout` arriving right after opening "Show more" cannot collapse the fold.
 */
export function nextUserMessageFoldMeasurement(
  current: UserMessageFoldMeasurement,
  input: {
    readonly key: string;
    readonly measuredHeight: number;
    readonly clipped: boolean;
  },
): UserMessageFoldMeasurement {
  const baseHeight = current.key === input.key ? current.height : 0;
  if (input.clipped || !Number.isFinite(input.measuredHeight) || input.measuredHeight <= 0) {
    if (current.key === input.key) {
      return current;
    }
    return { key: input.key, height: 0 };
  }
  const nextHeight = Math.max(baseHeight, input.measuredHeight);
  if (current.key === input.key && nextHeight === current.height) {
    return current;
  }
  return { key: input.key, height: nextHeight };
}
