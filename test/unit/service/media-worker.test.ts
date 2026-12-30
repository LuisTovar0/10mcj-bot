import { afterEach, beforeEach, describe, it } from 'mocha';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { defaultThumbnailStyle } from '../../../src/domain/thumbnail-style';
import { VideoInputError } from '../../../src/service/interfaces/i-video.service';
import {
  configuredMediaWorker, type MediaWorkerClient, MediaWorkerError,
} from '../../../src/service/media-worker/client';
import { keepWorkerAlive, progressHeader, workerResult } from '../../../src/service/media-worker/progress';
import { MediaQueue, MediaQueueFull, type QueueProgress } from '../../../src/service/media-worker/queue';
import { serveMediaWorker } from '../../../src/service/media-worker/server';
import { TagSuggestions } from '../../../src/service/meditations/media';
import { MeditationError } from '../../../src/service/meditations/meditation';
import { publicError } from '../../../src/service/telegram-mini-app/jobs';
import AiThumbnailService from '../../../src/service/thumbnail/ai-thumbnail.service';
import { pngSignature, ThumbnailError } from '../../../src/service/thumbnail/thumbnail-job';

describe('Private media worker', function () {
  this.timeout(8_000);
  const token = randomBytes(32).toString('hex');
  const options = [ '🎧🙏', '🙏📖', '🌿❤️', '🌿🙏', '🎧🌿' ];
  const catalog = [ { id: '42', name: 'Oração' } ];
  const photo = Buffer.from('photo');
  const audio = Buffer.from('audio');
  const png = Buffer.concat([ pngSignature, photo ]);
  let directory: string;
  let server: ReturnType<typeof serveMediaWorker>;
  let services: Parameters<typeof serveMediaWorker>[0];
  let worker: MediaWorkerClient;
  let env: NodeJS.ProcessEnv;
  let signal: AbortSignal;

  beforeEach(async () => {
    directory = await mkdtemp('./.tmp-worker-');
    signal = AbortSignal.timeout(6_000);
    services = {
      suggestions: {
        async transcript(input) {
          assert.deepEqual(input, audio);
          return 'paz';
        },
        async tags(text, tags) {
          assert.equal(text, 'paz');
          assert.deepEqual(tags, catalog);
          return catalog;
        },
        async emojis(title, text) {
          assert.equal(title, 'Fé');
          assert.equal(text, 'paz');
          return options;
        },
      },
      covers: new AiThumbnailService({
        state: 'enabled',
        async generate(request) {
          assert.equal(request.title, 'Fé');
          assert.equal(request.specialTag, 'Natal');
          assert.equal(request.style.template, 'special');
          assert.deepEqual(await readFile(request.backgroundPath), photo);
          return { quality: 'below-target', png };
        },
      }, { temp: directory }),
      renderer: {
        async createVideo(source, image, output) {
          assert.deepEqual(await readFile(source), audio);
          assert.deepEqual(await readFile(image), photo);
          await writeFile(output, 'mp4');
          return 12.35;
        },
      },
    };
    server = serveMediaWorker(services, token, 0);
    env = { MEDIA_WORKER_URL: server.url.origin, MEDIA_WORKER_TOKEN: token, CODEX_ENABLED: 'true' };
    worker = configuredMediaWorker(env)!;
  });

  afterEach(async () => {
    await server.stop(true);
    await rm(directory, { recursive: true, force: true });
  });

  it('uses local services by default and fails closed on incomplete or public Fly configuration', () => {
    assert.equal(configuredMediaWorker({}), undefined);
    assert.throws(() => configuredMediaWorker({ MEDIA_WORKER_URL: server.url.origin }), /TOKEN/);
    assert.throws(() => configuredMediaWorker({ ...env, FLY_APP_NAME: 'bot' }), /URL/);
    const disabled = { ...env, CODEX_ENABLED: 'false' };
    assert.equal(new TagSuggestions(disabled).textEnabled, false);
    assert.equal(configuredMediaWorker(disabled)?.state, 'disabled');
    assert.equal(new TagSuggestions(disabled).transcriptEnabled, true);
  });

  it('authenticates before accepting work and never exposes other bot endpoints', async () => {
    const health = await fetch(new URL('/health', server.url));
    assert.deepEqual(await health.json(), { status: 'ok' });
    const response = await fetch(new URL('/v1/video', server.url), { method: 'POST' });
    assert.equal(response.status, 401);
    const other = await fetch(new URL('/mini-app', server.url), { headers: { authorization: `Bearer ${ token }` } });
    assert.equal(other.status, 404);
    const denied = new TagSuggestions({ ...env, MEDIA_WORKER_TOKEN: 'a'.repeat(64) });
    await assert.rejects(denied.transcript(audio, signal), MediaWorkerError);
  });

  it('sends heartbeats over HTTP before the job completes and preserves the exact video bytes', async () => {
    const job = Promise.withResolvers<Response>();
    const delayed = Bun.serve({
      hostname: '127.0.0.1', port: 0,
      fetch: () => keepWorkerAlive(job.promise, 20),
    });
    try {
      const response = await fetch(delayed.url, { signal: AbortSignal.timeout(2000) });
      assert.equal(response.headers.get(progressHeader), '1');
      const reader = response.body!.getReader();
      for (let i = 0; i < 2; i++) {
        const tick = await reader.read();
        assert.match(Buffer.from(tick.value!).toString(), /^ +$/);
      }
      reader.releaseLock();
      const bytes = Buffer.concat([ Buffer.from([ 10, 32, 0, 255 ]), randomBytes(256 * 1024) ]);
      job.resolve(new Response(bytes, { headers: {
        'content-type': 'video/mp4', 'content-length': String(bytes.length), 'x-video-seconds': '90',
      } }));
      const result = await workerResult(response);
      assert.equal(result.headers.get('x-video-seconds'), '90');
      assert.equal(result.headers.get('content-length'), String(bytes.length));
      assert.deepEqual(Buffer.from(await result.arrayBuffer()), bytes);
    } finally {
      job.resolve(new Response(null, { status: 500 }));
      await delayed.stop(true);
    }
  });

  it('preserves fast responses and handles fragmented error metadata without leaking progress bytes', async () => {
    const fast = Response.json({ transcript: 'paz' });
    assert.equal(await keepWorkerAlive(Promise.resolve(fast)), fast);
    assert.equal(await workerResult(fast), fast);
    const response = new Response(new ReadableStream({
      start(controller) {
        for (const part of [ '   {"stat', 'us":422,"headers":[]}\n{"kind":"tran', 'scriptEmpty"}' ])
          controller.enqueue(Buffer.from(part));
        controller.close();
      },
    }), { headers: { [progressHeader]: '1' } });
    const result = await workerResult(response);
    assert.equal(result.status, 422);
    assert.deepEqual(await result.json(), { kind: 'transcriptEmpty' });
    await assert.rejects(workerResult(new Response('   ', { headers: { [progressHeader]: '1' } })));
  });

  it('limits the worker to one media job and one text job, including requests from independent clients', async () => {
    const other = configuredMediaWorker(env)!;
    const started = Promise.withResolvers<void>();
    const finish = Promise.withResolvers<void>();
    const tagging = Promise.withResolvers<void>();
    const releaseTags = Promise.withResolvers<void>();
    const calls: string[] = [];
    services.suggestions.transcript = async () => {
      calls.push('transcript');
      started.resolve();
      await finish.promise;
      return 'paz';
    };
    services.suggestions.tags = async () => {
      calls.push('tags');
      tagging.resolve();
      await releaseTags.promise;
      return catalog;
    };
    services.suggestions.emojis = async () => {
      calls.push('emojis');
      return options;
    };
    const create = services.renderer.createVideo;
    services.renderer.createVideo = async (...args) => {
      calls.push('video');
      return create(...args);
    };
    const source = join(directory, 'audio');
    const image = join(directory, 'photo');
    await writeFile(source, audio);
    await writeFile(image, photo);
    const transcript = worker.transcript(audio, signal);
    await started.promise;
    const video = other.createVideo(source, image, join(directory, 'output'), signal);
    const tags = worker.tags('paz', catalog, signal);
    await tagging.promise;
    const emojis = other.emojis('Fé', 'paz', signal);
    try {
      await Bun.sleep(50);
      assert.deepEqual(calls, [ 'transcript', 'tags' ]);
      releaseTags.resolve();
      await Promise.all([ tags, emojis ]);
      assert.deepEqual(calls, [ 'transcript', 'tags', 'emojis' ]);
    } finally {
      releaseTags.resolve();
      finish.resolve();
    }
    assert.deepEqual(await Promise.all([ transcript, video ]), [ 'paz', 12.35 ]);
    assert.equal(calls.at(-1), 'video');
  });

  it('bounds the queue, skips cancelled requests and releases a failed job in FIFO order', async () => {
    const queue = new MediaQueue();
    const release = Promise.withResolvers<void>();
    const started: number[] = [];
    const progress: QueueProgress[] = Array.from({ length: 6 }, () => ({}));
    const cancel = new AbortController();
    const jobs = progress.map((view, index) => queue.run(index === 2 ? cancel.signal : signal, async () => {
      started.push(index);
      assert.equal(view.queuePosition, undefined);
      if (!index) await release.promise;
      if (index === 1) throw new Error('test failure');
    }, view));
    const results = Promise.allSettled(jobs);
    await assert.rejects(queue.run(signal, async () => {}), MediaQueueFull);
    assert.deepEqual(progress.map(p => p.queuePosition), [ undefined, 1, 2, 3, 4, 5 ]);
    cancel.abort();
    await assert.rejects(jobs[2], { name: 'AbortError' });
    assert.deepEqual(progress.map(p => p.queuePosition), [ undefined, 1, undefined, 2, 3, 4 ]);
    assert.deepEqual(started, [ 0 ]);
    release.resolve();
    assert.deepEqual((await results).map(r => r.status), [
      'fulfilled', 'rejected', 'rejected', 'fulfilled', 'fulfilled', 'fulfilled',
    ]);
    assert.deepEqual(started, [ 0, 1, 3, 4, 5 ]);
    assert.ok(progress.every(p => p.queuePosition === undefined));
  });

  it('shares the transcription slot, keeps text selections validated and preserves safe failures', async () => {
    const suggestions = new TagSuggestions(env);
    const first = suggestions.transcript(audio, signal);
    await assert.rejects(suggestions.transcript(audio, signal), { kind: 'busy' });
    assert.equal(await first, 'paz');
    assert.deepEqual(await suggestions.tags('paz', catalog, signal), catalog);
    assert.deepEqual(await suggestions.emojis('Fé', 'paz', signal), options);
    services.suggestions.tags = async () => [ { id: 'unknown', name: 'x' } ];
    await assert.rejects(suggestions.tags('paz', catalog, signal), { kind: 'tags' });
    services.suggestions.transcript = async () => { throw new MeditationError('transcriptEmpty'); };
    await assert.rejects(suggestions.transcript(audio, signal), { kind: 'transcriptEmpty' });
    let attempts = 0;
    services.suggestions.transcript = async () => {
      attempts++;
      throw new Error('private details');
    };
    await assert.rejects(suggestions.transcript(audio, signal), error =>
        error instanceof MediaWorkerError && !publicError(error).includes('private details'));
    assert.equal(attempts, 1);
  });

  it('keeps acknowledgement in the bot and returns the cover, review status and safe provider errors', async () => {
    const covers = new AiThumbnailService(worker, { temp: directory });
    let acknowledged = 0;
    const start = () => {
      const job = covers.start({
        title: 'Fé', date: '25 dezembro 2026', specialTag: 'Natal', signal,
        style: { ...defaultThumbnailStyle, template: 'special' },
        async acknowledge() { acknowledged++; }, async background() { return photo; },
      });
      assert.equal(job.status, 'started');
      return job.result;
    };
    assert.deepEqual(await start(), { status: 'ready', png, quality: 'below-target' });
    assert.equal(acknowledged, 1);
    services.covers = new AiThumbnailService({
      state: 'enabled', async generate() { throw new ThumbnailError('cli', 'authentication'); },
    }, { temp: directory });
    const failure = await start();
    assert.equal(failure.status, 'failed');
    assert.match(failure.message, /perdeu o acesso/);
  });

  it('streams a completed video into the bot job directory and preserves the invalid input type', async () => {
    const source = join(directory, 'audio');
    const image = join(directory, 'photo');
    const output = join(directory, 'output.mp4');
    await writeFile(source, audio);
    await writeFile(image, photo);
    assert.equal(await worker.createVideo(source, image, output, signal), 12.35);
    assert.equal(await readFile(output, 'utf8'), 'mp4');
    services.renderer.createVideo = async () => { throw new VideoInputError('photo', 'Outra foto'); };
    await assert.rejects(worker.createVideo(source, image, output, signal),
        error => error instanceof VideoInputError && error.input === 'photo' && error.message === 'Outra foto');
  });

  it('cancels the remote job when the bot aborts its request', async () => {
    const controller = new AbortController();
    let started!: () => void;
    const running = new Promise<void>(resolve => { started = resolve; });
    let stopped!: () => void;
    const cancelled = new Promise<void>(resolve => { stopped = resolve; });
    services.suggestions.transcript = async (_, remote) => {
      started();
      await new Promise<void>(resolve => remote.addEventListener('abort', () => resolve(), { once: true }));
      stopped();
      remote.throwIfAborted();
      return 'unexpected';
    };
    const job = worker.transcript(audio, controller.signal);
    await running;
    controller.abort();
    await assert.rejects(job, { name: 'AbortError' });
    await cancelled;
  });
});
