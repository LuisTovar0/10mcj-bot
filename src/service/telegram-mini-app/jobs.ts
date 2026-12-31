import { randomUUID } from 'node:crypto';
import { openAsBlob } from 'node:fs';
import { mkdir, mkdtemp, rm, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tempFolder } from '../../config/constants';
import { VideoInputError } from '../interfaces/i-video.service';
import { uploadLimitBytes } from '../media-limits';
import { MediaWorkerError } from '../media-worker/client';
import { MediaQueue, MediaQueueFull, type QueueProgress } from '../media-worker/queue';
import { AudioDeliveryUncertain, type prepareAudio } from '../meditation-workflows/audio';
import { MeditationError } from '../meditations/meditation';
import BotError from '../telegram-bot/bot-error';
import { TelegramChatUnavailable, TelegramRejection } from '../telegram-bot/telegram-rejection';
import type { MiniAppJob, MiniAppJobKind, PublisherAction } from './contracts';
import { MiniAppError } from './mini-app-error';

export interface JobOutput {
  file?: { path: string; name: string; type: string };
  metadata?: Awaited<ReturnType<typeof prepareAudio>>;
  caption?: string;
  tags?: string[];
  deliver?: () => Promise<void>;
}

// A suggestion can continue on the text queue once the audio and media slot have been released.
export type JobResult = JobOutput | { generateTags: (progress: QueueProgress) => Promise<string[]> };
type JobWork = (dir: string, signal: AbortSignal) => Promise<JobResult>;

interface Entry {
  owner: number;
  key: string;
  bytes: number;
  view: MiniAppJob;
  dir: string;
  controller: AbortController;
  output?: Omit<JobOutput, 'deliver'>;
  retryDelivery?: JobOutput['deliver'];
  publisher?: { draftId: string; onComplete: (job: MiniAppJob) => Promise<void> };
}

function mediaKind(kind: MiniAppJobKind) {
  if (kind === 'meditations/suggest') return 'transcript';
  if (kind === 'video' || kind === 'cover') return kind;
}

function checkCapacity(entries: Entry[], owner: number, kind: MiniAppJobKind) {
  const running = entries.filter(e => e.view.state === 'running' || e.view.delivery === 'pending');
  const own = running.filter(e => e.owner === owner);
  if (own.length >= 3)
    throw new MiniAppError(429, 'Já tens três tarefas em curso. Consulta o Histórico e aguarda que uma termine.');
  if (running.length >= 8)
    throw new MiniAppError(429, 'O servidor já tem oito tarefas em curso. Tenta novamente daqui a pouco.');
  if (!mediaKind(kind)) return;
  const heavy = running.filter(e => mediaKind(e.view.kind));
  if (heavy.filter(e => e.owner === owner).length >= 2)
    throw new MiniAppError(429, 'Já tens duas tarefas de vídeo, capa ou sugestões de etiquetas em curso. Aguarda que uma termine.');
  if (heavy.length >= 6)
    throw new MiniAppError(429, 'O servidor já tem seis tarefas de vídeo, capa ou sugestões de etiquetas em curso. Tenta mais tarde.');
}

export function publicError(error: unknown, action?: MiniAppJobKind | PublisherAction) {
  if (error instanceof MiniAppError || error instanceof MeditationError || error instanceof BotError ||
      error instanceof VideoInputError || error instanceof MediaWorkerError || error instanceof MediaQueueFull) return error.message;
  const { code, signal, name } = (error ?? {}) as { code?: string | number; signal?: string; name?: string };
  const timeout = name === 'TimeoutError' || code === 'ETIMEDOUT';
  const interrupted = signal === 'SIGKILL' || code === 137 || code === 'ENOMEM';
  // Subprocess and provider errors can contain private paths, form fields or credentials.
  const reason = timeout ? 'timeout' : interrupted ? 'interrupted' :
      code === 'ENOSPC' || code === 'ENOENT' || Number.isInteger(code) ? code : 'unexpected';
  console.warn(`[mini-app] action=${ action ?? 'request' } failure=${ reason }`);
  if (code === 'ENOSPC') return 'O servidor ficou sem espaço temporário. Tenta novamente mais tarde.';
  if (action === 'video') {
    if (timeout) return 'O vídeo demorou mais de 20 minutos a criar. Tenta novamente com um áudio mais curto.';
    if (interrupted) return 'O servidor interrompeu a criação do vídeo. Aguarda que as outras tarefas terminem e tenta novamente.';
    if (code === 'ENOENT') return 'Falta um ficheiro ou ferramenta para criar o vídeo. Contacta o administrador.';
    return 'Não foi possível criar o vídeo a partir do áudio e da imagem. Tenta novamente mais tarde.';
  }
  if (action === 'image' || action === 'cover')
    return timeout ? 'A criação da capa excedeu o tempo disponível. Tenta novamente.'
        : 'Não foi possível preparar a capa. Tenta novamente ou escolhe uma imagem do dispositivo.';
  if (action === 'transcript') return new MeditationError(timeout ? 'transcriptTimeout' : 'transcript').message;
  if (action === 'podcast') return 'Não foi possível contactar a plataforma de podcast. Verifica a disponibilidade da data.';
  if (timeout) return 'O pedido excedeu o tempo disponível. Tenta novamente mais tarde.';
  return 'Não foi possível concluir a tarefa.';
}

export class MiniAppJobs {
  private readonly entries = new Map<string, Entry>();
  private readonly retention = 60 * 60_000;
  private readonly media = new MediaQueue();
  private readonly images = new MediaQueue();

  constructor(private readonly root = join(tempFolder, 'mini-app'), private readonly now = Date.now,
              private readonly cacheBytes = 512 * 1024 * 1024) {}

  // Keep the 512 MB bot from retaining every queued upload. Draft assets stay in GridFS until their turn.
  async runMedia<T>(kind: 'cover' | 'video' | 'transcript', signal: AbortSignal, progress: QueueProgress,
                    work: () => Promise<T>, uploads?: object) {
    const queue = kind === 'cover' ? this.images : this.media;
    let staging: string | undefined;
    try {
      return await queue.run(signal, work, progress, async () => {
        if (!uploads) return;
        for (const key of Object.keys(uploads)) {
          const file = Reflect.get(uploads, key);
          if (!(file instanceof Blob)) continue;
          if (!staging) {
            await mkdir(this.root, { recursive: true, mode: 0o700 });
            staging = await mkdtemp(join(this.root, 'waiting-'));
          }
          const path = join(staging, randomUUID());
          await writeFile(path, file.stream(), { signal, mode: 0o600, flag: 'wx' });
          Reflect.set(uploads, key, await openAsBlob(path, { type: file.type }));
        }
      });
    } finally {
      if (staging) await rm(staging, { recursive: true, force: true })
          .catch(() => console.warn('Mini App upload cleanup failed.'));
    }
  }

  private expire(entry: Entry) {
    if (entry.view.delivery === 'pending' || !this.entries.delete(entry.view.id)) return;
    void rm(entry.dir, { recursive: true, force: true }).catch(() => console.warn('Mini App result cleanup failed.'));
  }

  private live(entry: Entry) {
    if (entry.view.delivery === 'pending' || !entry.view.expiresAt || entry.view.expiresAt > this.now()) return true;
    this.expire(entry);
    return false;
  }

  list(owner: number) {
    return [ ...this.entries.values() ].filter(e => e.owner === owner && this.live(e)).map(e => e.view).reverse();
  }

  activeVideo(owner: number, draftId: string) {
    for (const { owner: editor, publisher, view } of this.entries.values()) {
      if (editor === owner && publisher?.draftId === draftId && view.kind === 'video' &&
          (view.state === 'running' || view.delivery === 'pending')) return view;
    }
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

  start(owner: number, kind: MiniAppJobKind, key: string, work: JobWork,
        options: { previewId?: string; audioBytes?: number; publisher?: Entry['publisher']; uploads?: object } = {}) {
    const { previewId, audioBytes = uploadLimitBytes, publisher, uploads } = options;
    const existing = this.previous(owner, kind, key);
    if (existing) return existing;
    const live = [ ...this.entries.values() ].filter(e => this.live(e));
    checkCapacity(live, owner, kind);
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
      cancellable: !!mediaKind(kind),
    };
    const entry: Entry = {
      owner, key, bytes, view, dir: join(this.root, id), controller: new AbortController(), publisher,
    };
    this.entries.set(id, entry);
    void this.run(entry, work, uploads);
    return view;
  }

  private async run(entry: Entry, work: JobWork, uploads?: object) {
    const { view, dir, controller } = entry;
    try {
      const execute = async () => {
        await mkdir(dir, { recursive: true, mode: 0o700 });
        controller.signal.throwIfAborted();
        return work(dir, controller.signal);
      };
      const kind = mediaKind(view.kind);
      const result = kind ? await this.runMedia(kind, controller.signal, view, execute, uploads) : await execute();
      controller.signal.throwIfAborted();
      const { deliver, ...output }: JobOutput = 'generateTags' in result
          ? { tags: await result.generateTags(view) } : result;
      entry.bytes = output.file ? (await stat(output.file.path)).size : 0;
      controller.signal.throwIfAborted();
      entry.output = output;
      view.state = 'ready';
      view.cancellable = false;
      view.tags = output.tags;
      view.caption = output.caption;
      if (output.file) view.artifact = { name: output.file.name, type: output.file.type };
      if (deliver) await this.deliver(entry, deliver);
    } catch (error) {
      if (controller.signal.aborted) view.state = 'cancelled';
      else if ((error instanceof MeditationError && error.kind === 'uncertain') ||
          error instanceof AudioDeliveryUncertain) {
        view.state = 'uncertain';
        view.error = 'Não foi possível confirmar o envio. Verifica o destino antes de repetir.';
      } else {
        view.state = 'failed';
        view.error = publicError(error, view.kind);
      }
    } finally {
      view.cancellable = false;
      if (!entry.output?.file) {
        entry.bytes = 0;
        await rm(dir, { recursive: true, force: true }).catch(() => {});
      }
      view.expiresAt = this.now() + this.retention;
      setTimeout(() => this.expire(entry), this.retention).unref();
      await this.complete(entry);
    }
  }

  private async deliver(entry: Entry, send: NonNullable<JobOutput['deliver']>) {
    const { view } = entry;
    view.delivery = 'pending';
    entry.retryDelivery = undefined;
    try {
      await send();
      view.delivery = 'sent';
    } catch (error) {
      if (view.kind === 'video' && error instanceof TelegramChatUnavailable) {
        view.delivery = 'chat-unavailable';
        entry.retryDelivery = send;
      } else {
        view.delivery = error instanceof TelegramRejection || error instanceof MiniAppError ? 'failed' : 'uncertain';
      }
    } finally {
      // Keep the file until an upload that started before expiry has finished.
      this.live(entry);
    }
  }

  private async complete(entry: Entry) {
    await entry.publisher?.onComplete(entry.view).catch(() => console.warn('Mini App job completion could not be saved.'));
  }

  retryDelivery(owner: number, id: string) {
    const entry = this.find(owner, id);
    const { view, retryDelivery } = entry;
    if (view.kind !== 'video' || (!retryDelivery && view.delivery !== 'pending' && view.delivery !== 'sent'))
      throw new MiniAppError(409, 'Não é possível repetir este envio.');
    if (retryDelivery) {
      checkCapacity([ ...this.entries.values() ], owner, view.kind);
      void this.deliver(entry, retryDelivery).then(() => this.complete(entry));
    }
    return view;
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
