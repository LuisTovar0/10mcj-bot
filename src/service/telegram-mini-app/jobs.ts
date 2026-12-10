import { randomUUID } from 'node:crypto';
import { mkdir, rm, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { tempFolder } from '../../config/constants';
import { MeditationError } from '../meditations/meditation';
import { VideoInputError } from '../interfaces/i-video.service';
import BotError from '../telegram-bot/bot-error';
import { TelegramRejection } from '../telegram-bot/telegram-rejection';
import type { MiniAppJob, MiniAppJobKind } from './contracts';
import { MiniAppError } from './mini-app-error';
import { AudioDeliveryUncertain, type prepareAudio } from '../meditation-workflows/audio';

export interface JobOutput {
  file?: { path: string; name: string; type: string };
  metadata?: Awaited<ReturnType<typeof prepareAudio>>;
  caption?: string;
  tags?: string[];
  deliver?: () => Promise<void>;
}

interface Entry {
  owner: number;
  key: string;
  bytes: number;
  view: MiniAppJob;
  dir: string;
  controller: AbortController;
  output?: Omit<JobOutput, 'deliver'>;
}

export function publicError(error: unknown) {
  if (error instanceof MiniAppError || error instanceof MeditationError || error instanceof BotError ||
      error instanceof VideoInputError) return error.message;
  return 'Não foi possível concluir a tarefa.';
}

export class MiniAppJobs {
  private readonly entries = new Map<string, Entry>();
  private readonly retention = 60 * 60_000;

  constructor(private readonly root = join(tempFolder, 'mini-app'), private readonly now = Date.now,
              private readonly cacheBytes = 512 * 1024 * 1024) {}

  private expire(entry: Entry) {
    if (!this.entries.delete(entry.view.id)) return;
    void rm(entry.dir, { recursive: true, force: true }).catch(() => console.warn('Mini App result cleanup failed.'));
  }

  private live(entry: Entry) {
    if (!entry.view.expiresAt || entry.view.expiresAt > this.now()) return true;
    this.expire(entry);
    return false;
  }

  list(owner: number) {
    return [...this.entries.values()].filter(e => e.owner === owner && this.live(e)).map(e => e.view).reverse();
  }

  find(owner: number, id: string) {
    const entry = this.entries.get(id);
    if (!entry || entry.owner !== owner || !this.live(entry))
      throw new MiniAppError(404, 'Esta tarefa já não está disponível.');
    return entry;
  }

  previous(owner: number, kind: MiniAppJobKind, key: string) {
    for (const entry of this.entries.values()) {
      if (entry.owner === owner && entry.key === key && this.live(entry)) {
        if (entry.view.kind !== kind) throw new MiniAppError(409, 'Este pedido pertence a outra tarefa.');
        return entry.view;
      }
    }
  }

  start(owner: number, kind: MiniAppJobKind, key: string, work: (dir: string, signal: AbortSignal) => Promise<JobOutput>,
        previewId?: string, audioBytes = 20 * 1024 * 1024) {
    const existing = this.previous(owner, kind, key);
    if (existing) return existing;
    const live = [...this.entries.values()].filter(e => this.live(e));
    const running = live.filter(e => e.view.state === 'running' || e.view.delivery === 'pending');
    if (running.length >= 6 || running.filter(e => e.owner === owner).length >= 2)
      throw new MiniAppError(429, 'Há tarefas a decorrer. Tenta novamente quando terminarem.');
    // Reserve room for the largest possible result before spending a generation slot.
    const bytes = kind === 'audio/preview' ? audioBytes : kind === 'cover' ? 10_000_000 :
        kind === 'video' || kind === 'meditations/audio' ? 50 * 1024 * 1024 : 0;
    const retained = live.reduce((sum, e) => sum + e.bytes, 0);
    const ownBytes = live.reduce((sum, e) => sum + (e.owner === owner ? e.bytes : 0), 0);
    if (retained + bytes > this.cacheBytes || ownBytes + bytes > this.cacheBytes / 2 || live.length >= 2048)
      throw new MiniAppError(429, 'O espaço temporário está ocupado. Tenta novamente mais tarde.');
    const id = randomUUID();
    const view: MiniAppJob = {
      id, kind, createdAt: this.now(), state: 'running', previewId,
      cancellable: ['cover', 'video', 'meditations/suggest'].includes(kind),
    };
    const entry: Entry = { owner, key, bytes, view, dir: join(this.root, id), controller: new AbortController() };
    this.entries.set(id, entry);
    void this.run(entry, work);
    return view;
  }

  private async run(entry: Entry, work: (dir: string, signal: AbortSignal) => Promise<JobOutput>) {
    const { view, dir, controller } = entry;
    try {
      await mkdir(dir, { recursive: true, mode: 0o700 });
      const { deliver, ...output } = await work(dir, controller.signal);
      entry.bytes = output.file ? (await stat(output.file.path)).size : 0;
      entry.output = output;
      view.state = 'ready';
      view.cancellable = false;
      view.tags = output.tags;
      view.caption = output.caption;
      if (output.file) view.artifact = { name: output.file.name, type: output.file.type };
      if (deliver) {
        view.delivery = 'pending';
        try {
          await deliver();
          view.delivery = 'sent';
        } catch (error) {
          view.delivery = error instanceof TelegramRejection || error instanceof MiniAppError ? 'failed' : 'uncertain';
        }
      }
    } catch (error) {
      if (controller.signal.aborted) view.state = 'cancelled';
      else if ((error instanceof MeditationError && error.kind === 'uncertain') ||
          error instanceof AudioDeliveryUncertain) {
        view.state = 'uncertain';
        view.error = 'Não foi possível confirmar o envio. Verifica o destino antes de repetir.';
      } else {
        view.state = 'failed';
        view.error = publicError(error);
      }
    } finally {
      view.cancellable = false;
      if (!entry.output?.file) {
        entry.bytes = 0;
        await rm(dir, { recursive: true, force: true }).catch(() => {});
      }
      view.expiresAt = this.now() + this.retention;
      setTimeout(() => this.expire(entry), this.retention).unref();
    }
  }

  cancel(owner: number, id: string) {
    const { view, controller } = this.find(owner, id);
    if (view.state === 'running' && view.cancellable) {
      controller.abort();
      view.cancellable = false;
    }
    return view;
  }
}
