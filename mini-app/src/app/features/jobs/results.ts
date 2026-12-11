import { DatePipe } from "@angular/common";
import { Component, computed, DestroyRef, inject, input, signal } from "@angular/core";
import { MatButtonModule } from "@angular/material/button";
import { MatCardModule } from "@angular/material/card";
import { MatProgressBarModule } from "@angular/material/progress-bar";
import type { MiniAppJob, MiniAppJobKind } from "@mini-app/contracts";

import { messageOf, MiniAppApi } from "../../core/mini-app-api";
import { MiniAppJobs } from "../../core/mini-app-jobs";
import { TelegramWebApp } from "../../core/telegram-web-app";

const names: Record<MiniAppJobKind, string> = {
  "audio/preview": "Pré-visualização do áudio", publish: "Publicação no canal", video: "Vídeo", cover: "Capa com IA",
  "meditations/audio": "Áudio do site", "meditations/create": "Publicação no site",
  "meditations/suggest": "Sugestões de etiquetas", "meditations/image": "Imagem do site",
};

@Component({
  selector: "app-job-result",
  imports: [ DatePipe, MatButtonModule, MatCardModule, MatProgressBarModule ],
  templateUrl: "./job-result.html",
})
export class JobResult {
  readonly item = input.required<MiniAppJob>();
  readonly channel = input<string>();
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
    pending: "A enviar a cópia para a conversa privada…", sent: "Cópia enviada para a conversa privada.",
    failed: "O envio para a conversa privada falhou.",
    uncertain: "Não foi possível confirmar o envio para a conversa privada.",
    "chat-unavailable": "Para receber o vídeo, permite que o bot te envie mensagens ou inicia a conversa com o bot.",
  };
  protected readonly busy = signal(false);
  protected readonly error = signal("");
  protected readonly url = signal("");
  protected readonly confirm = signal(false);
  protected readonly publication = computed(() => this.jobs.items().find(job =>
      job.kind === "publish" && job.previewId === this.item().id && job.state !== "failed" && job.state !== "cancelled"));

  constructor() {
    this.destroy.onDestroy(() => { if (this.url()) URL.revokeObjectURL(this.url()); });
  }

  protected async perform(action: "open" | "cancel" | "publish" | "retry-delivery"): Promise<void> {
    if (this.busy() || this.expired()) return;
    this.busy.set(true);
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
        await this.jobs.submit("publish", { previewId: item.id });
        this.confirm.set(false);
      }
    } catch (error) {
      this.error.set(messageOf(error));
    } finally {
      this.busy.set(false);
    }
  }
}

@Component({
  selector: "app-results",
  imports: [ JobResult ],
  template: `

    <p class="feedback" role="status">{{ jobs.notice() }}</p>
    @for (job of jobs.items(); track job.id) {
      <app-job-result [item]="job" [channel]="channel()" />
    } @empty {
      <p>Ainda não há resultados disponíveis.</p>
    }
  `,
})
export class Results {
  readonly channel = input<string>();
  protected readonly jobs = inject(MiniAppJobs);
}
