import {inject, Injectable, signal} from "@angular/core";
import type {MiniAppSession as SessionData} from "@mini-app/contracts";

import {MiniAppApi, MiniAppApiError} from "./mini-app-api";
import {MiniAppJobs} from "./mini-app-jobs";
import {TelegramWebApp} from "./telegram-web-app";

export type SessionState =
    | {kind: "loading"}
    | {kind: "outside-telegram"}
    | {kind: "error"; message: string; retry: boolean}
    | {kind: "ready"; data: SessionData};

@Injectable({providedIn: "root"})
export class MiniAppSession {
    private readonly api = inject(MiniAppApi);
    private readonly jobs = inject(MiniAppJobs);
    private readonly telegram = inject(TelegramWebApp);
    private readonly current = signal<SessionState>({kind: "loading"});
    readonly state = this.current.asReadonly();
    readonly expired = this.api.expired;

    open(): void {
        if (!this.telegram.initData) {
            this.current.set({kind: "outside-telegram"});
            return;
        }
        this.telegram.ready();
        void this.load();
    }

    async load(): Promise<void> {
        this.current.set({kind: "loading"});
        try {
            const data = await this.api.session();
            this.jobs.restore(data.jobs);
            this.current.set({kind: "ready", data});
        } catch (error) {
            this.current.set({
                kind: "error",
                message: error instanceof MiniAppApiError ? error.message : "Não foi possível abrir a aplicação.",
                retry: !(error instanceof MiniAppApiError && (error.status === 401 || error.status === 403)),
            });
        }
    }
}
