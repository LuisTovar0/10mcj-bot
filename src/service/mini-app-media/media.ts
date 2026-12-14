import moment from 'moment';
import { openAsBlob } from 'node:fs';
import { rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { Container } from 'typedi';
import config from '../../config';
import type { ThumbnailBackground } from '../../domain/simple-user';
import { parseSeparatorColor, type ThumbnailStyle } from '../../domain/thumbnail-style';
import type IVideoService from '../interfaces/i-video.service';
import { emptyFile, uploadLimitBytes, uploadTooLarge } from '../media-limits';
import { readTelegramAttachment } from '../telegram-bot/attachments';
import type IBotUtilsService from '../telegram-bot/interfaces/i-bot-utils.service';
import type MediaQuota from '../telegram-bot/media-quota';
import { videoUpload } from '../telegram-bot/commands/video-files';
import { MiniAppError } from '../telegram-mini-app/mini-app-error';
import type AiThumbnailService from '../thumbnail/ai-thumbnail.service';
import {
  backgroundHash, backgroundLabel, coverDate, coverDateLabel, CoverPreferences,
} from '../thumbnail/cover-preferences';
import { normalizePhoto } from './photo';
import { acquireVideoRenderer, videoTimeoutMs } from './video-render';

export interface CoverInput {
  title: string;
  date: string;
  style: ThumbnailStyle;
  specialTag?: string | null;
  background?: Blob;
  backgroundHash?: string;
}

type Authorize = () => Promise<void>;

interface GeneratedMedia {
  path: string;
  name: string;
  type: string;

  deliver(): Promise<void>;
}

export function createMiniAppMedia() {
  const deps = config.deps.service;
  return new MiniAppMedia(Container.get(CoverPreferences), Container.get(deps.aiThumbnails.name),
      Container.get(deps.video.name), Container.get(deps.mediaQuota.name), Container.get(deps.botUtils.name));
}

export class MiniAppMedia {
  constructor(private readonly preferences: CoverPreferences,
              private readonly covers: Pick<AiThumbnailService, 'state' | 'start'>,
              private readonly renderer: IVideoService,
              private readonly quota: MediaQuota,
              private readonly telegram: IBotUtilsService) {}

  get coverEnabled() { return this.covers.state === 'enabled'; }

  private async savedCover(id: number, cancelled?: AbortSignal) {
    const timeout = AbortSignal.timeout(30_000);
    const signal = cancelled ? AbortSignal.any([ cancelled, timeout ]) : timeout;
    const defaults = await this.preferences.defaults(id, file => readTelegramAttachment(this.telegram, 'photo', file, signal));
    if (!defaults.background) throw new MiniAppError(503, 'A imagem de fundo não está disponível.');
    return { style: defaults.style, ...defaults.background };
  }

  async coverDefaults(id: number) {
    const { style, source, photo } = await this.savedCover(id);
    return {
      date: coverDate(), style, backgroundHash: backgroundHash(photo), backgroundLabel: backgroundLabel(source),
    };
  }

  async coverBackground(id: number): Promise<Buffer> {
    return (await this.savedCover(id)).photo;
  }

  async createCover(id: number, input: CoverInput, dir: string, signal: AbortSignal, authorize: Authorize): Promise<GeneratedMedia> {
    signal.throwIfAborted();
    await authorize();
    if (!this.coverEnabled) throw new MiniAppError(403, 'A criação de capas com IA está indisponível.');
    const title = input.title?.trim();
    if (!title || title.length > 255) throw new MiniAppError(400, 'Indica um título com até 255 caracteres.');
    if (!moment.utc(input.date, 'YYYY-MM-DD', true).isValid() || input.date.startsWith('0000'))
      throw new MiniAppError(400, 'Escolhe uma data válida.');
    const separatorColor = parseSeparatorColor(input.style?.separatorColor ?? '');
    if (!separatorColor || ![ 'regular', 'special' ].includes(input.style?.template) || ![ 'horizontal', 'vertical' ].includes(input.style?.layout))
      throw new MiniAppError(400, 'Escolhe um modelo, orientação e cor válidos.');
    const style = { ...input.style, separatorColor };
    const specialTag = style.template === 'special' ? input.specialTag?.trim() || null : null;
    if (specialTag && specialTag.length > 255)
      throw new MiniAppError(400, 'A etiqueta especial pode ter até 255 caracteres.');

    let photo: Buffer;
    let source: ThumbnailBackground;
    if (input.background) {
      photo = await normalizePhoto(input.background);
      source = { kind: 'uploaded', id: backgroundHash(photo) };
    } else {
      ({ photo, source } = await this.savedCover(id, signal));
      if (backgroundHash(photo) !== input.backgroundHash)
        throw new MiniAppError(409, 'A imagem de fundo mudou. Volta a abrir o formulário para a rever.');
    }
    const result = await this.withQuota(id, 'image', signal, authorize, async () => {
      const job = this.covers.start({
        title, date: coverDateLabel(input.date), style, specialTag, signal,
        acknowledge: authorize, background: async () => photo,
      });
      if (job.status === 'busy') throw new MiniAppError(409, 'Já está a ser criada uma capa com IA. Tenta novamente daqui a pouco.');
      if (job.status !== 'started') throw new MiniAppError(409, 'A criação de capas está indisponível. Tenta novamente mais tarde.');
      const result = await job.result;
      signal.throwIfAborted();
      if (result.status !== 'ready') throw new MiniAppError(502, 'Não consegui criar a capa com IA.');
      const name = 'capa.png';
      const path = join(dir, name);
      await writeFile(path, result.png, { mode: 0o600, flag: 'wx' });
      const caption = result.quality === 'below-target' ? 'A melhor capa gerada ficou abaixo do objetivo de qualidade.' : undefined;
      return {
        path, name, type: 'image/png', deliver: async () => {
          const form = new FormData();
          form.set('photo', await openAsBlob(path, { type: 'image/png' }), name);
          form.set('chat_id', String(id));
          if (caption) form.set('caption', caption);
          await authorize();
          await this.telegram.apiMethod('sendPhoto', form, AbortSignal.timeout(120_000));
        },
      };
    });
    await this.preferences.save(id, source, style, source.kind === 'uploaded' ? photo : undefined);
    return result;
  }

  async createVideo(id: number, input: { audio: Blob; photo: Blob }, dir: string, cancelled: AbortSignal,
                    authorize: Authorize): Promise<GeneratedMedia> {
    cancelled.throwIfAborted();
    await authorize();
    if (input.audio.size > uploadLimitBytes || input.photo.size > uploadLimitBytes)
      throw new MiniAppError(413, uploadTooLarge);
    if (!input.audio.size || !input.photo.size) throw new MiniAppError(400, emptyFile);
    const render = acquireVideoRenderer(this.renderer);
    if (!render) throw new MiniAppError(409, 'Está a ser criado outro vídeo. Tenta novamente daqui a pouco.');
    const signal = AbortSignal.any([ cancelled, AbortSignal.timeout(videoTimeoutMs) ]);
    const audio = join(dir, 'audio');
    const photo = join(dir, 'photo');
    const name = 'meditacao.mp4';
    const path = join(dir, name);
    try {
      return await this.withQuota(id, 'video', signal, authorize, async () => {
        await writeFile(audio, input.audio.stream(), { mode: 0o600, flag: 'wx', signal });
        await writeFile(photo, input.photo.stream(), { mode: 0o600, flag: 'wx', signal });
        const seconds = await render.render(audio, photo, path, signal);
        return {
          path, name, type: 'video/mp4', deliver: async () => {
            const form = await videoUpload(id, path, seconds);
            await authorize();
            await this.telegram.apiMethod('sendVideo', form, AbortSignal.timeout(120_000));
          },
        };
      });
    } finally {
      render.release();
      // The job's expiry removes its whole directory if immediate input cleanup fails.
      await Promise.all([ rm(audio, { force: true }), rm(photo, { force: true }) ])
          .catch(() => console.warn('[video] Could not remove uploaded inputs.'));
    }
  }

  private async withQuota<T>(id: number, kind: 'image' | 'video', signal: AbortSignal, authorize: Authorize, work: () => Promise<T>) {
    signal.throwIfAborted();
    const slot = await this.quota.reserve(id, kind);
    if (slot.status === 'denied') throw new MiniAppError(429, slot.notice);
    try {
      signal.throwIfAborted();
      const result = await work();
      signal.throwIfAborted();
      await authorize();
      await this.quota.completeWebResult(slot.reservation, signal);
      return result;
    } catch (error) {
      await this.quota.release(slot.reservation);
      throw error;
    }
  }
}
