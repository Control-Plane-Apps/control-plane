# Control Plane homepage, phone layout: implementation spec

Source: Nick's Claude artifact "Control Plane homepage, phone and desktop" (slug `54dda062-f0d8-4dec-9493-a5be2de91906`). Current revision: `1797727262-faaa` (read 2026-12-20 UTC, see "Revision 2" below; first export was `1797726947-84d9`). Four boards, exported into `source/boards/`:

| Board | File | Size |
| --- | --- | --- |
| Phone (target of this work) | `source/boards/Phone.html` | 393 x 3815 |
| Phone, dark | `source/boards/Phone-dark.html` | 393 x 3815 |
| Desktop | `source/boards/Desktop.html` | 1440 x 4482 |
| Desktop, dark | `source/boards/Desktop-dark.html` | 1440 x 4482 |

The boards are flattened snapshots: every element carries its computed values as inline `style`. Those inline values ARE the spec. Image `src`s were rewritten from artifact blobs to `source/assets/`; every blob is byte-identical (sha256) to the file already in `apps/control-plane-site/public/` (`mark.svg`, `app-store-badge.svg`, `providers/*`). No new raster assets. `source/canvas.json` is the board layout.

Reference screenshots (`screenshots/design-*.png`) were taken in the Control Plane built-in browser, rendering the boards unmodified, in 1600 CSS px slices: phone `1-top` (y 0), `2-y1600`, `3-end` (y 2215) at 786 x 3200 (2x); desktop `1-top`, `2-y1600`, `3-end` (y 2882) saved at 1280 x 1422 (the browser downscales 1440 x 1600 by 0.889). `screenshots/before-ed402af-393-light-1-top.png` is the current branch at 393 px for comparison.

## Revision 2 (`1797727262-faaa`, 2026-12-20): copy changes, all boards

| Where | Was | Now |
| --- | --- | --- |
| Hero H1 (phone and desktop) | Run your own AI engineering team. | **Run your own AI engineering org.** |
| Feature 1 H2 (phone and desktop) | Agents run on whichever of your computers has room. | **Agents run wherever there’s room: Mac, Linux or Windows.** (typographic apostrophe U+2019) |
| Machines card row 2 (phone and desktop) | Mac mini | **Linux server** |
| Machines card row 3 (phone and desktop) | Mac Studio | **Mac mini** |

Rows 1 and 4 (MacBook Pro, Office PC) and every number are unchanged. Phone board height 3860 to 3815 only trims empty space after the footer: every element keeps its position (measured: machines card y 1058.6, footer links y 3726.4 in both revisions). No layout, color or asset change.

Measured wrapping in the built-in browser (system font): hero is 2 lines on both boards, "Run your own AI / engineering org." (phone 46 px, desktop 108 px). Feature 1 H2 is 3 lines on both: "Agents run wherever / there’s room: Mac, / Linux or Windows." The build must match these breaks at 393 and 1440.

What this means for the build:
- `<h1>` text, and the repeated headline in `<title>`, `og:title` and `twitter:title`: "Control Plane · Run your own AI engineering org". Descriptions do not contain the headline and stay. `og.png` shows different copy ("Build bigger, faster on your own network.") and is not regenerated in this scope.
- Feature 1 `<h2>` text.
- The machines figure on desktop and tablet uses `screens/machines-{light,dark}.webp`, which still show Mac mini / Mac Studio. Replace them with CSP-safe SVGs (`screens/machines-{light,dark}.svg`) mapped 1:1 from the Desktop / Desktop-dark board machines card (five columns including Disk I/O), same rendered size and position, and delete the old webps once unreferenced. The phone machines SVG uses the new names too.
- Leave every other "team" in the repo alone (product copy, docs, subpages, tests). Only the homepage headline and its metadata change.

## Diff against the previous design (`.design/control-plane-homepage/`)

- **Desktop: copy only (Revision 2).** Apart from the Revision 2 copy, the desktop boards redraw the same page with vector mocks in place of the `screens/*.webp` screenshots; copy, layout and the 1440 render match the current build (checked side by side). Keep the desktop and tablet build exactly as it is at `ed402af86`.
- **Phone: new.** The previous design only had the generic `< 800px` stack (narrow app screenshot, same figures shrunk). The phone board is a dedicated layout, below.

## Target and scope

- `apps/control-plane-site/public/index.html`, `public/style.css`, new files under `public/screens/phone/`. Branch `feat/workforce-site` (PR #308, public).
- The phone layout applies at `max-width: 640px` (the existing gutter breakpoint). 641 to 800 px keeps the current tablet stack, 801+ keeps desktop. Nothing above 640 px may change; compare against `.design/control-plane-homepage/screenshots/` and the current build.
- Keep everything SPEC 1 (`.design/control-plane-homepage/SPEC.md`) "Required adaptations" lists: production `<head>`, site-relative links (`/support`, `/privacy-policy`, `/terms-of-service`, `/security-policy`, `/api/download`, brand to `/`), `data-download-location="hero"` on Download, `/download.js`, `/_vercel/insights/script.js`, root-absolute asset paths, the personal note text, skip link, CSP (`img-src 'self'`, `style-src 'self'`, `script-src 'self'`: no inline `style=` attributes, no inline scripts, no external images).
- The board's `https://controlplane.work/...` links map to the site-relative forms. GitHub, App Store and T3 Code links stay as in the board.

## Phone layout (<= 640 px). Values from `Phone.html`; dark values from `Phone-dark.html`

Page: background #fafafa / dark #121212, text #1b1c1f / dark #ececed, muted #6a6b6d / dark #aaaaaa (existing tokens). Content column 353 px at 393 = 20 px gutters (existing).

1. **Header**: height 72 px (desktop stays 88). Brand unchanged (32 px mark, 18 px / 650). Nav 14 px, gap 16, each link `padding: 12px 0` so the tap target is ~46 px tall.
2. **Hero** section padding `36px 0 40px`. H1 "Run your own AI engineering org." 46 px / 0.98, letter-spacing -0.05em (the clamp already yields this at 393; confirm at 360).
   - Actions row: flex, wrap, gap 12, margin-top 28.
   - **App Store badge first** (`order: -1`), 144 x 48, unaltered.
   - **Download for Mac becomes the secondary pill** on phone: height 48, radius 24, padding 0 12, 15 px / 600, `flex: 1 0 auto`, centered text, background #fff with inset 1 px ring #e5e5e5; dark background #181818, ring #333, text #ececed. Same `<a>`, same href and `data-download-location="hero"`; only its phone styling changes. Desktop keeps the black primary pill.
   - "Free and open source" wraps to its own line under the buttons (margin-left 0), muted.
3. **Stage (hero art)**: the three multiply half discs stay (same paths and colors, full-bleed `inset: 0`, `preserveAspectRatio="none"`). Stage `padding-top: 28px`, `display: flow-root`, `clip-path: inset(-100px 0 0)` so the phone is cut off at the stage's bottom edge.
   - In place of the narrow app screenshot: an **iPhone mock** (`role="img"`, aria-label "An iPhone shows the Storefront coordinator reporting on two managers and four agents."), width 86%, max-width 330 px, centered, `filter: drop-shadow(0 4px 14px rgba(0,0,0,.22))`, aspect 417 / 876, negative bottom margin so only the top ~405 px of a 303.57 x 637.71 phone shows (board: `margin-bottom: -232.96px` at 393 px width; express it as a percentage of the phone height, about -36.5% of the mock's height, so it scales at 360).
   - Content (exact copy): status bar "9:41"; Storefront title with menu and "1" buttons; user bubble "Ship the new checkout this week, and make search faster."; reply "I split this between two managers, with four agents working under them."; bullets **Payment form**: running tests now, **Receipt email**: ready for review, **Search filters**: size and color work, **Faster search**: 900 ms down to 120 ms; "I need one decision from you on the receipt email."; composer "Ask anything" (sits below the visible crop).
4. **Feature rows** (four). Each section: single column, `gap: 36px`, `margin-top: 88px`; heading block `padding: 0 20px`; H2 34 px / 1.04, letter-spacing -0.042em (same as current clamp floor). No body copy (none exists on desktop either).
   - Figure: `position: relative; display: grid; place-items: center; min-height: 330px; padding: 44px 0; margin: 0`.
   - Half disc: the same path in an `<svg viewBox="0 0 700 860" preserveAspectRatio="none" aria-hidden="true">`, absolutely positioned, width 92%, height 100%. Rows 1 and 3 anchor right (`inset: 0 0 0 auto`, `transform: scaleX(-1)`), rows 2 and 4 anchor left (`inset: 0`). The disc bleeds to the screen edge (figure is full viewport width, not inside the 20 px gutter).
   - Card: width 88%, max-width 400 px, radius 24, `box-shadow: 0 18px 54px rgba(0,0,0,.24)`, background #fff / dark #181818, overflow hidden. Usage card: width 72%, max-width 380.
   1. "Agents run wherever there’s room: Mac, Linux or Windows." Amber disc #f2a65a. **Machines card, phone variant: no Disk I/O column** (columns Machines, CPU, Memory, Disk free; rows MacBook Pro 1 agent 18% 52% 132 GB; Linux server 2 agents 34% 48% 267 GB; Mac mini 4 agents 46% 61% 576 GB; Office PC 3 agents 57% 70% 387 GB). Aspect 340 / 257.
   2. "Answer their questions from your phone." Indigo disc #5865c8. **Decision card** in place of the phone screenshot: Storefront mark + "Storefront"; "Add a tracking link to the receipt email?" (600); "1 of 2"; close X; black pill "Add the link", "Other", "Why?". Aspect 369 / 161.
   3. "Set a rule once. Every agent follows it." (second sentence `display: inline-block` so it never splits). Coral disc #ee8470. **One rule card** (card padding 10 px 6 px): "Test checkout before every review" (500), "Run the full checkout test, then ask for review." (muted), "storefront · preference · proposed by Checkout · 2026-12-19" (12 px muted), Drop and outlined Keep. Aspect 330 / 178.
   4. "Use every AI plan you already pay for." Provider icons under the heading (margin-top 32, gap 22, 32 px, existing `.mono` invert rules). Plum disc #523458. **Usage card**: Usage left / Resets in; Claude Work (Session 62% 2h 12m, Weekly 41% 2d 7h), Claude Personal (Session 100% 5h, Weekly 87% 4d 5h), Codex Pro (Session 88% 3h 24m, Weekly 75% 3d 8h). Claude bars #d97757, Codex bars #4185de, track #ebebeb. Aspect 284 / 278.
5. **Why this fork.** padding `104px 0 80px`, one column, gap 24. Quote 19 px / 1.6, paragraphs `margin: 0 0 20px`, `text-wrap: pretty`; caption 16 px muted. Same copy.
6. **Footer** padding `30px 0 42px`, wraps; nav gap 20, links `padding: 12px 0` (tap targets).

## How to build the mocks (CSP safe)

The board draws the five mocks (hero iPhone, machines, decision, rule, usage) with absolutely positioned elements and inline styles, which the CSP forbids. Build each as a **static SVG file**, light and dark, under `public/screens/phone/` (e.g. `hero-light.svg`, `hero-dark.svg`, `machines-*.svg`, `decision-*.svg`, `rule-*.svg`, `usage-*.svg`). Map each board element 1:1: `left/top/width/height/border-radius` to `<rect x y width height rx>`, text spans to `<text>` with the same font-size, weight, letter-spacing, color and baseline (top + line-height ~0.8), system font stack `-apple-system, BlinkMacSystemFont, "Segoe UI", system-ui, sans-serif`, `font-variant-numeric: tabular-nums` where the board has it. Use the `viewBox` of the mock's own box (e.g. machines `0 0 345.82 261.39`). Embed them with `<picture><source media="(prefers-color-scheme: dark)" srcset="...-dark.svg"><img src="...-light.svg" alt="(the board's aria-label)" width height></picture>`, `loading="lazy"` below the fold. The Storefront diamond and status bar icons are inline paths in the board: copy them.

Phone-only markup: show the iPhone mock and the phone card variants only at <= 640 px and the existing `screens/*.webp` pictures above that (two `<picture>`s toggled by CSS classes, or `<source media="(max-width: 640px)">` inside the existing `<picture>`s, which avoids loading both). Prefer the `<source media>` route; then aspect ratios and widths change per breakpoint in CSS only.

## States to verify

- 360, 390/393 (phone layout), ~700 (tablet, unchanged), 800/801 boundary, 1280 and 1440 (unchanged). Light and dark each. No horizontal scroll at any width (`overflow-x: clip` stays).
- Phone build vs `screenshots/design-phone-393-*` at the same scroll stops: positions within a few px, identical copy and colors. Desktop 1440 vs `screenshots/design-desktop-1440-*` and the current build: no change.
- Hover/focus: link hover color, Download hover, focus-visible outlines, skip link on focus; tap targets >= 44 px for header and footer links.
- Download still hits `/api/download` with the `hero` analytics location; App Store badge opens the listing.
- Subpages (`/support`, `/legal`, `/privacy-policy`, `/terms-of-service`, `/security-policy`, `/task-sync`, `/task-sync/success`, `/task-sync/canceled`) unchanged at 390 and 1440.
- `node apps/control-plane-site/build.mjs`, `node --test apps/control-plane-site/test/`, scoped lint on changed files, link check over `public/` (every local href/src resolves).

## Preview in the built-in browser

The Control Plane browser cannot reach WSL ports. Use the Mini preview the coordinator serves (`http://100.105.98.61:8797/index.html?v=<sha>`, ask the manager to refresh it after a push), or render a pushed commit directly: open the current Mini preview origin, then in `preview_evaluate` fetch `index.html`, `style.css` and assets from `https://raw.githubusercontent.com/Control-Plane-Apps/control-plane/<sha>/apps/control-plane-site/public/`, inline them (CSS into a `<style>`, images as data URLs) and `document.write` the result. That route skips CSP, so check CSP separately by grepping for `style=` and inline scripts.
