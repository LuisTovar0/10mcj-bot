import type { ElementRef } from "@angular/core";
import { afterRenderEffect, Component, computed, inject, viewChild } from "@angular/core";
import { MatButtonModule } from "@angular/material/button";
import { MatMenuModule } from "@angular/material/menu";

import type { MeditationOperation, MiniAppView } from "./core/mini-app-navigation";
import { MiniAppNavigation } from "./core/mini-app-navigation";
import { MiniAppSession } from "./core/mini-app-session";
import { History } from "./features/jobs/history.component";
import { CoverForm, VideoForm } from "./features/media/media-forms";
import { MeditationComposer } from "./features/meditation-composer/meditation-composer";
import { Publisher } from "./features/publisher/publisher";
import { MeditationsSite } from "./features/site/meditations-site";

type MeditationOption = { id: MeditationOperation; label: string };
type MainMenuOption =
    | { id: Exclude<MiniAppView, "menu" | MeditationOperation>; label: string }
    | { id: "site"; label: string; actions: MeditationOption[] };

@Component({
  selector: "app-workspace",
  imports: [ MatButtonModule, MatMenuModule, MeditationComposer, CoverForm, VideoForm, MeditationsSite, Publisher, History ],
  template: `
    @if (selected()) {
      <div class="actions">
        <button matButton class="tool-back" type="button" (click)="navigation.open('menu')">Voltar ao menu</button>
        @if (navigation.target) {
          <button matButton type="button" (click)="navigation.returnToLookup()">Voltar às meditações</button>
        }
      </div>
    }
    <h1 id="tool-heading" tabindex="-1" #viewHeading>{{ selected()?.label ?? "Ferramentas" }}</h1>
    @let composing = selected()?.id === "preparar";
    @defer (when composing) {
      <app-meditation-composer [visible]="composing" [canPreviewAudio]="!!capabilities()?.previewAudio"
                               [channel]="channel()" />
    }
    @if (sessionData()?.publisher; as publisher) {
      @defer (when selected()?.id === "publisher") {
        <app-publisher [hidden]="selected()?.id !== 'publisher'" [capabilities]="publisher"
                       [podcastLabel]="sessionData()?.podcastLabel || 'Podcast'" [channel]="sessionData()?.channel" />
      }
    }
    @switch (selected()?.id) {
      @case ("preparar") {
      }
      @case ("capa") {
        @defer (on immediate) {
          <app-cover />
        }
      }
      @case ("video") {
        @defer (on immediate) {
          <app-video />
        }
      }
      @case ("historico") {
        @defer (on immediate) {
          <app-history [channel]="channel()" />
        }
      }
      @case ("publisher") {
      }
      @default {
        @if (selectedMeditation(); as meditation) {
          @defer (on immediate) {
            <app-meditations-site [operation]="meditation.id" [podcastLabel]="sessionData()?.podcastLabel"
                                  [canEdit]="!!sessionData()?.publisher?.cms"
                                  [canCreateCover]="!!capabilities()?.createCover" />
          }
        } @else {
          <nav class="tool-menu" aria-labelledby="tool-heading">
            @for (option of options(); track option.id) {
              @if (option.id === "site") {
                <button matButton="outlined" id="meditations-menu-trigger" type="button" class="tool-menu-trigger"
                        [matMenuTriggerFor]="meditationsMenu">{{ option.label }}
                </button>
                <mat-menu #meditationsMenu="matMenu" aria-labelledby="meditations-menu-trigger">
                  @for (action of option.actions; track action.id) {
                    <button mat-menu-item type="button" (click)="navigation.open(action.id)">{{ action.label }}</button>
                  }
                </mat-menu>
              } @else {
                <button matButton="outlined" type="button" (click)="navigation.open(option.id)">{{ option.label }}
                </button>
              }
            }
          </nav>
        }
      }
    }
  `,
})
export class Workspace {
  private readonly session = inject(MiniAppSession);
  private readonly viewHeading = viewChild.required<ElementRef<HTMLHeadingElement>>("viewHeading");
  private renderedView: MiniAppView = "menu";
  protected readonly navigation = inject(MiniAppNavigation);
  protected readonly sessionData = computed(() => {
    const state = this.session.state();
    return state.kind === "ready" ? state.data : undefined;
  });
  protected readonly capabilities = computed(() => this.sessionData()?.capabilities);
  protected readonly channel = computed(() => this.capabilities()?.publishChannel ? this.sessionData()?.channel : undefined);
  protected readonly options = computed(() => {
    const caps = this.capabilities();
    const options: MainMenuOption[] = [];
    const actions: MeditationOption[] = [];
    if (this.sessionData()?.publisher) actions.push({ id: "publisher", label: "Publicar meditação" });
    if (caps?.meditations) {
      actions.push({ id: "upcoming", label: "Próximas meditações" }, { id: "find", label: "Procurar por data" });
      if (!this.sessionData()?.publisher) actions.push({ id: "create", label: "Publicar meditação no site" });
      if (caps.suggestTags) actions.push({ id: "suggest", label: "Sugerir etiquetas" });
    }
    if (actions.length) options.push({
      id: "site", label: this.sessionData()?.publisher ? "Meditações" : "Meditações do site", actions,
    });
    if (caps?.createCover) options.push({ id: "capa", label: "Criar capa com IA" });
    if (caps?.createVideo) options.push({ id: "video", label: "Criar vídeo" });
    options.push({ id: "historico", label: "Histórico" });
    options.push({ id: "preparar", label: "Preparar mensagens" });
    return options;
  });
  protected readonly selectedMeditation = computed(() => {
    const view = this.navigation.view();
    const site = this.options().find(option => option.id === "site");
    return site?.actions.find(action => action.id === view);
  });
  protected readonly selected = computed(() =>
      this.selectedMeditation() ?? this.options().find(option => option.id === this.navigation.view()));

  constructor() {
    const requested = new URLSearchParams(location.search).get("view");
    const view = requested === "textos" || requested === "audio" ? "preparar" :
        requested === "publicar" ? "publisher" : requested;
    for (const option of this.options()) {
      const target = option.id === "site" ? option.actions.find(action => action.id === view)?.id :
          option.id === view ? option.id : undefined;
      if (target) {
        this.navigation.open(target);
        break;
      }
    }
    afterRenderEffect({
      write: () => {
        const view = this.navigation.view();
        if (view === this.renderedView) return;
        this.renderedView = view;
        const heading = this.viewHeading().nativeElement;
        heading.focus({ preventScroll: true });
        heading.ownerDocument.defaultView?.scrollTo(0, 0);
      },
    });
  }
}
