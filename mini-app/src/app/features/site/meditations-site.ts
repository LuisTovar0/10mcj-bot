import type { OnInit } from "@angular/core";
import { Component, DestroyRef, inject, input, signal } from "@angular/core";
import { MatButtonModule } from "@angular/material/button";
import { MatCardModule } from "@angular/material/card";
import { MatCheckboxModule } from "@angular/material/checkbox";
import { MatFormFieldModule } from "@angular/material/form-field";
import { MatInputModule } from "@angular/material/input";
import { MatListModule } from "@angular/material/list";
import { MatProgressBarModule } from "@angular/material/progress-bar";
import type { Choice, Meditation, MiniAppJobKind } from "@mini-app/contracts";
import { selectedFile, tomorrowInLisbon } from "../../core/form-files";

import { messageOf, MiniAppApi } from "../../core/mini-app-api";
import { MiniAppJobs } from "../../core/mini-app-jobs";
import type { MeditationOperation } from "../../core/mini-app-navigation";

import { TaskProgress } from "../../shared/task-progress";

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
    MatButtonModule, MatCardModule, MatCheckboxModule, MatFormFieldModule, MatInputModule, MatListModule,
    MatProgressBarModule, TaskProgress,
  ],
  templateUrl: "./meditations-site.html",
})
export class MeditationsSite implements OnInit {
  readonly operation = input.required<MeditationOperation>();
  protected readonly api = inject(MiniAppApi);
  protected readonly jobs = inject(MiniAppJobs);
  private readonly destroy = inject(DestroyRef);
  protected readonly loading = signal(false);
  protected readonly error = signal("");
  protected readonly upcoming = signal<Meditation[]>([]);
  protected readonly choices = signal<{ authors: Choice[]; tags: Choice[] } | undefined>(undefined);
  protected readonly found = signal<Meditation | null>(null);
  protected readonly review = signal<Review | null>(null);
  protected readonly tomorrow = tomorrowInLisbon();
  protected readonly validate = selectedFile;
  private revision = 0;

  constructor() {
    this.destroy.onDestroy(() => this.dismissReview());
  }

  ngOnInit(): void {
    void this.load();
  }

  protected async load(): Promise<void> {
    const operation = this.operation();
    if (operation !== "upcoming" && operation !== "create") return;

    this.error.set("");
    this.loading.set(true);
    try {
      if (operation === "upcoming") {
        this.upcoming.set(await this.api.get<Meditation[]>("meditations/upcoming"));
      } else {
        this.choices.set(await this.api.get<{ authors: Choice[]; tags: Choice[] }>("meditations/choices"));
      }
    } catch (error) {
      this.error.set(messageOf(error));
    } finally {
      this.loading.set(false);
    }
  }

  protected resetLookup(): void {
    this.revision++;
    this.loading.set(false);
    this.found.set(null);
    this.dismissReview();
    this.error.set("");
  }

  protected async find(event: Event, date: string): Promise<void> {
    event.preventDefault();
    this.resetLookup();
    const revision = this.revision;
    this.loading.set(true);
    try {
      const record = await this.api.post<Meditation>("meditations/find", { date });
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

  protected reviewCreation(event: Event, form: HTMLFormElement, input: HTMLInputElement): void {
    event.preventDefault();
    const file = selectedFile(input);
    const choices = this.choices();
    if (!file || !choices) return;
    const body = new FormData(form);
    const author = choices.authors.find(item => item.id === body.get("author"));
    const ids = body.getAll("tags");
    const tags = choices.tags.filter(tag => ids.includes(tag.id));
    if (!author || !tags.length) {
      this.error.set("Seleciona um autor e pelo menos uma etiqueta.");
      return;
    }
    this.error.set("");
    body.set("author", JSON.stringify(author));
    body.set("tags", JSON.stringify(tags));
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
