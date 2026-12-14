import { inject, Injectable, signal } from "@angular/core";
import type { MiniAppJob, MiniAppJobKind } from "@mini-app/contracts";

import { messageOf, MiniAppApi, MiniAppApiError } from "./mini-app-api";
import { MiniAppNavigation } from "./mini-app-navigation";

interface Submission {
  key: string;
  kind: MiniAppJobKind;
  target?: string;
  error?: string;
}

@Injectable({ providedIn: "root" })
export class MiniAppJobs {
  private readonly api = inject(MiniAppApi);
  private readonly navigation = inject(MiniAppNavigation);
  readonly items = signal<MiniAppJob[]>([]);
  readonly submissions = signal<Submission[]>([]);
  readonly notice = signal("");
  private readonly retries = new Map<string, string>();
  private timer?: ReturnType<typeof setTimeout>;
  private polling = false;

  restore(items: MiniAppJob[]): void {
    this.items.set([ ...items ].sort((a, b) => b.createdAt - a.createdAt));
    this.schedule();
  }

  submitting(kind: MiniAppJobKind, target?: string): boolean {
    return this.submissions().some(item => item.kind === kind && item.target === target && !item.error);
  }

  dismiss(key: string): void {
    this.submissions.update(items => items.filter(item => item.key !== key || !item.error));
  }

  async submit(kind: MiniAppJobKind, body: object, options?: {
    stayOnPage?: boolean; target?: string
  }): Promise<MiniAppJob> {
    const target = options?.target;
    if (this.submitting(kind, target)) throw new Error("Aguarda a conclusão do envio.");
    const visit = this.navigation.visit;
    const fields = body instanceof FormData ? Array.from(body, ([ key, value ]) => [
      key, typeof value === "string" ? value : [ value.name, value.size, value.lastModified, value.type ],
    ]) : body;
    const identity = JSON.stringify([ kind, fields ]);
    const key = this.retries.get(identity) ?? crypto.randomUUID();
    this.retries.set(identity, key);
    this.submissions.update(items => [ {
      key, kind, target,
    }, ...items.filter(item => item.kind !== kind || item.target !== target) ]);
    let failure: string | undefined;
    try {
      const item = await this.api.post<MiniAppJob>(kind, body, key);
      this.update(item);
      this.retries.delete(identity);
      this.notice.set("");
      if (!options?.stayOnPage && visit === this.navigation.visit) this.navigation.open("resultados");
      return item;
    } catch (error) {
      if (error instanceof MiniAppApiError && error.status > 0 && error.status < 500) this.retries.delete(identity);
      if (visit !== this.navigation.visit) failure = messageOf(error);
      throw error;
    } finally {
      this.submissions.update(items => failure
          ? items.map(item => item.key === key ? { ...item, error: failure } : item)
          : items.filter(item => item.key !== key));
      this.schedule();
    }
  }

  async track(id: string): Promise<void> {
    try {
      const item = await this.api.get<MiniAppJob>("jobs/" + encodeURIComponent(id));
      if (!this.items().some(job => job.id === id)) this.update(item);
      this.schedule();
    } catch {
      // The persisted draft may refer to a temporary result that has already expired.
    }
  }

  async cancel(job: MiniAppJob): Promise<void> {
    this.update(await this.api.post<MiniAppJob>("jobs/" + encodeURIComponent(job.id) + "/cancel", {}, crypto.randomUUID()));
    this.schedule();
  }

  async retryDelivery(job: MiniAppJob): Promise<void> {
    this.update(await this.api.post<MiniAppJob>("jobs/" + encodeURIComponent(job.id) + "/retry-delivery"));
    this.schedule();
  }

  private update(item: MiniAppJob): void {
    this.items.update(items => [ item, ...items.filter(old => old.id !== item.id) ].sort((a, b) => b.createdAt - a.createdAt));
  }

  private schedule(): void {
    clearTimeout(this.timer);
    if (this.polling || this.api.expired()) return;
    const now = Date.now();
    const live = this.items().filter(item => !item.expiresAt || item.expiresAt > now);
    if (live.length !== this.items().length) {
      this.items.set(live);
      this.notice.set("Os resultados expirados foram removidos.");
    }
    let delay = Math.min(...live.map(item => (item.expiresAt ?? Infinity) - now));
    if (live.some(item => item.state === "running" || item.delivery === "pending")) delay = Math.min(delay, 2200);
    if (Number.isFinite(delay)) this.timer = setTimeout(() => void this.refresh(), delay);
  }

  private async refresh(): Promise<void> {
    if (this.api.expired()) return;
    this.polling = true;
    await Promise.all(this.items().filter(j => j.state === "running" || j.delivery === "pending").map(async job => {
      try {
        const item = await this.api.get<MiniAppJob>("jobs/" + encodeURIComponent(job.id));
        if (this.items().includes(job)) this.update(item);
      } catch (error) {
        if (!this.items().includes(job)) return;
        if (error instanceof MiniAppApiError && [ 403, 404, 410 ].includes(error.status)) {
          this.items.update(items => items.filter(item => item.id !== job.id));
          this.notice.set("Este resultado já não está disponível.");
        } else this.notice.set(messageOf(error));
      }
    }));
    this.polling = false;
    this.schedule();
  }
}
