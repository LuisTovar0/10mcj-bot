import { HttpClient, HttpErrorResponse } from "@angular/common/http";
import { inject, Injectable, signal } from "@angular/core";
import type {
  MiniAppFormatRequest, MiniAppFormattedText, MiniAppSession, MiniAppShare, MiniAppShareRequest,
} from "@mini-app/contracts";
import { emptyFile, uploadLimitBytes, uploadTooLarge } from "@mini-app/contracts";
import { firstValueFrom } from "rxjs";

import { TelegramWebApp } from "./telegram-web-app";

export class MiniAppApiError extends Error {
  constructor(readonly status: number, message: string) {
    super(message);
  }
}

export function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : "Não foi possível concluir o pedido.";
}

@Injectable({ providedIn: "root" })
export class MiniAppApi {
  private readonly http = inject(HttpClient);
  private readonly telegram = inject(TelegramWebApp);
  private readonly sessionExpired = signal(false);
  readonly expired = this.sessionExpired.asReadonly();

  session(): Promise<MiniAppSession> {
    return this.handle(firstValueFrom(this.http.post<MiniAppSession>("/mini-app/api/session", null, this.options())));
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
    // Keep small draft requests alive on close. File uploads can exceed the shared 64 KiB limit.
    let keepalive = path === "publisher/save" || path.startsWith("publisher/action/");
    if (body instanceof FormData) {
      for (const value of body.values()) {
        if (typeof value === "string") continue;
        keepalive = false;
        if (value.size > uploadLimitBytes) return Promise.reject(new MiniAppApiError(413, uploadTooLarge));
        if (!value.size) return Promise.reject(new MiniAppApiError(400, emptyFile));
      }
    }
    return this.handle(firstValueFrom(this.http.post<T>("/mini-app/api/" + path, body ?? null, {
      ...this.options(key), keepalive,
    })));
  }

  private options(key?: string) {
    const headers: Record<string, string> = { Authorization: `tma ${ this.telegram.initData }` };
    if (key) headers["Idempotency-Key"] = key;
    return { headers, redirect: "error" as const };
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
      const message = typeof detail?.error === "string" ? detail.error : this.httpMessage(error.status);
      throw new MiniAppApiError(error.status, message);
    }
  }

  private httpMessage(status: number) {
    switch (status) {
      case 0:
        return "Não foi possível contactar o bot. Verifica a ligação à internet.";
      case 413:
        return "Os dados excedem o limite do pedido.";
      case 502:
      case 503:
        return "O bot está temporariamente indisponível. Verifica o estado da tarefa antes de repetir.";
      case 504:
        return "O bot demorou a responder. Verifica o estado da tarefa antes de repetir.";
      default:
        return "Não foi possível concluir o pedido.";
    }
  }
}
