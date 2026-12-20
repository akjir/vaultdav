import { redactSensitiveText } from "../log";

type StatusBarMode = "error" | "idle" | "paused" | "progress";

export class StatusBarController {
    private statusBarItem: HTMLElement | null = null;
    private statusBarMode: StatusBarMode = "idle";

    public attach(item: HTMLElement | null): void {
        this.statusBarItem = item;
        this.statusBarMode = "idle";
        if (this.statusBarItem !== null) {
            this.statusBarItem.classList.add("vaultdav-status");
        }
    }

    public clearIdle(): void {
        if (this.statusBarItem === null || this.statusBarItem === undefined) {
            return;
        }
        if (this.statusBarMode !== "idle") {
            this.statusBarItem.classList.remove("vaultdav-status-error");
            this.statusBarItem.classList.remove("vaultdav-status-paused");
            this.statusBarItem.removeAttribute("title");
            this.statusBarMode = "idle";
        }
        this.writeText("");
    }

    public detach(): void {
        this.statusBarItem = null;
        this.statusBarMode = "idle";
    }

    public hasError(): boolean {
        return (
            this.statusBarItem !== null &&
            this.statusBarItem !== undefined &&
            (this.statusBarMode === "error" ||
                this.statusBarItem.classList.contains("vaultdav-status-error"))
        );
    }

    public reportProgress(message: string, showPausedWhenCleared: boolean): void {
        if (this.statusBarItem === null || this.statusBarItem === undefined) {
            return;
        }
        const safeText: string =
            message === "" ? "" : redactSensitiveText(message);
        if (safeText === "") {
            if (showPausedWhenCleared) {
                this.setPaused();
            } else {
                this.clearIdle();
            }
            return;
        }
        if (this.statusBarMode !== "progress") {
            this.statusBarItem.classList.remove("vaultdav-status-error");
            this.statusBarItem.classList.remove("vaultdav-status-paused");
            this.statusBarItem.setAttribute("title", "Open sync log");
            this.statusBarMode = "progress";
        }
        this.writeText(safeText);
    }

    public resetMode(): void {
        this.statusBarMode = "idle";
    }

    public setError(message: string): void {
        if (this.statusBarItem === null || this.statusBarItem === undefined) {
            return;
        }
        const safeText: string = redactSensitiveText(message);
        if (this.statusBarMode !== "error") {
            this.statusBarItem.classList.remove("vaultdav-status-paused");
            this.statusBarItem.classList.add("vaultdav-status-error");
            this.statusBarItem.setAttribute("title", "Open sync log");
            this.statusBarMode = "error";
        }
        this.writeText(safeText);
    }

    public setPaused(): void {
        if (this.statusBarItem === null || this.statusBarItem === undefined) {
            return;
        }
        if (this.statusBarMode !== "paused") {
            this.statusBarItem.classList.remove("vaultdav-status-error");
            this.statusBarItem.classList.add("vaultdav-status-paused");
            this.statusBarItem.setAttribute("title", "Open sync log");
            this.statusBarMode = "paused";
        }
        this.writeText("VaultDAV: paused");
    }

    public updatePauseState(paused: boolean, isSyncing: boolean): void {
        if (
            isSyncing ||
            this.statusBarMode === "progress" ||
            this.hasError()
        ) {
            return;
        }
        if (paused) {
            this.setPaused();
        } else {
            this.clearIdle();
        }
    }

    private writeText(text: string): void {
        if (this.statusBarItem === null || this.statusBarItem === undefined) {
            return;
        }
        if (typeof this.statusBarItem.setText === "function") {
            this.statusBarItem.setText(text);
        } else {
            this.statusBarItem.textContent = text;
        }
    }
}
