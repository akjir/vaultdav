# Obsidian CSS Theming, Responsive Layout and Accessibility Reference

Details for Sections 3 and 4 of [SKILL.md](../SKILL.md).

## 1. Obsidian CSS Custom Property Catalog (`P-CSS-TOKENS`)
Always prefer Obsidian theme variables over literal colors, fonts, or spacing values so Light, Dark, High-Contrast, and community themes adapt automatically:
- **Surfaces and Borders:** `--background-primary`, `--background-secondary`, `--background-modifier-hover`, `--background-modifier-border`.
- **Text and Semantic Status:** `--text-normal`, `--text-muted`, `--text-accent`, `--text-on-accent`, `--text-success`, `--text-warning`, `--text-error`.
- **Interactive Accents:** `--interactive-accent` (pair with `--text-on-accent` for active chips and selected indicators).
- **Spacing and Radius:** `--size-4-1` (`4px`), `--size-4-2` (`8px`), `--size-4-3` (`12px`), `--radius-s`, `--radius-m`.
- **Typography:** `--font-interface`, `--font-monospace` (for vault file paths and WebDAV URLs), `--font-ui-smaller`, `--font-ui-small`, `--font-ui-medium`, `--font-medium`, `--font-semibold`.

Allowed non-token literals:
- Structural zero/transparent resets (`0`, `transparent`, `none`, `auto`, `100%`).
- Hairline borders (`1px solid ...`, `3px solid ...`), compact badge/chip padding (`2px 7px`, `2px 8px`), and structural layout constraints (`min-height: 28px`, `max-height: 240px`, `minmax(250px, 320px)`).

## 2. Responsive Desktop and Mobile Layouts (`P-CSS-RESPONSIVE`)
Obsidian panes can be docked into a narrow left/right sidebar (~260px), split into a medium leaf, opened full-width on Desktop, or rendered on Android/iOS mobile sheets:
- **Container Queries over Viewport Queries:** Declare `container-type: inline-size` on the plugin workspace wrapper (for example `.vaultdav-log-workspace`) and switch from single-column (`minmax(0, 1fr)`) to two-column (`minmax(250px, 320px) minmax(0, 1fr)`) inside `@container (min-width: 680px)`.
- **Overflow Guards:** Set `min-width: 0` on flex and grid containers holding file paths or URLs; apply `word-break: break-all` on monospace paths/URLs and `word-break: break-word` on prose summaries and error details.
- **Wrapping Toolbars:** Use `display: flex; flex-wrap: wrap` on toolbars, filter chip bars, summary pills, and pagination controls so narrow panes wrap cleanly instead of clipping horizontally.
- **iOS Safari / WebView Quirks:** Pair `user-select: text` / `user-select: none` with `-webkit-user-select: text` / `-webkit-user-select: none` on selectable URL previews and non-selectable placeholders.

## 3. Accessibility and Focus Hygiene (`P-CSS-A11Y`)
- Never suppress browser/Obsidian focus rings (`outline: none`) without providing a clear `:focus-visible` indicator using `--interactive-accent`.
- Keep interactive controls distinguishable from static badges: use native `<button>` elements with `cursor: pointer`, hover states (`--background-modifier-hover`), and readable touch heights (`min-height: 28px` for toolbar actions).
- Never rely on color alone to convey sync status; pair semantic badge colors (`--text-success`, `--text-warning`, `--text-error`) with explicit Sentence-case text labels.
- Respect `prefers-reduced-motion: reduce` if adding transitions or animations.

## 4. Selector Hygiene and Performance (`P-CSS-NAMESPACE`, `P-CSS-PERF`)
- Every selector in `styles.css` (including comma-separated lists and selectors inside `@container` or `@media`) must start with a `.vaultdav-` class selector.
- Avoid universal `*`, attribute-substring `[class*="..."]`, and deep (`> 3` level) descendant selectors.
- Keep `styles.css` self-contained without `@import` rules or external font/image `url(...)` references (zero external runtime network requests).
