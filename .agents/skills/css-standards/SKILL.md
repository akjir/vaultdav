---
name: css-standards
description: Obsidian CSS rules for styles.css and UI classes (.vaultdav- scoping, tokens, RTL, touch, a11y).
---

# CSS Engineering Standards

Load on demand:
- [references/obsidian-theming-and-layout.md](references/obsidian-theming-and-layout.md): Obsidian CSS token catalog, built-in modifier classes, responsive `@container` and touch breakpoints, RTL and iOS WebView quirks, Obsidian focus-ring rules, and selector hygiene.

## 1. Core, Hygiene and Class Sync (`P-CSS-HYGIENE`, `P-NO-DEAD-CODE`)
- Indent with 4 spaces; enforce LF line endings, a single trailing EOF newline, and zero trailing whitespace.
- Group rules logically by UI region (status bar, toolbar, workspace layout, cards/sections, badges, lists, controls, settings preview, `@container` responsive overrides, `@media (pointer: coarse)` touch overrides).
- Keep every `.vaultdav-*` class selector in `styles.css` actively emitted in `src/` (`src/ui/`, `src/settings*.ts`, `src/main.ts`); delete unused CSS selectors in the same edit (`P-NO-DEAD-CODE`). Structural region classes emitted in `src/` purely as semantic/test hooks (such as `.vaultdav-log-history-section`, `.vaultdav-log-details-section`) do not require empty rules in `styles.css`.

## 2. Scoping, Tokens, Layout & A11y (`P-CSS-NAMESPACE`, `P-CSS-TOKENS`, `P-CSS-RESPONSIVE`, `P-CSS-A11Y`)
Load [references/obsidian-theming-and-layout.md](references/obsidian-theming-and-layout.md) for the full variable catalog, selector bans, responsive/empty-container/RTL rules, and focus-ring requirements.
- Enforce `.vaultdav-` selector/variable/keyframe scoping, Obsidian theme tokens, `@container` and `@media (pointer: coarse)` responsiveness, logical RTL properties, preserved `:focus-visible` outlines, ARIA labels/roles, `prefers-reduced-motion: reduce` guards, and zero static inline styles in `src/`.

## 3. Verification
- Run `scripts/verify.sh --fast` or `scripts/verify.sh` (`scripts/rules/css.mjs`, `tests/obsidian_linter.test.ts` dead-class/focus-visible/ARIA/inline-style checks).
- Run `scripts/verify.sh --eslint` for zero-warning `eslint-plugin-obsidianmd` (`no-static-styles-assignment`) verification.
