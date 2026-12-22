export function phoneMenuWidth(width: number) {
  return Math.max(0, Math.min(328, width - 56));
}

export function isMenuDismissSwipe({ dx, dy, vx }: { dx: number; dy: number; vx: number }) {
  return -dx > Math.abs(dy) && (dx <= -48 || (dx <= -12 && vx < -0.5));
}

// The menu mounts outside the navigator. Clip scrolling rows at the host's
// safe edges, even when the originating screen has already consumed its inset.
export function phoneMenuFrame(width: number, insets: { top: number; bottom: number }) {
  return {
    width,
    flex: 1,
    marginTop: insets.top,
    marginBottom: insets.bottom,
    overflow: "hidden",
  } as const;
}
