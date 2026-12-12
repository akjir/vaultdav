## Summary

Describe the change and why it is needed.

## Related Issue

Closes #

## Verification Checklist

- [ ] Keeps zero runtime dependencies (imports in `src/` use only `"obsidian"` and relative paths).
- [ ] Preserves Desktop and Mobile compatibility (`isDesktopOnly: false`) and uses `Vault#configDir` dynamically.
- [ ] Uses Obsidian `requestUrl` for all HTTP/WebDAV requests and `ArrayBuffer` for binary file transfers.
- [ ] Follows code and CSS style standards (4-space indentation, strict TypeScript without `any`, alphabetically sorted functions and methods, Sentence case UI labels, `.vaultdav-` CSS scoping and Obsidian theme tokens).
- [ ] `scripts/verify.sh` passes cleanly (rule checks, `npm run typecheck`, `npm test`, and `npm run build`).
- [ ] `scripts/verify.sh --eslint` passes with zero warnings when touching Obsidian APIs, settings, UI strings, or manifest metadata.
- [ ] If `styles.css` or `src/ui/` changed: visually verified Light/Dark themes, narrow sidebar (~260px), keyboard `Tab` focus rings, RTL layout, and mobile touch targets.
- [ ] `CHANGELOG.md` is updated under `## [Unreleased]`.
- [ ] `README.md` and `AGENTS.md` are updated if settings, commands, or architecture changed.
