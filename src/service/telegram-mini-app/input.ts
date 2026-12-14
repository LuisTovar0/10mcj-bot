import { displayDate, parseDate, type Choice, type Meditation } from '../meditations/meditation';
import { emptyFile, uploadLimitBytes, uploadTooLarge } from '../media-limits';
import type { MiniAppFormatRequest } from './contracts';
import { MiniAppError } from './mini-app-error';

export const maxUploadBytes = 2 * uploadLimitBytes + 64 * 1024;
let readingUploads = 0;

export function invalid(message: string): never { throw new MiniAppError(400, message); }

export async function readInput(request: Request, multipart: boolean): Promise<Record<string, unknown>> {
  const type = request.headers.get('content-type') ?? '';
  if (type.split(';')[0].trim().toLowerCase() !== (multipart ? 'multipart/form-data' : 'application/json'))
    throw new MiniAppError(415, 'Formato de pedido inválido.');
  const limit = multipart ? maxUploadBytes : 32 * 1024;
  const tooLarge = () => new MiniAppError(413, multipart ? 'Os ficheiros e os dados do formulário excedem o limite do pedido.' :
      'O pedido é demasiado longo.');
  if (Number(request.headers.get('content-length')) > limit) throw tooLarge();
  if (!request.body) invalid('O pedido está vazio.');
  if (multipart && readingUploads >= 2) throw new MiniAppError(429, 'Há carregamentos em curso. Tenta novamente.');
  if (multipart) readingUploads++;
  let size = 0;
  try {
    const stream = request.body.pipeThrough(new TransformStream<Uint8Array, Uint8Array>({
      transform(chunk, controller) {
        size += chunk.byteLength;
        if (size > limit) throw tooLarge();
        controller.enqueue(chunk);
      },
    }));
    const bounded = new Response(stream, { headers: { 'content-type': type } });
    if (multipart) {
      const fields: Record<string, unknown> = Object.create(null);
      const form = await bounded.formData();
      for (const [ name, value ] of form) {
        if (Object.hasOwn(fields, name)) invalid('Campo repetido.');
        if (typeof value !== 'string') {
          if (value.size > uploadLimitBytes) throw new MiniAppError(413, uploadTooLarge);
          if (!value.size) invalid(emptyFile);
        }
        if (typeof value === 'string' && value.length > 16_384) throw tooLarge();
        // Native multipart forms encode line breaks in text fields as CRLF.
        fields[name] = typeof value === 'string' ? value.replace(/\r\n/g, '\n') : value;
      }
      return fields;
    }
    const value = await bounded.json();
    if (value && typeof value === 'object' && !Array.isArray(value)) return value;
    return invalid('Os dados do pedido são inválidos.');
  } catch (error) {
    if (size > limit) throw tooLarge();
    if (error instanceof MiniAppError) throw error;
    return invalid('Os dados do pedido são inválidos.');
  } finally {
    if (multipart) readingUploads--;
  }
}

export function stringField(value: unknown, max = 4096): string {
  if (typeof value !== 'string' || !value.trim() || value.length > max) invalid('Verifica os campos do formulário.');
  return value.trim();
}

export function dateField(value: unknown): string {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value) || parseDate(displayDate(value)) !== value)
    invalid('Introduz uma data válida.');
  return value;
}

export function meditationFields(body: Record<string, unknown>): MiniAppFormatRequest {
  if ('text' in body) return { text: stringField(body.text) };
  return {
    url: stringField(body.url, 2048), title: stringField(body.title, 255),
    subtitle: body.subtitle ? stringField(body.subtitle, 1024) : undefined,
  };
}

export function mediaFile(value: unknown, name: string) {
  if (!(value instanceof Blob) || !value.size) invalid('Escolhe o ficheiro de ' + name + '.');
  return value;
}

function formJson(value: unknown) {
  try { return JSON.parse(stringField(value, 16_384)); } catch { return invalid('Revê a seleção no formulário.'); }
}

function choice(value: unknown): Choice {
  if (!value || typeof value !== 'object' || !('id' in value) || !('name' in value)) invalid('Seleção inválida.');
  return { id: stringField(value.id, 128), name: stringField(value.name, 255) };
}

export function selectedAuthor(value: unknown) { return choice(formJson(value)); }

export function selectedTags(value: unknown) {
  const parsed = formJson(value);
  if (!Array.isArray(parsed) || !parsed.length) invalid('Escolhe pelo menos uma etiqueta.');
  const tags = parsed.map(choice);
  if (new Set(tags.map(t => t.id)).size !== tags.length) invalid('Etiqueta repetida.');
  return tags;
}

export function reviewedMeditation(value: unknown): Meditation {
  const record = formJson(value);
  if (!record || typeof record !== 'object') invalid('Revê a meditação.');
  return {
    id: stringField(record.id, 128), date: dateField(record.date), title: stringField(record.title),
    author: String(record.author ?? ''),
  };
}
