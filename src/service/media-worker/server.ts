import { serve } from 'bun';
import { timingSafeEqual } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { parseSeparatorColor } from '../../domain/thumbnail-style';
import type IVideoService from '../interfaces/i-video.service';
import { VideoInputError } from '../interfaces/i-video.service';
import { mediaDirectory, type TagSuggestions } from '../meditations/media';
import { type Choice, MeditationError } from '../meditations/meditation';
import { acquireVideoRenderer, videoTimeoutMs } from '../mini-app-media/video-render';
import { invalid, maxUploadBytes, mediaFile, readInput, stringField } from '../telegram-mini-app/input';
import { MiniAppError } from '../telegram-mini-app/mini-app-error';
import type AiThumbnailService from '../thumbnail/ai-thumbnail.service';
import { type CoverDetails, mediaDeadline } from './client';
import { keepWorkerAlive, progressHeader } from './progress';
import { maxMediaRequests, MediaQueue } from './queue';

interface Services {
  suggestions: Pick<TagSuggestions, 'transcript' | 'tags' | 'emojis'>;
  covers: Pick<AiThumbnailService, 'start'>;
  renderer: IVideoService;
}

function coverDetails(value: unknown): CoverDetails {
  const { title, date, style, specialTag } = JSON.parse(stringField(value, 16_384)) ?? {};
  const separatorColor = parseSeparatorColor(stringField(style?.separatorColor));
  if (!separatorColor || ![ 'regular', 'special' ].includes(style?.template) ||
      ![ 'horizontal', 'vertical' ].includes(style?.layout)) invalid('Invalid style');
  return {
    title: stringField(title, 255), date: stringField(date, 255),
    specialTag: specialTag == null ? null : stringField(specialTag, 255),
    style: { template: style.template, layout: style.layout, separatorColor },
  };
}

async function video(request: Request, renderer: IVideoService, signal: AbortSignal) {
  const render = acquireVideoRenderer(renderer);
  if (!render) return new Response(null, { status: 429 });
  try {
    const form = await readInput(request, true);
    const audio = mediaFile(form.audio, 'audio');
    const photo = mediaFile(form.photo, 'photo');
    return await mediaDirectory(async dir => {
      const source = join(dir, 'audio');
      const image = join(dir, 'photo');
      const output = join(dir, 'output.mp4');
      await writeFile(source, audio.stream(), { signal });
      await writeFile(image, photo.stream(), { signal });
      const seconds = await render.render(source, image, output, signal);
      // The result is bounded by the renderer. Own the bytes before removing the private job directory.
      const bytes = await readFile(output, { signal });
      return new Response(bytes, {
        headers: {
          'content-type': 'video/mp4', 'content-length': String(bytes.length), 'x-video-seconds': String(seconds),
        },
      });
    });
  } finally {
    render.release();
  }
}

async function processMedia(action: string, request: Request, services: Services) {
  const { suggestions, covers, renderer } = services;
  const signal = AbortSignal.any([ request.signal, AbortSignal.timeout(action === 'video' ? videoTimeoutMs : mediaDeadline) ]);
  switch (action) {
    case 'video':
      return video(request, renderer, signal);
    case 'transcript': {
      const audio = Buffer.from(await request.arrayBuffer());
      if (!audio.length || audio.length > 50 * 1024 * 1024) invalid('Invalid audio');
      return Response.json({ transcript: await suggestions.transcript(audio, signal) });
    }
    case 'cover': {
      const form = await readInput(request, true);
      const photo = mediaFile(form.photo, 'photo');
      const job = covers.start({
        ...coverDetails(form.details), signal, async acknowledge() {},
        background: async () => Buffer.from(await photo.arrayBuffer()),
      });
      if (job.status !== 'started') return new Response(null, { status: job.status === 'busy' ? 429 : 503 });
      const result = await job.result;
      if (result.status === 'failed') return Response.json(result);
      return new Response(new Uint8Array(result.png), {
        headers: {
          'content-type': 'image/png', 'x-cover-quality': result.quality,
        },
      });
    }
    case 'tags':
    case 'emojis': {
      const bytes = await request.arrayBuffer();
      if (bytes.byteLength > 2 * 1024 * 1024) invalid('Invalid text');
      const body = JSON.parse(Buffer.from(bytes).toString()) ?? {};
      const transcript = stringField(body.transcript, 100_000);
      if (action === 'emojis')
        return Response.json({ emojis: await suggestions.emojis(stringField(body.title, 255), transcript, signal) });
      if (!Array.isArray(body.catalog)) invalid('Invalid catalog');
      const catalog = body.catalog.map((item: Choice) => ({
        id: stringField(item?.id), name: stringField(item?.name),
      }));
      const tags = await suggestions.tags(transcript, catalog, signal);
      return Response.json({ ids: tags.map(tag => tag.id) });
    }
    default:
      return new Response(null, { status: 404 });
  }
}

export function serveMediaWorker(services: Services, token: string, port: number, hostname = '127.0.0.1') {
  const expected = Buffer.from(`Bearer ${ token }`);
  const media = new MediaQueue();
  const text = new MediaQueue();
  let active = 0;
  return serve({
    hostname, port, maxRequestBodySize: maxUploadBytes, idleTimeout: 60,
    async fetch(request, server) {
      const path = new URL(request.url).pathname;
      if (request.method === 'GET' && path === '/health') return Response.json({ status: 'ok' });
      const auth = Buffer.from(request.headers.get('authorization') ?? '');
      if (auth.length !== expected.length || !timingSafeEqual(auth, expected)) return new Response(null, { status: 401 });
      const match = /^\/v1\/(transcript|video|cover|tags|emojis)$/.exec(path);
      if (!match || request.method !== 'POST') return new Response(null, { status: 404 });
      if (active >= maxMediaRequests) return new Response(null, { status: 429 });
      // Fly counts the in-flight request until rendering finishes, even if the Mini App is closed.
      server.timeout(request, 0);
      const action = match[1];
      const queue = action === 'tags' || action === 'emojis' ? text : media;
      active++;
      const started = Date.now();
      // Do not decode uploads or start the processing timeout while waiting.
      const job = queue.run(request.signal, () => processMedia(action, request, services)).catch(error => {
        if (error instanceof MiniAppError || error instanceof SyntaxError) return new Response(null, { status: 400 });
        if (error instanceof MeditationError) return Response.json({ kind: error.kind }, { status: 422 });
        if (error instanceof VideoInputError)
          return Response.json({ input: error.input, message: error.message }, { status: 422 });
        console.warn(`[media-worker] action=${ action } failure=${ request.signal.aborted ? 'disconnected' : 'unexpected' }`);
        return new Response(null, { status: 500 });
      }).finally(() => {
        active--;
        console.log(`[media-worker] action=${ action } durationMs=${ Date.now() - started } active=${ active }`);
      });
      return request.headers.get(progressHeader) === '1' ? keepWorkerAlive(job) : job;
    },
  });
}
