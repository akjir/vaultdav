---
name: css-standards
description: Obsidian plugin CSS standards for styles.css: .vaultdav- scoping, Obsidian CSS custom property theming, zero !important or hardcoded colors, responsive @container Desktop/Mobile layouts, accessibility, and verification. Activate for any .css or UI class work.
---

# CSS Engineering Standards

Load on demand:
- [references/obsidian-theming-and-layout.md](references/obsidian-theming-and-layout.md): Obsidian CSS token catalog, responsive `@container` breakpoints, iOS/Android WebView quirks, accessibility checklist, and selector hygiene.

## 1. Core and Hygiene (`P-CSS-HYGIENE`)
- Indent with 4 spaces; enforce LF line endings, a single trailing EOF newline, and zero trailing whitespace.
- Group rules logically by UI region (toolbar, workspace layout, cards/sections, badges, lists, controls, settings preview, `@container` responsive overrides).
- Keep `styles.css` strictly synchronized with class names emitted by `src/ui/` and `src/settings.ts`; delete unused selectors in the same edit (`P-NO-DEAD-CODE`).

## 2. Namespace, Specificity and State Classes (`P-CSS-NAMESPACE`, `P-CSS-NO-IMPORTANT`, `P-CSS-NO-INLINE`)
- Prefix every plugin selector with `.vaultdav-` (for example `.vaultdav-log-*`, `.vaultdav-settings-*`, `.vaultdav-status-*`).
- Scope any child rule touching Obsidian classes (such as `.setting-item-info` or `.setting-item-control`) or native elements (`button`) strictly inside a `.vaultdav-*` parent selector; never style unscoped Obsidian globals.
- Prohibit `!important`; resolve cascade precedence through clean scoped selectors with low, flat specificity (`<= 2` compound levels where possible).
- Express visual states via `.is-*` modifier classes (`.is-selected`, `.is-active`, `.is-placeholder`, `.is-error`) toggled from TypeScript via `addClass`/`removeClass`/`toggleClass`; never assign inline `.style.*` properties (`no-static-styles-assignment`).

## 3. Obsidian Theme Tokens (`P-CSS-TOKENS`)
Load [references/obsidian-theming-and-layout.md](references/obsidian-theming-and-layout.md) for the full variable catalog.
- Use Obsidian CSS custom properties exclusively for surfaces, borders, text, status colors, accents, spacing, radii, and typography (`--background-*`, `--text-*`, `--interactive-*`, `--size-4-*`, `--radius-*`, `--font-*`).
- Prohibit hardcoded hex (`#rgb`, `#rrggbb`, `#rrggbbaa`) and `rgb()`/`rgba()`/`hsl()`/`hsla()` color literals so Light, Dark, High-Contrast, and third-party Obsidian themes render consistently.

## 4. Responsive Desktop/Mobile Layout, Accessibility and Performance (`P-CSS-RESPONSIVE`, `P-CSS-A11Y`, `P-CSS-PERF`)
- Support both narrow Obsidian sidebars/phones and wide main panes (`isDesktopOnly: false`) via `container-type: inline-size` and `@container` queries rather than fixed desktop viewport assumptions.
- Prevent horizontal overflow on long vault paths, conflict copies, and WebDAV URLs using `min-width: 0` on flex/grid containers plus `word-break: break-all` or `word-break: break-word`.
- Preserve mobile touch targets (`min-height: 28px` or larger on primary controls), pair `-webkit-user-select` with `user-select` for iOS Safari WebView parity, and use `font-variant-numeric: tabular-nums` on timestamps and transfer counters.
- Preserve visible keyboard focus styles (`:focus-visible`), semantic contrast tokens (`--text-on-accent` on `--interactive-accent`), and zero universal `*` selectors or layout-thrashing animations.

## 5. Verification
- Run `scripts/verify.sh` (`scripts/check-rules.mjs` enforces `.vaultdav-` scoping, zero `!important`, zero hardcoded color literals, and file hygiene; `tests/obsidian_linter.test.ts` enforces zero inline style assignments in `src/`).
