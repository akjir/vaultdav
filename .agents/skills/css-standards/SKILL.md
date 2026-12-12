---
name: css-standards
description: Obsidian plugin CSS standards for styles.css and UI classes: .vaultdav- scoping, Obsidian theme tokens, zero !important/inline styles/hardcoded colors, responsive @container and touch layouts, RTL, focus-visible accessibility, and automated verification. Activate for any .css or UI class work.
---

# CSS Engineering Standards

Load on demand:
- [references/obsidian-theming-and-layout.md](references/obsidian-theming-and-layout.md): Obsidian CSS token catalog, built-in modifier classes, responsive `@container` and touch breakpoints, RTL and iOS WebView quirks, Obsidian focus-ring rules, and selector hygiene.

## 1. Core, Hygiene and Class Sync (`P-CSS-HYGIENE`, `P-NO-DEAD-CODE`)
- Indent with 4 spaces; enforce LF line endings, a single trailing EOF newline, and zero trailing whitespace.
- Group rules logically by UI region (status bar, toolbar, workspace layout, cards/sections, badges, lists, controls, settings preview, `@container` responsive overrides, `@media (pointer: coarse)` touch overrides).
- Keep every `.vaultdav-*` class selector in `styles.css` actively emitted in `src/` (`src/ui/`, `src/settings.ts`, `src/main.ts`); delete unused CSS selectors in the same edit (`P-NO-DEAD-CODE`). Structural region classes emitted in `src/` purely as semantic/test hooks (such as `.vaultdav-log-history-section`, `.vaultdav-log-details-section`) do not require empty rules in `styles.css`.
- Collapse optional empty containers inside flex/grid parents with `gap` via `:empty { display: none; }` (or omit them from the DOM) to prevent phantom spacing.

## 2. Namespace, Specificity, State Classes and Inline Styles (`P-CSS-NAMESPACE`, `P-CSS-NO-IMPORTANT`, `P-CSS-NO-INLINE`)
- Prefix every selector with `.vaultdav-[a-z0-9-]+` (including comma-separated lists and rules inside `@container`, `@media`, `@supports`, `@layer`, `@scope`, and `@starting-style`), prefix every `@keyframes` name with `vaultdav-`, and prefix any plugin-defined CSS custom property with `--vaultdav-` (never declare custom properties on `:root` or `body`).
- Scope child rules touching Obsidian classes (`.setting-item-info`, `.setting-item-control`) or native elements (`button`) strictly inside a `.vaultdav-*` parent selector; never style unscoped Obsidian globals. Reuse Obsidian built-in semantic button classes (`mod-cta`, `mod-warning`) when appropriate.
- Prohibit `!important`, universal `*` selectors, `#id` selectors, `[class*="..."]` selectors, and deep (`> 3` compound levels) descendant chains; resolve cascade precedence through flat scoped selectors (`<= 2` compound levels where possible).
- Express visual states via `.is-*` modifier classes (`.is-selected`, `.is-active`, `.is-placeholder`, `.is-error`) toggled from TypeScript via `classList.add`/`remove`/`toggle` (or Obsidian's `addClass`/`removeClass`/`toggleClass`).
- Prohibit static inline styles in `src/` (`.style.* =`, `.style.setProperty`, `.style.cssText`, `setAttribute("style")`, `setAttr("style")`, `attr: { style: ... }`, `setCssStyles`; `no-static-styles-assignment`). Use Obsidian's `setCssProps({ "--vaultdav-...": value })` only if a style value is genuinely computed dynamically at runtime.

## 3. Obsidian Theme Tokens and Isolation (`P-CSS-TOKENS`)
Load [references/obsidian-theming-and-layout.md](references/obsidian-theming-and-layout.md) for the full variable catalog.
- Use Obsidian CSS custom properties exclusively for surfaces, borders, text, hover/focus states, status colors, accents, spacing, radii, typography, and layering (`--background-*`, `--text-*`, `--interactive-*`, `--border-width`, `--size-2-1`, `--size-4-*`, `--radius-*`, `--font-*`, `--layer-*`).
- Prohibit hardcoded color literals: hex (`#rgb`..`#rrggbbaa`), color functions (`rgb()`, `rgba()`, `hsl()`, `hsla()`, `hwb()`, `lab()`, `lch()`, `oklab()`, `oklch()`, `color()`), and CSS named colors (`white`, `black`, `red`, etc.). Allow only structural keywords (`transparent`, `currentColor`, `inherit`, `none`).
- Never use arbitrary numeric `z-index` values (`>= 10`); use Obsidian `--layer-*` variables when layering is required. Keep `styles.css` self-contained without `@import` or external `url(...)` resources.

## 4. Responsive Desktop/Mobile, RTL, Accessibility and Performance (`P-CSS-RESPONSIVE`, `P-CSS-A11Y`, `P-CSS-PERF`)
- Support narrow Obsidian sidebars/phones and wide main panes (`isDesktopOnly: false`) via `container-type: inline-size` and `@container` queries rather than fixed desktop viewport assumptions.
- Prevent horizontal overflow on long vault paths, conflict copies, and WebDAV URLs using `min-width: 0` on flex/grid containers, `word-break: break-all` on monospace paths/URLs, and standard `overflow-wrap: break-word` (never deprecated `word-break: break-word`) on prose. Set `overscroll-behavior: contain` on bounded scrollable inner lists.
- Use CSS logical properties (`border-inline-start`, `padding-inline-start`, `padding-inline-end`, `text-align: start`) for RTL vault compatibility, pair `-webkit-user-select` with `user-select` for iOS WebView parity, and apply `font-variant-numeric: tabular-nums` on all timestamps, durations, transfer counters, and live status-bar progress.
- Keep interactive controls usable on Desktop (`min-height: 24px` to `28px`) and expand touch targets (`min-height: 36px` or larger) inside `@media (pointer: coarse)` for iOS/Android phones and tablets.
- Never suppress focus rings (`outline: none` or `outline: 0`). Whenever a custom `.vaultdav-*` button resets `box-shadow: none` (or sets an inset shadow), explicitly define a `:focus-visible` rule (`outline: 2px solid var(--background-modifier-border-focus); outline-offset: 2px;`) because Obsidian's default theme renders button focus via `box-shadow`.
- Explicitly set `color` on custom-styled controls for third-party theme safety, pair `.is-*` state classes with ARIA attributes (`aria-pressed`, `aria-label`), avoid color-only status indicators, and honor `prefers-reduced-motion: reduce` for any transitions or animations.

## 5. Verification
- Run `scripts/verify.sh --fast` or `scripts/verify.sh` (`scripts/check-rules.mjs` via `scripts/rules/` enforces `.vaultdav-` scoping across all at-rules, `@keyframes vaultdav-*`, `--vaultdav-*` custom properties, zero `!important`/`*`/`#id`/`[class*=]`/deep chains/hardcoded colors/`outline: none`/`word-break: break-word`/high `z-index`/`@import`/external `url()`, zero inline style mutations in `src/`, and file hygiene).
- Run `npm test` (`tests/obsidian_linter.test.ts` enforces zero dead `.vaultdav-*` classes in `styles.css`, `:focus-visible` parity for every `box-shadow: none` rule, accessible labels on UI inputs, native `<button>` click targets in `src/ui/`, and complete inline-style guards).
- Run `scripts/verify.sh --eslint` for zero-warning `eslint-plugin-obsidianmd` (`no-static-styles-assignment`) verification.
