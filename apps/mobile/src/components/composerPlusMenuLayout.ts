// Fork-owned. Where the iPhone composer's plus menu sits (board Compose-Spec, Plus menu):
// it lines up with the composer's left edge and is centered on the plus. The keyboard
// stays open, and it lives in its own system window above the app, so the menu stops
// just above it instead of running under it.

export const PLUS_MENU_WIDTH = 280;
export const PLUS_MENU_PADDING = 24;
export const PLUS_MENU_ROW_HEIGHT = 44;
export const PLUS_MENU_ROW_GAP = 24;
const EDGE_GAP = 8;
const SCREEN_EDGE = 12;

export function plusMenuHeight(rowCount: number): number {
  return (
    PLUS_MENU_PADDING * 2 +
    rowCount * PLUS_MENU_ROW_HEIGHT +
    Math.max(rowCount - 1, 0) * PLUS_MENU_ROW_GAP
  );
}

export function plusMenuFrame(input: {
  /** The plus button in window coordinates. */
  readonly anchor: { readonly x: number; readonly y: number; readonly height: number };
  readonly windowWidth: number;
  readonly windowHeight: number;
  /** Height of the open keyboard, 0 when it is closed. */
  readonly keyboardHeight: number;
  readonly safeTop: number;
  readonly safeBottom: number;
  readonly rowCount: number;
}): { readonly left: number; readonly top: number; readonly height: number } {
  const height = plusMenuHeight(input.rowCount);
  const centered = input.anchor.y + input.anchor.height / 2 - height / 2;
  const lowestBottom =
    input.windowHeight - Math.max(input.keyboardHeight, input.safeBottom) - EDGE_GAP;
  const top = Math.max(Math.min(centered, lowestBottom - height), input.safeTop + EDGE_GAP);
  const left = Math.min(
    Math.max(input.anchor.x - 4, SCREEN_EDGE),
    Math.max(input.windowWidth - PLUS_MENU_WIDTH - SCREEN_EDGE, SCREEN_EDGE),
  );
  return { left, top, height };
}
