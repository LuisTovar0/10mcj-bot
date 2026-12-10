import { afterEach, beforeEach, describe, it } from 'mocha';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm, stat } from 'node:fs/promises';
import { setTimeout as delay } from 'node:timers/promises';
import { handleMiniAppApi } from '../../../src/service/telegram-mini-app/api';
import type { MiniAppJob } from '../../../src/service/telegram-mini-app/contracts';
import { MiniAppJobs } from '../../../src/service/telegram-mini-app/jobs';
import { MeditationError } from '../../../src/service/meditations/meditation';
import { TelegramRejection } from '../../../src/service/telegram-bot/telegram-rejection';
import { launchData, miniAppFixture, testEditor, testRecord } from '../../support/mini-app';

describe('[Unit] Mini App workflow API', () => {
  let root: string;
  let fixture: ReturnType<typeof miniAppFixture>;
  const fields = { url: 'https://youtu.be/example', title: 'Bom dia', subtitle: 'Descrição' };
  const paste = fields.url + '\n\n*Bom dia*\n_Descrição_';

  beforeEach(async () => { root = await mkdtemp('.mini-app-api-test-'); fixture = miniAppFixture(root); });
  afterEach(async () => { await rm(root, { recursive: true, force: true }); });

  function request(path: string, data?: object, options: { id?: number; auth?: string; key?: string; method?: string } = {}) {
    const headers = new Headers({ authorization: options.auth ?? 'tma ' + launchData(options.id),
      'idempotency-key': options.key ?? randomUUID() });
    let body;
    if (data instanceof FormData) body = data;
    else if (data) { headers.set('content-type', 'application/json'); body = JSON.stringify(data); }
    return handleMiniAppApi(new Request('https://test.invalid/mini-app/api/' + path,
        { method: options.method ?? 'POST', headers, body }), fixture.services);
  }
  async function job(id: string) {
    for (let i = 0; i < 200; i++) {
      const current: MiniAppJob = await (await request('jobs/' + id, undefined, { method: 'GET' })).json();
      if (current.state !== 'running' && current.delivery !== 'pending') return current;
      await delay(5);
    }
    throw new Error('Job did not finish');
  }

  it('uses the verified account and returns feature capabilities independently of bot command registration', async () => {
    const session = await request('session');
    assert.match(session.headers.get('cache-control')!, /no-store/);
    assert.deepEqual((await session.json()).capabilities, { previewAudio: true, publishChannel: true,
      meditations: true, suggestTags: true, createCover: true, createVideo: true });
    const outside = await request('session', { user_id: testEditor }, { id: 17 });
    assert.equal((await outside.json()).capabilities.createVideo, false);
    assert.equal((await request('action', { id: 'pt_testar' })).status, 404);
    assert.equal((await request('meditations/audio', { date: testRecord.date }, { id: 17 })).status, 403);
  });

  it('rejects invalid launch data before looking up access and enforces admission on every known route', async () => {
    let calls = 0;
    fixture.services.lists.admission = async () => { calls++; return 'blocked'; };
    const auth = 'tma ' + launchData();
    for (const invalid of ['', auth.replace('editor', 'other'), auth + '&query_id=two',
      'tma ' + launchData(testEditor, 3601), 'tma ' + launchData(testEditor, -120), 'tma ' + launchData(-1)]) {
      assert.equal((await request('session', {}, { auth: invalid })).status, 401);
    }
    assert.equal(calls, 0);
    for (const path of ['session', 'share', 'format', 'audio/preview', 'video', 'cover', 'publish', 'meditations/audio'])
      assert.equal((await request(path)).status, 403);
    assert.equal((await request('jobs/missing/result', undefined, { method: 'GET' })).status, 403);
  });

  it('matches pasted and structured previews, shares only the reviewed text, and bounds inputs', async () => {
    const formatted = await (await request('format', fields)).json();
    assert.deepEqual(await (await request('format', { text: paste })).json(), formatted);
    assert.equal((await request('share', { ...fields, telegram: 'obsolete preview' })).status, 409);
    assert.deepEqual(await (await request('share', { ...fields, telegram: formatted.telegram, user_id: 17 })).json(), { id: 'prepared-message' });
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
      return { title: 'Meditação', audio: new Blob(['mp3']) };
    };
    const key = randomUUID();
    const [a, b] = await Promise.all([1, 2].map(() => request('meditations/audio', { date: testRecord.date }, { key })));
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
      return { title: 'private', audio: new Blob(['mp3']) };
    };
    const { id } = await (await request('meditations/audio', { date: testRecord.date })).json();
    const entry = fixture.services.jobs.find(testEditor, id);
    while (!entry.view.expiresAt) await delay(2);
    assert.equal(entry.view.state, 'failed');
    assert.equal(entry.view.artifact, undefined);
    assert.equal(fixture.sends.length, 0);
  });

  it('reports an uncertain external write without dispatching a repeated confirmation', async () => {
    let calls = 0;
    fixture.services.site.replaceImage = async () => { calls++; throw new MeditationError('uncertain'); };
    const data = new FormData();
    data.set('record', JSON.stringify(testRecord));
    data.set('photo', new Blob(['photo']), 'photo.jpg');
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

  it('cancels the owner’s job and expires temporary files after an hour', async () => {
    let now = Date.now();
    fixture.services.jobs = new MiniAppJobs(root, () => now);
    fixture.services.site.suggest = async (_, signal) => {
      signal.throwIfAborted();
      return new Promise((_, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true }));
    };
    const form = new FormData();
    form.set('audio', new Blob(['audio']), 'meditation.mp3');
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
