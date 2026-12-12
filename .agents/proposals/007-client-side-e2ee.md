# Proposal 007: Client-Side End-to-End Encryption

- **Status:** Draft
- **Date:** 2026-10-15
- **Scope:** `src/types.ts`, `src/crypto/e2ee.ts`, `src/ui/passphrase_modal.ts`, `src/settings.ts`, `src/log.ts`, `src/sync/state.ts`, `src/sync/engine.ts`, `src/main.ts`, `styles.css`, `tests/e2ee.test.ts`, `tests/passphrase_modal.test.ts`, `tests/log.test.ts`, `tests/settings.test.ts`, `tests/state.test.ts`, `tests/engine.test.ts`, `tests/main.test.ts`, `tests/obsidian_linter.test.ts`

## 1. Objective
Users synchronizing vaults to corporate or shared Nextcloud servers require cryptographic confidentiality and tamper protection so the remote server never stores plaintext note contents or substitutes files undetected. This proposal introduces zero-dependency client-side End-to-End Encryption (E2EE) using the Web Crypto API (`crypto.subtle`) with crypto-agile `PBKDF2-HMAC-SHA512` (`600,000` iterations), `HKDF-SHA512`, a random 256-bit per-vault master salt, 256-bit key commitment, canonical path binding, and a `1 MiB` STREAM chunked `AES-256-GCM` envelope applied before WebDAV `PUT` and after WebDAV `GET`. Paired with the built-in 256-bit recovery passphrase generator and Obsidian `SecretStorage` (or session-only RAM storage), file contents resist classical and harvest-now, decrypt-later quantum attacks on both Desktop and Mobile (`isDesktopOnly: false`).

## 2. Technical Design

### 2.1. Settings, Secret Storage, Session RAM Mode, and Redaction (`src/types.ts`, `src/settings.ts`, `src/ui/passphrase_modal.ts`, `src/main.ts`, `src/log.ts`, `styles.css`)
- **Zero Plaintext Passphrases in `data.json`:** Never store the encryption passphrase in `VaultDavSettings` or `<config-dir>/plugins/vaultdav/data.json`.
- Extend `VaultDavSettings` with:
  - `enableEncryption: boolean` (default: `false`)
  - `encryptionPassphraseMode: EncryptionPassphraseMode` (`"secret_storage" | "session_only"`, default: `"secret_storage"`)
  - `encryptionPassphraseSecret: string` (default: `""`, Obsidian `SecretStorage` secret ID validated with `sanitizeSecretId`)
- Extend `SyncStateData` with optional `encryptionMasterSalt?: string` (Base64-encoded 32-byte per-vault random salt).
- Extend `SyncStateRecord` with:
  - `remoteSize?: number` (remote ciphertext size in bytes when encrypted)
  - `encrypted?: boolean` (`true` when the synced remote object is VaultDAV-encrypted; absent or `false` for legacy plaintext records)
- **Declarative Settings (`VaultDavSettingTab.getSettingDefinitions()`):** Add a group with heading `"End-to-end encryption"` (no deprecated `display()` fallback, strict `ui/sentence-case`, no `"VaultDAV"`/`"settings"`/`"options"` in headings):
  - `"Enable client-side encryption"` (`type: "toggle"`, key `"enableEncryption"`): `"Encrypt file contents locally with AES-256-GCM before uploading to Nextcloud."`
  - `"Passphrase storage mode"` (`type: "dropdown"`, key `"encryptionPassphraseMode"`, disabled when `!enableEncryption`):
    - `"secret_storage"`: `"Obsidian secret storage (recommended)"`
    - `"session_only"`: `"Session memory only (prompt per session)"`
    - Description: `"Store the encryption passphrase in Obsidian secret storage or keep it only in memory for the current session."`
  - `"Encryption passphrase"` (`type: "secret"`, key `"encryptionPassphraseSecret"`, disabled when `!enableEncryption || encryptionPassphraseMode !== "secret_storage"`):
    - Description: `"Select or create a secret for your vault encryption passphrase. Never stored in plugin data or sent to the server. Use a 256-bit generated passphrase for post-quantum security."`
  - `"Passphrase generator and strength"` (`render: (setting) => ...`, disabled when `!enableEncryption`):
    - Renders a native `"Generate 256-bit passphrase"` button and a non-blocking entropy warning badge (using scoped `.vaultdav-e2ee-*` classes in `styles.css`, Obsidian theme tokens only, zero inline styles, zero `innerHTML`).
    - When estimated entropy is below `128` bits (computed locally from character-class pool size and length without logging or exposing the secret), display a warning advising a `256`-bit generated passphrase for offline and post-quantum resistance.
- **256-Bit Recovery Passphrase Generator & Session Unlock Modal (`src/ui/passphrase_modal.ts`):**
  - `generateRecoveryPassphrase()`: generates `32` random bytes (`256` bits) via `crypto.getRandomValues` and encodes them into unambiguous Crockford Base32 (`52` characters grouped in 4-character hyphenated blocks).
  - `PassphraseGeneratorModal` (native Obsidian `Modal`): displays the generated passphrase with a `"Copy passphrase"` button, an optional `"Save to secret storage"` or `"Use for this session"` action, and an explicit backup warning (`"Save a backup copy in a password manager. Lost passphrases cannot recover encrypted files."`). Clears in-memory references on `onClose()`.
  - `PassphraseUnlockModal` / `promptPassphraseModal` (native Obsidian `Modal` with `AbortSignal` and single-settlement cleanup): prompts for the passphrase (`input.type = "password"`, mobile lowercase attributes) when `encryptionPassphraseMode === "session_only"` and the session is locked.
- **Session-Only RAM Lifecycle and Passphrase Handling (`src/main.ts`):**
  - Store the unlocked session passphrase strictly as an NFC-normalized UTF-8 `Uint8Array` in memory (`private sessionPassphraseBytes: Uint8Array | null = null`) so it can be deterministically wiped with `.fill(0)` on `onunload()`, when disabling encryption, when switching storage mode, or via the `"Lock encryption session"` command (`id: "lock-encryption"`, `name: "Lock encryption session"`, no default hotkey).
  - **Never `.trim()` the encryption passphrase:** Unlike `url` or `username`, `loadSettings()`, `SecretStorage` lookups, and `PassphraseUnlockModal` must preserve exact leading and trailing whitespace and reject only `passphrase.length === 0`.
  - On manual sync (`triggerSync("manual")`) while locked in `"session_only"` mode, prompt via `promptPassphraseModal`; if cancelled, abort sync cleanly. On automatic or real-time sync (`triggerSync("auto")`, `triggerTargetedSync`) while locked, skip quietly with a debug log (never interrupt the user with a modal).
- **Structured Log Redaction (`src/log.ts`):**
  - Extend `SENSITIVE_LOG_KEYS_LOWER` with `"encryptionpassphrase"`, `"encryptionpassword"`, `"keycommit"`, `"keymaterial"`, `"masterkey"`, `"passphrase"`, and `"rawkey"`.
  - Do **not** perform blind global string replacement of user passphrases in `redactSensitiveText` (which corrupts error messages when a passphrase is a common short word). Instead, never interpolate passphrases or key material into thrown `Error` objects or log arguments.

### 2.2. STREAM Chunked AEAD Envelope and Web Crypto Pipeline (`src/crypto/e2ee.ts`)
Use `globalThis.crypto.subtle` and `globalThis.crypto.getRandomValues` exclusively (zero external dependencies):
- **Constants & Bounds:**
  - `ENVELOPE_MAGIC = "VDAV"` (`0x56, 0x44, 0x41, 0x56`), `ENVELOPE_VERSION = 0x01`, `KDF_ID_PBKDF2_SHA512 = 0x01`.
  - `DEFAULT_PBKDF2_ITERATIONS = 600_000`; decryption enforces `MIN_PBKDF2_ITERATIONS = 220_000` and `MAX_PBKDF2_ITERATIONS = 5_000_000` (prevents downgrade and CPU-DoS attacks).
  - `DEFAULT_CHUNK_SIZE = 1_048_576` (`1 MiB`); decryption enforces `MIN_CHUNK_SIZE = 65_536` (`64 KiB`) and `MAX_CHUNK_SIZE = 16_777_216` (`16 MiB`).
  - `HEADER_SIZE = 110` bytes, `AUTH_TAG_BYTES = 16` bytes, `MIN_ENVELOPE_SIZE = 126` bytes (0-byte file = 1 final empty chunk).
  - `MAX_MASTER_KEYS_PER_SESSION = 8` distinct `(kdfId, iterations, masterSalt)` entries per sync session.
- **Fixed Authenticated Header (`110 bytes`):**
  | Byte Offset | Length | Field | Description |
  | :--- | :--- | :--- | :--- |
  | `0..3` | `4 B` | `MAGIC` | ASCII `"VDAV"` (`0x56, 0x44, 0x41, 0x56`) |
  | `4` | `1 B` | `VERSION` | Envelope version `0x01` |
  | `5` | `1 B` | `KDF_ID` | KDF identifier (`0x01` = `PBKDF2-HMAC-SHA512`) |
  | `6..9` | `4 B` | `ITERATIONS` | Big-endian `uint32` KDF iteration count (`600,000` default) |
  | `10..13` | `4 B` | `CHUNK_SIZE` | Big-endian `uint32` plaintext chunk size (`1,048,576` default) |
  | `14..45` | `32 B` | `MASTER_SALT` | Random 256-bit per-vault salt (`crypto.getRandomValues`) |
  | `46..77` | `32 B` | `FILE_SALT` | Random 256-bit per-file salt (`crypto.getRandomValues`) |
  | `78..109` | `32 B` | `KEY_COMMIT` | 256-bit key commitment derived via `HKDF-SHA512` |
- **Chunked STREAM Body (`110..end`):**
  - Split plaintext of `N` bytes into `K = N === 0 ? 1 : Math.ceil(N / CHUNK_SIZE)` chunks (`0 .. K - 1`).
  - Every non-final chunk (`0 <= i < K - 1`) has exact plaintext length `CHUNK_SIZE` (`CHUNK_SIZE + 16` encrypted bytes). The final chunk (`K - 1`) has `0 <= len <= CHUNK_SIZE` (`len === 0` is allowed only when `K === 1`; reject trailing empty chunks when `K > 1`).
  - Exact ciphertext size: `computeExpectedEncryptedSize(N, CHUNK_SIZE) = 110 + N + K * 16`.
  - Exact inverse capacity: `computeMaxPlaintextSize(maxCiphertextBytes, CHUNK_SIZE)` returns the largest plaintext size whose encrypted envelope fits within `maxCiphertextBytes`.
  - **In-Place Buffer Allocation (Mobile/iOS Memory Efficiency):** Pre-allocate a single output `Uint8Array(encryptedSize)` (on encrypt) or `Uint8Array(plaintextSize)` (on decrypt) and write each `<= 1 MiB` chunk directly into its target slice, avoiding whole-file intermediate copies.
  - **Deterministic 12-Byte STREAM Nonce per Chunk `i`:** `uint64BE(i)` in bytes `0..7`, `0x00, 0x00, 0x00` in bytes `8..10`, and `IS_FINAL` (`0x00` non-final, `0x01` final) in byte `11`. Because every encryption derives an independent 256-bit `AES_KEY` from a fresh 256-bit `FILE_SALT`, `(AES_KEY, nonce)` never repeats.
  - **Canonical Path & Per-Chunk AAD:**
    - Canonicalize the vault path once: `canonicalPath = util.normalizeVaultPath(vaultPath).normalize("NFC").toLowerCase()` (reject empty path). Case-folding and NFC normalization preserve compatibility across macOS/iOS, Windows, and Linux while preventing cross-file substitution attacks.
    - Reuse one pre-allocated AAD `Uint8Array` per file containing `HEADER_BYTES (110 B) || uint32BE(pathBytes.length) || pathBytes || uint64BE(chunkIndex) || uint8(isFinal)`, updating only the trailing 9 bytes per chunk (zero hot-path allocations).
- **Two-Stage Key Derivation, Unicode NFC, Key Commitment, and Buffer Zeroization:**
  1. **Passphrase Normalization and Base Key Import:** Normalize the passphrase with `passphrase.normalize("NFC")` before UTF-8 encoding (or consume already-normalized session bytes), import it once into a non-extractable `PBKDF2` `CryptoKey` inside `createCryptoContext`, and immediately zero-fill (`fill(0)`) the temporary `Uint8Array` password buffer in a `finally` block.
  2. **Master Key Derivation (Stampede-Safe In-Flight `Promise` Cache):**
     - Cache derived `HKDF` master keys in `Map<string, Promise<CryptoKey>>` keyed by `${kdfId}:${iterations}:${masterSaltBase64}`. Insert the in-flight `Promise` synchronously before `await` so concurrent transfers share a single `PBKDF2` computation (preventing 4x parallel PBKDF2 CPU spikes); evict rejected promises in `.catch()`.
     - Enforce `cache.size < MAX_MASTER_KEYS_PER_SESSION` before starting a new derivation to prevent CPU-DoS from forged salts.
     - Derive a 512-bit master secret (one PBKDF2 block for `SHA-512`) using `PBKDF2-HMAC-SHA512` with domain-separated salt `UTF8("VaultDAV-E2EE-v1-Master:") || MASTER_SALT`, import the bits as a non-extractable `HKDF` `CryptoKey`, and wipe the temporary 64-byte raw bit buffer with `.fill(0)` in `finally`.
  3. **Per-File Key and 256-Bit Key Commitment (CAEAD):**
     - Derive `KEY_COMMIT` (256 bits) via `HKDF-SHA512` (`salt = FILE_SALT`, `info = UTF8("VaultDAV-E2EE-v1-KeyCommit")`) and `AES_KEY` (non-extractable 256-bit `AES-GCM` `CryptoKey`) via `HKDF-SHA512` (`salt = FILE_SALT`, `info = UTF8("VaultDAV-E2EE-v1-FileKey")`).
     - On decrypt, run `inspectEnvelopeHeader` first (explicitly verifying `MAGIC === "VDAV"`, `byteLength >= 126`, `VERSION === 0x01`, supported `KDF_ID`, bounded `ITERATIONS` and `CHUNK_SIZE`, and canonical chunk framing; throw distinct errors for unsupported version/KDF vs unencrypted file).
     - Verify `KEY_COMMIT` against header bytes `78..109` in constant time (`diff |= a[i] ^ b[i]`, wiping the computed commitment buffer in `finally`) before decrypting any chunk. On mismatch, throw `E2eeWrongPassphraseError`; on GCM tag failure after a valid commitment, throw `E2eeAuthenticationError` (file corrupted, tampered, or moved from its original path).
- **Threat Model Scope (Honest Guarantees and Limits):**
  - **Protected:** File content confidentiality and integrity, key commitment (resists AES-GCM Invisible Salamanders), cross-path file substitution (path-bound AAD), chunk truncation/reordering/duplication (STREAM nonce + `isFinal` AAD), and multi-target Grover precomputation (256-bit per-vault `MASTER_SALT`).
  - **Not Protected by Envelope:** File paths, directory structure, timestamps, ciphertext sizes (`110 + N + K * 16` bytes), and Nextcloud Basic Auth credentials rely on TLS (requiring TLS 1.3 with hybrid PQC key exchange such as `X25519MLKEM768` against network capture). Without a signed root vault manifest, a malicious server can also perform **rollback attacks** by serving an older valid ciphertext version of the same path.

### 2.3. Sync Engine, Migration Safety, Conflict Resolution, and Mobile Memory Gates (`src/sync/engine.ts`, `src/sync/state.ts`)
- **Pre-Flight Validation:** Before running any sync with `enableEncryption === true`, verify a non-empty passphrase is available (from `SecretStorage` or unlocked RAM session); otherwise abort with `log.notify("Configure or unlock your encryption passphrase before syncing.")` (or skip quietly for unattended auto/real-time sync in `"session_only"` mode).
- **Safe Migration Between Plaintext and Encrypted States (`false <-> true`):**
  - **`false -> true` (enabling E2EE on an existing synced vault):** In `buildSyncPlan`, when `enableEncryption === true`, `local` and `remote` both exist, and `state !== undefined && state.encrypted !== true`:
    - If `!remoteMod`: plan `upload` (re-encrypts existing plaintext remote files instead of emitting `noop`).
    - If `!localMod && remoteMod`: plan `download` (allows adopting a remote file already encrypted by another device; refuses unencrypted remote bytes via `inspectEnvelopeHeader` instead of silently downgrading).
    - If `localMod && remoteMod`: plan `conflict` (refuses unencrypted remote bytes safely).
    - In `runTargetedSync`, force encrypted upload when `enableEncryption === true && state?.encrypted !== true`.
  - **`true -> false` (disabling E2EE):**
    - **Hard Download Guard (all download paths — `executeDownload` and `executeConflict`):** When `enableEncryption === false`, check `hasEncryptedMagic(remoteBuffer)` (`MAGIC === "VDAV"` and valid envelope prefix). If detected, throw `"Remote file is encrypted with VaultDAV. Enable client-side encryption to download it."` before writing to disk so local plaintext is never overwritten with binary ciphertext.
    - When `enableEncryption === false`, `local` and `remote` exist, `state?.encrypted === true`, and `!remoteMod`: plan `upload` so local plaintext cleanly replaces remote ciphertext and updates `encrypted: false`, `remoteSize: undefined`.
- **Delta Calculation and Phase 1 `noop` Adoption (`isRemoteModified`, `isMetadataEqual`, `executePlan`):**
  - Update `isRemoteModified(remote, state)`: compare `remote.size` against `state.remoteSize ?? state.size`.
  - Update `isMetadataEqual(local, remote, enableEncryption)`: when `enableEncryption === true`, compare `remote.size === computeExpectedEncryptedSize(local.size)` alongside `toSecondPrecision(local.mtime) === toSecondPrecision(remote.mtime)` (preventing unencrypted remote files of size `local.size` from matching `noop` on initial sync).
  - Fix Phase 1 `noop` state adoption (`src/sync/engine.ts` `executePlan`): store `size: isDir ? 0 : local.size` (plaintext size, never `remote.size`), `remoteSize: isDir ? undefined : (enableEncryption ? remote.size : undefined)`, and `encrypted: isDir ? undefined : enableEncryption`.
- **`MASTER_SALT` Bootstrap Ordering (Race-Free Second-Device Adoption):**
  - Initialize `VaultCryptoContext` with persisted `stateStore.getEncryptionMasterSalt()` when present.
  - When `encryptionMasterSalt` is unset and `transfers` (in `executePlan` Phase 4 or `runTargetedSync`) includes at least one `download` or `conflict`, execute **one** bootstrap download first (preferring the smallest `download`, before dispatching remaining concurrent transfers).
  - On authenticated decryption, immediately persist the envelope's `MASTER_SALT` into `SyncStateStore` and lock it into `VaultCryptoContext` before any upload executes. If the bootstrap download throws `E2eeWrongPassphraseError`, abort the sync run immediately rather than failing every file or generating a divergent salt.
  - Only when no remote encrypted file exists to adopt from (for example, upload-only initial sync) generate and persist a fresh random 32-byte `MASTER_SALT` synchronously once before starting uploads.
- **Disable Atomic WebDAV `MOVE` When E2EE Is Enabled (`executeTargetedRename`):**
  - Because every ciphertext authenticates its canonical vault path in AAD, set `canAtomicMove = false` whenever `this.settings.enableEncryption === true` (for both files and directories).
  - Renames cleanly fall back to re-uploading under the new path's AAD followed by deleting the old remote path, preventing broken AAD after server-side `MOVE`.
- **Upload Path (`executeUpload`) and Download Path (`executeDownload`):**
  - Enforce `computeMaxPlaintextSize(MAX_CHUNKED_FILE_SIZE_BYTES)` on local plaintext size when `enableEncryption === true` before reading and encrypting.
  - Encrypt local plaintext with `encryptPayload(content, cryptoContext, normalizedPath)` and route `encryptedBuffer` through `uploadContent()` (triggering Nextcloud OC-Chunked upload when `encryptedBuffer.byteLength > thresholdBytes`). Record `size: plaintextSize`, `remoteSize: encryptedBuffer.byteLength`, and `encrypted: true`.
  - On download with `enableEncryption === true`, verify `inspectEnvelopeHeader(remoteBuffer)`, decrypt via `decryptPayload(remoteBuffer, cryptoContext, normalizedPath)`, adopt `MASTER_SALT` if unset, write plaintext via `vault.adapter.writeBinary()`, and record `size: plaintextBuffer.byteLength`, `remoteSize: remoteBuffer.byteLength`, and `encrypted: true`.
- **Conflict Resolution Integration (`executeConflict`, `executeInteractiveConflictChoice`):**
  - Download `remoteRawBuffer`; when `enableEncryption === true`, decrypt it with `normalizedPath` into `remotePlaintext` (or throw on `VDAV` magic when `enableEncryption === false`) **before** byte-equality comparison, `ConflictResolutionModal` rendering, or disk writes.
  - Byte-equality short-circuit compares `localBuffer` against `remotePlaintext` (`util.areArrayBuffersEqual`) and records `size: localBuffer.byteLength`, `remoteSize: remoteRawBuffer.byteLength`, `encrypted: true` on match.
  - In `interactive` mode, pass decrypted `remotePlaintext` and `remotePlaintext.byteLength` to `ConflictResolutionModal` so visual diff and merge operate on plaintext.
  - Encrypt before upload in all conflict upload branches: `keep_local` (AAD path `normalizedPath`), `merge` (validate `computeMaxPlaintextSize`, AAD path `normalizedPath`), and `keep_both` (encrypt `localBuffer` with AAD path **`conflictPath`**, write `remotePlaintext` to `normalizedPath`, and persist `size`, `remoteSize`, and `encrypted: true` for both records).
- **Large Encrypted Transfer Memory Gate (iOS Jetsam Protection):**
  - Define `LARGE_ENCRYPTED_TRANSFER_BYTES = 10 * 1024 * 1024` (`10 MiB`).
  - When `enableEncryption === true`, execute transfers `<= 10 MiB` at `TRANSFER_CONCURRENCY` (`4`) and execute transfers `> 10 MiB` sequentially (`concurrency = 1`), releasing intermediate `ArrayBuffer` references immediately after transfer completion.

## 3. Verification Plan
- `tests/e2ee.test.ts`:
  - Round-trip `encryptPayload` and `decryptPayload` across empty (`0 B`), small (`1 KB`), exact chunk boundary (`1 MiB`), multi-chunk (`1 MiB + 1 B`, `2.5 MiB`), and binary payloads produces byte-identical `ArrayBuffer` output with exact `computeExpectedEncryptedSize` length.
  - `computeMaxPlaintextSize` is the exact inverse of `computeExpectedEncryptedSize` across chunk boundaries.
  - Encrypting the same plaintext twice within one session reuses `MASTER_SALT` (executing `PBKDF2-HMAC-SHA512` once) while generating distinct `FILE_SALT` and ciphertexts.
  - Four concurrent `encryptPayload` / `decryptPayload` calls on a cold context share a single in-flight `PBKDF2` derivation (zero cache stampede), and failed derivations are evicted from the cache.
  - Unicode NFC normalization: passphrases with NFD vs NFC decomposed umlauts/accents (`"a\u0308"` vs `"\u00e4"`) derive identical keys and decrypt each other; leading/trailing spaces are preserved (not trimmed).
  - Tampering with any byte in `MAGIC`, `VERSION`, `KDF_ID`, `ITERATIONS`, `CHUNK_SIZE`, `MASTER_SALT`, `FILE_SALT`, `KEY_COMMIT`, any chunk ciphertext, or any chunk `AUTH_TAG` throws an error; chunk truncation, chunk reordering, or non-canonical trailing empty chunk (`K > 1`) is rejected.
  - Path substitution attack: decrypting ciphertext produced for `Harmlos.md` under `Wichtig.md` fails with `E2eeAuthenticationError`, while case/NFC equivalents (`Notes/Ä.md` vs `notes/A\u0308.md`) succeed.
  - Wrong passphrase fails `KEY_COMMIT` in constant time with `E2eeWrongPassphraseError` (distinct from `E2eeAuthenticationError` and unsupported `VERSION`/`KDF_ID` errors).
  - Security bounds: `ITERATIONS` outside `[220_000, 5_000_000]`, `CHUNK_SIZE` outside `[65_536, 16_777_216]`, unknown `VERSION`/`KDF_ID`, and exceeding `MAX_MASTER_KEYS_PER_SESSION = 8` throw explicit errors.
  - `generateRecoveryPassphrase` produces `256`-bit random passphrases with high estimated entropy; `estimatePassphraseEntropyBits` flags weak passphrases (`< 128` bits).
- `tests/passphrase_modal.test.ts`:
  - `PassphraseUnlockModal` preserves leading/trailing whitespace, settles once on unlock/cancel/abort, displays non-blocking entropy warning on weak input, and cleans up DOM/state on close.
  - `PassphraseGeneratorModal` displays a generated 256-bit passphrase without logging it and clears references on close.
- `tests/state.test.ts`:
  - Persists and validates Base64 `encryptionMasterSalt` (accepts 32-byte decoded salt; clears malformed values), `remoteSize`, and `encrypted`.
- `tests/log.test.ts`:
  - Structured redaction masks new sensitive keys (`passphrase`, `encryptionPassphrase`, `masterKey`, `keyMaterial`, `keyCommit`) without globally stripping short words from unrelated error strings.
- `tests/settings.test.ts` & `tests/main.test.ts`:
  - Declarative `getSettingDefinitions()` includes `"End-to-end encryption"` controls, never persists plaintext passphrases in `data.json`, resolves passphrases from `SecretStorage` without `.trim()`, prompts on manual sync in `"session_only"` mode, skips quietly on auto/real-time sync when locked, and wipes `sessionPassphraseBytes` on `"Lock encryption session"` and `onunload()`.
- `tests/engine.test.ts`:
  - Migration `false -> true`: existing synced plaintext records (`encrypted !== true`) are planned as `upload` (re-encrypted) instead of `noop`.
  - Migration `true -> false`: existing encrypted records with unchanged remote are re-uploaded in plaintext, while any `download` or `conflict` receiving `VDAV`-prefixed ciphertext aborts without overwriting local plaintext.
  - Phase 1 `noop` adoption stores `size: local.size`, `remoteSize: remote.size`, and `encrypted: enableEncryption`; subsequent `buildSyncPlan` produces `noop`.
  - Bootstrap `MASTER_SALT` ordering: a second device with unset `encryptionMasterSalt` and both downloads and uploads runs one download first, adopts its authenticated `MASTER_SALT`, and uses that salt for all uploads (and aborts on `E2eeWrongPassphraseError`).
  - Conflict resolution: byte-identical decrypted content short-circuits to `"identical"`, `interactive` modal receives decrypted plaintext and encrypts `keep_local`/`merge`, and `keep_both` encrypts the conflict copy under `conflictPath` AAD.
  - Real-time rename (`runTargetedSync`): atomic WebDAV `MOVE` is disabled when `enableEncryption === true`, re-encrypting the file/folder under the new path's AAD and deleting the old path.
  - Large encrypted transfers (`> 10 MiB`) run sequentially (`concurrency = 1`) and plaintext size caps enforce `computeMaxPlaintextSize(MAX_CHUNKED_FILE_SIZE_BYTES)`.
- `tests/obsidian_linter.test.ts`:
  - Verify all new UI strings pass `ui/sentence-case`, no hardcoded `.obsidian` paths, no `innerHTML`, declarative settings compliance, scoped `.vaultdav-*` CSS, and compliant command id/name (`lock-encryption` / `"Lock encryption session"`).

## 4. Implementation Steps
1. Extend `src/types.ts` (`VaultDavSettings`, `SyncStateData`, `SyncStateRecord`, E2EE header/error types), update `src/sync/state.ts` (`encryptionMasterSalt`, `remoteSize`, `encrypted`), and update `src/log.ts` structured sensitive-key redaction.
2. Implement `src/crypto/e2ee.ts` (110-byte header, `PBKDF2-HMAC-SHA512` at `600,000` iterations, stampede-safe in-flight `Promise` cache with DoS bounds, `HKDF-SHA512` 256-bit `KEY_COMMIT`, canonical path-bound `1 MiB` STREAM `AES-256-GCM`, NFC normalization, buffer zeroization, and 256-bit passphrase generator/entropy estimator).
3. Implement `src/ui/passphrase_modal.ts`, scoped `.vaultdav-e2ee-*` rules in `styles.css`, declarative `"End-to-end encryption"` controls in `src/settings.ts`, and `SecretStorage` / session-only RAM lifecycle plus `"Lock encryption session"` command in `src/main.ts`.
4. Integrate encryption, decryption, migration (`false <-> true`), `VDAV` download guard, Phase 1 `noop` state fix, bootstrap `MASTER_SALT` ordering, conflict resolution (`identical`/`interactive`/`keep_both` under `conflictPath`), `canAtomicMove` disable on rename, and `> 10 MiB` sequential transfer gating into `src/sync/engine.ts`.
5. Add full unit, cryptographic tamper/substitution/migration, modal, lifecycle, and Obsidian linter tests across `tests/e2ee.test.ts`, `tests/passphrase_modal.test.ts`, `tests/log.test.ts`, `tests/settings.test.ts`, `tests/state.test.ts`, `tests/engine.test.ts`, `tests/main.test.ts`, and `tests/obsidian_linter.test.ts`.
