import { describe, it } from 'mocha';
import assert from 'node:assert/strict';
import { chromium } from 'playwright';
import { TagSuggestions } from '../../../src/service/meditations/media';
import {
  configuredPodcastProvider, PodcastClient, podcastSchedule, submitPodcastLogin,
} from '../../../src/service/meditations/podcast';
import { MeditationSite } from '../../../src/service/meditations/site';
import { MeditationWorkflows } from '../../../src/service/meditations/workflows';
import { readVideoPage, type VideoSnapshot, YoutubeCatalog } from '../../../src/service/meditations/youtube';

const record = { id: 'm1', date: '2026-12-09', title: 'Graça original', author: 'João' };
const youtubeTitle = '10 Minutos com Jesus. Graça original (09-12-26)';

describe('Meditation publication checks', () => {
  it('requires the complete Portuguese title and exact date in a video', async () => {
    const catalog = new YoutubeCatalog(async function* () {
      yield readVideoPage([
        { richItemRenderer: { content: { lockupViewModel: { contentType: 'LOCKUP_CONTENT_TYPE_PLAYLIST' } } } },
        {
          richItemRenderer: {
            content: {
              videoRenderer: {
                videoId: 'BHr1L2lTItM', title: { simpleText: youtubeTitle.toUpperCase().normalize('NFD') },
              },
            },
          },
        },
        {
          richItemRenderer: {
            content: {
              videoRenderer: {
                videoId: 'cV1BCnk05_M', title: { simpleText: '10 Minutos con Jesús. Gracia original (09-12-26)' },
              },
            },
          },
        },
      ]);
    }, { load: async () => undefined, save: async () => {} });
    assert.deepEqual(await catalog.check([
      record, { ...record, date: '2026-12-08' }, { ...record, title: 'Graça original em família' },
    ]), [ true, false, false ]);
    assert.throws(() => readVideoPage([ {} ]), /Unexpected YouTube video entry/);
  });

  it('confirms observed videos during pagination and persists the archive only when complete', async () => {
    const more = Promise.withResolvers<void>();
    const saved = Promise.withResolvers<VideoSnapshot>();
    const catalog = new YoutubeCatalog(async function* () {
      yield { videos: [ { id: 'BHr1L2lTItM', title: youtubeTitle } ], next: 'page 2' };
      await more.promise;
      yield { videos: [ { id: 'cV1BCnk05_M', title: 'Anseio (07-12-26)' } ] };
    }, { load: async () => undefined, save: async snapshot => { saved.resolve(snapshot); } });
    const missing = { ...record, date: '2026-12-13' };
    assert.deepEqual(await catalog.check([ record, missing ]), [ true, null ]);
    more.resolve();
    assert.equal((await saved.promise).videos.length, 2);
    assert.deepEqual(await catalog.check([ record, missing ]), [ true, false ]);
  });

  it('signs in with a late consent prompt while unrelated scripts are still loading', async function () {
    this.timeout(15_000);
    const creator = 'https://creator.example.test';
    const api = 'https://api.example.test';
    const browser = await chromium.launch();
    const background = Promise.withResolvers<void>();
    try {
      const page = await browser.newPage();
      let submitted: string | null = null;
      await page.route('**/*', async route => {
        const request = route.request();
        if (request.url() === creator + '/') return route.fulfill({
          contentType: 'text/html',
          body: `<script defer src="/background.js"></script>
            <button onclick="document.querySelector('form').hidden = false; document.querySelector('aside').hidden = false">Entrar</button>
            <form hidden onsubmit="event.preventDefault(); fetch('${ api }/v1/authentication/login',
              {method: 'POST', body: new URLSearchParams(new FormData(this))})">
              <label>Email<input name="email"></label>
              <input name="password" type="password">
              <button>Entrar</button>
            </form>
            <aside hidden style="position:fixed;inset:0">
              <button onclick="this.parentNode.remove()">Aceptar y cerrar</button>
            </aside>`,
        });
        if (request.url() === creator + '/background.js') {
          await background.promise;
          return route.fulfill({ contentType: 'text/javascript', body: '' });
        }
        if (request.url() === api + '/v1/authentication/login') {
          submitted = request.postData();
          return route.fulfill({
            headers: { 'Access-Control-Allow-Origin': creator }, json: { data: 'test.jwt.value' },
          });
        }
        return route.abort();
      });
      const token = await submitPodcastLogin(page, creator, api, 'fixture@example.test', 'fixture-password');
      assert.equal(token, 'test.jwt.value');
      assert.equal(submitted, 'email=fixture%40example.test&password=fixture-password');
    } finally {
      background.resolve();
      await browser.close();
    }
  });

  it('uses the configured program and counts published and scheduled episodes', async () => {
    const episode = {
      programId: 123, title: '9-12-2026 Graça original', status: 'ACTIVE', type: 'PUBLIC', visible: true,
    };
    const episodes = [
      episode,
      { ...episode, title: '10-12-2026 Graça original', status: 'SCHEDULED', visible: false },
      { ...episode, title: '11-12-2026 Graça original', type: 'PRIVATE' },
    ];
    const client = new PodcastClient('https://api.example.test', '123', async () => 'token', async (url, options) => {
      assert.equal(url.origin, 'https://api.example.test');
      assert.deepEqual(JSON.parse(url.searchParams.get('filters')!), {
        program: { eq: '123' }, name: { ct: record.title },
      });
      assert.equal(new Headers(options.headers).get('authorization'), 'Bearer token');
      return Response.json({ data: { total: episodes.length, items: episodes } });
    });
    assert.deepEqual(await client.check([ record, ...[ '10', '11', '12' ].map(day => ({
          ...record, date: '2026-12-' + day,
        })) ]),
        [ true, true, false, false ]);
  });

  it('handles the creator email challenge once and only releases episode checks after verification', async function () {
    this.timeout(15_000);
    const creator = 'https://creator.example.test';
    const api = 'https://api.example.test';
    const challenge = 'private-provider-challenge';
    let signIns = 0;
    let submissions = 0;
    let lookups = 0;
    const browser = await chromium.launch();
    try {
      const page = await browser.newPage();
      await page.route('**/*', route => {
        if (route.request().url() === creator + '/') return route.fulfill({
          contentType: 'text/html',
          body: `<button>Entrar</button><label>Email<input></label><input type="password">
            <button onclick="fetch('${ api }/v1/authentication/login',{method:'POST'})">Entrar</button>`,
        });
        if (route.request().url() === api + '/v1/authentication/login') return route.fulfill({
          headers: { 'Access-Control-Allow-Origin': creator },
          json: { data: { twoFactorRequired: true, challenge, expiresIn: 300, codeLength: 6 } },
        });
        return route.abort();
      });
      const client = new PodcastClient(api, '123', () => {
        signIns++;
        return submitPodcastLogin(page, creator, api, 'fixture@example.test', 'fixture-password');
      }, async (url, options) => {
        if (url.pathname === '/v1/authentication/login/two-factor') {
          submissions++;
          assert.equal(options.method, 'POST');
          assert.equal(options.redirect, 'error');
          assert.equal(new Headers(options.headers).has('authorization'), false);
          const code = submissions === 1 ? 'BAD123' : 'ABC012';
          assert.deepEqual(JSON.parse(String(options.body)), { challenge, code, app: 'podcasters' });
          if (submissions === 1) return new Response('private provider error', { status: 401 });
          return Response.json({ data: 'test.jwt.value' });
        }
        assert.equal(url.pathname, '/v1/private/audios');
        assert.equal(new Headers(options.headers).get('authorization'), 'Bearer test.jwt.value');
        lookups++;
        return Response.json({ data: { total: 0, items: [] } });
      });
      const start = Date.now();
      assert.deepEqual(await Promise.all([ client.check([ record ]), client.dateOccupied(record.date) ]), [ [ null ], null ]);
      const pending = client.verification!;
      assert.deepEqual(pending, { codeLength: 6, expiresAt: pending.expiresAt });
      assert.ok(pending.expiresAt >= start + 300_000 && pending.expiresAt <= Date.now() + 300_000);
      const site = new MeditationSite({ url: 'https://example.test', username: 'test', password: 'test' });
      site.findWithAssets = async () => ({ ...record, assets: { image: false, audio: true } });
      const workflow = new MeditationWorkflows(site, new TagSuggestions(), { check: async () => [ true ] }, client);
      assert.deepEqual(await workflow.find(record.date), {
        ...record, status: { image: false, audio: true, youtube: true, podcast: null }, podcastVerification: pending,
      });
      assert.equal(await client.dateOccupied(record.date), null);
      assert.equal(signIns, 1);
      await assert.rejects(client.verify('abc012', pending.expiresAt - 1), { status: 409 });
      await assert.rejects(client.verify('bad!', pending.expiresAt), { status: 400 });
      assert.equal(submissions, 0);
      await assert.rejects(client.verify('bad123', pending.expiresAt), { status: 400, message: /recusou o código/ });
      assert.equal(await client.dateOccupied(record.date), null);
      assert.equal(lookups, 0);
      const verified = client.verify('abc012', pending.expiresAt);
      await assert.rejects(client.verify('abc012', pending.expiresAt), { status: 409 });
      await verified;
      assert.equal(client.verification, undefined);
      assert.equal(await client.dateOccupied(record.date), false);
      assert.deepEqual(await client.check([ record ]), [ false ]);
      assert.equal(lookups, 2);
      assert.equal(submissions, 2);
      assert.equal(signIns, 1);
    } finally {
      await browser.close();
    }
  });

  it('does not send an expired code and refreshes the login on the next lookup', async () => {
    let signIns = 0;
    const client = new PodcastClient('https://api.example.test', '123', async () => ({
      challenge: 'challenge-' + ++signIns, codeLength: 6, expiresAt: signIns === 1 ? 1 : Date.now() + 300_000,
    }), async () => { throw new Error('Unexpected request'); });
    assert.deepEqual(await client.check([ record ]), [ null ]);
    await assert.rejects(client.verify('ABC123', 1), { status: 409 });
    assert.equal(await client.dateOccupied(record.date), null);
    assert.equal(signIns, 2);
    assert.ok(client.verification!.expiresAt > Date.now());
  });

  it('explains provider failures during publication checks without exposing details or marking the date free', async () => {
    const unavailable = new PodcastClient('https://api.example.test', '123', async () => {
      throw new Error('private form and credentials');
    });
    await assert.rejects(unavailable.check([ record ]), { status: 502, message: /iniciar sessão/ });
    await assert.rejects(unavailable.dateOccupied(record.date), { status: 502, message: /iniciar sessão/ });
    for (const [ status, message ] of [ [ 403, /conta/ ], [ 429, /limite/ ] ] as const) {
      const client = new PodcastClient('https://api.example.test', '123', async () => 'token',
          async () => new Response('private API response', { status }));
      assert.deepEqual(await client.check([ record ]), [ null ]);
      await assert.rejects(client.dateOccupied(record.date), { status: 502, message });
    }
  });

  it('renews an expired podcast session once for concurrent lookups', async () => {
    let signIns = 0;
    const client = new PodcastClient('https://api.example.test', '123', async () => 'token' + ++signIns,
        async (_url, options) => new Headers(options.headers).get('authorization') === 'Bearer token1'
            ? new Response(null, { status: 401 })
            : Response.json({ data: { total: 0, items: [] } }));
    assert.deepEqual(await client.check([ record, record ]), [ false, false ]);
    assert.equal(signIns, 2);
  });

  it('leaves podcast results unknown when configuration or the API response is invalid', async () => {
    assert.deepEqual(await configuredPodcastProvider({}).check([]), []);
    await assert.rejects(configuredPodcastProvider({}).check([ record ]), { status: 503, message: /configurada/ });
    const config = {
      PODCAST_CREATOR_URL: 'https://creator.example.test/',
      PODCAST_API_URL: 'https://api.example.test',
      PODCAST_PROGRAM_ID: '123',
      PODCAST_EMAIL: 'fixture@example.test',
      PODCAST_PASSWORD: 'fixture-password',
    };
    for (const invalid of [
      { PODCAST_PROGRAM_ID: 'x' },
      { PODCAST_API_URL: 'http://api.example.test' },
      { PODCAST_API_URL: 'https://api.example.test/path' },
      { PODCAST_CREATOR_URL: 'https://user@creator.example.test' },
    ]) {
      await assert.rejects(configuredPodcastProvider({ ...config, ...invalid }).check([ record ]), { status: 503 });
    }
    const client = new PodcastClient(config.PODCAST_API_URL, '123', async () => 'token',
        async () => Response.json({ data: { total: 3, items: [] } }));
    assert.deepEqual(await client.check([ record ]), [ null ]);
  });

  it('returns the other results when one publication provider is unavailable', async () => {
    const site = new MeditationSite({ url: 'https://example.test', username: 'test', password: 'test' });
    site.findWithAssets = async () => ({ ...record, assets: { image: false, audio: true } });
    const workflow = new MeditationWorkflows(site, new TagSuggestions(), { check: async () => [ true ] },
        { check: async () => { throw new Error('test outage'); } });
    assert.deepEqual(await workflow.find(record.date), {
      ...record, status: { image: false, audio: true, youtube: true, podcast: null },
      podcastNotice: 'Não foi possível verificar os episódios do podcast.',
    });
  });
});

describe('Podcast publishing', () => {
  it('uses the Lisbon release instant and the strict two-hour boundary in both seasons', () => {
    assert.equal(podcastSchedule('2026-07-14', Date.parse('2026-07-13T20:59:59Z')), '2026-07-13T23:00:00.000Z');
    assert.equal(podcastSchedule('2026-07-14', Date.parse('2026-07-13T21:00:00Z')), undefined);
    assert.equal(podcastSchedule('2026-12-14', Date.parse('2026-12-13T21:59:59Z')), '2026-12-14T00:00:00.000Z');
    assert.equal(podcastSchedule('2026-12-14', Date.parse('2026-12-14T10:00:00Z')), undefined);
  });

  it('matches date-only duplicates in both title formats including scheduled episodes', async () => {
    const episodes = [
      { programId: 123, title: '9-2-2026 Outro título', status: 'ACTIVE', type: 'PUBLIC', visible: true },
      { programId: 123, title: '10-02-26 Novo título', status: 'SCHEDULED', type: 'PUBLIC', visible: false },
      { programId: 123, title: '12-02-26 Em preparação', status: 'CONVERTING', type: 'PUBLIC', visible: false },
      { programId: 123, title: '13-02-26 Outro', status: 'WAITING', type: 'PUBLIC', visible: false },
    ];
    const client = new PodcastClient('https://api.example.test', '123', async () => 'token', async url => {
      assert.deepEqual(JSON.parse(url.searchParams.get('filters')!), { program: { eq: '123' } });
      return Response.json({ data: { total: episodes.length, items: episodes } });
    });
    assert.equal(await client.dateOccupied('2026-02-09'), true);
    assert.equal(await client.dateOccupied('2026-02-10'), true);
    assert.equal(await client.dateOccupied('2026-02-11'), false);
    assert.equal(await client.dateOccupied('2026-02-12'), true);
    assert.equal(await client.dateOccupied('2026-02-13'), true);
  });

  it('checks the entire program for a free date and rejects a repeated or incomplete page', async () => {
    const episodes = Array.from({ length: 2195 }, (_, index) => ({
      id: index + 1, programId: 123, title: 'Arquivo', status: 'ACTIVE', type: 'PUBLIC', visible: true,
    }));
    const pages = new Set<number>();
    let mode = 'complete';
    const client = new PodcastClient('https://api.example.test', '123', async () => 'token', async url => {
      const page = Number(url.searchParams.get('page'));
      const limit = Number(url.searchParams.get('limit'));
      assert.ok(limit <= 30);
      pages.add(page);
      const start = (page - 1) * limit;
      const items = episodes.slice(start, start + limit);
      if (page === 2) {
        if (mode === 'short') items.pop();
        if (mode === 'repeat') items[0] = episodes[0];
      }
      return Response.json({ data: { total: episodes.length, items } });
    });
    assert.equal(await client.dateOccupied(record.date), false);
    assert.equal(pages.size, Math.ceil(episodes.length / 30));
    Object.assign(episodes.at(-1)!, { title: '09-12-26 Outro título', status: 'SCHEDULED', visible: false });
    assert.equal(await client.dateOccupied(record.date), true);
    mode = 'short';
    assert.equal(await client.dateOccupied(record.date), null);
    mode = 'repeat';
    assert.equal(await client.dateOccupied(record.date), null);
  });

  it('uploads both assets, checks the date again and sends the schedule in the account timezone', async () => {
    const calls: string[] = [];
    let createBody: Record<string, unknown> | undefined;
    let occupied: boolean | null = false;
    const client = new PodcastClient('https://api.example.test', '123', async () => 'token', async (url, options) => {
      calls.push((options.method ?? 'GET') + ' ' + url.pathname);
      switch (url.pathname) {
        case '/v1/private/programs/123':
          return Response.json({
            data: {
              id: 123, description: 'Descrição do programa', languageId: 3, genderId: 1, subcategoryId: 2,
            },
          });
        case '/v1/private/users/me':
          return Response.json({ data: { timeZone: 'Europe/Madrid' } });
        case '/v1/private/audios/upload/presigned-url':
          return Response.json({
            data: {
              key: 'key', uploadUrl: 'https://storage.example.test/upload',
              downloadUrl: 'https://storage.example.test/audio',
            },
          });
        case '/upload':
          assert.equal(new Headers(options.headers).has('authorization'), false);
          assert.equal(await (options.body as Blob).text(), 'audio');
          return new Response(null, { status: 204 });
        case '/register':
          assert.equal((options.body as URLSearchParams).get('programId'), '123');
          return Response.json({ ref: 'ref', name: 'audio.mp3', server: 'files', ext: 'mp3' });
        case '/v1/private/image-file-upload': {
          const image = (options.body as FormData).get('image') as File;
          assert.equal(image.type, 'image/jpeg');
          assert.ok(image.size > 0);
          return Response.json({ data: [ { url: 'https://storage.example.test/image.jpg' } ] });
        }
        case '/v1/private/audios':
          if (occupied === null) return new Response(null, { status: 503 });
          if (options.method === 'POST') {
            createBody = JSON.parse(String(options.body));
            return Response.json({ data: { id: 42, programId: 123, title: createBody?.title, status: 'SCHEDULED' } });
          }
          return Response.json({
            data: {
              total: Number(occupied), items: occupied
                  ? [ {
                    programId: 123, title: '14-07-99 Another title', status: 'SCHEDULED', type: 'PUBLIC', visible: true,
                  } ] : [],
            },
          });
        default:
          throw new Error('Unexpected request');
      }
    });
    const publish = client.publisher(new URL('https://files.example.test/register'));
    const input = { date: '2099-07-14', title: 'Graça original', audio: new Blob([ 'audio' ]), scheduled: true };
    const result = await publish(input, async () => {}, AbortSignal.timeout(5000));
    assert.deepEqual(result, { scheduledAt: '2099-07-13T23:00:00.000Z' });
    assert.equal(createBody?.scheduleDate, '2099-07-14 01:00:00');
    assert.equal(createBody?.title, '14-07-99 Graça original. 10 Minutos com Jesus');
    assert.equal(createBody?.description, 'Descrição do programa');
    assert.deepEqual(createBody?.tags, [ 'meditation', 'spirituality', 'Jesus', 'prayer', 'Christianity' ]);
    assert.ok(calls.lastIndexOf('GET /v1/private/audios') > calls.indexOf('POST /v1/private/image-file-upload'));
    assert.equal(calls.at(-1), 'POST /v1/private/audios');

    occupied = true;
    calls.length = 0;
    await assert.rejects(() => publish(input, async () => {}, AbortSignal.timeout(5000)), /Já existe/);
    assert.deepEqual(calls, [ 'GET /v1/private/audios' ]);
    occupied = null;
    await assert.rejects(() => publish(input, async () => {}, AbortSignal.timeout(5000)), /verificar/);
    occupied = false;
    calls.length = 0;
    await assert.rejects(() => publish(input, async () => { occupied = true; }, AbortSignal.timeout(5000)), /Já existe/);
    assert.ok(calls.includes('POST /v1/private/image-file-upload'));
    assert.ok(!calls.includes('POST /v1/private/audios'));
  });
});
