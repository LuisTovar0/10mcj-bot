import { DOCUMENT } from "@angular/common";
import { inject, Injectable } from "@angular/core";

interface TelegramSdk {
  initData: string;

  ready(): void;

  expand(): void;

  close(): void;

  enableClosingConfirmation?(): void;

  disableClosingConfirmation?(): void;

  isVersionAtLeast?(version: string): boolean;

  shareMessage?(id: string, callback: (sent: boolean) => void): void;

  requestWriteAccess?(callback: (granted: boolean) => void): void;
}

@Injectable({ providedIn: "root" })
export class TelegramWebApp {
  private readonly window = inject(DOCUMENT).defaultView as (Window & {
    Telegram?: { WebApp?: TelegramSdk };
  }) | null;
  private readonly sdk = this.window?.Telegram?.WebApp;

  get initData(): string {
    return this.sdk?.initData ?? "";
  }

  get canShare(): boolean {
    return !!this.sdk?.shareMessage && this.sdk.isVersionAtLeast?.("8.0") === true;
  }

  ready(): void {
    this.sdk?.ready();
    this.sdk?.expand();
  }

  close(): void {
    this.sdk?.close();
  }

  setClosingConfirmation(enabled: boolean): void {
    const sdk = this.sdk;
    if (!sdk?.isVersionAtLeast?.("6.2")) return;
    if (enabled) sdk.enableClosingConfirmation?.();
    else sdk.disableClosingConfirmation?.();
  }

  share(id: string): Promise<boolean> {
    const sdk = this.sdk;
    const shareMessage = sdk?.shareMessage;
    if (!shareMessage || !this.canShare) return Promise.resolve(false);
    return new Promise(resolve => shareMessage.call(sdk, id, resolve));
  }

  requestWriteAccess(): Promise<boolean | undefined> {
    const sdk = this.sdk;
    const request = sdk?.requestWriteAccess;
    if (!request || sdk.isVersionAtLeast?.("6.9") !== true) return Promise.resolve(undefined);
    return new Promise(resolve => request.call(sdk, resolve));
  }
}
