import { execFile } from 'node:child_process';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { mediaDirectory } from '../meditations/media';
import BotError from '../telegram-bot/bot-error';
import type IBotUtilsService from '../telegram-bot/interfaces/i-bot-utils.service';
import { TelegramRejection } from '../telegram-bot/telegram-rejection';
import { getDateStr, getFullInfo, telegramSignalPT } from '../telegram-bot/text-formatting.service';

export type MeditationTextInput = { text: string } | { url: string; title: string; subtitle?: string };

export function formatMeditation(input: MeditationTextInput) {
  if ('text' in input) return getFullInfo(input.text);
  const url = input.url.trim();
  const descr1 = input.title.trim();
  const descr2 = input.subtitle?.trim() || undefined;
  const address = URL.parse(url);
  if (!address || ![ 'https:', 'http:' ].includes(address.protocol) || address.username || address.password ||
      /[\s()\\]/.test(url)) throw new BotError('Introduz uma ligação válida.');
  if (!descr1 || /[\r\n]/.test(descr1) || (descr2 && /[\r\n]/.test(descr2))) {
    throw new BotError('Escreve o título e o subtítulo em campos separados.');
  }
  const fields = { url, descr1, descr2, date: getDateStr() };
  return { ...fields, ...telegramSignalPT(fields) };
}

export interface AudioMetadata {
  title: string;
  performer: string;
  duration: number;
  caption: string;
  parseMode?: 'Markdown' | 'HTML';
}

type Caption = Pick<ReturnType<typeof formatMeditation>, 'date' | 'descr1' | 'telegram'>;
const probe = promisify(execFile);
const mp3Duration: (path: string) => Promise<number> = require('mp3-duration');

export async function prepareAudio(audio: Blob | string, formatted: Caption, title?: string): Promise<AudioMetadata> {
  // Telegram has already identified chat attachments as audio. Browser uploads need independent probing.
  const duration = await (typeof audio === 'string' ? mp3Duration(audio) : mediaDirectory(async dir => {
    const path = join(dir, 'audio.mp3');
    await Bun.write(path, audio);
    const { stdout } = await probe('ffprobe', [ '-v', 'error', '-protocol_whitelist', 'file',
          '-f', 'mp3', '-select_streams', 'a:0', '-show_entries', 'stream=codec_name:format=duration', '-of', 'json', path ],
        { timeout: 15_000, maxBuffer: 4096 });
    const data = JSON.parse(stdout);
    const seconds = Number(data.format?.duration);
    if (data.streams?.[0]?.codec_name !== 'mp3' || !Number.isFinite(seconds) || seconds <= 0) throw new Error();
    return seconds;
  })).catch(() => { throw new BotError('Não foi possível ler o áudio. Escolhe um ficheiro MP3 válido.'); });
  return {
    title: title ?? formatted.descr1, performer: formatted.date, duration: Math.trunc(duration),
    caption: formatted.telegram,
  };
}

export class AudioDeliveryUncertain extends Error {
  constructor() {
    super('Não foi possível confirmar o envio. Verifica o destino antes de enviares de novo.');
  }
}

export async function sendPreparedAudio(api: Pick<IBotUtilsService, 'apiMethod'>, target: string | number,
                                        audio: Blob, metadata: AudioMetadata, authorize: () => Promise<void>,
                                        signal?: AbortSignal, filename = 'meditacao.mp3'): Promise<void> {
  const form = new FormData();
  form.set('chat_id', typeof target === 'number' || /^-?\d+$/.test(target) ? String(target) : '@' + target.replace(/^@+/, ''));
  form.set('audio', audio, filename);
  if (metadata.caption) {
    form.set('caption', metadata.caption);
    form.set('parse_mode', metadata.parseMode ?? 'Markdown');
  }
  form.set('duration', String(metadata.duration));
  form.set('title', metadata.title);
  form.set('performer', metadata.performer);
  await authorize();
  signal?.throwIfAborted();
  try {
    await api.apiMethod('sendAudio', form, signal);
  } catch (error) {
    if (error instanceof TelegramRejection) throw error;
    throw new AudioDeliveryUncertain();
  }
}
