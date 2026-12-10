import {HttpClient, HttpErrorResponse} from "@angular/common/http";
import {inject, Injectable, signal} from "@angular/core";
import type {
    MiniAppFormatRequest, MiniAppFormattedText, MiniAppSession, MiniAppShare, MiniAppShareRequest,
} from "@mini-app/contracts";
import {firstValueFrom} from "rxjs";

import {TelegramWebApp} from "./telegram-web-app";

export class MiniAppApiError extends Error {
    constructor(readonly status: number, message: string) {
        super(message);
    }
}

export function messageOf(error: unknown): string {
    return error instanceof Error ? error.message : "Não foi possível concluir o pedido.";
}

@Injectable({providedIn: "root"})
export class MiniAppApi {
    private readonly http = inject(HttpClient);
    private readonly telegram = inject(TelegramWebApp);
    private readonly sessionExpired = signal(false);
    readonly expired = this.sessionExpired.asReadonly();

    session(): Promise<MiniAppSession> {
        return this.post("session");
    }

    format(body: MiniAppFormatRequest): Promise<MiniAppFormattedText> {
        return this.post("format", body);
    }

    prepareShare(body: MiniAppShareRequest): Promise<MiniAppShare> {
        return this.post("share", body);
    }

    get<T>(path: string): Promise<T> {
        return this.handle(firstValueFrom(this.http.get<T>("/mini-app/api/" + path, this.options())));
    }

    blob(path: string): Promise<Blob> {
        return this.handle(firstValueFrom(this.http.get("/mini-app/api/" + path, {
            ...this.options(), responseType: "blob",
        })));
    }

    post<T>(path: string, body?: object, key?: string): Promise<T> {
        return this.handle(firstValueFrom(this.http.post<T>("/mini-app/api/" + path, body ?? null, this.options(key))));
    }

    private options(key?: string) {
        const headers: Record<string, string> = {Authorization: `tma ${this.telegram.initData}`};
        if (key) headers["Idempotency-Key"] = key;
        return {headers, redirect: "error" as const};
    }

    private async handle<T>(result: Promise<T>): Promise<T> {
        try {
            return await result;
        } catch (error) {
            if (!(error instanceof HttpErrorResponse)) throw error;
            if (error.status === 401) this.sessionExpired.set(true);
            let detail = error.error;
            if (detail instanceof Blob && detail.type.includes("application/json")) {
                try { detail = JSON.parse(await detail.text()); } catch { detail = undefined; }
            }
            throw new MiniAppApiError(error.status, error.status === 0
                ? "Não foi possível contactar o bot. Verifica a ligação à internet."
                : typeof detail?.error === "string" ? detail.error : "Não foi possível concluir o pedido.");
        }
    }
}
