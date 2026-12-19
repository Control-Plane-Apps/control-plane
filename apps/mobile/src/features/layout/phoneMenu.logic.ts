export function phoneMenuWidth(width: number) {
  return Math.max(0, Math.min(328, width - 56));
}

export function isMenuDismissSwipe({ dx, dy, vx }: { dx: number; dy: number; vx: number }) {
  return -dx > Math.abs(dy) && (dx <= -48 || (dx <= -12 && vx < -0.5));
}
