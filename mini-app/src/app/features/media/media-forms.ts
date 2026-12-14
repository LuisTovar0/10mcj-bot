import { Component, computed, DestroyRef, ElementRef, inject, input, signal, viewChild } from "@angular/core";
import { MatButtonModule } from "@angular/material/button";
import { MatCardModule } from "@angular/material/card";
import { MatProgressBarModule } from "@angular/material/progress-bar";
import { MatFormFieldModule } from "@angular/material/form-field";
import { MatInputModule } from "@angular/material/input";
import { MatSnackBar } from "@angular/material/snack-bar";
import type { MiniAppCoverDefaults } from "@mini-app/contracts";
import { photoUploadHint, uploadLimitMb, videoAudioLimitMinutes } from "@mini-app/contracts";

import { selectedFile } from "../../core/form-files";
import { messageOf, MiniAppApi } from "../../core/mini-app-api";
import { MiniAppJobs } from "../../core/mini-app-jobs";
import { TaskProgress } from "../../shared/task-progress";

@Component({
  selector: "app-video",
  imports: [ MatButtonModule, TaskProgress ],
  template: `

    <form class="form-stack" (submit)="create($event, audio, photo)">
      <label class="file-field">Áudio da meditação <input #audio type="file" accept="audio/*" required
                                                          (change)="validate(audio)"> </label> <label
        class="file-field">Fotografia <input #photo type="file" accept="image/jpeg,image/png,image/webp" required
                                             (change)="validate(photo)"> </label>
      <p class="hint">Até {{ uploadLimitMb }} MB por ficheiro. Escolhe um áudio com pelo menos 11 segundos e menos
        de {{ videoAudioLimitMinutes }} minutos.</p>
      <p role="alert" class="error">{{ error() }}</p>
      <button matButton="filled" type="submit" aria-label="Criar vídeo"
              [disabled]="jobs.submitting('video') || api.expired()">
        @if (jobs.submitting('video')) {
          <app-task-progress label="A enviar vídeo" [size]="18" />
        } @else {
          Criar vídeo
        }
      </button>
    </form>`,
})
export class VideoForm {
  protected readonly jobs = inject(MiniAppJobs);
  protected readonly api = inject(MiniAppApi);
  protected readonly error = signal("");
  protected readonly validate = selectedFile;
  protected readonly uploadLimitMb = uploadLimitMb;
  protected readonly videoAudioLimitMinutes = videoAudioLimitMinutes;

  protected async create(event: Event, audio: HTMLInputElement, photo: HTMLInputElement): Promise<void> {
    event.preventDefault();
    if (this.api.expired() || this.jobs.submitting("video")) return;
    const track = selectedFile(audio), picture = selectedFile(photo);
    if (!track || !picture) return;
    const body = new FormData();
    body.set("audio", track);
    body.set("photo", picture);
    this.error.set("");
    try { await this.jobs.submit("video", body); } catch (error) { this.error.set(messageOf(error)); }
  }
}

@Component({
  selector: "app-cover",
  imports: [ MatButtonModule, MatCardModule, MatFormFieldModule, MatInputModule, MatProgressBarModule ],
  templateUrl: "./cover-form.html",
})
export class CoverForm {
  protected readonly jobs = inject(MiniAppJobs);
  protected readonly api = inject(MiniAppApi);
  private readonly destroy = inject(DestroyRef);
  protected readonly defaults = signal<MiniAppCoverDefaults | undefined>(undefined);
  protected readonly template = signal("regular");
  protected readonly error = signal("");
  protected readonly loading = signal(false);
  protected readonly backgroundUrl = signal("");
  protected readonly uploadUrl = signal("");

  constructor() {
    this.destroy.onDestroy(() => {
      if (this.backgroundUrl()) URL.revokeObjectURL(this.backgroundUrl());
      if (this.uploadUrl()) URL.revokeObjectURL(this.uploadUrl());
    });
    void this.load();
  }

  protected async load(): Promise<void> {
    this.loading.set(true);
    this.error.set("");
    try {
      const defaults = await this.api.get<MiniAppCoverDefaults>("cover/defaults");
      const photo = await this.api.blob("cover/background?hash=" + encodeURIComponent(defaults.backgroundHash));
      if (this.destroy.destroyed) return;
      if (this.backgroundUrl()) URL.revokeObjectURL(this.backgroundUrl());
      this.backgroundUrl.set(URL.createObjectURL(photo));
      this.defaults.set(defaults);
      this.template.set(defaults.template);
    } catch (error) {
      this.error.set(messageOf(error));
    } finally {
      this.loading.set(false);
    }
  }

  protected showPhoto(input: HTMLInputElement): void {
    const image = selectedFile(input);
    if (this.uploadUrl()) URL.revokeObjectURL(this.uploadUrl());
    this.uploadUrl.set(image ? URL.createObjectURL(image) : "");
  }

  protected async create(event: Event, form: HTMLFormElement): Promise<void> {
    event.preventDefault();
    const defaults = this.defaults();
    if (!defaults || this.api.expired() || this.jobs.submitting("cover")) return;
    this.error.set("");
    const body = new FormData(form);
    if (!this.uploadUrl()) {
      body.delete("background");
      body.set("backgroundHash", defaults.backgroundHash);
    }
    try { await this.jobs.submit("cover", body); } catch (error) { this.error.set(messageOf(error)); }
  }
}
