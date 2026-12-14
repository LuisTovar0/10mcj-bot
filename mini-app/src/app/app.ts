import type { ElementRef, OnInit } from "@angular/core";
import { afterRenderEffect, Component, inject, ViewChild } from "@angular/core";
import { MatButtonModule } from "@angular/material/button";
import { MatProgressSpinnerModule } from "@angular/material/progress-spinner";
import { MatToolbarModule } from "@angular/material/toolbar";

import { MiniAppSession } from "./core/mini-app-session";
import { Workspace } from "./workspace";

@Component({
  selector: "app-root",
  imports: [ Workspace, MatButtonModule, MatProgressSpinnerModule, MatToolbarModule ],
  templateUrl: "./app.html",
})
export class App implements OnInit {
  protected readonly session = inject(MiniAppSession);
  @ViewChild("sessionMessage") private sessionMessage?: ElementRef<HTMLElement>;

  constructor() {
    afterRenderEffect({
      write: () => {
        if (this.session.expired()) this.sessionMessage?.nativeElement.scrollIntoView();
      },
    });
  }

  ngOnInit(): void {
    this.session.open();
  }
}
