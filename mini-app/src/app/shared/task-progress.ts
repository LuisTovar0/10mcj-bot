import { Component, input, output } from "@angular/core";
import { MatButtonModule } from "@angular/material/button";
import { MatProgressSpinnerModule } from "@angular/material/progress-spinner";
import { MatTooltipModule } from "@angular/material/tooltip";

@Component({
  selector: "app-task-progress",
  imports: [ MatButtonModule, MatProgressSpinnerModule, MatTooltipModule ],
  template: `
    <mat-spinner [diameter]="size()" [attr.aria-label]="label()" />
    @if (queuePosition(); as position) {
      <span role="status">Na fila · posição {{ position }}</span>
    }
    @if (cancellable()) {
      <button matIconButton type="button" [matTooltip]="cancelLabel()" [attr.aria-label]="cancelLabel()"
              [disabled]="disabled()" (click)="cancelTask.emit()">
        <svg viewBox="0 0 24 24" aria-hidden="true">
          <path d="m6 6 12 12M18 6 6 18" />
        </svg>
      </button>
    }
  `,
  styles: [ `
    :host {
      display: inline-flex;
      align-items: center;
      gap: .25rem;
      vertical-align: middle;
      --mat-progress-spinner-active-indicator-color: currentColor;
    }
    svg { width: 1.25rem; height: 1.25rem; fill: none; stroke: currentColor; stroke-width: 2; stroke-linecap: round; }
  ` ],
})
export class TaskProgress {
  readonly label = input.required<string>();
  readonly queuePosition = input<number>();
  readonly cancelLabel = input("Cancelar tarefa");
  readonly size = input(20);
  readonly cancellable = input(false);
  readonly disabled = input(false);
  readonly cancelTask = output<void>();
}
