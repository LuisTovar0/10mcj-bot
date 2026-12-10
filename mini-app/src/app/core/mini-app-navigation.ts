import { Injectable, signal } from "@angular/core";

export type MeditationOperation = "upcoming" | "find" | "create" | "suggest";
export type MiniAppView = "menu" | "textos" | "audio" | "capa" | "video" | "resultados" | MeditationOperation;

@Injectable({ providedIn: "root" })
export class MiniAppNavigation {
  private readonly current = signal<MiniAppView>("menu");
  readonly view = this.current.asReadonly();

  open(view: MiniAppView): void {
    this.current.set(view);
  }
}
