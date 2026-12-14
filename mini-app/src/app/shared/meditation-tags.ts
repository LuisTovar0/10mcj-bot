import { Component, computed, input, model, signal } from "@angular/core";
import { MatAutocompleteModule } from "@angular/material/autocomplete";
import { MatChipsModule } from "@angular/material/chips";
import { MatFormFieldModule } from "@angular/material/form-field";
import type { Choice } from "@mini-app/contracts";

function searchable(text: string): string {
  return text.toLocaleLowerCase("pt").normalize("NFD").replace(/\p{M}/gu, "");
}

@Component({
  selector: "app-meditation-tags",
  imports: [ MatAutocompleteModule, MatChipsModule, MatFormFieldModule ],
  template: `
    <mat-form-field appearance="outline" subscriptSizing="dynamic">
      <mat-label>Etiquetas</mat-label>
      <mat-chip-grid #chips aria-label="Etiquetas selecionadas">
        @for (tag of selected(); track tag.id) {
          <mat-chip-row [value]="tag.id" (click)="remove(tag)" (removed)="remove(tag)">
            <span class="tag-name">{{ tag.name }}</span>
            <button matChipRemove type="button" [attr.aria-label]="'Remover ' + tag.name">
              <svg viewBox="0 0 24 24" aria-hidden="true">
                <path d="m6 6 12 12M18 6 6 18" />
              </svg>
            </button>
          </mat-chip-row>
        }
        <input #search class="tag-search" aria-label="Procurar etiquetas" placeholder="Procurar etiquetas"
               autocomplete="off" [matChipInputFor]="chips" [matChipInputSeparatorKeyCodes]="[]"
               [matAutocomplete]="suggestions" (input)="query.set(search.value)"
               (keydown.enter)="$event.preventDefault()">
      </mat-chip-grid>
      <mat-autocomplete #suggestions hideSingleSelectionIndicator [displayWith]="displayTag"
                        (optionSelected)="select($event.option.value, search)">
        @for (tag of matches(); track tag.id) {
          <mat-option [value]="tag">{{ tag.name }}</mat-option>
        } @empty {
          <mat-option disabled>{{ emptyMessage() }}</mat-option>
        }
      </mat-autocomplete>
    </mat-form-field>
  `,
  styles: [ `
    :host, mat-form-field { display: block; min-width: 0; }
    mat-chip-row, .tag-name { cursor: pointer; }
    .tag-search { flex-basis: 8rem; min-inline-size: 0; }
    [matChipRemove] svg { width: 1em; height: 1em; fill: none; stroke: currentColor; stroke-width: 2; stroke-linecap: round; }
  ` ],
})
export class MeditationTags {
  readonly options = input.required<readonly Choice[]>();
  readonly selected = model<Choice[]>([]);
  protected readonly query = signal("");
  private readonly unselected = computed(() => {
    const ids = new Set(this.selected().map(tag => tag.id));
    return this.options().filter(tag => !ids.has(tag.id));
  });
  protected readonly matches = computed(() => {
    const query = searchable(this.query().trim());
    return this.unselected().filter(tag => searchable(tag.name).includes(query));
  });
  protected readonly emptyMessage = computed(() => {
    if (!this.options().length) return "Não há etiquetas disponíveis.";
    return this.unselected().length ? "Nenhuma etiqueta encontrada." : "Todas as etiquetas estão selecionadas.";
  });
  protected readonly displayTag = (tag: Choice | null) => tag?.name ?? "";

  protected select(tag: Choice, search: HTMLInputElement): void {
    if (!this.selected().some(item => item.id === tag.id)) {
      this.selected.update(tags => [ ...tags, tag ]);
    }
    this.query.set("");
    search.value = "";
  }

  protected remove(tag: Choice): void {
    this.selected.update(tags => tags.filter(item => item.id !== tag.id));
  }
}
