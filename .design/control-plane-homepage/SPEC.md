# Control Plane homepage redesign: implementation spec

Source: Nick's Claude artifact "Control Plane homepage redesign", slug `c80215ba-c1f6-41df-8efb-de1952cef510`, version `1797725097-c932` (read 2026-12-20 UTC). Exported byte for byte into `source/` (index.html sha256 f1bbdc21..., style.css sha256 3d574672...). The artifact is a finished static page, so the source files ARE the spec. Do not reinterpret, restyle, re-copy or "improve" anything. Where this file and `source/` disagree, `source/` wins.

Reference screenshots in `screenshots/` were taken in the Control Plane built-in browser, rendering `source/` unmodified. Viewports: desktop 1440x1600 CSS px, narrow 390x1600 CSS px, light and dark (`prefers-color-scheme`), at scroll 0 (`1-top`), 1500 (`2-y1500`) and the end of the page (`3-end`).

## Target

- Site: `apps/control-plane-site/` (static, `build.mjs` copies `public/` to `dist/`, served by Vercel with `cleanUrls` and a strict CSP: `img-src 'self'`, `style-src 'self'`, `script-src 'self'`, no inline styles or scripts, no external images).
- Branch: `feat/workforce-site` (PR #308). This design replaces the previous homepage design on that branch entirely.

## File mapping

| Design file | Real file | Notes |
| --- | --- | --- |
| `source/index.html` | `public/index.html` | Replace body markup with the design's markup verbatim, apart from the adaptations below. |
| `source/style.css` | `public/style.css` | Replace wholesale. It already contains the `.document`, `.lede`, `.meta`, `.callout`, `.brand`, `.skip`, `.wrap` and footer rules the subpages (support, legal, policies, task-sync) use. Remove any old rules (e.g. mockups) no page references. |
| `source/mark.svg`, `app-store-badge.svg`, `providers/*` | `public/` same names | Overwrite with design bytes if they differ. |
| `source/screens/*.webp` | `public/screens/*.webp` | New. 12 files: app, app-narrow, machines, memory, phone, usage, each light and dark. |

Old images used only by the previous homepage (`desktop.png`, `iphone.png`, `tasks.png`, `usage.png`, `mockups.css` if present) may be deleted once nothing references them. Keep `og.png`, favicons, `apple-touch-icon.png`, `download.js`.

## Required adaptations (functionality to keep; nothing visual)

1. **Head**: keep the current production `<head>` content: canonical, og:*, twitter:*, favicon, apple-touch-icon, `/_vercel/insights/script.js`, `/download.js`, stylesheet as `/style.css` (test `test/task-sync-pages.test.mjs` asserts that exact link on subpages; keep the same form on the homepage). Title and description: use the design's description ("Coding agents, managed for you, on every computer you own. Free and open source for Mac and iPhone.") for `description`, `og:description`, `twitter:description`; title "Control Plane · Run your own AI engineering team" for title, og:title, twitter:title. Drop the design-only `claude:search` meta. Update `og:image:alt` only if og.png changes (it does not need to).
2. **Links**: design uses absolute `https://controlplane.work/...` URLs. Use the site-relative forms already in production: `/support`, `/privacy-policy`, `/terms-of-service`, `/security-policy`, `/api/download`. Brand link goes to `/`. GitHub, App Store and T3 Code links stay exactly as in the design. `data-download-location="hero"` stays on the Download button (download.js analytics).
3. **Asset paths**: design uses relative `mark.svg`, `screens/...`, `providers/...`; use root-absolute `/mark.svg`, `/screens/...`, `/providers/...` like the rest of the site.
4. **CSP**: no inline `style=` attributes and no inline scripts. The design has none; keep it that way. All SVG discs are inline `<svg>` elements in markup, which CSP allows.
5. **Personal note**: use the design's "Why this fork." text and caption exactly. It replaces the previous note text.
6. **Nav**: header nav is only Support and GitHub (no "Features" link, no arrow glyph), as in the design.

## Layout summary (for review; the CSS is authoritative)

- Header 88px, `.wrap` max 1200px with 32px gutters (20px under 640px). Brand: 32px mark + "Control Plane" 18px/650.
- Hero: H1 "Run your own AI engineering team." clamp(46px, 7.6vw, 108px), line-height 0.98, letter-spacing -0.05em, max-width 11em. Actions row: black pill "Download for Mac" (48px tall, 24px radius), Apple App Store badge 144x48 unaltered, muted "Free and open source".
- Stage: three overlapping half discs (amber #f2a65a, coral #ee8470, indigo #5865c8, `mix-blend-mode: multiply`) behind the app window screenshot (14px radius, large shadow). Under 800px the window switches to the narrow app screenshot, max-width 460px, centered.
- Four alternating feature rows (5fr copy / 7fr figure; `.flip` mirrors): 
  1. "Agents run on whichever of your computers has room." amber disc, machines card.
  2. "Answer their questions from your phone." indigo disc, phone (drop shadow, overlaps disc by 40px top and bottom).
  3. "Set a rule once. Every agent follows it." coral disc, memory card.
  4. "Use every AI plan you already pay for." plum (#523458) disc, usage card, plus six provider icons (Claude, Codex, Cursor, Grok, OpenCode, Antigravity) at 32px with 22px gaps; `.mono` icons invert in light mode only.
  H2 clamp(34px, 4.1vw, 58px), line-height 1.04, letter-spacing -0.042em. Under 800px rows stack, copy first, figure below.
- "Why this fork." two columns (5fr/7fr), letter 21px/1.6, caption muted 16px. Stacks under 800px.
- Footer: mark 16px + "Control Plane by Lucive. Built on T3 Code." and Support, Privacy, Terms, Security.
- Light and dark follow `prefers-color-scheme` only (no toggle). Every screenshot has a light and dark `<picture>` source.

## States to verify

- Desktop 1440 and 1280, tablet ~900, narrow 390 and 360: light and dark each. No horizontal scroll at any width (`.home { overflow-x: clip }`).
- Hover: links take `--accent`; primary button opacity 0.88. Focus-visible outline on links. Skip link appears on focus.
- Download button hits `/api/download` and fires the download.js analytics event. App Store badge opens the listing.
- Subpages (`/support`, `/legal`, `/privacy-policy`, `/terms-of-service`, `/security-policy`, `/task-sync`, `/task-sync/success`, `/task-sync/canceled`) still render correctly with the new style.css.
- `node --test apps/control-plane-site/test/` passes.

## Acceptance

Build screenshots at the same viewports, appearances and scroll stops must match `screenshots/` apart from the head/link adaptations above. Any visual difference is a defect unless listed here.
