/**
 * CSS width of the new tab device frame: the device's own width, shrunk to fit
 * the gray area (a size container) while keeping the device's proportions.
 */
export function newTabDeviceFrameWidth(
  size: { readonly width: number; readonly height: number },
  topGap: number,
): string {
  const ratio = Math.round((size.width / size.height) * 10_000) / 10_000;
  return `min(${size.width}px, 100cqw, calc((100cqh - ${topGap}px) * ${ratio}))`;
}
