---
name: css-standards
description: Obsidian CSS rules for styles.css and UI classes (.vaultdav- scoping, tokens, RTL, touch, a11y). Activate for CSS/UI work.
---

# CSS Engineering Standards

Load on demand:
- [references/obsidian-theming-and-layout.md](references/obsidian-theming-and-layout.md): Obsidian CSS token catalog, built-in modifier classes, responsive `@container` and touch breakpoints, RTL and iOS WebView quirks, Obsidian focus-ring rules, and selector hygiene.

## 1. Core, Hygiene and Class Sync (`P-CSS-HYGIENE`, `P-NO-DEAD-CODE`)
- Indent with 4 spaces; enforce LF line endings, a single trailing EOF newline, and zero trailing whitespace.
- Group rules logically by UI region (status bar, toolbar, workspace layout, cards/sections, badges, lists, controls, settings preview, `@container` responsive overrides, `@media (pointer: coarse)` touch overrides).
- Keep every `.vaultdav-*` class selector in `styles.css` actively emitted in `src/` (`src/ui/`, `src/settings.ts`, `src/main.ts`); delete unused CSS selectors in the same edit (`P-NO-DEAD-CODE`). Structural region classes emitted in `src/` purely as semantic/test hooks (such as `.vaultdav-log-history-section`, `.vaultdav-log-details-section`) do not require empty rules in `styles.css`.
- Collapse optional empty containers inside flex/grid parents with `gap` via `:empty { display: none; }` (or omit them from the DOM) to prevent phantom spacing.

## 2. Scoping, Tokens, Layout & A11y (`P-CSS-NAMESPACE`, `P-CSS-TOKENS`, `P-CSS-RESPONSIVE`, `P-CSS-A11Y`)
Load [references/obsidian-theming-and-layout.md](references/obsidian-theming-and-layout.md) for the full variable catalog, responsive/RTL rules, and focus-ring requirements.
- Prefix every selector with `.vaultdav-[a-z0-9-]+`, `@keyframes` with `vaultdav-`, and variables with `--vaultdav-`. Ban `!important`, `*`, `#id`, `[class*=]`, `:has()`, depth `> 3`, hardcoded colors, numeric `z-index >= 10`, `@import`, external `url()`, and static inline styles in `src/`.
- Use `@container` queries, logical RTL properties, `-webkit-user-select` pairing, `min-height: 36px` touch targets under `@media (pointer: coarse)`, preserved `:focus-visible` outlines, ARIA labels/roles, and `prefers-reduced-motion: reduce` guards.

## 3. Verification
- Run `scripts/verify.sh --fast` or `scripts/verify.sh` (`scripts/rules/css.mjs`, `tests/obsidian_linter.test.ts` dead-class/focus-visible/ARIA/inline-style checks).
- Run `scripts/verify.sh --eslint` for zero-warning `eslint-plugin-obsidianmd` (`no-static-styles-assignment`) verification.
