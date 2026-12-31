import { serve } from 'bun';
import { timingSafeEqual } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type IVideoService from '../interfaces/i-video.service';
import { VideoInputError } from '../interfaces/i-video.service';
import { mediaDirectory } from '../meditations/media';
import { MeditationError } from '../meditations/meditation';
import { acquireVideoRenderer, videoTimeoutMs } from '../mini-app-media/video-render';
import { invalid, maxUploadBytes, mediaFile, readInput } from '../telegram-mini-app/input';
import { MiniAppError } from '../telegram-mini-app/mini-app-error';
import { mediaDeadline } from './client';
import { keepWorkerAlive, progressHeader } from './progress';
import { maxMediaRequests, MediaQueue } from './queue';

interface Services {
  transcript(bytes: Buffer, signal: AbortSignal): Promise<string>;
  renderer: IVideoService;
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
  const signal = AbortSignal.any([ request.signal, AbortSignal.timeout(action === 'video' ? videoTimeoutMs : mediaDeadline) ]);
  if (action === 'video') return video(request, services.renderer, signal);
  const audio = Buffer.from(await request.arrayBuffer());
  if (!audio.length || audio.length > 50 * 1024 * 1024) invalid('Invalid audio');
  return Response.json({ transcript: await services.transcript(audio, signal) });
}

export function serveMediaWorker(services: Services, token: string, port: number, hostname = '127.0.0.1') {
  const expected = Buffer.from(`Bearer ${ token }`);
  const media = new MediaQueue();
  let active = 0;
  return serve({
    hostname, port, maxRequestBodySize: maxUploadBytes, idleTimeout: 60,
    async fetch(request, server) {
      const path = new URL(request.url).pathname;
      if (request.method === 'GET' && path === '/health') return Response.json({ status: 'ok' });
      const auth = Buffer.from(request.headers.get('authorization') ?? '');
      if (auth.length !== expected.length || !timingSafeEqual(auth, expected)) return new Response(null, { status: 401 });
      const match = /^\/v1\/(transcript|video)$/.exec(path);
      if (!match || request.method !== 'POST') return new Response(null, { status: 404 });
      if (active >= maxMediaRequests) return new Response(null, { status: 429 });
      // Fly counts the in-flight request until rendering finishes, even if the Mini App is closed.
      server.timeout(request, 0);
      const action = match[1];
      active++;
      const started = Date.now();
      // Do not decode uploads or start the processing timeout while waiting.
      const job = media.run(request.signal, () => processMedia(action, request, services)).catch(error => {
        if (error instanceof MiniAppError) return new Response(null, { status: 400 });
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
