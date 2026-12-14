import { openAsBlob } from "node:fs";

export async function videoUpload(chatId: number, output: string, seconds: number) {
  const file = await openAsBlob(output, { type: 'video/mp4' });
  const form = new FormData();
  form.set('chat_id', String(chatId));
  form.set('width', '1280');
  form.set('height', '720');
  form.set('duration', String(Math.round(seconds)));
  form.set('supports_streaming', 'true');
  form.set('video', file, 'meditacao.mp4');
  return form;
}
