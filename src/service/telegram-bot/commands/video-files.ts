import { createWriteStream, openAsBlob } from "node:fs";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { fetchChecked } from "../../fetch-checked";
import { type VideoInput, VideoInputError } from "../../interfaces/i-video.service";
import type IBotUtilsService from "../interfaces/i-bot-utils.service";

const maxDownload = 20 * 1024 * 1024;
const maxVideoUpload = 50 * 1024 * 1024;

export async function videoUpload(chatId: number, output: string, seconds: number) {
  const file = await openAsBlob(output, { type: 'video/mp4' });
  if (file.size > maxVideoUpload) {
    throw new VideoInputError('audio', 'O vídeo excede 50 MB. Envia um áudio mais curto para criar outro vídeo.');
  }
  const form = new FormData();
  form.set('chat_id', String(chatId));
  form.set('width', '1280');
  form.set('height', '720');
  form.set('duration', String(Math.round(seconds)));
  form.set('supports_streaming', 'true');
  form.set('video', file, 'meditacao.mp4');
  return form;
}

export function checkInputSize(input: VideoInput, size = 0) {
  if (size > maxDownload) throw new VideoInputError(input, input === 'audio'
      ? 'O áudio excede 20 MB. Envia um ficheiro de áudio mais pequeno.'
      : 'A foto excede 20 MB. Envia uma foto mais pequena.');
}

export async function downloadVideoInput(api: IBotUtilsService, input: VideoInput, id: string, path: string,
                                         signal: AbortSignal) {
  const response = await fetch(`${ api.methodsUrl }/getFile`, {
    method: 'POST', body: new URLSearchParams({ file_id: id }), signal,
  });
  const file = await response.json() as {
    ok: boolean; description?: string; result?: { file_size?: number; file_path?: string }
  };
  if (!file.ok || !file.result?.file_path) {
    if (/file is too big/i.test(file.description ?? '')) checkInputSize(input, Infinity);
    if (response.status === 400) throw new VideoInputError(input, input === 'audio'
        ? 'Não consegui obter o áudio. Envia outro áudio.' : 'Não consegui obter a foto. Envia outra foto.');
    throw new Error('Telegram getFile failed');
  }
  checkInputSize(input, file.result.file_size);
  const download = await fetchChecked(`${ api.filesUrl }/${ file.result.file_path }`, 'Telegram download', { signal });
  if (!download.body) throw new Error('Missing Telegram download');
  let bytes = 0;
  await pipeline(Readable.fromWeb(download.body), async function* (chunks) {
    for await (const chunk of chunks) {
      bytes += chunk.length;
      checkInputSize(input, bytes);
      yield chunk;
    }
  }, createWriteStream(path, { flags: 'wx' }), { signal });
}
