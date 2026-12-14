import { Component, inject } from "@angular/core";
import { MatButtonModule } from "@angular/material/button";
import { MAT_DIALOG_DATA, MatDialog, MatDialogModule, MatDialogRef } from "@angular/material/dialog";
import { firstValueFrom } from "rxjs";

import { CoverForm } from "./media-forms";

interface MeditationImage {
  title: string;
  date: string;
  replace: boolean;
  sendCopy?: boolean;
}

@Component({
  selector: "app-cover-dialog",
  imports: [ MatButtonModule, MatDialogModule, CoverForm ],
  template: `
    <h2 mat-dialog-title>Gerar imagem com IA</h2>
    <mat-dialog-content>
      <time [attr.datetime]="data.date">{{ data.date.split("-").reverse().join("/") }}</time>
      <h3>{{ data.title }}</h3>
      @if (data.replace) {
        <p>A nova imagem vai substituir a imagem selecionada.</p>
      }
      @if (data.sendCopy) {
        <p>O bot também envia uma cópia para a tua conversa privada.</p>
      }
      <app-cover #cover [settingsOnly]="true" />
    </mat-dialog-content>
    <mat-dialog-actions align="end">
      <button matButton type="button" mat-dialog-close>Cancelar</button>
      <button matButton="filled" type="button" (click)="confirm(cover)">Gerar imagem</button>
    </mat-dialog-actions>
  `,
  styles: [ `
    h3 { color: var(--mat-sys-on-surface); overflow-wrap: anywhere; }
    mat-dialog-actions { gap: .25rem; }
  ` ],
})
export class CoverDialog {
  protected readonly data = inject<MeditationImage>(MAT_DIALOG_DATA);
  private readonly ref = inject<MatDialogRef<CoverDialog, FormData>>(MatDialogRef);

  static open(dialog: MatDialog, data: MeditationImage) {
    const ref = dialog.open<CoverDialog, MeditationImage, FormData>(CoverDialog, {
      data, autoFocus: "first-heading", width: "32rem", maxWidth: "calc(100vw - 1.5rem)", maxHeight: "92dvh",
    });
    return firstValueFrom(ref.afterClosed());
  }

  protected confirm(cover: CoverForm): void {
    const settings = cover.data();
    if (settings) this.ref.close(settings);
  }
}
