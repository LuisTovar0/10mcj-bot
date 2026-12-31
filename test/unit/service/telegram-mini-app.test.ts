import { serve, type Server } from 'bun';
import { afterEach, beforeEach, describe, it } from 'mocha';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, readdir, rm, stat } from 'node:fs/promises';
import { setTimeout as delay } from 'node:timers/promises';
import { emptyFile, uploadLimitBytes, uploadTooLarge } from '../../../src/service/media-limits';
import { MediaQueue } from '../../../src/service/media-worker/queue';
import { MeditationError } from '../../../src/service/meditations/meditation';
import { TelegramChatUnavailable, TelegramRejection } from '../../../src/service/telegram-bot/telegram-rejection';
import { createMiniAppRoutes } from '../../../src/service/telegram-mini-app/api';
import type { MiniAppJob } from '../../../src/service/telegram-mini-app/contracts';
import { maxUploadBytes } from '../../../src/service/telegram-mini-app/input';
import { MiniAppJobs, publicError } from '../../../src/service/telegram-mini-app/jobs';
import { launchData, miniAppFixture, testEditor, testRecord } from '../../support/mini-app';

describe('[Unit] Mini App workflow API', () => {
  let root: string;
  let fixture: ReturnType<typeof miniAppFixture>;
  let server: Server<undefined>;
  const fields = { url: 'https://youtu.be/example', title: 'Bom dia', subtitle: 'Descrição' };
  const paste = fields.url + '\n\n*Bom dia*\n_Descrição_';

  beforeEach(async () => {
    root = await mkdtemp('.mini-app-api-test-');
    fixture = miniAppFixture(root);
    server = serve({
      hostname: '127.0.0.1', port: 0, maxRequestBodySize: maxUploadBytes,
      routes: createMiniAppRoutes(fixture.services),
    });
  });
  afterEach(async () => {
    await server?.stop(true);
    await rm(root, { recursive: true, force: true });
  });

  function request(path: string, data?: object, options: {
    id?: number; auth?: string; key?: string; method?: string
  } = {}) {
    const headers = new Headers({
      authorization: options.auth ?? 'tma ' + launchData(options.id),
      'idempotency-key': options.key ?? randomUUID(),
    });
    let body;
    if (data instanceof FormData) body = data;
    else if (data) {
      headers.set('content-type', 'application/json');
      body = JSON.stringify(data);
    }
    return fetch(new URL('/mini-app/api/' + path, server.url), { method: options.method ?? 'POST', headers, body });
  }

  async function job(id: string, owner = testEditor) {
    for (let i = 0; i < 200; i++) {
      const current: MiniAppJob = await (await request('jobs/' + id, undefined, { id: owner, method: 'GET' })).json();
      if (current.state !== 'running' && current.delivery !== 'pending') return current;
      await delay(5);
    }
    throw new Error('Job did not finish');
  }

  it('uses the verified account and returns feature capabilities independently of bot command registration', async () => {
    const session = await request('session');
    assert.match(session.headers.get('cache-control')!, /no-store/);
    assert.deepEqual((await session.json()).capabilities, {
      previewAudio: true, publishChannel: true,
      meditations: true, suggestTags: true, createCover: true, createVideo: true,
    });
    const outside = await request('session', { user_id: testEditor }, { id: 17 });
    assert.equal((await outside.json()).capabilities.createVideo, false);
    assert.equal((await request('action', { id: 'pt_testar' })).status, 404);
    assert.equal((await request('meditations/audio', { date: testRecord.date }, { id: 17 })).status, 403);
  });

  it('accepts two 30 MB uploads in one request and rejects an oversized or empty file before starting work', async () => {
    const createVideo = fixture.services.media.createVideo;
    let calls = 0;
    fixture.services.media.createVideo = async (id, inputs, ...rest) => {
      calls++;
      assert.equal(inputs.audio.size, uploadLimitBytes);
      assert.equal(inputs.photo.size, uploadLimitBytes);
      return createVideo(id, inputs, ...rest);
    };

    const bytes = new Uint8Array(uploadLimitBytes + 1);
    const body = new FormData();
    body.set('audio', new Blob([ bytes ]), 'audio.mp3');
    body.set('photo', new Blob([ 'photo' ]), 'photo.jpg');
    const oversized = await request('video', body);
    assert.equal(oversized.status, 413);
    assert.deepEqual(await oversized.json(), { error: uploadTooLarge });

    body.set('audio', new Blob(), 'audio.mp3');
    const empty = await request('video', body);
    assert.equal(empty.status, 400);
    assert.deepEqual(await empty.json(), { error: emptyFile });
    assert.deepEqual(fixture.services.jobs.list(testEditor), []);

    const accepted = new Blob([ bytes.subarray(0, uploadLimitBytes) ]);
    body.set('audio', accepted, 'audio.mp3');
    body.set('photo', accepted, 'photo.jpg');
    const response = await request('video', body);
    assert.equal(response.status, 202);
    assert.equal((await job((await response.json()).id)).state, 'ready');
    assert.equal(calls, 1);
  });

  it('returns all four checks from the meditation list and date lookup', async () => {
    const results = await request('meditations/upcoming', undefined, { method: 'GET' });
    assert.deepEqual(await results.json(), [ testRecord ]);
    const match = await request('meditations/find', { date: testRecord.date });
    assert.deepEqual(await match.json(), testRecord);
  });

  it('chooses the cover template from the trimmed tag even when a client sends a previous template', async () => {
    const defaults = await (await request('cover/defaults', undefined, { method: 'GET' })).json();
    for (const tag of [ undefined, '   ', '  Advento  ' ]) {
      const body = new FormData();
      body.set('title', testRecord.title);
      body.set('date', testRecord.date);
      body.set('layout', defaults.layout);
      body.set('separatorColor', defaults.separatorColors.yellow);
      body.set('backgroundHash', defaults.backgroundHash);
      body.set('template', tag?.trim() ? 'regular' : 'special');
      if (tag !== undefined) body.set('specialTag', tag);
      const { id } = await (await request('cover', body)).json();
      assert.equal((await job(id)).state, 'ready');
    }
    assert.deepEqual(fixture.covers.map(({ style, specialTag }) => [ style.template, specialTag ]), [
      [ 'regular', null ], [ 'regular', null ], [ 'special', 'Advento' ],
    ]);
  });

  it('only serves the configured podcast label and meditation lookups to editors', async () => {
    const previous = process.env.PODCAST_LABEL;
    try {
      process.env.PODCAST_LABEL = '  Publicação áudio  ';
      const unauthorized = await request('session', undefined, { auth: '' });
      assert.equal(unauthorized.status, 401);
      assert.equal((await unauthorized.json()).podcastLabel, undefined);
      const member = await request('session', undefined, { id: 17 });
      assert.equal((await member.json()).podcastLabel, undefined);
      const upcoming = await request('meditations/upcoming', undefined, { id: 17, method: 'GET' });
      assert.equal(upcoming.status, 403);
      assert.equal((await request('meditations/find', { date: testRecord.date }, { auth: '' })).status, 401);
      const editor = await request('session');
      assert.equal((await editor.json()).podcastLabel, 'Publicação áudio');
      delete process.env.PODCAST_LABEL;
      assert.equal((await (await request('session')).json()).podcastLabel, 'Podcast');
    } finally {
      if (previous === undefined) delete process.env.PODCAST_LABEL;
      else process.env.PODCAST_LABEL = previous;
    }
  });

  it('rejects invalid launch data before looking up access and enforces admission on every known route', async () => {
    let calls = 0;
    fixture.services.lists.admission = async () => {
      calls++;
      return 'blocked';
    };
    const auth = 'tma ' + launchData();
    for (const invalid of [ '', auth.replace('editor', 'other'), auth + '&query_id=two',
      'tma ' + launchData(testEditor, 3601), 'tma ' + launchData(testEditor, -120), 'tma ' + launchData(-1) ]) {
      assert.equal((await request('session', {}, { auth: invalid })).status, 401);
    }
    assert.equal(calls, 0);
    for (const path of [ 'session', 'share', 'format', 'audio/preview', 'video', 'cover', 'publish', 'meditations/audio' ])
      assert.equal((await request(path)).status, 403);
    assert.equal((await request('jobs/missing/result', undefined, { method: 'GET' })).status, 403);
  });

  it('distinguishes unsupported methods from unknown paths before authenticating', async () => {
    for (const [ method, path, allow ] of [
      [ 'GET', 'session', 'POST' ],
      [ 'OPTIONS', 'cover/defaults/', 'GET' ],
      [ 'HEAD', 'jobs/id-with_parts', 'GET' ],
      [ 'POST', 'jobs/id-with_parts/result/?query=%20', 'GET' ],
      [ 'GET', 'jobs/id-with_parts/cancel', 'POST' ],
      [ 'GET', 'jobs/id-with_parts/retry-delivery', 'POST' ],
    ]) {
      const response = await request(path, undefined, { method, auth: '' });
      assert.equal(response.status, 405, method + ' ' + path);
      assert.equal(response.headers.get('allow'), allow, path);
      assert.equal(response.headers.get('cache-control'), 'private, no-store');
    }

    for (const path of [ '', 'unknown', 'session//', 'jobs/id/result/extra', 'jobs/%69d', 'jobs/a.b/cancel' ]) {
      const response = await request(path, undefined, { method: 'GET', auth: '' });
      assert.equal(response.status, 404, path);
      assert.deepEqual(await response.json(), { error: 'Pedido desconhecido.' }, path);
    }
    assert.equal((await request('session/?source=test')).status, 200);
  });

  it('matches pasted and structured previews, shares only the reviewed text, and bounds inputs', async () => {
    const formatted = await (await request('format', fields)).json();
    assert.deepEqual(await (await request('format', { text: paste })).json(), formatted);
    assert.equal((await request('share', { ...fields, telegram: 'obsolete preview' })).status, 409);
    assert.deepEqual(await (await request('share', {
      ...fields, telegram: formatted.telegram, user_id: 17,
    })).json(), { id: 'prepared-message' });
    assert.equal(fixture.sends[0].form.get('user_id'), String(testEditor));
    const message = JSON.parse(String(fixture.sends[0].form.get('result'))).input_message_content;
    assert.equal(message.message_text, formatted.telegram);
    assert.equal(message.parse_mode, 'Markdown');
    assert.equal((await request('format', { text: 'nothing' })).status, 400);
    assert.equal((await request('format', { text: 'x'.repeat(4097) })).status, 400);
    assert.equal((await request('format', { text: 'x'.repeat(33000) })).status, 413);
  });

  it('deduplicates concurrent retrievals and keeps the file available when the private copy fails', async () => {
    fixture.services.telegram.apiMethod = async () => { throw new TelegramRejection(); };
    let retrievals = 0;
    fixture.services.site.audio = async () => {
      retrievals++;
      return { title: 'Meditação', audio: new Blob([ 'mp3' ]) };
    };
    const key = randomUUID();
    const [ a, b ] = await Promise.all([ 1, 2 ].map(() => request('meditations/audio', { date: testRecord.date }, { key })));
    const { id } = await a.json();
    assert.equal((await b.json()).id, id);
    const done = await job(id);
    assert.equal(done.state, 'ready');
    assert.equal(done.delivery, 'failed');
    assert.equal(retrievals, 1);
    assert.equal(await (await request('jobs/' + id + '/result', undefined, { method: 'GET' })).text(), 'mp3');
    assert.equal((await request('video', undefined, { key })).status, 409);
    assert.equal((await request('jobs/' + id, undefined, { method: 'GET', id: 17 })).status, 404);
    fixture.services.lists.canEditUser = async () => false;
    assert.equal((await request('jobs/' + id + '/result', undefined, { method: 'GET' })).status, 403);
    assert.deepEqual((await (await request('session')).json()).jobs, []);
  });

  it('checks authorization again before sending an audio result', async () => {
    fixture.services.site.audio = async () => {
      fixture.services.lists.canEditUser = async () => false;
      return { title: 'private', audio: new Blob([ 'mp3' ]) };
    };
    const { id } = await (await request('meditations/audio', { date: testRecord.date })).json();
    const entry = fixture.services.jobs.find(testEditor, id);
    while (!entry.view.expiresAt) await delay(2);
    assert.equal(entry.view.state, 'failed');
    assert.equal(entry.view.artifact, undefined);
    assert.equal(fixture.sends.length, 0);
  });

  it('distinguishes video interruption, timeout and missing tools without exposing subprocess details', async () => {
    const secret = 'private-input-and-command';
    const warnings: string[] = [];
    const warn = console.warn;
    try {
      console.warn = line => warnings.push(line);
      for (const [ error, message ] of [
        [ Object.assign(new Error(secret), { signal: 'SIGKILL' }), /interrompeu a criação do vídeo/ ],
        [ new DOMException(secret, 'TimeoutError'), /20 minutos/ ],
        [ Object.assign(new Error(secret), { code: 'ENOENT' }), /ferramenta/ ],
        [ new Error(secret), /criar o vídeo/ ],
      ] as const) {
        const { id } = fixture.services.jobs.start(testEditor, 'video', randomUUID(), async () => { throw error; });
        const failed = await job(id);
        assert.equal(failed.state, 'failed');
        assert.match(failed.error!, message);
        assert.ok(!failed.error!.includes(secret));
      }
      assert.match(publicError(new Error(secret), 'transcript'), /transcrição/);
      assert.match(publicError(new Error(secret), 'image'), /capa/);
      assert.ok(warnings.every(line => !line.includes(secret)));
    } finally {
      console.warn = warn;
    }
  });

  it('retries the private copy of the same video once even when requests arrive together', async () => {
    let attempts = 0;
    let resume!: () => void;
    const waiting = new Promise<void>(resolve => { resume = resolve; });
    const send = fixture.services.telegram.apiMethod;
    fixture.services.telegram.apiMethod = async (...args) => {
      if (++attempts === 1) throw new TelegramChatUnavailable();
      await waiting;
      await send(...args);
    };
    const form = new FormData();
    form.set('audio', new Blob([ 'audio' ]), 'meditacao.mp3');
    form.set('photo', new Blob([ 'photo' ]), 'foto.jpg');
    const { id } = await (await request('video', form)).json();
    const ready = await job(id);
    assert.equal(ready.state, 'ready');
    assert.equal(ready.delivery, 'chat-unavailable');
    const file = await request('jobs/' + id + '/result', undefined, { method: 'GET' });
    assert.equal(file.headers.get('content-type'), 'video/mp4');
    const video = await file.arrayBuffer();
    assert.ok(video.byteLength > 0);

    const retry = 'jobs/' + id + '/retry-delivery';
    assert.equal((await request(retry, undefined, { id: 17 })).status, 404);
    const canEdit = fixture.services.lists.canEditUser;
    fixture.services.lists.canEditUser = async () => false;
    assert.equal((await request(retry)).status, 403);
    fixture.services.lists.canEditUser = canEdit;
    try {
      const retries = await Promise.all([ request(retry), request(retry) ]);
      for (const response of retries) assert.equal((await response.json()).delivery, 'pending');
    } finally {
      resume();
    }
    assert.equal((await job(id)).delivery, 'sent');
    assert.equal((await (await request(retry)).json()).delivery, 'sent');
    assert.equal(attempts, 2);
    assert.equal(fixture.services.jobs.list(testEditor).length, 1);
    assert.equal(fixture.sends[0].method, 'sendVideo');
    assert.equal(fixture.sends[0].form.get('chat_id'), String(testEditor));
    const sent = (await new Response(fixture.sends[0].form).formData()).get('video') as File;
    assert.equal(sent.name, 'meditacao.mp4');
    assert.deepEqual(await sent.arrayBuffer(), video);
  });

  it('does not retry a video after Telegram loses the delivery response', async () => {
    let attempts = 0;
    fixture.services.telegram.apiMethod = async () => {
      attempts++;
      throw new Error('Telegram sendVideo request failed.');
    };
    const form = new FormData();
    form.set('audio', new Blob([ 'audio' ]), 'meditacao.mp3');
    form.set('photo', new Blob([ 'photo' ]), 'foto.jpg');
    const { id } = await (await request('video', form)).json();
    assert.equal((await job(id)).delivery, 'uncertain');
    assert.equal((await request('jobs/' + id + '/retry-delivery')).status, 409);
    assert.equal(attempts, 1);
  });

  it('reports an uncertain external write without dispatching a repeated confirmation', async () => {
    let calls = 0;
    fixture.services.site.replaceImage = async () => {
      calls++;
      throw new MeditationError('uncertain');
    };
    const data = new FormData();
    data.set('record', JSON.stringify(testRecord));
    data.set('photo', new Blob([ 'photo' ]), 'photo.jpg');
    const key = randomUUID();
    const { id } = await (await request('meditations/image', data, { key })).json();
    assert.equal((await job(id)).state, 'uncertain');
    assert.equal((await (await request('meditations/image', data, { key })).json()).id, id);
    assert.equal(calls, 1);
  });

  it('reserves temporary storage before starting a media job', async () => {
    fixture.services.jobs = new MiniAppJobs(root, Date.now, 1024);
    const response = await request('meditations/audio', { date: testRecord.date });
    assert.equal(response.status, 429);
    assert.deepEqual(fixture.services.jobs.list(testEditor), []);
  });

  it('admits two heavy jobs per owner and six overall, and releases only the cancelled slot', async () => {
    const jobs = fixture.services.jobs;
    const start = (owner: number, kind: 'cover' | 'meditations/suggest') =>
        jobs.start(owner, kind, randomUUID(), async (_, signal) => {
          signal.throwIfAborted();
          return new Promise<never>((_, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true }));
        });
    const first = start(testEditor, 'cover');
    const other = start(testEditor, 'meditations/suggest');
    assert.throws(() => start(testEditor, 'cover'), { status: 429, message: /duas tarefas/ });
    for (const owner of [ 11, 12, 13, 14 ]) start(owner, 'cover');
    assert.throws(() => start(15, 'cover'), { status: 429, message: /seis tarefas/ });
    assert.throws(() => jobs.cancel(11, first.id), { status: 404 });
    jobs.cancel(testEditor, first.id);
    assert.equal((await job(first.id)).state, 'cancelled');
    assert.equal(other.state, 'running');
    assert.equal(start(15, 'cover').state, 'running');
    for (const owner of [ testEditor, 11, 12, 13, 14, 15 ]) {
      for (const item of jobs.list(owner)) jobs.cancel(owner, item.id);
    }
    await job(other.id);
  });

  it('checks capacity before a video delivery retry and preserves the retry when busy', async () => {
    const { jobs } = fixture.services;
    let attempts = 0;
    const video = jobs.start(testEditor, 'video', randomUUID(), async () => ({
      deliver: async () => { if (!attempts++) throw new TelegramChatUnavailable(); },
    }));
    assert.equal((await job(video.id)).delivery, 'chat-unavailable');
    const hold = Promise.withResolvers<void>();
    const covers = [ 1, 2 ].map(() => jobs.start(testEditor, 'cover', randomUUID(), async () => {
      await hold.promise;
      return {};
    }));
    try {
      assert.throws(() => jobs.retryDelivery(testEditor, video.id), { status: 429 });
      assert.equal(attempts, 1);
    } finally {
      hold.resolve();
      await Promise.all(covers.map(item => job(item.id)));
    }
    jobs.retryDelivery(testEditor, video.id);
    assert.equal((await job(video.id)).delivery, 'sent');
    assert.equal(attempts, 2);
  });

  it('reserves two direct slots at six heavy jobs and counts pending deliveries by their original kind', async () => {
    const { jobs } = fixture.services;
    fixture.services.lists.canEditUser = async () => true;
    const hold = Promise.withResolvers<void>();
    const delivering = Promise.withResolvers<void>();
    const pending = jobs.start(testEditor, 'video', randomUUID(), async () => ({
      deliver: async () => {
        delivering.resolve();
        await hold.promise;
      },
    }));
    await delivering.promise;
    const start = (owner: number, kind: MiniAppJob['kind']) => jobs.start(owner, kind, randomUUID(), async () => {
      await hold.promise;
      return {};
    });
    try {
      assert.equal(pending.delivery, 'pending');
      start(testEditor, 'cover');
      assert.throws(() => start(testEditor, 'video'), { status: 429, message: /duas tarefas/ });
      for (const owner of [ 11, 12, 13, 14 ]) start(owner, 'video');
      assert.throws(() => start(15, 'meditations/suggest'), { status: 429, message: /seis tarefas/ });
      assert.equal(start(testEditor, 'audio/preview').state, 'running');
      assert.throws(() => start(testEditor, 'publish'), { status: 429, message: /três tarefas/ });
      assert.equal(start(15, 'meditations/audio').state, 'running');
      assert.throws(() => start(16, 'meditations/create'), { status: 429, message: /oito tarefas/ });
    } finally {
      hold.resolve();
      for (const owner of [ testEditor, 11, 12, 13, 14, 15 ]) {
        for (const item of jobs.list(owner)) {
          assert.equal((await job(item.id, owner)).state, 'ready');
        }
      }
    }
  });

  it('runs a cover and an audio preview during video rendering and shares the cover queue with publisher requests', async () => {
    const { jobs } = fixture.services;
    const hold = Promise.withResolvers<void>();
    const rendering = Promise.withResolvers<void>();
    const generating = Promise.withResolvers<void>();
    const video = jobs.start(testEditor, 'video', randomUUID(), async () => {
      rendering.resolve();
      await hold.promise;
      return {};
    });
    await rendering.promise;
    const cover = jobs.start(testEditor, 'cover', randomUUID(), async () => {
      generating.resolve();
      await hold.promise;
      return {};
    });
    const progress: { queuePosition?: number } = {};
    let started = false;
    const next = jobs.runMedia('cover', new AbortController().signal, progress, async () => { started = true; });
    try {
      assert.equal(cover.queuePosition, undefined);
      await generating.promise;
      const preview = jobs.start(testEditor, 'audio/preview', randomUUID(), async () => ({}));
      assert.equal((await job(preview.id)).state, 'ready');
      assert.equal(video.state, 'running');
      assert.equal(cover.state, 'running');
      assert.equal(progress.queuePosition, 1);
      assert.equal(started, false);
    } finally {
      hold.resolve();
      await Promise.all([ next, job(video.id), job(cover.id) ]);
    }
    assert.equal(started, true);
    assert.equal(progress.queuePosition, undefined);
  });

  it('stages queued uploads, tracks positions across owners and skips cancelled work before rendering', async () => {
    const { jobs, media } = fixture.services;
    const hold = Promise.withResolvers<void>();
    const first = jobs.start(10, 'video', randomUUID(), async () => {
      await hold.promise;
      return {};
    });
    const renders: string[] = [];
    const create = media.createVideo;
    media.createVideo = async (owner, inputs, ...rest) => {
      renders.push(await inputs.audio.text());
      assert.equal(inputs.audio.type, 'audio/mpeg');
      assert.equal(await inputs.photo.text(), 'image');
      return create(owner, inputs, ...rest);
    };
    const upload = async (audio: string, key: string) => {
      const body = new FormData();
      body.set('audio', new Blob([ audio ], { type: 'audio/mpeg' }), 'audio.mp3');
      body.set('photo', new Blob([ 'image' ]), 'photo.jpg');
      return (await request('video', body, { key })).json() as Promise<MiniAppJob>;
    };
    const waiting = async () => (await readdir(root)).filter(name => name.startsWith('waiting-'));
    const key = randomUUID();
    try {
      const second = await upload('skip', key);
      assert.equal(second.queuePosition, 1);
      assert.equal((await upload('skip', key)).id, second.id);
      const third = await upload('keep', randomUUID());
      assert.equal(third.queuePosition, 2);
      assert.equal(third.cancellable, true);
      for (let i = 0; i < 100 && (await waiting()).length !== 2; i++) await delay(5);
      assert.equal((await waiting()).length, 2);
      await request('jobs/' + second.id + '/cancel');
      assert.equal((await job(second.id)).state, 'cancelled');
      assert.equal(jobs.find(testEditor, third.id).view.queuePosition, 1);
      assert.equal(first.state, 'running');
      assert.deepEqual(renders, []);
      hold.resolve();
      const done = await job(third.id);
      assert.equal(done.state, 'ready', done.error);
      assert.equal(done.queuePosition, undefined);
      assert.deepEqual(renders, [ 'keep' ]);
      assert.deepEqual(await waiting(), []);
    } finally {
      hold.resolve();
    }
  });

  it('releases the media slot and staged audio before a suggestion waits for text generation', async () => {
    const { jobs, site } = fixture.services;
    const hold = Promise.withResolvers<void>();
    const waiting = Promise.withResolvers<void>();
    const text = new MediaQueue();
    const releaseText = Promise.withResolvers<void>();
    const otherText = text.run(new AbortController().signal, () => releaseText.promise);
    const first = jobs.start(10, 'video', randomUUID(), async () => {
      await hold.promise;
      return {};
    });
    site.transcript = async audio => {
      assert.equal(await audio.text(), 'audio');
      return 'Fé';
    };
    site.suggest = async (transcript, signal, request) => {
      assert.equal(transcript, 'Fé');
      assert.ok(request);
      assert.equal(request.progress.queuePosition, undefined);
      const tags = text.run(signal, async () => [ 'Fé' ], request.progress);
      waiting.resolve();
      return tags;
    };
    const form = new FormData();
    form.set('audio', new Blob([ 'audio' ]), 'meditation.mp3');
    const suggestion: MiniAppJob = await (await request('meditations/suggest', form)).json();
    assert.equal(suggestion.queuePosition, 1);
    const video = jobs.start(testEditor, 'video', randomUUID(), async () => ({}));
    assert.equal(video.queuePosition, 2);
    hold.resolve();
    await waiting.promise;
    assert.equal((await job(video.id)).state, 'ready');
    assert.equal(first.state, 'ready');
    assert.equal((await readdir(root)).some(name => name.startsWith('waiting-')), false);
    assert.equal(jobs.find(testEditor, suggestion.id).view.queuePosition, 1);
    jobs.cancel(testEditor, suggestion.id);
    const cancelled = await job(suggestion.id);
    assert.equal(cancelled.state, 'cancelled');
    assert.equal(cancelled.queuePosition, undefined);
    releaseText.resolve();
    await otherText;
  });

  it('cancels the owner’s job and expires temporary files after an hour', async () => {
    let now = Date.now();
    fixture.services.jobs = new MiniAppJobs(root, () => now);
    fixture.services.site.suggest = async (_, signal) => {
      signal.throwIfAborted();
      return new Promise((_, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true }));
    };
    const form = new FormData();
    form.set('audio', new Blob([ 'audio' ]), 'meditation.mp3');
    const { id } = await (await request('meditations/suggest', form)).json();
    await request('jobs/' + id + '/cancel');
    assert.equal((await job(id)).state, 'cancelled');
    const result = await (await request('meditations/audio', { date: testRecord.date })).json();
    await job(result.id);
    const file = fixture.services.jobs.find(testEditor, result.id).output!.file!.path;
    now += 60 * 60_000 + 1;
    assert.equal((await request('jobs/' + result.id + '/result', undefined, { method: 'GET' })).status, 404);
    for (let i = 0; i < 50 && await stat(file).catch(() => undefined); i++) await delay(5);
    await assert.rejects(stat(file), { code: 'ENOENT' });
  });
});
