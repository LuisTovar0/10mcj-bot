import { NgTemplateOutlet } from "@angular/common";
import {
  Component, computed, DestroyRef, effect, ElementRef, inject, input, signal, untracked, viewChild,
} from "@angular/core";
import { MatButtonModule } from "@angular/material/button";
import { MAT_DIALOG_DATA, MatDialog, MatDialogModule } from "@angular/material/dialog";
import { MatFormFieldModule } from "@angular/material/form-field";
import { MatInputModule } from "@angular/material/input";
import { MatSnackBar } from "@angular/material/snack-bar";
import { MatTooltipModule } from "@angular/material/tooltip";
import type {
  Choice, CmsField, CmsReview, MiniAppJob, PodcastVerification, PublisherAction, PublisherCapabilities, PublisherDraft,
  PublisherEdits,
} from "@mini-app/contracts";
import {
  emojiCount, photoUploadHint, publisherConflict, publisherInfoUrl, publisherTexts, uploadLimitMb,
  videoAudioLimitMinutes, youtubeLink,
} from "@mini-app/contracts";

import { selectedFile, tomorrowInLisbon } from "../../core/form-files";
import { messageOf, MiniAppApi, MiniAppApiError } from "../../core/mini-app-api";
import { MiniAppClipboard } from "../../core/mini-app-clipboard";
import { MiniAppJobs } from "../../core/mini-app-jobs";
import { MiniAppNavigation } from "../../core/mini-app-navigation";
import { TelegramWebApp } from "../../core/telegram-web-app";
import { MeditationTags } from "../../shared/meditation-tags";
import { PodcastVerificationForm } from "../../shared/podcast-verification";
import { TaskProgress } from "../../shared/task-progress";
import { CoverDialog } from "../media/cover-dialog";
import { CmsReviewDialog } from "./cms-review-dialog";

@Component({
  selector: "app-publisher-confirmation",
  imports: [ MatButtonModule, MatDialogModule ],
  template: `
    <h2 mat-dialog-title>{{ data.title }}</h2>
    <mat-dialog-content class="confirmation">{{ data.detail }}</mat-dialog-content>
    <mat-dialog-actions align="end">
      <button matButton type="button" [mat-dialog-close]="false">Cancelar</button>
      <button matButton="filled" type="button" [mat-dialog-close]="true">{{ data.confirm }}</button>
    </mat-dialog-actions>`,
  styles: [ ".confirmation { white-space: pre-line }" ],
})
export class PublisherConfirmation {
  readonly data = inject<Confirmation>(MAT_DIALOG_DATA);
}


interface Confirmation {
  title: string;
  detail: string;
  confirm: string;
}

type PodcastCheck = {
  occupied: boolean | null; scheduledAt?: string; verification?: PodcastVerification; message?: string
};
type Catalog = { authors: Choice[]; tags: Choice[] };
type PublisherRequest = PublisherAction | "start" | "reset" | "details";
type RequestPhase = "starting" | "uploading" | "cancelling";
type ActionStatus = { kind: "running"; label: string; cancelId?: string; job?: MiniAppJob; queuePosition?: number }
    | { kind: "message"; text: string; error?: boolean };
const emptyEdits: PublisherEdits = { author: null, tags: [], subtitle: "", youtube: "", emojis: "" };
const path = "publisher";
const list = new Intl.ListFormat("pt-PT");
const waitForTask = "Aguarda a conclusão da tarefa em curso.";
const labels: Record<Exclude<PublisherAction, "emojis">, string> = {
  audio: "MP3 enviado para a tua conversa privada.",
  photo: "Imagem enviada para a tua conversa privada.",
  transcript: "Transcrição concluída.", tags: "Etiquetas selecionadas.", image: "Imagem selecionada.",
  video: "Consulta o estado do vídeo no Histórico.",
  cms: "Meditação publicada no site.", podcast: "Episódio publicado.", telegram: "Áudio publicado no canal.",
};
const activityLabels: Record<PublisherAction, string> = {
  audio: "A enviar MP3 para a tua conversa privada",
  photo: "A enviar imagem para a tua conversa privada",
  transcript: "A gerar transcrição", tags: "A gerar etiquetas", image: "A gerar imagem",
  emojis: "A gerar emojis", video: "A gerar vídeo", cms: "A publicar meditação no site",
  podcast: "A enviar episódio", telegram: "A publicar no Telegram",
};

@Component({
  selector: "app-publisher",
  imports: [
    MatButtonModule, MatFormFieldModule, MatInputModule,
    MatTooltipModule, MatDialogModule, MeditationTags, NgTemplateOutlet, PodcastVerificationForm, TaskProgress,
  ],
  templateUrl: "./publisher.html",
  styleUrl: "./publisher.scss",
})
export class Publisher {
  readonly capabilities = input.required<PublisherCapabilities>();
  readonly podcastLabel = input("Podcast");
  readonly channel = input<string>();
  private readonly api = inject(MiniAppApi);
  private readonly clipboard = inject(MiniAppClipboard);
  private readonly snackBar = inject(MatSnackBar);
  private readonly dialog = inject(MatDialog);
  private readonly destroy = inject(DestroyRef);
  private readonly navigation = inject(MiniAppNavigation);
  private readonly jobs = inject(MiniAppJobs);
  private readonly copySource = viewChild<ElementRef<HTMLTextAreaElement>>("copySource");
  protected readonly draft = signal<PublisherDraft | null>(null);
  protected readonly edits = signal<PublisherEdits>(emptyEdits);
  protected readonly loading = signal(false);
  private readonly activeRequest = signal<Partial<Record<PublisherRequest, RequestPhase>>>({});
  private readonly submitting = computed(() => Object.values(this.activeRequest()).some(Boolean));
  protected readonly editingDetails = signal(false);
  protected readonly savingDetails = computed(() => !!this.activeRequest().details);
  protected readonly comparing = signal(false);
  protected readonly cmsNotice = signal("");
  protected readonly sending = computed(() => !!this.activeRequest().start);
  protected readonly keepOpen = "Mantém a aplicação aberta.";
  private readonly requestErrors = signal<Partial<Record<PublisherAction, string>>>({});
  protected readonly requestError = (action: PublisherAction) => this.requestErrors()[action];
  protected readonly failedLoad = signal(false);
  protected readonly error = signal("");
  protected readonly saveError = signal("");
  protected readonly catalogError = signal("");
  protected readonly catalog = signal<Catalog | null>(null);
  protected readonly preview = computed(() => publisherTexts({
    ...this.edits(), date: this.draft()?.date ?? "", title: this.draft()?.title ?? "",
  }));
  protected readonly emojiError = computed(() => this.edits().emojis.length > 64 || emojiCount(this.edits().emojis) === undefined
      ? "Usa apenas emojis, sem espaços." : "");
  protected readonly youtubeError = computed(() => this.edits().youtube && !youtubeLink(this.edits().youtube.trim())
      ? "Introduz uma ligação válida do YouTube." : "");
  protected readonly captionError = computed(() => this.preview().telegramText.length > 1024
      ? "Encurta a legenda do Telegram para 1024 caracteres ou menos." : "");
  private readonly messageProblem = computed(() => [ this.emojiError(), this.youtubeError() ].filter(Boolean).join(" "));
  protected readonly siteRequirement = computed(() => {
    if (!this.capabilities().cms) return "A ligação ao site está indisponível.";
    if (this.catalogError()) return "Recarrega os autores e as etiquetas antes de publicar.";
    if (!this.catalog()) return "Aguarda o carregamento dos autores e das etiquetas.";
    if (this.draft()?.cmsId) return "";
    const missing = [];
    if (!this.edits().author) missing.push("o autor");
    if (!this.draft()?.image) missing.push("uma imagem");
    if (!this.edits().tags.length) missing.push("pelo menos uma etiqueta");
    return missing.length ? "Seleciona " + list.format(missing) + "." : "";
  });
  private readonly running = computed(() => Object.values(this.draft()?.actions ?? {}).some(status => status.state === "running"));
  private readonly sessionProblem = computed(() => this.api.expired()
      ? "A sessão expirou. Volta a abrir a aplicação no Telegram." : "");
  private readonly requestProblem = computed(() => this.sessionProblem() || (this.sending() || this.savingDetails() || this.activeRequest().reset ? waitForTask : ""));
  protected readonly tomorrow = tomorrowInLisbon();
  protected readonly validateFile = selectedFile;
  protected readonly photoUploadHint = photoUploadHint;
  protected readonly uploadLimitMb = uploadLimitMb;
  protected readonly videoAudioLimitMinutes = videoAudioLimitMinutes;
  protected readonly audioUrl = signal("");
  protected readonly imageUrl = signal("");
  protected readonly mediaError = signal("");
  protected readonly infoUrl = publisherInfoUrl;
  protected readonly manualCopy = signal(false);

  protected readonly podcast = signal<PodcastCheck | null>(null);
  protected readonly checking = signal(false);
  protected readonly podcastNotice = signal("");
  private createId = crypto.randomUUID();
  private viewTimer?: ReturnType<typeof setTimeout>;
  private saveTimer?: ReturnType<typeof setTimeout>;
  private pending: Partial<PublisherEdits> = {};
  private inFlight: Partial<PublisherEdits> = {};
  private saving?: Promise<void>;
  private assetKeys: Partial<Record<"audio" | "image", string>> = {};

  constructor() {
    const telegram = inject(TelegramWebApp);
    effect(onCleanup => {
      if (!this.submitting()) return;
      telegram.setClosingConfirmation(true);
      onCleanup(() => telegram.setClosingConfirmation(false));
    });

    // The workspace retains this editor during navigation so uploads and edits survive a tool switch.
    const host = inject(ElementRef<HTMLElement>);
    effect(() => {
      const visible = this.navigation.view() === "publisher";
      untracked(() => {
        if (!visible) {
          host.nativeElement.querySelector("audio")?.pause();
          void this.save().catch(() => {});
        } else if (this.navigation.target || (!this.saving && !this.submitting() && !Object.keys(this.pending).length)) {
          void this.load();
        }
      });
    });
    this.destroy.onDestroy(() => {
      clearTimeout(this.viewTimer);
      clearTimeout(this.saveTimer);
      void this.save().catch(() => {});
      for (const url of [ this.audioUrl(), this.imageUrl() ]) URL.revokeObjectURL(url);
    });
  }

  private warnIf(message?: string): boolean {
    if (!message) return false;
    this.snackBar.open(message, "", { duration: 5000 });
    return true;
  }

  protected async load(): Promise<void> {
    if (this.loading()) return;
    if (this.warnIf(this.sessionProblem())) {
      this.loading.set(false);
      this.failedLoad.set(true);
      return;
    }
    const visit = this.navigation.visit;
    this.error.set("");
    this.failedLoad.set(false);
    this.loading.set(true);
    try {
      const target = this.navigation.target;
      if (target) {
        if (this.submitting()) throw new Error(waitForTask);
        await this.save();
      }
      let current = await this.api.get<PublisherDraft | null>(path);
      if (this.navigation.visit !== visit) return;
      if (target && (current?.cmsId !== target.record.id || current.date !== target.record.date)) {
        if (current && !await this.confirm({
          title: "Trocar de meditação?",
          detail: "O rascunho de «" + current.title + "» será descartado ao abrir «" + target.record.title +
              "». As publicações já feitas mantêm-se.",
          confirm: "Trocar de meditação",
        })) {
          this.navigation.returnToLookup();
          return;
        }
        if (this.navigation.visit !== visit) return;
        current = await this.api.post<PublisherDraft>(path + "/open", {
          date: target.record.date, cmsId: target.record.id, replaceId: current?.id, revision: current?.revision,
        });
      }
      if (current && current.id === this.draft()?.id && this.capabilities().podcast) void this.checkPodcast();
      if (current) this.apply(current, true);
      else if (this.draft()) this.clearDraft();
    } catch (error) {
      this.error.set(messageOf(error));
      this.failedLoad.set(true);
    } finally {
      this.loading.set(false);
      if (this.navigation.visit !== visit && this.navigation.view() === "publisher") void this.load();
    }
  }

  private apply(current: PublisherDraft, initial = false) {
    if (this.destroy.destroyed) return;
    const previous = this.draft();
    if (previous?.id !== current.id) {
      if (!initial) return;
      if (previous) this.clearDraft();
    } else if ((previous.version ?? 0) > (current.version ?? 0) || previous.revision > current.revision) return;
    this.draft.set(current);
    if (previous?.image?.id !== current.image?.id)
      this.requestErrors.update(errors => ({ ...errors, photo: undefined }));
    if (previous?.revision !== current.revision) this.cmsNotice.set("");
    if (previous?.actions.podcast?.state === "running" && current.actions.podcast?.state === "failed")
      void this.checkPodcast();
    this.edits.set({
      author: current.author, tags: current.tags, emojis: current.emojis, subtitle: current.subtitle,
      youtube: current.youtube,
      ...this.inFlight, ...this.pending,
    });
    this.loadMedia(current);
    if (previous?.id !== current.id) {
      if (this.capabilities().cms) void this.loadCatalog();
      if (this.capabilities().podcast) void this.checkPodcast();
    }
    const jobId = current.actions.video?.jobId;
    if (jobId && !this.jobs.items().some(job => job.id === jobId)) void this.jobs.track(jobId);
    this.poll();
  }

  private loadMedia(draft: PublisherDraft) {
    for (const kind of [ "audio", "image" ] as const) {
      const key = kind === "audio" ? (draft.audioName ? draft.id + ":" + (draft.audioVersion ?? 0) : undefined) : draft.image?.id;
      if (key === this.assetKeys[kind]) continue;
      this.assetKeys[kind] = key;
      const target = kind === "audio" ? this.audioUrl : this.imageUrl;
      URL.revokeObjectURL(target());
      target.set("");
      if (!key) continue;
      const url = path + "/asset/" + kind + "?id=" + draft.id;
      void this.api.blob(url).then(file => {
        if (!this.destroy.destroyed && this.assetKeys[kind] === key) target.set(URL.createObjectURL(file));
      }).catch(error => {
        if (!this.destroy.destroyed && this.assetKeys[kind] === key) {
          this.assetKeys[kind] = undefined;
          this.mediaError.set(messageOf(error));
        }
      });
    }
  }

  protected retryMedia(): void {
    if (this.warnIf(this.sessionProblem())) return;
    this.mediaError.set("");
    const current = this.draft();
    if (current) this.loadMedia(current);
  }

  protected async begin(event: Event, date: string, title: string, input: HTMLInputElement): Promise<void> {
    event.preventDefault();
    if (this.warnIf(this.requestProblem())) return;
    const audio = input.files?.[0];
    const missing = [];
    if (!date) missing.push("uma data válida");
    if (!title.trim()) missing.push("o título");
    if (!audio) missing.push("o áudio");
    if (missing.length || !audio) {
      this.warnIf("Indica " + list.format(missing) + " para criar o rascunho.");
      return;
    }
    if (this.warnIf(input.validationMessage)) return;
    const form = new FormData();
    form.set("id", this.createId);
    form.set("date", date);
    form.set("title", title);
    form.set("audio", audio);
    await this.request("start", async () => this.apply(await this.api.post<PublisherDraft>(path + "/start", form), true));
  }

  protected async saveDetails(event: Event, title: string, input: HTMLInputElement): Promise<void> {
    event.preventDefault();
    const draft = this.draft();
    if (!draft || this.warnIf(this.requestProblem() || input.validationMessage)) return;
    if (this.warnIf(!title.trim() ? "Indica o título da meditação." : "")) return;
    const audio = input.files?.[0];
    await this.request("details", async () => {
      await this.save();
      const current = this.draft();
      if (!current || current.id !== draft.id) return;
      const form = new FormData();
      form.set("id", current.id);
      form.set("revision", String(current.revision));
      form.set("title", title);
      if (audio) form.set("audio", audio);
      this.apply(await this.api.post<PublisherDraft>(path + "/details", form));
      this.editingDetails.set(false);
      this.cmsNotice.set("");
    });
  }

  protected change<K extends keyof PublisherEdits>(field: K, value: PublisherEdits[K]): void {
    this.edits.update(edits => ({ ...edits, [field]: value }));
    this.pending[field] = value;
    this.cmsNotice.set("");
    this.manualCopy.set(false);
    this.saveError.set("");
    clearTimeout(this.saveTimer);
    this.saveTimer = setTimeout(() => void this.save().catch(() => {}), 400);
  }

  protected async chooseEmojis(option: string, field: HTMLInputElement): Promise<void> {
    this.change("emojis", option);
    if (!await this.clipboard.copy(option, "Emojis copiados.")) {
      requestAnimationFrame(() => {
        if (!field.isConnected || field.value !== option) return;
        field.focus();
        field.select();
      });
    }
  }

  private async save(): Promise<void> {
    while (this.saving) await this.saving;
    const draft = this.draft();
    if (!draft || !Object.keys(this.pending).length) return;
    const changes = { ...this.pending };
    if (this.emojiError()) delete changes.emojis;
    if (this.youtubeError()) delete changes.youtube;
    if (!Object.keys(changes).length) return;
    this.inFlight = changes;
    for (const key of Object.keys(changes) as (keyof PublisherEdits)[]) delete this.pending[key];
    const persist = async (base: PublisherDraft, retry: boolean): Promise<PublisherDraft> => {
      const { id, revision, author, tags, emojis, subtitle, youtube } = { ...base, ...changes };
      const data = { id, revision, author, tags, emojis, subtitle, youtube: youtube.trim() };
      try {
        return await this.api.post<PublisherDraft>(path + "/save", data);
      } catch (error) {
        if (error instanceof MiniAppApiError && error.status === 409) {
          const latest = await this.api.get<PublisherDraft | null>(path);
          if (latest?.id === id) {
            this.apply(latest);
            // A generated cover or tags may have advanced the revision during this save.
            const fields = Object.keys(changes) as (keyof PublisherEdits)[];
            if (retry && fields.every(key => JSON.stringify(base[key]) === JSON.stringify(latest[key])))
              return persist(latest, false);
          }
        }
        throw error;
      }
    };
    this.saving = persist(draft, true).then(saved => {
      this.inFlight = {};
      this.saveError.set("");
      this.apply(saved);
    }, error => {
      this.inFlight = {};
      this.pending = { ...changes, ...this.pending };
      this.saveError.set(messageOf(error));
      throw error;
    });
    try { await this.saving; } finally { this.saving = undefined; }
  }

  protected async retrySave(): Promise<void> {
    if (this.warnIf(this.sessionProblem())) return;
    this.saveError.set("");
    await this.save().catch(() => {});
  }

  private poll() {
    clearTimeout(this.viewTimer);
    if (!this.running() || this.api.expired() || this.destroy.destroyed) return;
    this.viewTimer = setTimeout(async () => {
      const id = this.draft()?.id;
      try {
        const updated = await this.api.get<PublisherDraft | null>(path);
        if (updated?.id === id && updated && this.draft()?.id === id) this.apply(updated);
      } catch {
        this.poll();
      }
    }, 2000);
  }

  protected async loadCatalog(): Promise<void> {
    if (this.warnIf(this.sessionProblem())) return;
    this.catalogError.set("");
    try { this.catalog.set(await this.api.get<Catalog>("meditations/choices")); } catch (error) { this.catalogError.set(messageOf(error)); }
  }

  protected async checkPodcast(): Promise<void> {
    const current = this.draft();
    if (!current || this.checking() || this.warnIf(this.sessionProblem())) return;
    this.checking.set(true);
    this.podcast.set(null);
    this.podcastNotice.set("");
    try {
      const check = await this.api.post<PodcastCheck>(path + "/podcast-check", { id: current.id });
      if (this.draft()?.id !== current.id) return;
      this.podcast.set(check);
      if (check.occupied === null && !check.verification) this.podcastNotice.set(check.message ??
          "Não foi possível consultar todos os episódios. Volta a verificar a data antes de publicar.");
    } catch (error) {
      if (this.draft()?.id === current.id) this.podcastNotice.set(messageOf(error));
    } finally {
      this.checking.set(false);
      if (this.draft() && this.draft()?.id !== current.id) void this.checkPodcast();
    }
  }

  protected selectAuthor(id: string): void {
    this.change("author", this.catalog()?.authors.find(author => author.id === id) ?? null);
  }

  protected allowUpload(): boolean {
    return !this.warnIf(this.requestProblem() || this.conflict("image"));
  }

  protected async upload(input: HTMLInputElement): Promise<void> {
    const photo = selectedFile(input);
    const draft = this.draft();
    if (!photo || !draft || !this.allowUpload()) return;
    const form = new FormData();
    form.set("id", draft.id);
    form.set("imageId", draft.image?.id ?? "");
    form.set("photo", photo);
    await this.request("image", async () => {
      await this.save();
      this.apply(await this.api.post<PublisherDraft>(path + "/upload-image", form));
      input.value = "";
    }, "uploading");
  }

  protected finished(action: PublisherAction): boolean {
    const state = this.draft()?.actions[action]?.state;
    return state === "ready" || state === "uncertain";
  }

  private active(action: PublisherAction): boolean {
    return !!this.activeRequest()[action] || this.draft()?.actions[action]?.state === "running";
  }

  private conflict(action: PublisherAction) {
    return publisherConflict(action, other => this.active(other) || (other === "video" && this.jobsRunning()));
  }

  private actionProblem(action: PublisherAction): string | undefined {
    const current = this.draft();
    if (!current) return "Cria um rascunho para continuar.";
    if (this.requestProblem()) return this.requestProblem();
    if (this.editingDetails()) return "Guarda ou cancela a edição do título e do áudio.";
    if (action === "cms" && this.comparing()) return waitForTask;
    const conflict = this.conflict(action);
    if (conflict) return conflict;

    if (action === "cms" && current.actions.cms?.state === "uncertain")
      return "Verifica a publicação no destino para evitar duplicados.";
    if ((action === "podcast" || action === "telegram") && this.finished(action)) {
      const result = current.actions[action];
      if (result?.state === "uncertain") return "Verifica a publicação no destino para evitar duplicados.";
      if (action === "telegram") return "Este áudio já foi publicado no Telegram.";
      return result?.message || "Este episódio já foi publicado.";
    }

    if (!current.audioName && [ "audio", "transcript", "tags", "video", "podcast", "telegram" ].includes(action))
      return "Adiciona o áudio da meditação.";
    const caps = this.capabilities();
    switch (action) {
      case "photo":
        if (!current.image) return "Seleciona a imagem a enviar.";
        break;
      case "transcript":
        if (current.transcript) return "A transcrição já está disponível em «Ler transcrição».";
        if (!caps.transcript) return "A transcrição está indisponível.";
        break;
      case "tags":
        if (!caps.tags) return "A geração de etiquetas está indisponível. Seleciona as etiquetas manualmente.";
        if (!current.transcript && !caps.transcript) return "É necessária uma transcrição para sugerir etiquetas.";
        break;
      case "image":
        if (!caps.image) return "A geração de imagens está indisponível. Escolhe uma imagem do dispositivo.";
        break;
      case "cms":
        if (!caps.cms || !this.catalog() || this.catalogError()) return this.siteRequirement();
        break;
      case "video":
        if (!current.image) return "Seleciona uma imagem para gerar o vídeo.";
        break;
      case "podcast":
        if (!caps.podcast) return "A publicação de episódios está indisponível.";
        if (this.checking()) return "Aguarda a verificação dos episódios desta data.";
        if (this.podcast()?.occupied) return "Já existe um episódio para esta data.";
        if (this.podcast()?.occupied !== false) return "Verifica novamente a disponibilidade da data antes de publicar.";
        break;
      case "emojis":
        if (!caps.emojis) return "A geração de emojis está indisponível. Introduz os emojis manualmente.";
        if (!current.transcript) return "Gera a transcrição para sugerir emojis.";
        break;
      case "telegram":
        if (!caps.telegram) return "O canal de Telegram está indisponível.";
        return this.messageProblem() || this.captionError();
    }
  }

  private reviewedInputs(action: PublisherAction, draft: PublisherDraft, edits: PublisherEdits) {
    switch (action) {
      case "cms":
        return JSON.stringify([ draft.revision, draft.title, draft.audioVersion, draft.image?.id, edits.author, edits.tags ]);
      case "telegram":
        return publisherTexts({ ...draft, ...edits, youtube: edits.youtube.trim() }).telegram;
      case "podcast":
        return JSON.stringify([ draft.title, draft.audioVersion, this.podcast() ]);
      case "image":
      case "photo":
      case "video":
        return draft.image?.id;
      default:
        return draft.id;
    }
  }

  private async reviewSite() {
    this.comparing.set(true);
    this.cmsNotice.set("");
    try {
      await this.save();
      const draft = this.draft();
      if (!draft) return;
      const { id, revision } = draft;
      const review = await this.api.post<CmsReview>(path + "/cms-review", { id, revision });
      if (this.destroy.destroyed || this.navigation.view() !== "publisher" || this.draft()?.id !== id) return;
      if (this.draft()?.revision !== revision) throw new Error("Os dados mudaram. Revê e confirma novamente.");
      let fields: CmsField[] = [];
      if (review.current) {
        if (!review.changes.length) {
          this.cmsNotice.set("A meditação já está atualizada no site.");
          return;
        }
        const dialog = this.dialog.open<CmsReviewDialog, unknown, CmsField[]>(CmsReviewDialog, {
          data: { draft, review, audio: this.audioUrl(), image: this.imageUrl() },
          width: "32rem", maxWidth: "calc(100vw - 1.5rem)", autoFocus: "first-tabbable",
        });
        const selected = await new Promise<CmsField[] | undefined>(resolve => dialog.afterClosed().subscribe(resolve));
        if (!selected?.length) return;
        fields = selected;
      } else {
        if (this.warnIf(this.siteRequirement())) return;
        if (!await this.confirm({
          title: "Rever publicação no site",
          detail: [ draft.title, draft.date.split("-").reverse().join("/"), draft.author?.name,
            draft.tags.map(tag => tag.name).join(", "), draft.audioName, draft.image?.name ].filter(Boolean).join("\n"),
          confirm: "Publicar no site",
        })) return;
      }
      return { draft, key: review.key, fields };
    } catch (error) {
      this.cmsNotice.set(messageOf(error));
      this.warnIf(this.cmsNotice());
    } finally {
      this.comparing.set(false);
    }
  }

  protected async action(action: PublisherAction): Promise<void> {
    if (this.warnIf(this.actionProblem(action))) return;
    const cms = action === "cms" ? await this.reviewSite() : undefined;
    if (action === "cms" && !cms) return;
    const draft = cms?.draft ?? this.draft();
    if (!draft) return;
    const reviewed = this.reviewedInputs(action, draft, cms ? draft : this.edits());
    const confirmed = await this.confirmation(action);
    if (!confirmed || this.destroy.destroyed || this.draft()?.id !== draft.id) return;
    if (this.warnIf(this.actionProblem(action))) return;
    await this.request(action, async () => {
      await this.save();
      const current = this.draft();
      if (!current || current.id !== draft.id) return;
      if (reviewed !== this.reviewedInputs(action, current, this.edits()) ||
          reviewed !== this.reviewedInputs(action, current, current))
        throw new Error("Os dados mudaram. Revê e confirma novamente.");
      const { cover, withoutEmojis, podcastScheduled } = confirmed;
      cover?.set("id", current.id);
      cover?.set("revision", String(current.revision));
      const imageId = current.image?.id ?? "";
      cover?.set("imageId", imageId);
      const data = cover ?? {
        id: current.id, revision: current.revision, withoutEmojis, podcastScheduled,
        imageId: action === "video" || action === "photo" ? imageId : undefined, key: cms?.key, fields: cms?.fields,
      };
      this.apply(await this.api.post<PublisherDraft>(path + "/action/" + action, data));
    });
  }

  protected async cancelAction(action: PublisherAction): Promise<void> {
    const status = this.actionStatus(action);
    const current = this.draft();
    if (!current || status?.kind !== "running" || !(status.job?.cancellable || status.cancelId)) {
      this.warnIf("Já não é possível cancelar esta tarefa.");
      return;
    }
    await this.request(action, async () => {
      if (status.job?.cancellable) {
        await this.jobs.cancel(status.job);
      } else if (status.cancelId) {
        await this.api.post(path + "/cancel", { id: current.id, cancelId: status.cancelId });
        const updated = await this.api.get<PublisherDraft | null>(path);
        if (updated?.id === current.id) this.apply(updated);
      }
    }, "cancelling");
  }

  private async confirmation(action: PublisherAction) {
    if (action === "image") {
      const { title, date, image } = this.draft()!;
      const cover = await CoverDialog.open(this.dialog, { title, date, replace: !!image });
      return cover ? { cover } : undefined;
    }
    if (action === "telegram") {
      const withoutEmojis = !this.edits().emojis;
      const confirmed = await this.confirm({
        title: withoutEmojis ? "Tens a certeza?" : "Publicar no Telegram?",
        detail: withoutEmojis ? "A mensagem não tem emojis. Queres publicar o áudio no canal mesmo assim?"
            : "Publicar o áudio e a legenda no canal " + (this.channel() ?? "configurado") + "?",
        confirm: "Publicar no Telegram",
      });
      return confirmed ? { withoutEmojis } : undefined;
    }
    if (action === "podcast") {
      const check = this.podcast();
      if (check?.occupied !== false) return;
      const scheduledAt = check.scheduledAt;
      const confirmed = await this.confirm({
        title: scheduledAt ? "Agendar episódio?" : "Publicar episódio agora?",
        detail: scheduledAt ? "O episódio ficará agendado para as 00:00 (Lisboa) na data da meditação."
            : "O episódio será enviado agora para " + this.podcastLabel() + ".",
        confirm: scheduledAt ? "Agendar episódio" : "Publicar episódio",
      });
      return confirmed ? { podcastScheduled: !!scheduledAt } : undefined;
    }
    return {};
  }

  protected async reset(): Promise<void> {
    if (this.warnIf(this.requestProblem())) return;
    if (this.active("audio") || this.active("photo") || this.active("cms") || this.active("podcast") || this.active("telegram") ||
        this.jobs.items().some(job => job.id === this.draft()?.actions.video?.jobId && job.delivery === "pending")) {
      this.warnIf("Aguarda a conclusão do envio antes de começar de novo.");
      return;
    }
    const current = this.draft();
    if (!current || !await this.confirm({
      title: "Começar de novo?",
      detail: "O rascunho atual será descartado. As publicações já feitas continuam nos respetivos destinos.",
      confirm: "Começar de novo",
    })) return;
    if (current.id !== this.draft()?.id) return;
    await this.request("reset", async () => {
      clearTimeout(this.saveTimer);
      await this.saving?.catch(() => {});
      await this.api.post(path + "/reset", { id: current.id });
      this.navigation.target = undefined;
      this.clearDraft();
    });
  }

  private clearDraft(): void {
    clearTimeout(this.viewTimer);
    clearTimeout(this.saveTimer);
    this.pending = {};
    this.activeRequest.set({});
    this.requestErrors.set({});
    this.draft.set(null);
    this.editingDetails.set(false);
    this.cmsNotice.set("");
    this.podcastNotice.set("");
    this.edits.set(emptyEdits);
    this.createId = crypto.randomUUID();
    this.assetKeys = {};
    for (const asset of [ this.audioUrl, this.imageUrl ]) {
      URL.revokeObjectURL(asset());
      asset.set("");
    }
    this.saveError.set("");
    this.mediaError.set("");
    this.podcast.set(null);
  }

  private async confirm(data: Confirmation): Promise<boolean> {
    const dialog = this.dialog.open(PublisherConfirmation, { data, autoFocus: "first-tabbable" });
    return new Promise(resolve => dialog.afterClosed().subscribe(result => resolve(result === true)));
  }

  private async request(action: PublisherRequest, work: () => Promise<void>, phase: RequestPhase = "starting"): Promise<void> {
    if (this.warnIf(this.requestProblem() || (this.activeRequest()[action] ? waitForTask : ""))) return;
    const id = this.draft()?.id;
    const report = (message: string) => {
      if (action === "start" || action === "reset" || action === "details") this.error.set(message);
      else this.requestErrors.update(errors => ({ ...errors, [action]: message }));
    };
    report("");
    this.activeRequest.update(active => ({ ...active, [action]: phase }));
    try { await work(); } catch (error) {
      if (this.draft()?.id !== id) return;
      const message = this.sessionProblem() || messageOf(error);
      report(message);
      if (this.navigation.view() === "publisher") this.warnIf(message);
      if (id && error instanceof MiniAppApiError && error.status === 409) {
        const latest = await this.api.get<PublisherDraft | null>(path).catch(() => null);
        if (latest?.id === id) this.apply(latest);
      }
    } finally {
      if (action === "start" || this.draft()?.id === id)
        this.activeRequest.update(active => ({ ...active, [action]: undefined }));
    }
  }

  protected async copy(): Promise<void> {
    if (this.warnIf(this.messageProblem())) return;
    const text = this.preview().whatsapp;
    const copied = await this.clipboard.copy(text, "Mensagem copiada.");
    if (text !== this.preview().whatsapp) return;
    this.manualCopy.set(!copied);
    if (!copied) {
      requestAnimationFrame(() => {
        const field = this.copySource()?.nativeElement;
        field?.focus();
        field?.select();
      });
    }
  }

  protected actionStatus(action: PublisherAction): ActionStatus | undefined {
    const current = this.draft();
    const result = current?.actions[action];
    const label = action === "tags" && !current?.transcript ? "A gerar transcrição e etiquetas" : activityLabels[action];
    const phase = this.activeRequest()[action];
    if (phase === "cancelling") return { kind: "running", label: "A cancelar tarefa" };
    if (phase) {
      const progress = phase === "uploading" ? "A enviar imagem" : label;
      return { kind: "running", label: progress + ". " + this.keepOpen };
    }
    if (!result) return;
    if (action === "video" && result.jobId) {
      const job = this.jobs.items().find(item => item.id === result.jobId);
      if (job?.state === "running") return { kind: "running", label, job, queuePosition: job.queuePosition };
      if (job?.delivery === "pending") return { kind: "running", label: "A enviar vídeo no Telegram" };
      if (job?.state === "ready" && job.delivery === "sent") return {
        kind: "message", text: "Vídeo enviado no Telegram.",
      };
      if (job?.error) return { kind: "message", text: job.error, error: true };
      if (job?.state === "cancelled") return { kind: "message", text: "Vídeo cancelado." };
      if (job?.state === "ready" && [ "chat-unavailable", "failed", "uncertain" ].includes(job.delivery ?? "")) {
        return { kind: "message", text: "Vídeo pronto. Abre o Histórico para ver o ficheiro e o estado do envio." };
      }
    }
    if (result.state === "running") return {
      kind: "running", label, cancelId: result.cancelId, queuePosition: result.queuePosition,
    };
    if (result.state === "cancelled") return { kind: "message", text: result.message || "Tarefa cancelada." };
    if (result.state === "failed" || result.state === "uncertain") {
      return { kind: "message", text: result.message || "Não foi possível concluir a tarefa.", error: true };
    }
    if (action !== "emojis") return { kind: "message", text: result.message || labels[action] };
  }

  protected jobsRunning(): boolean {
    const id = this.draft()?.actions.video?.jobId;
    return this.jobs.items().some(job => job.id === id && (job.state === "running" || job.delivery === "pending"));
  }

  protected results(): void { this.navigation.open("historico"); }
}
