// Pure geometry for PhoneTopBand, kept free of react-native imports so it stays
// unit-testable in node.

import { themeColorWithAlpha } from "../../lib/mobileTheme";

/** Space the fade keeps running below the bottom of the header buttons. */
export const PHONE_TOP_BAND_TAIL = 24;
const FADE_STEPS = 8;

export type PhoneTopBandLayout = {
  /** Total band height from the top edge of the screen. */
  readonly height: number;
  /** Where the page color stops being fully opaque, from the top edge. */
  readonly fadeStart: number;
  /** A single CSS gradient for `experimental_backgroundImage`. */
  readonly backgroundImage: string;
};

function round(value: number, digits: number): number {
  const scale = 10 ** digits;
  return Math.round(value * scale) / scale;
}

/**
 * One continuous band behind a transparent iPhone header: the page color is opaque over the
 * status bar and the top quarter of the header buttons, then eases out (smoothstep, so it has no
 * slope at either end and no visible seam) and is gone `PHONE_TOP_BAND_TAIL` below the buttons.
 * `headerHeight` includes the status bar, as the navigator reports it.
 */
export function phoneTopBandLayout(input: {
  readonly safeTop: number;
  readonly headerHeight: number;
  readonly buttonHeight: number;
  readonly color: string;
}): PhoneTopBandLayout {
  const bar = Math.max(input.headerHeight - input.safeTop, input.buttonHeight);
  const buttonMiddle = input.safeTop + bar / 2;
  const fadeStart = buttonMiddle - input.buttonHeight / 4;
  const height = buttonMiddle + input.buttonHeight / 2 + PHONE_TOP_BAND_TAIL;
  const stops = [`${themeColorWithAlpha(input.color, 1)} 0%`];
  for (let step = 0; step <= FADE_STEPS; step += 1) {
    const t = step / FADE_STEPS;
    const alpha = 1 - t * t * (3 - 2 * t);
    const offset = fadeStart + (height - fadeStart) * t;
    stops.push(
      `${themeColorWithAlpha(input.color, round(alpha, 3))} ${round((offset / height) * 100, 2)}%`,
    );
  }
  return { height, fadeStart, backgroundImage: `linear-gradient(to bottom, ${stops.join(", ")})` };
}
