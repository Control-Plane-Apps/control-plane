export const SUMMARY_SHEET_TOP = 56;
const SUMMARY_SHEET_DISMISS_DISTANCE = 90;
const SUMMARY_SHEET_DISMISS_VELOCITY = 900;

export function clampSummarySheetDragOffset(translationY: number): number {
  "worklet";
  return Math.max(0, translationY);
}

export function shouldDismissSummarySheet(translationY: number, velocityY: number): boolean {
  "worklet";
  return (
    translationY > SUMMARY_SHEET_DISMISS_DISTANCE ||
    (translationY >= 0 && velocityY > SUMMARY_SHEET_DISMISS_VELOCITY)
  );
}

export function computeSummarySheetBackdropOpacity(
  translateY: number,
  sheetHeight: number,
): number {
  "worklet";
  if (sheetHeight <= 0) {
    return 0;
  }
  return Math.max(0, 1 - clampSummarySheetDragOffset(translateY) / sheetHeight);
}
