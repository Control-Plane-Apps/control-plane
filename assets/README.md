# Brand icons

The vector tiles `app-icon-light.svg`, `app-icon-dark.svg`, and `app-icon-tinted.svg` are the sources of truth. The mark is three overlapping half circles:

- Light (`app-icon-light.svg`): warm cream background (`#FBF7F0`) with amber (`#F2A65A`), coral (`#EE8470`), and indigo (`#5865C8`) half circles, and orange-red (`#E25628`) and deep plum (`#523458`) overlaps.
- Dark (`app-icon-dark.svg`): charcoal background (`#1C1B1F`) with darkened amber (`#D9853C`), coral (`#E06A4E`), and indigo (`#6873DC`) half circles, and warm gold (`#FAB878`) and soft lilac (`#EDADE7`) overlaps.
- Tinted (`app-icon-tinted.svg`): stepped grayscale shapes over `#000000` for iOS system tinting.

The standalone mark SVGs live under `assets/prod/`:

- `assets/prod/control-plane-mark.svg`: transparent color mark for light backgrounds.
- `assets/prod/control-plane-mark-dark.svg`: transparent color mark tuned for dark backgrounds.
- `assets/prod/control-plane-mark-mono.svg`: separate one-color drawing for single-color surfaces (themed icons, status bar, inline UI marks). Never paint the color mark a single flat color: its shapes overlap and would merge into a blob.

Run `vp run icons:export` to render the shared app icon, iOS appearance variants, desktop icons, web manifest icons, and both marketing sites' favicons. Run `vp run icons:check` to check their contents. Every release channel uses the same assets. iOS selects light, dark, or tinted through `ios.icon` in the Expo config.

The Electron packaging path generates a single ICNS from the macOS PNG. It does not compile Icon Composer appearance assets, so macOS uses the light tile in both appearances. No ICNS is tracked; development and release packaging regenerate it from these PNGs.

The macOS PNG keeps the classic pre-Tahoe tile. The rounded 824x824 body inset 100px with its shadow comes from the tracked file, and the exporter only repaints the body with the master.

Do not edit the generated PNG or ICO files directly. Change a vector tile and export.

## Android launcher and mobile splash artwork

Android masks the central 72dp of a 108dp adaptive canvas, and the Android 12+ splash screen masks
the central two thirds of a 288dp canvas, so the square master tiles cannot be used directly. The
Android and mobile splash artwork is instead rendered from the Control Plane mark SVGs by
`vp run icons:export:android`:

- `apps/mobile/assets/android-icon-foreground-prod.png`: the transparent color mark, sized to stay
  inside the safe zone over the warm cream (`#FBF7F0`) adaptive background color.
- `apps/mobile/assets/android-splash-icon-prod.png` and `android-splash-icon-dark-prod.png`: the
  light and dark color marks at the full splash canvas, so the splash mask frames the mark like
  the launcher does.
- `apps/mobile/assets/ios-splash-icon-prod.png` and `ios-splash-icon-dark-prod.png`: the
  transparent light and dark color marks for the iOS splash screen, which draws its image unmasked
  over the light or dark splash background. Never point the iOS splash at the square app icon
  tiles: they show as a box over the splash background.
- `apps/mobile/assets/android-icon-mark.png` and `android-notification-icon.png`: flat white
  renders of `assets/prod/control-plane-mark-mono.svg` for Android's monochrome themed icon and
  the status bar.

Rerun the export after changing a mark SVG.
