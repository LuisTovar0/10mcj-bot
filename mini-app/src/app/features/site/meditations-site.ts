import { NgTemplateOutlet } from "@angular/common";
import type { OnInit } from "@angular/core";
import { Component, computed, DestroyRef, effect, inject, input, resource, signal } from "@angular/core";
import { MatButtonModule } from "@angular/material/button";
import { MatCardModule } from "@angular/material/card";
import { MatDialog } from "@angular/material/dialog";
import { MatFormFieldModule } from "@angular/material/form-field";
import { MatInputModule } from "@angular/material/input";
import { MatListModule } from "@angular/material/list";
import type { Choice, Meditation, MeditationLookup, MiniAppJobKind } from "@mini-app/contracts";
import { meditationCheckIcon, meditationStatusLabels, photoUploadHint, uploadLimitMb } from "@mini-app/contracts";
import { selectedFile, tomorrowInLisbon } from "../../core/form-files";

import { messageOf, MiniAppApi } from "../../core/mini-app-api";
import { MiniAppJobs } from "../../core/mini-app-jobs";
import { type MeditationOperation, MiniAppNavigation } from "../../core/mini-app-navigation";
import { MeditationTags } from "../../shared/meditation-tags";
import { PodcastVerificationForm } from "../../shared/podcast-verification";
import { TaskProgress } from "../../shared/task-progress";
import { CoverDialog } from "../media/cover-dialog";

interface Review {
  kind: "meditations/image" | "meditations/create";
  body: FormData;
  title: string;
  date: string;
  file: File;
  url: string;
  author?: string;
  tags?: string;
}

@Component({
  selector: "app-meditations-site",
  imports: [
    MatButtonModule, MatCardModule, MatFormFieldModule, MatInputModule, MatListModule,
    MeditationTags, NgTemplateOutlet, PodcastVerificationForm, TaskProgress,
  ],
  templateUrl: "./meditations-site.html",
})
export class MeditationsSite implements OnInit {
  readonly operation = input.required<MeditationOperation>();
  readonly podcastLabel = input<string>();
  readonly canCreateCover = input(false);
  readonly canEdit = input(false);
  protected readonly navigation = inject(MiniAppNavigation);
  protected readonly api = inject(MiniAppApi);
  protected readonly jobs = inject(MiniAppJobs);
  private readonly dialog = inject(MatDialog);
  private readonly destroy = inject(DestroyRef);
  protected readonly loading = signal(false);
  protected readonly error = signal("");
  protected readonly upcoming = signal<MeditationLookup[]>([]);
  protected readonly upcomingPodcast = computed(() => {
    const records = this.upcoming();
    return records.find(record => record.podcastVerification)
      ?? records.find(record => record.status.podcast === null);
  });
  protected readonly choices = signal<{ authors: Choice[]; tags: Choice[] } | undefined>(undefined);
  protected readonly selectedTags = signal<Choice[]>([]);
  protected readonly found = signal<MeditationLookup | null>(null);
  protected readonly statusLabels = computed(() => meditationStatusLabels(this.podcastLabel()));
  protected readonly statusIcon = meditationCheckIcon;
  protected readonly review = signal<Review | null>(null);
  protected readonly tomorrow = this.navigation.lookupDate ?? tomorrowInLisbon();
  protected readonly validate = selectedFile;
  protected readonly photoUploadHint = photoUploadHint;
  protected readonly uploadLimitMb = uploadLimitMb;
  private readonly coverId = signal<string | undefined>(undefined);
  protected readonly coverJob = computed(() => {
    const id = this.coverId();
    return id ? this.jobs.items().find(job => job.id === id) : undefined;
  });
  protected readonly cover = resource({
    params: () => {
      // Keep the downloaded image in the form even after the job expires in Results.
      const job = this.coverJob();
      return !job || job.state === "ready" ? this.coverId() : undefined;
    },
    loader: ({ params }) => this.api.blob("jobs/" + encodeURIComponent(params) + "/result"),
  });
  protected readonly imageUrl = signal("");
  protected readonly generating = computed(() => this.coverJob()?.state === "running" || this.cover.isLoading());
  private revision = 0;

  constructor() {
    this.destroy.onDestroy(() => this.dismissReview());
    effect(onCleanup => {
      const url = this.cover.hasValue() ? URL.createObjectURL(this.cover.value()) : "";
      this.imageUrl.set(url);
      if (url) onCleanup(() => URL.revokeObjectURL(url));
    });
  }

  ngOnInit(): void {
    if (this.operation() === "find" && this.navigation.lookupDate) {
      void this.find(this.navigation.lookupDate);
      return;
    }
    void this.load();
  }

  protected async load(): Promise<void> {
    const operation = this.operation();
    if (operation !== "upcoming" && operation !== "create") return;

    this.error.set("");
    this.loading.set(true);
    try {
      if (operation === "upcoming") {
        this.upcoming.set(await this.api.get<MeditationLookup[]>("meditations/upcoming"));
      } else {
        this.choices.set(await this.api.get<{ authors: Choice[]; tags: Choice[] }>("meditations/choices"));
      }
    } catch (error) {
      this.error.set(messageOf(error));
    } finally {
      this.loading.set(false);
    }
  }

  protected refreshPodcast(): void {
    const record = this.found();
    if (this.operation() === "find" && record) void this.find(record.date);
    else void this.load();
  }

  protected resetLookup(): void {
    this.revision++;
    this.loading.set(false);
    this.found.set(null);
    this.dismissReview();
    this.error.set("");
  }

  protected async find(date: string): Promise<void> {
    this.resetLookup();
    const revision = this.revision;
    this.loading.set(true);
    try {
      const record = await this.api.post<MeditationLookup>("meditations/find", { date });
      if (this.revision === revision) this.found.set(record);
    } catch (error) {
      if (this.revision === revision) this.error.set(messageOf(error));
    } finally {
      if (this.revision === revision) this.loading.set(false);
    }
  }

  protected reviewImage(event: Event, record: Meditation, input: HTMLInputElement): void {
    event.preventDefault();
    const file = selectedFile(input);
    if (!file) return;
    const body = new FormData();
    body.set("record", JSON.stringify(record));
    body.set("photo", file);
    this.review.set({
      kind: "meditations/image", title: record.title, date: record.date, file, url: URL.createObjectURL(file), body,
    });
  }

  protected async generateImage(date: HTMLInputElement, title: HTMLInputElement): Promise<void> {
    if (!this.canCreateCover() || this.generating() || this.jobs.submitting("cover") || this.api.expired()) return;
    if (!date.reportValidity() || !title.reportValidity()) return;
    this.error.set("");
    if (!title.value.trim()) {
      this.error.set("Indica o título da meditação.");
      title.focus();
      return;
    }
    const meditation = { title: title.value.trim(), date: date.value, replace: false, sendCopy: true };
    const data = await CoverDialog.open(this.dialog, meditation);
    if (!data || this.destroy.destroyed || this.api.expired()) return;
    data.set("date", meditation.date);
    data.set("title", meditation.title);
    try {
      const job = await this.jobs.submit("cover", data, { stayOnPage: true });
      this.coverId.set(job.id);
    } catch (error) {
      this.error.set(messageOf(error));
    }
  }

  protected async cancelImage(): Promise<void> {
    const job = this.coverJob();
    if (!job?.cancellable || this.api.expired()) return;
    this.error.set("");
    try { await this.jobs.cancel(job); } catch (error) { this.error.set(messageOf(error)); }
  }

  protected removeImage(): void {
    this.coverId.set(undefined);
  }

  protected reviewCreation(event: Event, form: HTMLFormElement, input: HTMLInputElement): void {
    event.preventDefault();
    if (this.generating() || this.cover.error() || this.jobs.submitting("cover") || this.jobs.submitting("meditations/create")) return;
    const file = selectedFile(input);
    const choices = this.choices();
    if (!file || !choices) return;
    const body = new FormData(form);
    const author = choices.authors.find(item => item.id === body.get("author"));
    const tags = this.selectedTags();
    if (!author || !tags.length) {
      this.error.set("Seleciona um autor e pelo menos uma etiqueta.");
      return;
    }
    this.error.set("");
    body.set("author", JSON.stringify(author));
    body.set("tags", JSON.stringify(tags));
    if (this.cover.hasValue()) body.set("image", this.cover.value(), "capa.png");
    this.review.set({
      kind: "meditations/create", title: String(body.get("title")), date: String(body.get("date")),
      file, url: URL.createObjectURL(file), author: author.name, tags: tags.map(tag => tag.name).join(", "), body,
    });
  }

  protected dismissReview(): void {
    const review = this.review();
    if (review) URL.revokeObjectURL(review.url);
    this.review.set(null);
  }

  protected async submit(kind: MiniAppJobKind, data: object): Promise<void> {
    if (this.jobs.submitting(kind) || this.api.expired()) return;
    this.error.set("");
    try { await this.jobs.submit(kind, data); } catch (error) { this.error.set(messageOf(error)); }
  }

  protected async suggest(event: Event, input: HTMLInputElement): Promise<void> {
    event.preventDefault();
    const audio = selectedFile(input);
    if (!audio) return;
    if (audio.type !== "audio/mpeg" && !/\.mp3$/i.test(audio.name)) {
      this.error.set("Seleciona um ficheiro MP3.");
      return;
    }
    const body = new FormData();
    body.set("audio", audio);
    await this.submit("meditations/suggest", body);
  }

  protected displayDate(iso: string): string {
    return iso.split("-").reverse().join("/");
  }
}
