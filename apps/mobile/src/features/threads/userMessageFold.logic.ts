/** Whether a sent message is taller than `lines` lines and folds behind Show more. */
export function userMessageFolds(
  contentHeight: number,
  lineHeight: number,
  lines: number,
): boolean {
  // Half a line of slack: paragraph spacing alone must not fold a message that fits.
  return lineHeight > 0 && contentHeight > lineHeight * (lines + 0.5);
}
