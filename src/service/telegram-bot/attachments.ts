import { open, rm } from 'node:fs/promises';
import { pipeline } from 'node:stream/promises';
import { fetchChecked } from '../fetch-checked';
import { type VideoInput, VideoInputError } from '../interfaces/i-video.service';
import {
  emptyFile, telegramDownloadLimitBytes, telegramDownloadLimitMb, uploadLimitBytes, uploadTooLarge,
} from '../media-limits';
import type IBotUtilsService from './interfaces/i-bot-utils.service';

type FileApi = Pick<IBotUtilsService, 'methodsUrl' | 'filesUrl'>;

export class TelegramAttachmentTooLarge extends VideoInputError {
  constructor(input: VideoInput, readonly exceedsUploadLimit = false) {
    super(input, exceedsUploadLimit ? uploadTooLarge :
        `O Telegram só permite ao bot descarregar ficheiros até ${ telegramDownloadLimitMb } MB. Envia um ficheiro mais pequeno.`);
  }
}

export function checkTelegramAttachmentSize(input: VideoInput, size?: number) {
  if (size === 0) throw new VideoInputError(input, emptyFile);
  if (size !== undefined && size > telegramDownloadLimitBytes)
    throw new TelegramAttachmentTooLarge(input, size > uploadLimitBytes);
}

async function* attachmentChunks(api: FileApi, input: VideoInput, id: string, signal: AbortSignal) {
  const response = await fetch(`${ api.methodsUrl }/getFile`, {
    method: 'POST', body: new URLSearchParams({ file_id: id }), signal,
  }).catch(() => { throw new Error('Telegram getFile request failed.'); });
  const file = await response.json() as {
    ok: boolean; description?: string; result?: { file_size?: number; file_path?: string }
  };
  if (!file.ok || !file.result?.file_path) {
    if (/file is too big/i.test(file.description ?? '')) throw new TelegramAttachmentTooLarge(input);
    if (response.status === 400) throw new VideoInputError(input, input === 'audio'
        ? 'Não consegui obter o áudio. Envia outro áudio.' : 'Não consegui obter a foto. Envia outra foto.');
    throw new Error('Telegram getFile failed.');
  }
  checkTelegramAttachmentSize(input, file.result.file_size);
  const download = await fetchChecked(`${ api.filesUrl }/${ file.result.file_path }`, 'Telegram download', { signal });
  if (!download.body) throw new VideoInputError(input, emptyFile);

  const length = download.headers.get('content-length');
  const reader = download.body.getReader();
  let bytes = 0;
  try {
    if (length !== null) checkTelegramAttachmentSize(input, Number(length));
    for (; ;) {
      const { done, value } = await reader.read();
      if (done) break;
      bytes += value.byteLength;
      if (bytes > telegramDownloadLimitBytes) throw new TelegramAttachmentTooLarge(input);
      yield value;
    }
    if (!bytes) throw new VideoInputError(input, emptyFile);
  } finally {
    await reader.cancel().catch(() => {});
  }
}

export async function readTelegramAttachment(api: FileApi, input: VideoInput, id: string, signal: AbortSignal) {
  const chunks: Uint8Array[] = [];
  for await (const chunk of attachmentChunks(api, input, id, signal)) chunks.push(chunk);
  return Buffer.concat(chunks);
}

export async function saveTelegramAttachment(api: FileApi, input: VideoInput, id: string, path: string, signal: AbortSignal) {
  const file = await open(path, 'wx', 0o600);
  try {
    await pipeline(attachmentChunks(api, input, id, signal), file.createWriteStream(), { signal });
  } catch (error) {
    await file.close();
    await rm(path, { force: true });
    throw error;
  }
}
