# Hydra — Brand Asset Kit

Three variants of the Hydra identity, all centered on the same three-headed serpent and infinity knot. This folder is the one home for each file: hydra reads its icons from here, so replacing a file changes the app at hydra's next restart.

## What hydra uses

Minimal is the default. Picking Engraved or Sculptural in the web app's settings ([Name and icon](../docs/web.md#name-and-icon)) uses the same files of that variant's folder.

| Place | File |
| --- | --- |
| Browser tab | `icons/minimal/web/tab-icon.png` |
| Installed web app (Dock, Home Screen) | `icon-192.png`, `icon-512.png`, `maskable-192.png`, `maskable-512.png` and `apple-touch-icon.png` in `icons/minimal/web/` |
| Web app's sidebar | `icons/minimal/web/icon-192.png` |
| The choices in the web app's settings | `icon-192.png` in each `icons/<variant>/web/` |
| The Mac app `hydra web app` makes | `icons/minimal/macos/Hydra.icns` (an uploaded image is converted to this format) |
| The repo's README | `logos/minimal/lockups/hydra-horizontal-on-dark.svg` and `-on-light.svg` |
| A picture for a new bot ([Discord](../docs/discord.md), [Slack](../docs/slack.md)) | `social/minimal/avatar-512.png` |

The addresses the web app serves them at are in [web/build.ts](../web/build.ts).

**`tab-icon` is not from the original kit.** It is the whole mark, as large as its rounded tile allows, so it reads beside a tab's name as it does in the sidebar. The ivory is a shade lighter and the fine lines that muddy at 16 px are left out. In Minimal the gaps around the knot are a little wider; in Engraved the lines that part the necks and the knot are dark instead of grey. Both are drawn from their vectors (`tab-icon.svg`). Sculptural has no vector, so its is the master's mark, brightened.

**The maskable and Apple icons are redrawn too** (`maskable-192.png`, `maskable-512.png`, `apple-touch-icon.png`). The kit's put its rounded tile on a square of a slightly different black, which showed as a faint second tile once a phone or the Dock cut its own shape. These are the mark on one flat obsidian.

## Which file for which use

| Usage | Recommended asset |
| --- | --- |
| macOS Dock / Finder | `icons/sculptural/macos/Hydra.icns` |
| Native macOS Xcode app | `icons/sculptural/macos/AppIcon.appiconset/` |
| Website header (dark UI) | `logos/minimal/hydra-on-dark.svg` |
| Website header (light UI) | `logos/minimal/hydra-on-light.svg` |
| Website full horizontal brand lockup | `logos/minimal/lockups/hydra-horizontal-on-dark.svg` |
| Favicon / browser tab | `icons/minimal/web/tab-icon.png` |
| Web app install / PWA | `icons/minimal/web/` including `site.webmanifest` |
| Windows / cross-platform desktop icon | `icons/sculptural/windows/Hydra.ico` |
| macOS status / menu bar | `logos/minimal/menu-bar/HydraTemplate.imageset/` |
| Larger editorial or in-app brand illustration | `logos/engraved/hydra-on-dark.svg` |
| Monochrome / print | `logos/minimal/hydra-monochrome-dark.svg` |

Open `preview.html` in a browser to compare the variants at different sizes and backgrounds.

## Variants

- **Sculptural:** warm ivory porcelain with fine amber inlay. Full-color raster app artwork.
- **Engraved:** ivory heraldic mark with fine taupe contours. Vector and raster, dark and light background variants.
- **Minimal:** bold flat heraldic form with the single continuous amber sweep. Vector and raster, dark and light background variants.

The individual high-resolution masters are faithful refinements of the approved concept sheet, not pixel-identical crops. The sheet is `source/approved-concept-sheet.png`. Transparent heraldic SVGs are editable color-separated Bézier path tracings. They have been simplified and normalized for practical use; they may differ slightly from the original artwork. The sculptural icon is intentionally raster, to preserve its shading and material finish. The original generated logo renders are retained as source references, not recommended as production transparency.

## Asset structure

Each `icons/<variant>/` contains:
- Original generated source and 1024 × 1024 PNG and WebP masters.
- PNG sizes from 16 to 1024 pixels.
- macOS ICNS, iconset, and Xcode AppIcon asset catalog.
- Windows multi-resolution ICO.
- Website tab icon, favicon PNGs and ICO (an SVG too in the heraldic variants), Apple touch icon, 192/512 PWA icons, safe-area maskable PWA icons, manifest, and HTML head snippet.

Engraved and Minimal, the two heraldic (vector) variants, each have a `logos/<variant>/` with:
- True SVG path marks on transparent backgrounds in dark/light colorways and one-color versions.
- Transparent PNG exports at 128, 256, 512 and 1024 px; WebP exports of color marks.
- Horizontal and stacked lowercase hydra brand lockups with outlined wordmark.
- macOS menu-bar template marks at 1x, 2x and 3x, plus Xcode image asset.

## Integrating

**Native macOS:** Copy the chosen AppIcon.appiconset into your Xcode asset catalog, or use Hydra.icns as the bundled icon file. Build and check in Finder, Dock, Spotlight and the app switcher. These are macOS assets; no iOS-specific AppIcon catalog is provided.

**Electron/Tauri:** Use the selected ICNS for macOS, ICO for Windows, and PNG for Linux; check framework-specific bundler configuration.

**Web:** Copy the chosen `web/` files into your site's public asset directory. Use the supplied head snippet, with `tab-icon.png` in place of its two favicons, and adapt the paths and manifest start URL to match your deployment. Use SVGs for header logos and large artwork, and `tab-icon` at 16 px. Background-specific marks are transparent, not baked into a rectangle.

**Menu bar:** Use a template image, letting the system apply its light/dark appearance. The black pixels are the intended alpha-bearing silhouette.

## Visual principles

- One body, many heads: independent agency and unified orchestration.
- Warm ivory is the principal mark color; amber is a controlled accent.
- Prefer the dark palette already present in Hydra's UI.
- Preserve the silhouette and infinity knot. Do not stretch, add outlines, or add glows.
- Use the minimal heraldic design for most small brand applications.
- Give the mark clear space of roughly 1/8 of its width whenever possible.
- Always check the brand at the actual size and on the actual background.

## Palette

Approximate colors derived from a screenshot of hydra's web app; adjust to your application's actual design tokens if needed.

| Token | Hex |
| --- | --- |
| Obsidian | #14130F |
| Ivory | #E9E5DA |
| Amber | #D9A444 |
| Taupe | #8D887F |
| Deep ochre (light background accent) | #B58227 |

The lowercase wordmark is an optional, simple sans-serif lockup made to match the existing interface's feel. It is an original proposed wordmark, not a verified match to a product font or existing font setting.

## Social and launch graphics

`social/engraved/` and `social/minimal/` contain square 512 px avatars, 1200 × 630 Open Graph previews and 1500 × 500 banners. The banners are supplied as SVG and PNG, ready for use or further refinement.
GitHub shows a link to this repo with the picture set in its settings (**Settings → General → Social preview**): upload `social/minimal/open-graph-1200x630.png`.

**Validation:** Raster files and bundle dimensions were inspected, ICO and ICNS files were decoded, and the logo SVGs were rendered on light and dark backgrounds. Actual native Dock appearance was not tested on macOS. The PNGs were then made smaller without changing a pixel, apart from those redrawn above.
