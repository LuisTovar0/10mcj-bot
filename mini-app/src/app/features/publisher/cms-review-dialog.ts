import { Component, DestroyRef, inject, signal } from "@angular/core";
import { MatButtonModule } from "@angular/material/button";
import { MatCheckboxModule } from "@angular/material/checkbox";
import { MAT_DIALOG_DATA, MatDialogModule } from "@angular/material/dialog";
import type { CmsField, CmsReview, PublisherDraft } from "@mini-app/contracts";

import { MiniAppApi } from "../../core/mini-app-api";

type Media = "image" | "audio";

interface ReviewData {
  review: CmsReview;
  draft: PublisherDraft;
  audio: string;
  image: string;
}

@Component({
  selector: "app-cms-review-dialog",
  imports: [ MatButtonModule, MatDialogModule, MatCheckboxModule ],
  template: `
    <h2 mat-dialog-title>Rever alterações no site</h2>
    <mat-dialog-content>
      <p><strong>{{ current.title }}</strong> · {{ data.draft.date.split("-").reverse().join("/") }}</p>
      <p class="hint">As alterações que não selecionares ficam no rascunho.</p>
      @for (field of data.review.changes; track field) {
        <section>
          <mat-checkbox [checked]="selected().includes(field)" (change)="toggle(field)">
            {{ labels[field] }}
          </mat-checkbox>
          @for (saved of [ true, false ]; track saved) {
            <div class="value">
              <span class="hint">{{ saved ? "No site" : "No rascunho" }}</span>
              @if (field === "audio" || field === "image") {
                @let url = saved ? previews()[field] : data[field];
                @if (url) {
                  @if (field === "image") {
                    <img [src]="url" [alt]="saved ? 'Imagem no site' : 'Imagem no rascunho'">
                  } @else {
                    <audio controls [src]="url"
                           [attr.aria-label]="saved ? 'Áudio no site' : 'Áudio no rascunho'"></audio>
                  }
                } @else if (saved && current[field]) {
                  @if (loading()[field]) {
                    <span role="status">A carregar…</span>
                  } @else {
                    @if (failed()[field]) {
                      <span role="alert" class="error">Pré-visualização indisponível.</span>
                    }
                    <button matButton="outlined" type="button" (click)="preview(field)">
                      {{ field === "audio" ? "Ouvir áudio do site" : "Ver imagem do site" }}
                    </button>
                  }
                } @else if (saved) {
                  <span>{{ current[field] === false ? "Sem ficheiro" : "Ficheiro indisponível" }}</span>
                }
                @if (!saved) {
                  <span>{{ field === "audio" ? data.draft.audioName : data.draft.image?.name }}</span>
                }
              } @else {
                <span>{{ value(field, saved) }}</span>
              }
            </div>
          }
        </section>
      }
    </mat-dialog-content>
    <mat-dialog-actions align="end">
      <button matButton type="button" mat-dialog-close>Cancelar</button>
      <button matButton="filled" type="button" [disabled]="!selected().length"
              [mat-dialog-close]="selected()">Aplicar alterações
      </button>
    </mat-dialog-actions>`,
  styles: [ `
    mat-dialog-content { overflow-wrap: anywhere; }
    section { margin-top: 1rem; border-top: 1px solid var(--mat-sys-outline-variant); }
    mat-checkbox { margin-inline-start: -.6rem; }
    .value { display: grid; gap: .25rem; margin-block: .5rem; }
    .value:last-child { color: var(--mat-sys-on-surface); }
    audio, img { width: 100%; min-width: 0; }
    img { max-height: 12rem; object-fit: contain; object-position: left; }
  ` ],
})
export class CmsReviewDialog {
  protected readonly data = inject<ReviewData>(MAT_DIALOG_DATA);
  protected readonly current = this.data.review.current!;
  protected readonly selected = signal(this.data.review.changes);
  protected readonly labels = { title: "Título", author: "Autor", tags: "Etiquetas", audio: "Áudio", image: "Imagem" };
  protected readonly previews = signal<Partial<Record<Media, string>>>({});
  protected readonly loading = signal<Partial<Record<Media, boolean>>>({});
  protected readonly failed = signal<Partial<Record<Media, boolean>>>({});
  private readonly api = inject(MiniAppApi);
  private readonly destroy = inject(DestroyRef);

  constructor() {
    this.destroy.onDestroy(() => Object.values(this.previews()).forEach(url => URL.revokeObjectURL(url)));
  }

  protected toggle(field: CmsField) {
    this.selected.update(fields => fields.includes(field) ? fields.filter(value => value !== field) : [ ...fields, field ]);
  }

  protected value(field: "title" | "author" | "tags", saved: boolean) {
    const record = saved ? this.current : this.data.draft;
    if (field === "title") return record.title;
    if (field === "author") return record.author?.name || "Sem autor";
    return record.tags.map(tag => tag.name).join(", ") || "Sem etiquetas";
  }

  protected async preview(kind: Media) {
    this.loading.update(state => ({ ...state, [kind]: true }));
    try {
      const { id, revision } = this.data.draft;
      const params = new URLSearchParams({ id, revision: String(revision), key: this.data.review.key });
      const file = await this.api.blob("publisher/cms-asset/" + kind + "?" + params);
      if (!this.destroy.destroyed) this.previews.update(state => ({ ...state, [kind]: URL.createObjectURL(file) }));
    } catch {
      this.failed.update(state => ({ ...state, [kind]: true }));
    } finally {
      this.loading.update(state => ({ ...state, [kind]: false }));
    }
  }
}
