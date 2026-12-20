# Obsidian CSS Theming, Responsive Layout and Accessibility Reference

Details for Section 2 of [SKILL.md](../SKILL.md).

## 1. Obsidian CSS Custom Property Catalog (`P-CSS-TOKENS`)
Always prefer documented Obsidian theme variables over literal colors, fonts, borders, or spacing values so Light, Dark, High-Contrast, and community themes adapt automatically:
- **Surfaces and Borders:** `--background-primary`, `--background-secondary`, `--background-modifier-hover`, `--background-modifier-border`, `--background-modifier-border-hover`, `--background-modifier-border-focus`, `--border-width` (`1px`).
- **Text and Semantic Status:** `--text-normal`, `--text-muted`, `--text-accent`, `--text-accent-hover`, `--text-on-accent`, `--text-success`, `--text-warning`, `--text-error`.
- **Interactive Accents:** `--interactive-accent`, `--interactive-accent-hover` (pair with `--text-on-accent` for active chips and selected indicators).
- **Spacing and Radius:** `--size-2-1` (`2px`), `--size-4-1` (`4px`), `--size-4-2` (`8px`), `--size-4-3` (`12px`), `--size-4-4` (`16px`), `--radius-s` (`4px`), `--radius-m` (`8px`).
- **Typography:** `--font-interface`, `--font-monospace` (for vault file paths and WebDAV URLs), `--font-ui-smaller`, `--font-ui-small`, `--font-ui-medium`, `--font-medium`, `--font-semibold`.
- **Layering (`z-index`):** `--layer-cover`, `--layer-sidedock`, `--layer-status-bar`, `--layer-popover`, `--layer-modal`, `--layer-notice`, `--layer-menu`, `--layer-tooltip`. Never hardcode high `z-index` numbers (`>= 10`).

Built-in Obsidian modifier classes to reuse in `src/` instead of duplicating button themes:
- `mod-cta`: Primary call-to-action button (for example `"Synchronize now"`, `"Test connection"`).
- `mod-warning`: Destructive or cancellation button (for example `"Cancel sync"`, `"Confirm clear"`).

Allowed non-token literals:
- Structural zero/transparent resets (`0`, `transparent`, `currentColor`, `none`, `auto`, `100%`).
- Accent bars (`3px solid ...`), focus outlines (`2px solid ...`), and structural layout bounds (`min-height: 24px`, `min-height: 28px`, `min-height: 36px`, `max-height: 200px`, `max-height: 240px`, `minmax(250px, 320px)`).

Forbidden color literals:
- Hex (`#rgb`, `#rgba`, `#rrggbb`, `#rrggbbaa`), functional colors (`rgb()`, `rgba()`, `hsl()`, `hsla()`, `hwb()`, `lab()`, `lch()`, `oklab()`, `oklch()`, `color()`), and CSS named colors (`white`, `black`, `red`, `gray`, etc.).

## 2. Responsive Desktop, Mobile and RTL Layouts (`P-CSS-RESPONSIVE`)
Obsidian panes can dock into a narrow left/right sidebar (~260px), split into a medium leaf, open full-width on Desktop, or render on Android/iOS mobile sheets:
- **Container Queries over Viewport Queries:** Declare `container-type: inline-size` on the plugin workspace wrapper (for example `.vaultdav-log-workspace`) and switch from single-column (`minmax(0, 1fr)`) to two-column (`minmax(250px, 320px) minmax(0, 1fr)`) inside `@container (min-width: 680px)`.
- **Touch Ergonomics (`@media (pointer: coarse)`):** Keep Desktop controls compact (`min-height: 24px` to `28px`) and enlarge touch controls (`min-height: 36px`, comfortable padding) inside `@media (pointer: coarse)` for phones and tablets without relying on unscoped `.is-mobile` ancestors.
- **Overflow and Scroll Guards:** Set `min-width: 0` on flex/grid containers holding paths or URLs; apply `word-break: break-all` on monospace paths/URLs and standard `overflow-wrap: break-word` (never deprecated `word-break: break-word`) on prose summaries, notices, and error messages. Set `overscroll-behavior: contain` on bounded scrollable lists so inner scroll does not hijack the parent pane.
- **Wrapping Toolbars and Empty Containers:** Use `display: flex; flex-wrap: wrap` on toolbars, filter chip bars, summary pills, and pagination controls. Collapse optional empty containers inside flex/grid parents with `gap` (such as `.vaultdav-log-conflict-footer:empty`, `.vaultdav-log-run-footer:empty`, `.vaultdav-status:empty`) via `:empty { display: none; }` (or omit them from the DOM) so flex `gap` or status-bar padding does not create phantom spacing.
- **Logical Properties (RTL):** Prefer `border-inline-start`, `padding-inline-start`, `padding-inline-end`, and `text-align: start` over physical `left`/`right` properties so RTL Obsidian vaults mirror cleanly.
- **iOS Safari / WebView Quirks:** Pair `user-select: text` / `user-select: none` with `-webkit-user-select: text` / `-webkit-user-select: none` on selectable URL previews and non-selectable placeholders.
- **Tabular Numerals:** Apply `font-variant-numeric: tabular-nums` to all timestamps, durations, byte sizes, transfer total bars, summary pills, run summaries, pagination counters, and live status-bar progress so updating figures do not jitter horizontally.

## 3. Accessibility, Theme Safety and Focus Hygiene (`P-CSS-A11Y`)
- **Obsidian `box-shadow: none` Focus-Ring Trap:** Obsidian's default theme renders button keyboard focus via `box-shadow` (often with `outline: none`). Any custom `.vaultdav-*` `<button>` rule that resets `box-shadow: none` (or applies an inset shadow) MUST define a `:focus-visible` rule using `outline: 2px solid var(--background-modifier-border-focus); outline-offset: 2px;`.
- **Never Suppress Focus Rings:** Prohibit `outline: none` and `outline: 0` in `styles.css`.
- **Theme-Safe Controls:** Use native `<button type="button">` elements with explicit `color` (such as `var(--text-normal)` or `var(--text-on-accent)`), `cursor: pointer`, clear `:hover` states (`--background-modifier-hover`, `--interactive-accent-hover`, `--text-accent-hover`), and borders (`var(--border-width) solid var(--background-modifier-border)`) that remain visible in High-Contrast / `forced-colors` modes.
- **Semantics Beyond Color:** Never rely on color alone to convey sync status; pair semantic badge colors (`--text-success`, `--text-warning`, `--text-error`) with explicit Sentence-case text labels. Pair `.is-active` / `.is-selected` with `aria-pressed`, and add `aria-label` on inputs lacking visible `<label>` elements.
- **Motion:** Avoid layout-thrashing animations and `transition: all`; wrap any transitions or `@keyframes` animations in `@media (prefers-reduced-motion: reduce)` guards.

## 4. Selector Hygiene and Performance (`P-CSS-NAMESPACE`, `P-CSS-PERF`)
- Every selector in `styles.css` (including comma-separated lists and rules inside `@container`, `@media`, `@supports`, `@layer`, `@scope`, or `@starting-style`) must begin with `.vaultdav-[a-z0-9-]+`.
- Prefix every `@keyframes` name with `vaultdav-` and every declared CSS custom property with `--vaultdav-` (never declare variables on `:root` or `body`).
- Prohibit `!important`, universal `*`, `#id`, attribute-substring `[class*="..."]`, `:has()` (toggle explicit `.is-*` state classes instead), deep (`> 3` compound level) descendant selectors, and static inline styles in `src/` (`no-static-styles-assignment`).
- Keep `styles.css` self-contained without `@import` rules or external font/image `url(...)` references (zero external runtime network requests).
