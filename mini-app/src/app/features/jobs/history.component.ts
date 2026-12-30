import { DatePipe } from "@angular/common";
import type { ElementRef, OnInit } from "@angular/core";
import { Component, computed, DestroyRef, inject, input, signal, viewChild } from "@angular/core";
import { MatButtonModule } from "@angular/material/button";
import { MatCardModule } from "@angular/material/card";
import type { MiniAppJob, MiniAppJobKind } from "@mini-app/contracts";

import { messageOf, MiniAppApi } from "../../core/mini-app-api";
import { MiniAppJobs } from "../../core/mini-app-jobs";
import { TelegramWebApp } from "../../core/telegram-web-app";
import { TaskProgress } from "../../shared/task-progress";

const names: Record<MiniAppJobKind, string> = {
  "audio/preview": "Pré-visualização do áudio", publish: "Publicação no canal", video: "Vídeo", cover: "Capa com IA",
  "meditations/audio": "Áudio do site", "meditations/create": "Publicação no site",
  "meditations/suggest": "Sugestões de etiquetas", "meditations/image": "Imagem do site",
};

@Component({
  selector: "app-job-result",
  imports: [ DatePipe, MatButtonModule, MatCardModule, TaskProgress ],
  templateUrl: "./job-result.html",
  styles: [ `
    mat-card-content.card-stack {
      display: grid;
      grid-template-columns: minmax(0, 1fr);
      gap: .75rem;
    }

    .audio-name {
      overflow-wrap: anywhere;
    }
  ` ],
})
export class JobResult implements OnInit {
  readonly item = input.required<MiniAppJob>();
  readonly channel = input<string>();
  readonly inlineAudio = input<File>();
  private readonly player = viewChild<ElementRef<HTMLAudioElement>>("player");
  private readonly api = inject(MiniAppApi);
  private readonly telegram = inject(TelegramWebApp);
  private readonly destroy = inject(DestroyRef);
  protected readonly jobs = inject(MiniAppJobs);
  protected readonly expired = this.api.expired;
  protected readonly name = computed(() => names[this.item().kind]);
  protected readonly states = {
    running: "Em curso", ready: "Concluído", failed: "Falhou", cancelled: "Cancelado",
    uncertain: "Não foi possível confirmar a conclusão.",
  };
  protected readonly deliveries = {
    pending: "A enviar a cópia para a conversa privada", sent: "Cópia enviada para a conversa privada.",
    failed: "O envio para a conversa privada falhou.",
    uncertain: "Não foi possível confirmar o envio para a conversa privada.",
    "chat-unavailable": "Para receber o vídeo, permite que o bot te envie mensagens ou inicia a conversa com o bot.",
  };
  protected readonly audioDeliveries = {
    ...this.deliveries,
    pending: "A enviar áudio com legenda para a tua conversa privada",
    sent: "Áudio com legenda enviado para a tua conversa privada.",
  };
  protected readonly activeAction = signal<"open" | "cancel" | "publish" | "retry-delivery" | null>(null);
  protected readonly busy = computed(() => this.activeAction() !== null);
  protected readonly error = signal("");
  protected readonly url = signal("");
  protected readonly confirm = signal(false);
  protected readonly publication = computed(() => this.jobs.items().find(job =>
      job.kind === "publish" && job.previewId === this.item().id));

  constructor() {
    this.destroy.onDestroy(() => { if (this.url()) URL.revokeObjectURL(this.url()); });
  }

  ngOnInit(): void {
    // Audio previews preserve the original MP3. Reuse it instead of downloading the upload again.
    const audio = this.inlineAudio();
    if (audio) this.url.set(URL.createObjectURL(audio));
  }

  pauseAudio(): void {
    this.player()?.nativeElement.pause();
  }

  protected async perform(action: "open" | "cancel" | "publish" | "retry-delivery"): Promise<void> {
    if (this.busy() || this.expired()) return;
    this.activeAction.set(action);
    this.error.set("");
    try {
      const item = this.item();
      if (action === "open") {
        const blob = await this.api.blob("jobs/" + encodeURIComponent(item.id) + "/result");
        if (!this.destroy.destroyed) this.url.set(URL.createObjectURL(blob));
      } else if (action === "cancel") {
        await this.jobs.cancel(item);
      } else if (action === "retry-delivery") {
        const granted = await this.telegram.requestWriteAccess();
        if (granted !== false) await this.jobs.retryDelivery(item);
      } else {
        await this.jobs.submit("publish", { previewId: item.id }, { target: item.id, stayOnPage: true });
        this.confirm.set(false);
      }
    } catch (error) {
      this.error.set(messageOf(error));
    } finally {
      this.activeAction.set(null);
    }
  }
}

@Component({
  selector: "app-history",
  imports: [ JobResult, TaskProgress, MatButtonModule ],
  template: `
    <p class="feedback" role="status">{{ jobs.notice() }}</p>
    @for (request of jobs.submissions(); track request.key) {
      @if (request.error) {
        <p class="error" role="alert">{{ names[request.kind] }} · {{ request.error }}</p>
        <button matButton type="button" (click)="jobs.dismiss(request.key)">Fechar aviso</button>
      } @else {
        <p class="actions" role="status">
          <app-task-progress [label]="'A enviar · ' + names[request.kind]" />
          A enviar · {{ names[request.kind] }}
        </p>
      }
    }
    @for (job of jobs.items(); track job.id) {
      <app-job-result [item]="job" [channel]="channel()" />
    } @empty {
      @if (!jobs.submissions().length) { <p>Ainda não há resultados disponíveis.</p> }
    }
  `,
})
export class History {
  protected readonly names = names;
  readonly channel = input<string>();
  protected readonly jobs = inject(MiniAppJobs);
}
