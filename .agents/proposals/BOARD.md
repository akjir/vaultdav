# Proposal Development Platform

This directory serves as the collaborative feature roadmap and specification hub between developer and AI assistant. Every feature idea, enhancement, or architectural change is tracked as an individual, version-controlled proposal.

## Proposal Board

### Active Proposals

| ID | Title | Date | Status | Specification |
| :--- | :--- | :--- | :--- | :--- |
| `007` | Client-Side End-to-End Encryption | `2026-10-15` | `Draft` | [007-client-side-e2ee.md](007-client-side-e2ee.md) |

### Completed Proposals

| ID | Title | Date | Status | Specification |
| :--- | :--- | :--- | :--- | :--- |
| `001` | Core Sync and WebDAV Architecture | `2026-10-14` | `Implemented` | [001-core-sync-and-webdav-architecture.md](001-core-sync-and-webdav-architecture.md) |
| `002` | Security Audit and Hardening | `2026-10-14` | `Implemented` | [002-security-audit-and-hardening.md](002-security-audit-and-hardening.md) |
| `003` | Large File Handling & Chunked Transfers | `2026-10-15` | `Implemented` | [003-large-file-chunking.md](003-large-file-chunking.md) |
| `004` | Event-Based Real-Time Synchronization | `2026-10-15` | `Implemented` | [004-event-based-realtime-sync.md](004-event-based-realtime-sync.md) |
| `005` | Selective Sync and `.vaultdavignore` | `2026-10-15` | `Implemented` | [005-selective-sync-and-vaultdavignore.md](005-selective-sync-and-vaultdavignore.md) |
| `006` | Mass Deletion Safety Guard | `2026-10-15` | `Implemented` | [006-mass-deletion-safety-guard.md](006-mass-deletion-safety-guard.md) |
| `008` | Visual Conflict Resolution and Diff UI | `2026-10-15` | `Implemented` | [008-visual-conflict-resolution.md](008-visual-conflict-resolution.md) |
| `009` | Mobile Network and Power State Detection | `2026-10-15` | `Implemented` | [009-mobile-network-detection.md](009-mobile-network-detection.md) |
| `010` | Sync History Log, Activity Overview, and Retention Strategy | `2026-11-24` | `Implemented` | [010-sync-history-log-and-overview.md](010-sync-history-log-and-overview.md) |
| `011` | WebDAV Retry Jitter, Retry-After, 502 Handling, and OC-Total-Length | `2026-12-09` | `Implemented` | [011-webdav-retry-jitter-and-oc-total-length.md](011-webdav-retry-jitter-and-oc-total-length.md) |
| `012` | Incremental Folder ETag Pruning for Remote Discovery | `2026-12-09` | `Implemented` | [012-incremental-folder-etag-pruning.md](012-incremental-folder-etag-pruning.md) |
| `013` | Cancellable Sync and Graceful Abort | `2026-12-09` | `Implemented` | [013-cancellable-sync-and-graceful-abort.md](013-cancellable-sync-and-graceful-abort.md) |
| `014` | Quiet Auto-Sync Notifications and Discovery Progress | `2026-12-09` | `Implemented` | [014-quiet-auto-sync-and-discovery-progress.md](014-quiet-auto-sync-and-discovery-progress.md) |
| `015` | Non-Mutating Connection Test Probe | `2026-12-09` | `Implemented` | [015-non-mutating-connection-probe.md](015-non-mutating-connection-probe.md) |
| `016` | Native Obsidian Trash Preference and Skipped-Path Diagnostics | `2026-12-09` | `Implemented` | [016-native-trash-and-skipped-path-diagnostics.md](016-native-trash-and-skipped-path-diagnostics.md) |
| `017` | DevDependency SemVer Pinning and Package Hygiene Guard | `2026-12-09` | `Implemented` | [017-dependency-pinning-and-ci-tooling.md](017-dependency-pinning-and-ci-tooling.md) |
| `018` | Lifecycle Sync Triggers (Startup, Resume, and Reconnect) | `2026-12-13` | `Implemented` | [018-lifecycle-sync-triggers.md](018-lifecycle-sync-triggers.md) |
| `019` | Temporary Pause for Automatic and Real-Time Sync | `2026-12-13` | `Implemented` | [019-temporary-pause-auto-sync.md](019-temporary-pause-auto-sync.md) |
| `020` | Per-Device Maximum File Size Filter | `2026-12-13` | `Implemented` | [020-per-device-max-file-size.md](020-per-device-max-file-size.md) |
| `021` | Resolve Active Conflict Copies from Sync Log | `2026-12-13` | `Implemented` | [021-sync-log-conflict-resolution.md](021-sync-log-conflict-resolution.md) |
| `022` | Dry-Run Sync Preview Modal | `2026-12-13` | `Implemented` | [022-dry-run-sync-preview.md](022-dry-run-sync-preview.md) |
| `023` | Sync Direction Modes and State Recovery Commands | `2026-12-13` | `Implemented` | [023-sync-direction-and-recovery-tools.md](023-sync-direction-and-recovery-tools.md) |
| `024` | Nextcloud Login Flow v2 Authentication | `2026-12-13` | `Implemented` | [024-nextcloud-login-flow-v2.md](024-nextcloud-login-flow-v2.md) |
| `025` | Remote Folder Browser and Nextcloud Storage Quota Indicator | `2026-12-13` | `Implemented` | [025-remote-folder-browser-and-quota.md](025-remote-folder-browser-and-quota.md) |
| `026` | Remote Rename Detection via Nextcloud File IDs | `2026-12-13` | `Implemented` | [026-remote-rename-detection-oc-fileid.md](026-remote-rename-detection-oc-fileid.md) |
| `027` | File Explorer Context Menu Actions | `2026-12-13` | `Implemented` | [027-file-explorer-context-actions.md](027-file-explorer-context-actions.md) |
| `028` | Opt-In Safe Obsidian Configuration Sync | `2026-12-13` | `Implemented` | [028-opt-in-safe-config-sync.md](028-opt-in-safe-config-sync.md) |
| `029` | Modular WebDAV Target Architecture | `2026-12-13` | `Implemented` | [029-modular-webdav-target-architecture.md](029-modular-webdav-target-architecture.md) |

## Status Lifecycle

```text
Draft ---> Approved ---> Implemented
      \--> Rejected
```

- **`Draft`:** Initial specification defining objective, technical design, verification plan, and implementation steps. Editable during `/verify-proposal`.
- **`Approved`:** Verified specification approved by the user for implementation via `/implement` or `vaultdav-dev-workflow`.
- **`Implemented`:** Implemented, verified against `scripts/verify.sh` (and `eslint-plugin-obsidianmd` when applicable), and finalized. Retained permanently for historical traceability.
- **`Rejected`:** Decided against, with documented reasoning. Listed under `### Rejected Proposals` when applicable.

## Workflow & Guidelines

Refer to the proposal skills for standard procedures:

- [`.agents/skills/proposal-workflow/SKILL.md`](../skills/proposal-workflow/SKILL.md): Creating, structuring, and updating proposals and `BOARD.md`.
- [`.agents/skills/proposal-verification-loop/SKILL.md`](../skills/proposal-verification-loop/SKILL.md): Bounded verification loop (`/verify-proposal <filepath>`) for `Draft` proposals.
- [`.agents/skills/implement/SKILL.md`](../skills/implement/SKILL.md): Three-phase isolated implementation pipeline (`/implement <proposal> [push]`).
