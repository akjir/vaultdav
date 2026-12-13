import { type App, Setting } from "obsidian";
import { redactSensitiveText } from "../log";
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
import { AbortableModal, formatTimestamp } from "./ui_utils";

export const DIFF_PAGE_SIZE: number = 300;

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
const SKIP_REASON_NOTICES: Readonly<Record<ConflictDiffSkipReason, string>> =
    Object.freeze({
        binary: "Binary file detected; visual diff is unavailable.",
        too_large:
            "File exceeds the 1 MB visual diff limit; compare file metadata to choose a version.",
        too_many_lines:
            "File exceeds the 5000-line visual diff limit; compare file metadata to choose a version."
    });
const UTF8_ENCODER: TextEncoder = new TextEncoder();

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

function buildDiffLinesFragment(
    doc: Document,
    lines: ReadonlyArray<DiffLine>,
    startIndex: number,
    endIndex: number
): DocumentFragment {
    const fragment: DocumentFragment = doc.createDocumentFragment();
    for (let i: number = startIndex; i < endIndex; i += 1) {
        const line: DiffLine | undefined = lines[i];
        if (line === undefined) {
            continue;
        }
        const rowEl: HTMLDivElement = doc.createElement("div");
        rowEl.className = `vaultdav-conflict-diff-line ${DIFF_LINE_CLASSES[line.type]}`;

        const localNumEl: HTMLSpanElement = doc.createElement("span");
        localNumEl.className = "vaultdav-conflict-line-num";
        localNumEl.setAttribute("aria-hidden", "true");
        localNumEl.textContent =
            line.localLineNumber !== null ? String(line.localLineNumber) : "";
        rowEl.appendChild(localNumEl);

        const remoteNumEl: HTMLSpanElement = doc.createElement("span");
        remoteNumEl.className = "vaultdav-conflict-line-num";
        remoteNumEl.setAttribute("aria-hidden", "true");
        remoteNumEl.textContent =
            line.remoteLineNumber !== null ? String(line.remoteLineNumber) : "";
        rowEl.appendChild(remoteNumEl);

        const markerEl: HTMLSpanElement = doc.createElement("span");
        markerEl.className = "vaultdav-conflict-line-marker";
        markerEl.textContent = DIFF_LINE_MARKERS[line.type];
        rowEl.appendChild(markerEl);

        const textEl: HTMLSpanElement = doc.createElement("span");
        textEl.className = "vaultdav-conflict-line-text";
        textEl.textContent = line.text;
        rowEl.appendChild(textEl);

        fragment.appendChild(rowEl);
    }
    return fragment;
}

function encodeUtf8ToArrayBuffer(text: string): ArrayBuffer {
    const encoded: Uint8Array = UTF8_ENCODER.encode(text);
    const buffer: ArrayBuffer = new ArrayBuffer(encoded.byteLength);
    new Uint8Array(buffer).set(encoded);
    return buffer;
}

function formatMetadataDetail(mtime: number, size: number): string {
    const formattedTime: string = formatTimestamp(mtime);
    const safeSize: number =
        Number.isFinite(size) && size >= 0 ? Math.floor(size) : 0;
    return `${formattedTime} · ${util.formatByteSize(safeSize)}`;
}

function resolveLabel(value: string | undefined, fallback: string): string {
    if (typeof value !== "string") {
        return fallback;
    }
    const trimmed: string = value.trim();
    return trimmed !== "" ? trimmed : fallback;
}

export class ConflictResolutionModal extends AbortableModal<ConflictResolutionDecision> {
    private readonly context: ConflictModalContext;

    public constructor(
        app: App,
        context: ConflictModalContext,
        onResolve: (decision: ConflictResolutionDecision) => void,
        signal?: AbortSignal
    ) {
        super(app, { choice: "keep_both" }, onResolve, signal);
        this.context = context;
    }

    protected cleanupOnClose(): void {
        this.modalEl.removeClass("vaultdav-conflict-modal-shell");
        this.contentEl.removeClass("vaultdav-conflict-modal");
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
                    this.settleAndClose({ choice: "keep_local" });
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
                    this.settleAndClose({ choice: "keep_remote" });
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
                    this.settleAndClose({ choice: "keep_both" });
                });
        });
        if (analysis.isTextDiff && editorEl !== null) {
            const activeEditor: HTMLTextAreaElement = editorEl;
            actionsSetting.addButton((button) =>
                button
                    .setButtonText("Save merged")
                    .setCta()
                    .onClick((): void => {
                        this.settleAndClose({
                            choice: "merge",
                            mergedContent: encodeUtf8ToArrayBuffer(
                                activeEditor.value
                            )
                        });
                    })
            );
        }
        return focusTargets[0] ?? null;
    }

    protected renderContent(): void {
        this.setTitle(resolveLabel(this.context.title, DEFAULT_TITLE));
        this.modalEl.addClass("vaultdav-conflict-modal-shell");
        this.contentEl.addClass("vaultdav-conflict-modal");

        this.renderMetadataSection();

        const analysis: ConflictDiffResult =
            this.context.localContent !== undefined &&
            this.context.remoteContent !== undefined
                ? analyzeConflictBuffers(
                      this.context.localContent,
                      this.context.remoteContent
                  )
                : { isTextDiff: false, reason: "too_large" };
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

    private renderDiffViewer(lines: ReadonlyArray<DiffLine>): void {
        this.contentEl.createDiv({
            cls: "vaultdav-conflict-section-label",
            text: "Visual diff"
        });
        const diffEl: HTMLDivElement = this.contentEl.createDiv({
            cls: "vaultdav-conflict-diff"
        });
        diffEl.setAttribute("tabindex", "0");
        diffEl.setAttribute("role", "region");
        diffEl.setAttribute("aria-label", "Visual diff");

        const doc: Document = diffEl.ownerDocument;
        let renderedCount: number = Math.min(lines.length, DIFF_PAGE_SIZE);
        diffEl.appendChild(buildDiffLinesFragment(doc, lines, 0, renderedCount));

        if (lines.length <= renderedCount) {
            return;
        }

        const pagerEl: HTMLDivElement = this.contentEl.createDiv({
            cls: "vaultdav-conflict-diff-pager"
        });
        const countEl: HTMLSpanElement = pagerEl.createSpan({
            text: `Showing ${renderedCount} of ${lines.length} lines`
        });
        const remainingInitial: number = lines.length - renderedCount;
        const moreBtn: HTMLButtonElement = pagerEl.createEl("button", {
            cls: "vaultdav-log-mini-btn",
            text: `Show more lines (${remainingInitial} remaining)`
        });
        moreBtn.type = "button";
        moreBtn.addEventListener("click", (): void => {
            const nextCount: number = Math.min(
                lines.length,
                renderedCount + DIFF_PAGE_SIZE
            );
            diffEl.appendChild(
                buildDiffLinesFragment(doc, lines, renderedCount, nextCount)
            );
            renderedCount = nextCount;
            if (renderedCount >= lines.length) {
                pagerEl.remove();
                return;
            }
            const remaining: number = lines.length - renderedCount;
            countEl.textContent = `Showing ${renderedCount} of ${lines.length} lines`;
            moreBtn.textContent = `Show more lines (${remaining} remaining)`;
        });
    }

    private renderMetadataSection(): void {
        const normalizedPath: string =
            util.normalizeVaultPath(this.context.path) || this.context.path;
        const displayPath: string = redactSensitiveText(normalizedPath);
        const metaEl: HTMLDivElement = this.contentEl.createDiv({
            cls: "vaultdav-conflict-meta"
        });
        metaEl.createDiv({
            cls: "vaultdav-conflict-path",
            text: displayPath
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
}
