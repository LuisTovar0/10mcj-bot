import { Injectable, signal } from "@angular/core";
import type { Meditation } from "@mini-app/contracts";

export type MeditationOperation = "upcoming" | "find" | "create" | "suggest" | "publisher";
export type MiniAppView = "menu" | "textos" | "audio" | "capa" | "video" | "resultados" | MeditationOperation;

@Injectable({ providedIn: "root" })
export class MiniAppNavigation {
  private readonly current = signal<MiniAppView>("menu");
  readonly view = this.current.asReadonly();
  visit = 0;
  target?: { record: Meditation; from: "find" | "upcoming" };
  lookupDate?: string;

  edit(record: Meditation): void {
    const from = this.view();
    if (from !== "find" && from !== "upcoming") return;
    this.open("publisher");
    this.target = { record, from };
  }

  returnToLookup(): void {
    const target = this.target;
    if (!target) return;
    this.open(target.from);
    if (target.from === "find") this.lookupDate = target.record.date;
  }

  open(view: MiniAppView): void {
    this.target = undefined;
    this.lookupDate = undefined;
    this.visit++;
    this.current.set(view);
  }
}
