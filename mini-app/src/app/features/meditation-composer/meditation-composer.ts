import { DOCUMENT } from "@angular/common";
import type { ElementRef } from "@angular/core";
import { afterNextRender, Component, inject, Injector, input, signal, ViewChild } from "@angular/core";
import { MatButtonModule } from "@angular/material/button";
import { MatButtonToggleModule } from "@angular/material/button-toggle";
import { MatCardModule } from "@angular/material/card";
import { MatFormFieldModule } from "@angular/material/form-field";
import { MatInputModule } from "@angular/material/input";
import type { MiniAppFormatRequest, MiniAppFormattedText } from "@mini-app/contracts";
import { uploadLimitMb } from "@mini-app/contracts";

import { selectedFile } from "../../core/form-files";
import { MiniAppApi, MiniAppApiError } from "../../core/mini-app-api";
import { MiniAppClipboard } from "../../core/mini-app-clipboard";
import { MiniAppJobs } from "../../core/mini-app-jobs";
import { TelegramWebApp } from "../../core/telegram-web-app";
import { TaskProgress } from "../../shared/task-progress";

type Version = "telegram" | "signal";

function httpUrl(address: string): string | null {
  try {
    const url = new URL(address);
    return url.protocol === "https:" || url.protocol === "http:" ? url.href : null;
  } catch {
    return null;
  }
}

@Component({
  selector: "app-meditation-composer",
  imports: [ MatButtonModule, MatButtonToggleModule, MatCardModule, MatFormFieldModule, MatInputModule, TaskProgress ],
  templateUrl: "./meditation-composer.html",
  styleUrl: "./meditation-composer.scss",
})
export class MeditationComposer {
  private readonly api = inject(MiniAppApi);
  private readonly clipboard = inject(MiniAppClipboard);
  private readonly telegram = inject(TelegramWebApp);
  private readonly document = inject(DOCUMENT);
  private readonly injector = inject(Injector);
  @ViewChild("meditation") private meditation?: ElementRef<HTMLInputElement | HTMLTextAreaElement>;
  @ViewChild("resultTitle") private resultTitle?: ElementRef<HTMLElement>;
  @ViewChild("copySource") private copySource?: ElementRef<HTMLTextAreaElement>;
  readonly audioMode = input(false);
  private readonly jobs = inject(MiniAppJobs);
  protected readonly submitting = () => this.jobs.submitting("audio/preview");
  protected readonly paste = signal(false);
  protected readonly url = signal("");
  protected readonly title = signal("");
  protected readonly subtitle = signal("");
  protected readonly file = signal<File | undefined>(undefined);
  protected readonly selectFile = selectedFile;
  protected readonly uploadLimitMb = uploadLimitMb;
  private draft: MiniAppFormatRequest = { text: "" };
  private previewRevision = 0;

  protected readonly expired = this.api.expired;
  protected readonly canShare = this.telegram.canShare;
  protected readonly text = signal("");
  protected readonly formatted = signal<MiniAppFormattedText | null>(null);
  protected readonly version = signal<Version>("telegram");
  protected readonly formatting = signal(false);
  protected readonly sharing = signal(false);
  protected readonly formatError = signal("");
  protected readonly resultStatus = signal("");
  protected readonly manualCopy = signal<string | null>(null);
  protected readonly httpUrl = httpUrl;

  protected async prepare(event: Event): Promise<void> {
    event.preventDefault();
    if (this.expired() || this.formatting()) return;

    this.formatError.set("");
    this.formatting.set(true);
    this.draft = this.paste() ? { text: this.text() } : {
      url: this.url().trim(), title: this.title().trim(), subtitle: this.subtitle().trim(),
    };
    try {
      const formatted = await this.api.format(this.draft);
      if (this.paste()) this.applyFields(formatted);
      this.selectVersion("telegram");
      this.formatted.set(formatted);
      afterNextRender(() => this.resultTitle?.nativeElement.focus(), { injector: this.injector });
    } catch (error) {
      this.formatError.set(actionError(error));
    } finally {
      this.formatting.set(false);
    }
  }

  protected async switchEntry(): Promise<void> {
    if (this.formatting()) return;
    this.formatError.set("");
    if (!this.paste() || !this.text().trim()) {
      this.paste.set(!this.paste());
      return;
    }
    this.formatting.set(true);
    try {
      this.applyFields(await this.api.format({ text: this.text() }));
      afterNextRender(() => this.meditation?.nativeElement.focus(), { injector: this.injector });
    } catch (error) {
      this.formatError.set(actionError(error));
    } finally {
      this.formatting.set(false);
    }
  }

  private applyFields(result: MiniAppFormattedText): void {
    const { url, title, subtitle } = result.preview;
    this.url.set(url);
    this.title.set(title);
    this.subtitle.set(subtitle ?? "");
    this.paste.set(false);
  }

  protected async prepareAudio(event: Event, result: MiniAppFormattedText): Promise<void> {
    event.preventDefault();
    const audio = this.file();
    if (!audio || this.expired() || this.submitting()) return;
    this.resultStatus.set("");
    const body = new FormData();
    body.set("url", result.preview.url);
    body.set("title", result.preview.title);
    if (result.preview.subtitle) body.set("subtitle", result.preview.subtitle);
    body.set("audio", audio);
    body.set("telegram", result.telegram);
    try {
      await this.jobs.submit("audio/preview", body);
    } catch (error) {
      this.resultStatus.set(actionError(error));
    }
  }

  protected edit(): void {
    this.file.set(undefined);
    this.previewRevision++;
    this.formatted.set(null);
    afterNextRender(() => this.meditation?.nativeElement.focus(), { injector: this.injector });
  }

  protected selectVersion(version: Version): void {
    this.previewRevision++;
    this.version.set(version);
    this.resultStatus.set("");
    this.manualCopy.set(null);
  }

  protected async share(formatted: MiniAppFormattedText): Promise<void> {
    if (this.expired() || this.sharing() || this.version() !== "telegram" || !this.canShare) return;

    this.sharing.set(true);
    const revision = this.previewRevision;
    this.resultStatus.set("");
    try {
      const { id } = await this.api.prepareShare({ ...this.draft, telegram: formatted.telegram });
      if (revision !== this.previewRevision || this.expired()) return;
      this.resultStatus.set("");
      if (this.document.hidden) return;

      const sent = await this.telegram.share(id);
      if (revision === this.previewRevision) {
        this.resultStatus.set(sent ? "Meditação partilhada." : "A meditação não foi enviada.");
      }
    } catch (error) {
      if (revision === this.previewRevision) this.resultStatus.set(actionError(error));
    } finally {
      this.sharing.set(false);
    }
  }

  protected async copy(formatted: MiniAppFormattedText): Promise<void> {
    const revision = this.previewRevision;
    const version = this.version();
    const text = formatted[version];
    this.resultStatus.set("");
    const copied = await this.clipboard.copy(text,
        version === "telegram" ? "Texto para Telegram copiado." : "Texto para Signal copiado.");
    if (revision !== this.previewRevision) return;
    this.manualCopy.set(copied ? null : text);
    if (!copied) {
      afterNextRender(() => {
        const field = this.copySource?.nativeElement;
        field?.focus();
        field?.select();
      }, { injector: this.injector });
    }
  }
}

function actionError(error: unknown): string {
  if (error instanceof MiniAppApiError) return error.status === 401 ? "" : error.message;
  return "O bot não conseguiu concluir o pedido.";
}
