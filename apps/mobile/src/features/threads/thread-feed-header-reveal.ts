/**
 * LegendList can report onLoad before UIKit displays its end offset. Keep
 * measuring the overview, but never reveal it on a clock. An overflowing
 * conversation needs a native end landing as well as rows. A deliberate
 * scroll must always let the reader reach the overview.
 */
export function threadFeedHeaderVisible(input: {
  readonly empty: boolean;
  readonly awaitingSync: boolean;
  readonly loaded: boolean;
  readonly fits: boolean;
  readonly landed: boolean;
  readonly userScroll: boolean;
}): boolean {
  if (input.userScroll) return true;
  if (input.empty) return !input.awaitingSync;
  return input.loaded && (input.fits || input.landed);
}

export function nativeEndVisible(event: {
  readonly contentSize: { readonly height: number };
  readonly layoutMeasurement: { readonly height: number };
  readonly contentOffset: { readonly y: number };
}): boolean {
  const height = event.layoutMeasurement.height;
  // Ignore initial zero-size and origin events. A composer inset can make
  // the list scroll even when the raw content is shorter than the viewport.
  return (
    height > 0 &&
    event.contentSize.height > 0 &&
    event.contentOffset.y > 0 &&
    event.contentOffset.y + height >= event.contentSize.height - 1
  );
}
