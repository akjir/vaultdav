import { type App, Modal, Setting } from "obsidian";
import {
    analyzeConflictBuffers,
    type ConflictDiffResult,
    type ConflictDiffSkipReason,
    type DiffLine,
    type DiffLineType
} from "../sync/diff";
import type {
    ConflictModalContext,
    ConflictResolutionDecision
} from "../types";
import { util } from "../utilities";

const DEFAULT_KEEP_BOTH_LABEL: string = "Keep both";
const DEFAULT_KEEP_LOCAL_LABEL: string = "Keep local";
const DEFAULT_KEEP_REMOTE_LABEL: string = "Keep remote";
const DEFAULT_LOCAL_LABEL: string = "Local version";
const DEFAULT_REMOTE_LABEL: string = "Remote version";
const DEFAULT_TITLE: string = "Resolve conflict";
const DIFF_LINE_CLASSES: Readonly<Record<DiffLineType, string>> = Object.freeze(
    {
        add: "is-add",
        context: "is-context",
        remove: "is-remove"
    }
);
const DIFF_LINE_MARKERS: Readonly<Record<DiffLineType, string>> = Object.freeze(
    {
        add: "+",
        context: " ",
        remove: "-"
    }
);
const MAX_SAFE_TIMESTAMP_MS: number = 8_640_000_000_000_000;
const SKIP_REASON_NOTICES: Readonly<Record<ConflictDiffSkipReason, string>> =
    Object.freeze({
        binary: "Binary file detected; visual diff is unavailable.",
        too_large:
            "File exceeds the 1 MB visual diff limit; compare file metadata to choose a version.",
        too_many_lines:
            "File exceeds the 5000-line visual diff limit; compare file metadata to choose a version."
    });
const UTF8_ENCODER: TextEncoder = new TextEncoder();

function encodeUtf8ToArrayBuffer(text: string): ArrayBuffer {
    const encoded: Uint8Array = UTF8_ENCODER.encode(text);
    const buffer: ArrayBuffer = new ArrayBuffer(encoded.byteLength);
    new Uint8Array(buffer).set(encoded);
    return buffer;
}

function formatConflictTimestamp(timestampMs: number): string {
    if (
        !Number.isFinite(timestampMs) ||
        timestampMs <= 0 ||
        timestampMs > MAX_SAFE_TIMESTAMP_MS
    ) {
        return "Unknown time";
    }
    const date: Date = new Date(Math.floor(timestampMs));
    if (!Number.isFinite(date.getTime())) {
        return "Unknown time";
    }
    const yyyy: string = String(date.getFullYear()).padStart(4, "0");
    const mm: string = String(date.getMonth() + 1).padStart(2, "0");
    const dd: string = String(date.getDate()).padStart(2, "0");
    const hh: string = String(date.getHours()).padStart(2, "0");
    const min: string = String(date.getMinutes()).padStart(2, "0");
    const ss: string = String(date.getSeconds()).padStart(2, "0");
    return `${yyyy}-${mm}-${dd} ${hh}:${min}:${ss}`;
}

function formatMetadataDetail(mtime: number, size: number): string {
    const formattedTime: string = formatConflictTimestamp(mtime);
    const safeSize: number =
        Number.isFinite(size) && size >= 0 ? Math.floor(size) : 0;
    return `${formattedTime} · ${util.formatByteSize(safeSize)}`;
}

export function resolveConflictModal(
    app: App,
    context: ConflictModalContext,
    signal?: AbortSignal
): Promise<ConflictResolutionDecision> {
    if (signal?.aborted === true) {
        return Promise.resolve({ choice: "keep_both" });
    }
    return new Promise<ConflictResolutionDecision>(
        (resolve: (decision: ConflictResolutionDecision) => void): void => {
            const modal: ConflictResolutionModal = new ConflictResolutionModal(
                app,
                context,
                resolve,
                signal
            );
            modal.open();
        }
    );
}

function resolveLabel(value: string | undefined, fallback: string): string {
    if (typeof value !== "string") {
        return fallback;
    }
    const trimmed: string = value.trim();
    return trimmed !== "" ? trimmed : fallback;
}

export class ConflictResolutionModal extends Modal {
    private abortHandler: (() => void) | null = null;
    private readonly context: ConflictModalContext;
    private readonly onResolve: (decision: ConflictResolutionDecision) => void;
    private settled: boolean = false;
    private readonly signal: AbortSignal | undefined;

    public constructor(
        app: App,
        context: ConflictModalContext,
        onResolve: (decision: ConflictResolutionDecision) => void,
        signal?: AbortSignal
    ) {
        super(app);
        this.context = context;
        this.onResolve = onResolve;
        this.signal = signal;
    }

    private detachAbortListener(): void {
        if (this.signal !== undefined && this.abortHandler !== null) {
            this.signal.removeEventListener("abort", this.abortHandler);
            this.abortHandler = null;
        }
    }

    public onClose(): void {
        this.detachAbortListener();
        this.modalEl.removeClass("vaultdav-conflict-modal-shell");
        this.contentEl.removeClass("vaultdav-conflict-modal");
        this.contentEl.empty();
        this.settle({ choice: "keep_both" });
    }

    public onOpen(): void {
        this.detachAbortListener();
        if (this.signal?.aborted === true) {
            this.settle({ choice: "keep_both" });
            this.close();
            return;
        }
        if (this.signal !== undefined) {
            const handleAbort = (): void => {
                this.close();
            };
            this.abortHandler = handleAbort;
            this.signal.addEventListener("abort", handleAbort, { once: true });
        }

        this.setTitle(resolveLabel(this.context.title, DEFAULT_TITLE));
        this.contentEl.empty();
        this.modalEl.addClass("vaultdav-conflict-modal-shell");
        this.contentEl.addClass("vaultdav-conflict-modal");

        this.renderMetadataSection();

        const analysis: ConflictDiffResult = analyzeConflictBuffers(
            this.context.localContent,
            this.context.remoteContent
        );
        let editorEl: HTMLTextAreaElement | null = null;
        if (analysis.isTextDiff) {
            this.renderDiffViewer(analysis.lines);
            this.contentEl.createDiv({
                cls: "vaultdav-conflict-section-label",
                text: "Merged result"
            });
            editorEl = this.contentEl.createEl("textarea", {
                cls: "vaultdav-conflict-editor"
            });
            editorEl.setAttribute("aria-label", "Merged result");
            editorEl.spellcheck = false;
            editorEl.value = analysis.mergeDraft;
        } else {
            this.contentEl.createEl("p", {
                cls: "vaultdav-conflict-notice",
                text: SKIP_REASON_NOTICES[analysis.reason]
            });
        }

        const keepBothButtonEl: HTMLButtonElement | null = this.renderActions(
            analysis,
            editorEl
        );
        if (
            keepBothButtonEl !== null &&
            typeof keepBothButtonEl.focus === "function"
        ) {
            keepBothButtonEl.focus();
        }
    }

    private renderActions(
        analysis: ConflictDiffResult,
        editorEl: HTMLTextAreaElement | null
    ): HTMLButtonElement | null {
        const focusTargets: HTMLButtonElement[] = [];
        const actionsSetting: Setting = new Setting(this.contentEl);
        actionsSetting.settingEl.classList.add("vaultdav-conflict-actions");
        actionsSetting.addButton((button) =>
            button
                .setButtonText(
                    resolveLabel(
                        this.context.keepLocalLabel,
                        DEFAULT_KEEP_LOCAL_LABEL
                    )
                )
                .onClick((): void => {
                    this.settle({ choice: "keep_local" });
                    this.close();
                })
        );
        actionsSetting.addButton((button) =>
            button
                .setButtonText(
                    resolveLabel(
                        this.context.keepRemoteLabel,
                        DEFAULT_KEEP_REMOTE_LABEL
                    )
                )
                .onClick((): void => {
                    this.settle({ choice: "keep_remote" });
                    this.close();
                })
        );
        actionsSetting.addButton((button) => {
            focusTargets.push(button.buttonEl);
            return button
                .setButtonText(
                    resolveLabel(
                        this.context.keepBothLabel,
                        DEFAULT_KEEP_BOTH_LABEL
                    )
                )
                .onClick((): void => {
                    this.settle({ choice: "keep_both" });
                    this.close();
                });
        });
        if (analysis.isTextDiff && editorEl !== null) {
            const activeEditor: HTMLTextAreaElement = editorEl;
            actionsSetting.addButton((button) =>
                button
                    .setButtonText("Save merged")
                    .setCta()
                    .onClick((): void => {
                        this.settle({
                            choice: "merge",
                            mergedContent: encodeUtf8ToArrayBuffer(
                                activeEditor.value
                            )
                        });
                        this.close();
                    })
            );
        }
        return focusTargets[0] ?? null;
    }

    private renderDiffViewer(lines: ReadonlyArray<DiffLine>): void {
        this.contentEl.createDiv({
            cls: "vaultdav-conflict-section-label",
            text: "Visual diff"
        });
        const diffEl: HTMLDivElement = this.contentEl.createDiv({
            cls: "vaultdav-conflict-diff"
        });
        for (const line of lines) {
            const rowEl: HTMLDivElement = diffEl.createDiv({
                cls: `vaultdav-conflict-diff-line ${DIFF_LINE_CLASSES[line.type]}`
            });
            rowEl.createSpan({
                cls: "vaultdav-conflict-line-num",
                text:
                    line.localLineNumber !== null
                        ? String(line.localLineNumber)
                        : ""
            });
            rowEl.createSpan({
                cls: "vaultdav-conflict-line-num",
                text:
                    line.remoteLineNumber !== null
                        ? String(line.remoteLineNumber)
                        : ""
            });
            rowEl.createSpan({
                cls: "vaultdav-conflict-line-marker",
                text: DIFF_LINE_MARKERS[line.type]
            });
            rowEl.createSpan({
                cls: "vaultdav-conflict-line-text",
                text: line.text
            });
        }
    }

    private renderMetadataSection(): void {
        const normalizedPath: string =
            util.normalizeVaultPath(this.context.path) || this.context.path;
        const metaEl: HTMLDivElement = this.contentEl.createDiv({
            cls: "vaultdav-conflict-meta"
        });
        metaEl.createDiv({
            cls: "vaultdav-conflict-path",
            text: normalizedPath
        });
        const gridEl: HTMLDivElement = metaEl.createDiv({
            cls: "vaultdav-conflict-meta-grid"
        });
        const localCard: HTMLDivElement = gridEl.createDiv({
            cls: "vaultdav-conflict-meta-card"
        });
        localCard.createDiv({
            cls: "vaultdav-conflict-meta-label",
            text: resolveLabel(this.context.localLabel, DEFAULT_LOCAL_LABEL)
        });
        localCard.createDiv({
            cls: "vaultdav-conflict-meta-detail",
            text: formatMetadataDetail(
                this.context.localMtime,
                this.context.localSize
            )
        });
        const remoteCard: HTMLDivElement = gridEl.createDiv({
            cls: "vaultdav-conflict-meta-card"
        });
        remoteCard.createDiv({
            cls: "vaultdav-conflict-meta-label",
            text: resolveLabel(this.context.remoteLabel, DEFAULT_REMOTE_LABEL)
        });
        remoteCard.createDiv({
            cls: "vaultdav-conflict-meta-detail",
            text: formatMetadataDetail(
                this.context.remoteMtime,
                this.context.remoteSize
            )
        });
    }

    private settle(decision: ConflictResolutionDecision): void {
        if (this.settled) {
            return;
        }
        this.settled = true;
        this.onResolve(decision);
    }
}
