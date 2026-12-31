import { openAsBlob } from 'node:fs';
import { rm, stat, writeFile } from 'node:fs/promises';
import { type default as IVideoService, VideoInputError } from '../interfaces/i-video.service';
import { MeditationError } from '../meditations/meditation';
import { progressHeader, workerResult } from './progress';

export const maxVideoBytes = 50 * 1024 * 1024;
export const mediaDeadline = 25 * 60_000;

export class MediaWorkerError extends Error {
  constructor(busy = false) {
    super(busy ? 'O servidor está ocupado com outra tarefa. Tenta novamente daqui a pouco.'
        : 'Não foi possível contactar o servidor de multimédia. Tenta novamente daqui a pouco.');
  }
}

export function workerToken(env: NodeJS.ProcessEnv) {
  const token = env.MEDIA_WORKER_TOKEN;
  if (!token || !/^[a-zA-Z0-9_-]{32,128}$/.test(token)) throw new Error('Invalid MEDIA_WORKER_TOKEN');
  return token;
}

export function configuredMediaWorker(env: NodeJS.ProcessEnv = process.env) {
  if (!env.MEDIA_WORKER_URL) return;
  const url = new URL(env.MEDIA_WORKER_URL);
  if (url.protocol !== 'http:' || url.username || url.password || url.pathname !== '/' || url.search || url.hash ||
      (env.FLY_APP_NAME && !url.hostname.endsWith('.flycast'))) throw new Error('Invalid MEDIA_WORKER_URL');
  return new MediaWorkerClient(url.origin, workerToken(env));
}

export class MediaWorkerClient implements IVideoService {
  constructor(private readonly origin: string, private readonly token: string,
              private readonly healthIntervalMs = 30_000) {}

  private async post(action: 'transcript' | 'video', body: BodyInit, signal: AbortSignal) {
    signal.throwIfAborted();
    const requestSignal = AbortSignal.any([ signal, AbortSignal.timeout(mediaDeadline) ]);
    const health = new AbortController();
    const healthSignal = AbortSignal.any([ requestSignal, health.signal ]);
    // Send Flycast traffic while the request is queued or computing.
    const heartbeat = setInterval(() => {
      void fetch(`${ this.origin }/health`, {
        signal: AbortSignal.any([ healthSignal, AbortSignal.timeout(5_000) ]), cache: 'no-store', redirect: 'error',
      }).then(response => response.body?.cancel()).catch(() => {});
    }, this.healthIntervalMs);
    heartbeat.unref();
    try {
      // One request owns the job for its entire lifetime, including worker wake-up and queueing.
      const response = await workerResult(await fetch(`${ this.origin }/v1/${ action }`, {
        method: 'POST', body, signal: requestSignal,
        headers: { authorization: `Bearer ${ this.token }`, [progressHeader]: '1' }, redirect: 'error', timeout: false,
      }));
      if (response.ok) return response;
      if (response.status === 422) {
        const error = await response.json() as { kind?: MeditationError['kind']; input?: string; message?: string };
        if (error.kind) throw new MeditationError(error.kind);
        if ((error.input === 'audio' || error.input === 'photo') && error.message)
          throw new VideoInputError(error.input, error.message);
      }
      await response.body?.cancel();
      console.warn(`[media-worker] action=${ action } status=${ response.status }`);
      throw new MediaWorkerError(response.status === 429);
    } catch (error) {
      signal.throwIfAborted();
      if (error instanceof MeditationError || error instanceof VideoInputError || error instanceof MediaWorkerError) throw error;
      throw new MediaWorkerError();
    } finally {
      clearInterval(heartbeat);
      health.abort();
    }
  }

  async transcript(bytes: Buffer, signal: AbortSignal) {
    const response = await this.post('transcript', new Uint8Array(bytes), signal);
    const text = (await response.json() as { transcript?: string }).transcript;
    if (typeof text !== 'string' || !text.trim() || text.length > 100_000) throw new MeditationError('transcript');
    return text;
  }

  async createVideo(audio: string, image: string, output: string, signal: AbortSignal) {
    const form = new FormData();
    form.set('audio', await openAsBlob(audio), 'audio');
    form.set('photo', await openAsBlob(image), 'photo');
    const response = await this.post('video', form, signal);
    const seconds = Number(response.headers.get('x-video-seconds'));
    const size = Number(response.headers.get('content-length'));
    if (!response.body || response.headers.get('content-type') !== 'video/mp4' ||
        !Number.isFinite(seconds) || seconds <= 0 || !Number.isSafeInteger(size) || size <= 0 || size > maxVideoBytes) {
      await response.body?.cancel();
      throw new MediaWorkerError();
    }
    try {
      await writeFile(output, response.body, { mode: 0o600, flag: 'wx', signal });
      if ((await stat(output)).size !== size) throw new MediaWorkerError();
      return seconds;
    } catch (error) {
      if (error.code !== 'EEXIST') await rm(output, { force: true });
      throw error;
    }
  }
}
