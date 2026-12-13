---
name: css-standards
description: Obsidian CSS standards for styles.css and UI classes (.vaultdav- scoping, theme tokens, responsive/RTL/touch/a11y, zero inline styles). Activate for any .css or UI class work.
---

# CSS Engineering Standards

Load on demand:
- [references/obsidian-theming-and-layout.md](references/obsidian-theming-and-layout.md): Obsidian CSS token catalog, built-in modifier classes, responsive `@container` and touch breakpoints, RTL and iOS WebView quirks, Obsidian focus-ring rules, and selector hygiene.

## 1. Core, Hygiene and Class Sync (`P-CSS-HYGIENE`, `P-NO-DEAD-CODE`)
- Indent with 4 spaces; enforce LF line endings, a single trailing EOF newline, and zero trailing whitespace.
- Group rules logically by UI region (status bar, toolbar, workspace layout, cards/sections, badges, lists, controls, settings preview, `@container` responsive overrides, `@media (pointer: coarse)` touch overrides).
- Keep every `.vaultdav-*` class selector in `styles.css` actively emitted in `src/` (`src/ui/`, `src/settings.ts`, `src/main.ts`); delete unused CSS selectors in the same edit (`P-NO-DEAD-CODE`). Structural region classes emitted in `src/` purely as semantic/test hooks (such as `.vaultdav-log-history-section`, `.vaultdav-log-details-section`) do not require empty rules in `styles.css`.
- Collapse optional empty containers inside flex/grid parents with `gap` via `:empty { display: none; }` (or omit them from the DOM) to prevent phantom spacing.

## 2. Namespace, Specificity, Tokens & Inline Styles (`P-CSS-NAMESPACE`, `P-CSS-NO-IMPORTANT`, `P-CSS-NO-INLINE`, `P-CSS-TOKENS`)
Load [references/obsidian-theming-and-layout.md](references/obsidian-theming-and-layout.md) for the full variable catalog, allowed structural literals, and selector rules.
- Prefix every selector with `.vaultdav-[a-z0-9-]+` (across all at-rules), every `@keyframes` with `vaultdav-`, and every plugin CSS variable with `--vaultdav-` (never on `:root`/`body`). Scope child overrides (`.setting-item-*`, `button`) inside a `.vaultdav-*` ancestor; reuse Obsidian `mod-cta` / `mod-warning` when appropriate.
- Prohibit `!important`, `*`, `#id`, `[class*="..."]`, `:has()`, deep (`> 3` compound) chains, hardcoded colors (hex, color functions, named colors), numeric `z-index >= 10` (use `--layer-*`), `@import`, and external `url(...)`.
- Toggle states via `.is-*` classes (`classList.toggle`/`addClass`). Prohibit static inline styles in `src/` (`.style.* =`, `setAttr("style")`, `setCssStyles`, `attr: { style }`); allow `setCssProps({ "--vaultdav-...": val })` only for runtime-computed values.

## 3. Responsive Desktop/Mobile, RTL, Accessibility & Performance (`P-CSS-RESPONSIVE`, `P-CSS-A11Y`, `P-CSS-PERF`)
See [references/obsidian-theming-and-layout.md](references/obsidian-theming-and-layout.md) Sections 2–3 for full responsive, RTL, and focus-ring rules.
- Use `container-type: inline-size` + `@container` queries (`isDesktopOnly: false`), `min-width: 0` + `word-break: break-all` / `overflow-wrap: break-word` (never `word-break: break-word`), `overscroll-behavior: contain`, logical RTL properties, `-webkit-user-select` pairing, and `font-variant-numeric: tabular-nums`.
- Expand touch targets (`min-height: 36px`) inside `@media (pointer: coarse)`. Never suppress focus (`outline: none`/`0`); pair every custom `box-shadow: none` button rule with `:focus-visible`. Set explicit `color`, ARIA attributes (`aria-pressed`, `aria-label`), non-color status labels, and `prefers-reduced-motion: reduce` guards.

## 4. Verification
- Run `scripts/verify.sh --fast` or `scripts/verify.sh` (`scripts/rules/css.mjs`, `tests/obsidian_linter.test.ts` dead-class/focus-visible/ARIA/inline-style checks).
- Run `scripts/verify.sh --eslint` for zero-warning `eslint-plugin-obsidianmd` (`no-static-styles-assignment`) verification.
