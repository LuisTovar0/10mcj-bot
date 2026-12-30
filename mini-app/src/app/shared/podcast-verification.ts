import { Component, effect, inject, input, output, signal } from "@angular/core";
import { MatButtonModule } from "@angular/material/button";
import { MatFormFieldModule } from "@angular/material/form-field";
import { MatInputModule } from "@angular/material/input";
import type { PodcastVerification } from "@mini-app/contracts";
import { messageOf, MiniAppApi } from "../core/mini-app-api";

@Component({
  selector: "app-podcast-verification",
  imports: [ MatButtonModule, MatFormFieldModule, MatInputModule ],
  template: `
    @if (expired()) {
      <p class="hint" role="status">O código do podcast expirou.</p>
      <button matButton="outlined" type="button" [disabled]="busy()" (click)="refresh.emit()">Pedir novo código</button>
    } @else {
      <form class="form-stack" (submit)="$event.preventDefault(); verify(code)">
        <p class="hint">Para consultar os episódios, introduz o código de {{ verification().codeLength }} caracteres
          enviado para o email da conta de podcast.</p>
        <mat-form-field appearance="outline" subscriptSizing="dynamic">
          <mat-label>Código do podcast</mat-label>
          <input matInput #code type="text" autocomplete="one-time-code" autocapitalize="characters"
                 [maxLength]="verification().codeLength" [disabled]="busy()" required>
        </mat-form-field>
        @if (error()) {
          <p class="error" role="alert">{{ error() }}</p>
        }
        <div class="actions">
          <button matButton="filled" type="submit" [disabled]="busy()">
            {{ busy() ? "A confirmar…" : "Confirmar código" }}
          </button>
          <button matButton type="button" [disabled]="busy()" (click)="refresh.emit()">Verificar novamente</button>
        </div>
      </form>
    }
  `,
})
export class PodcastVerificationForm {
  readonly verification = input.required<PodcastVerification>();
  readonly refresh = output<void>();
  private readonly api = inject(MiniAppApi);
  protected readonly busy = signal(false);
  protected readonly expired = signal(false);
  protected readonly error = signal("");

  constructor() {
    effect(onCleanup => {
      const remaining = this.verification().expiresAt - Date.now();
      this.expired.set(remaining <= 0);
      const timer = setTimeout(() => this.expired.set(true), remaining);
      onCleanup(() => clearTimeout(timer));
    });
  }

  protected async verify(input: HTMLInputElement) {
    if (this.busy()) return;
    const code = input.value.trim();
    input.value = "";
    this.busy.set(true);
    this.error.set("");
    try {
      await this.api.post("publisher/podcast-verify", { code, expiresAt: this.verification().expiresAt });
      this.refresh.emit();
    } catch (error) {
      this.error.set(messageOf(error));
    } finally {
      this.busy.set(false);
    }
  }
}
