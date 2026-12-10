import moment from 'moment';
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { Inject, Service } from 'typedi';
import config from '../../config';
import { filesFolder } from '../../config/constants';
import type { ThumbnailBackground } from '../../domain/simple-user';
import { defaultThumbnailStyle, type ThumbnailStyle } from '../../domain/thumbnail-style';
import type IImageService from '../../legacy/gallery/i-image.service';
import type ISimpleUserService from '../interfaces/i-simple-user.service';
import { SimpleUserNotFoundError } from '../simple-user.service';
import { theDate } from '../telegram-bot/text-formatting.service';

export function backgroundHash(photo: Buffer): string {
  return createHash('sha256').update(photo).digest('hex');
}

export function coverDate(): string {
  const { day, month, year } = theDate();
  return moment.utc([ year, month - 1, day ]).format('YYYY-MM-DD');
}

export function coverDateLabel(date: string): string {
  return moment.utc(date, 'YYYY-MM-DD', true).locale('pt-pt').format('DD MMMM YYYY');
}

export function backgroundLabel(source: ThumbnailBackground): string {
  switch (source.kind) {
    case 'built-in': return 'Imagem incluída (rapaz.jpg)';
    case 'gallery': return `Galeria (${ source.id })`;
    case 'telegram': return 'Foto enviada no Telegram';
    case 'uploaded': return 'Imagem enviada na aplicação';
  }
}

type LoadPhoto = (id: string) => Promise<Buffer>;

@Service()
export class CoverPreferences {
  private readonly writes = new Map<number, Promise<void>>();

  constructor(@Inject(config.deps.service.image.name) private readonly gallery: Pick<IImageService, 'getById'>,
              @Inject(config.deps.service.simpleUser.name) private readonly users: ISimpleUserService) {}

  async load(id: number, background: ThumbnailBackground, telegramPhoto: LoadPhoto): Promise<Buffer | undefined> {
    switch (background.kind) {
      case 'built-in': return readFile(`${ filesFolder }/rapaz.jpg`).catch(() => undefined);
      case 'gallery': return (await this.gallery.getById(background.id))?.file.file;
      case 'telegram': return telegramPhoto(background.id).catch(() => undefined);
      case 'uploaded': return this.users.uploadedBackground(id, background.id);
    }
  }

  async defaults(id: number, telegramPhoto: LoadPhoto) {
    await this.writes.get(id);
    const user = await this.users.getUserById(id).catch(error => {
      if (!(error instanceof SimpleUserNotFoundError)) throw error;
      return undefined;
    });
    const style = { ...(user?.lastAiThumbnailStyle ?? defaultThumbnailStyle) };
    const sources: ThumbnailBackground[] = [];
    if (user?.lastThumbnailBackground) sources.push(user.lastThumbnailBackground);
    if (user?.chosenPhotoId) sources.push({ kind: 'gallery', id: user.chosenPhotoId });
    sources.push({ kind: 'built-in' });
    for (const source of sources) {
      const photo = await this.load(id, source, telegramPhoto);
      if (photo?.length) return { style, background: { source, photo } };
    }
    return { style };
  }

  async save(id: number, source: ThumbnailBackground, style: ThumbnailStyle, uploaded?: Buffer): Promise<void> {
    // Completions from either interface must update the preference in delivery order.
    const pending = (this.writes.get(id) ?? Promise.resolve())
        .then(() => this.users.saveThumbnailPreferences(id, source, style, uploaded))
        .catch(() => { console.warn('[thumbnail] failure=save-preferences'); });
    this.writes.set(id, pending);
    try {
      await pending;
    } finally {
      if (this.writes.get(id) === pending) this.writes.delete(id);
    }
  }
}
