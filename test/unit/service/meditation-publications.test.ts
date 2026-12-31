import { describe, it } from 'mocha';
import assert from 'node:assert/strict';
import { TagSuggestions } from '../../../src/service/meditations/media';
import { configuredPodcastProvider, PodcastClient, podcastSchedule } from '../../../src/service/meditations/podcast';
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

  it('uses the configured program and counts published and scheduled episodes', async () => {
    const episode = {
      programId: 123, title: '9-12-2026 Graça original', status: 'ACTIVE', type: 'PUBLIC', visible: true,
    };
    const episodes = [
      episode,
      { ...episode, title: '10-12-2026 Graça original', status: 'SCHEDULED', visible: false },
      { ...episode, title: '11-12-2026 Graça original', type: 'PRIVATE' },
    ];
    const client = new PodcastClient('https://api.example.test', '123', 'test.jwt.value', async (url, options) => {
      assert.equal(url.origin, 'https://api.example.test');
      assert.deepEqual(JSON.parse(url.searchParams.get('filters')!), {
        program: { eq: '123' }, name: { ct: record.title },
      });
      assert.equal(new Headers(options.headers).get('authorization'), 'Bearer test.jwt.value');
      return Response.json({ data: { total: episodes.length, items: episodes } });
    });
    assert.deepEqual(await client.check([ record, ...[ '10', '11', '12' ].map(day => ({
          ...record, date: '2026-12-' + day,
        })) ]),
        [ true, true, false, false ]);
  });

  it('explains provider failures during publication checks without exposing details or marking the date free', async () => {
    for (const [ status, message ] of [ [ 403, /conta/ ], [ 429, /limite/ ] ] as const) {
      const client = new PodcastClient('https://api.example.test', '123', 'test.jwt.value',
          async () => new Response('private API response', { status }));
      assert.deepEqual(await client.check([ record ]), [ null ]);
      await assert.rejects(client.dateOccupied(record.date), { status: 502, message });
    }
  });

  it('uses the creator session cookie as a bearer token', async () => {
    const config = {
      PODCAST_CREATOR_URL: 'https://creator.example.test',
      PODCAST_API_URL: 'https://api.example.test',
      PODCAST_PROGRAM_ID: '123',
    };
    for (const cookie of [
      'test.jwt.value',
      'Bearer%20test.jwt.value',
      'nxzp_tkn_local=Bearer%20test.jwt.value',
      'Cookie: analytics=ignored; nxzp_tkn_local=Bearer%20test.jwt.value; preference=ignored',
    ]) {
      const provider = configuredPodcastProvider({ ...config, PODCAST_COOKIE: cookie }, async (url, options) => {
        assert.equal(url.origin, config.PODCAST_API_URL);
        assert.equal(url.pathname, '/v1/private/audios');
        const headers = new Headers(options.headers);
        assert.equal(headers.get('authorization'), 'Bearer test.jwt.value');
        assert.equal(headers.has('cookie'), false);
        return Response.json({ data: { total: 0, items: [] } });
      });
      assert.ok(provider.publish);
      assert.deepEqual(await provider.check([ record ]), [ false ]);
      assert.equal(await provider.dateOccupied!(record.date), false);
    }

    await assert.rejects(configuredPodcastProvider(config).check([ record ]), { status: 503, message: /configurada/ });
    for (const cookie of [ 'other=test.jwt.value', 'nxzp_tkn_local=%bad', 'nxzp_tkn_local=test.jwt.value%0D%0Aheader' ]) {
      const invalid = configuredPodcastProvider({ ...config, PODCAST_COOKIE: cookie },
          async () => { throw new Error('Unexpected request'); });
      await assert.rejects(invalid.check([ record ]), { status: 503, message: /cookie/ });
    }

    let lookups = 0;
    const expired = configuredPodcastProvider({
      ...config, PODCAST_COOKIE: 'nxzp_tkn_local=test.jwt.value',
    }, async () => {
      lookups++;
      return new Response(null, { status: 401 });
    });
    await assert.rejects(expired.check([ record ]), { status: 502, message: /renovar/ });
    assert.equal(lookups, 1);
  });

  it('leaves podcast results unknown when configuration or the API response is invalid', async () => {
    assert.deepEqual(await configuredPodcastProvider({}).check([]), []);
    await assert.rejects(configuredPodcastProvider({}).check([ record ]), { status: 503, message: /configurada/ });
    const config = {
      PODCAST_CREATOR_URL: 'https://creator.example.test/',
      PODCAST_API_URL: 'https://api.example.test',
      PODCAST_PROGRAM_ID: '123',
      PODCAST_COOKIE: 'test.jwt.value',
    };
    for (const invalid of [
      { PODCAST_PROGRAM_ID: 'x' },
      { PODCAST_API_URL: 'http://api.example.test' },
      { PODCAST_API_URL: 'https://api.example.test/path' },
      { PODCAST_CREATOR_URL: 'https://user@creator.example.test' },
    ]) {
      await assert.rejects(configuredPodcastProvider({ ...config, ...invalid }).check([ record ]), { status: 503 });
    }
    const client = new PodcastClient(config.PODCAST_API_URL, '123', 'test.jwt.value',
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
    const client = new PodcastClient('https://api.example.test', '123', 'test.jwt.value', async url => {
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
    const client = new PodcastClient('https://api.example.test', '123', 'test.jwt.value', async url => {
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

  it('uploads both assets and sends the standard description and schedule', async () => {
    const calls: string[] = [];
    let createBody: Record<string, unknown> | undefined;
    let occupied: boolean | null = false;
    const client = new PodcastClient('https://api.example.test', '123', 'test.jwt.value', async (url, options) => {
      calls.push((options.method ?? 'GET') + ' ' + url.pathname);
      if (url.pathname !== '/upload')
        assert.equal(new Headers(options.headers).get('authorization'), 'Bearer test.jwt.value');
      switch (url.pathname) {
        case '/v1/private/programs/123':
          return Response.json({
            data: {
              id: 123, languageId: 3, genderId: 1, subcategoryId: 2,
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
    assert.equal(createBody?.description, [
      '📲 App 10 Minutos com Jesus. Disponível em:',
      '🍎 App Store - https://tinyurl.com/10mcj-ios',
      '👾 Google Play - https://tinyurl.com/10mcj-android',
      '',
      'Subscreve aqui: https://youtube.com/@10minuteswithjesus10minutoscon?si=5XIkyM3ytNs-ZRGR',
      '',
      '🎙️ Segue-nos no teu serviço habitual de podcast:',
      '🟢 Spotify: https://spoti.fi/3bb5Edp',
      '🟡 Google Podcast: https://bit.ly/2Ny0S1r',
      '🟣 Apple Podcast: https://apple.co/3aqxYt6',
      '🟠 iVoox: https://bit.ly/2ZmpA7t',
      '',
      '📩 Recebe uma mensagem com a Meditação via:',
      '🟢 WhatsApp: http://dozz.es/10mjp',
      '🔵 Telegram: https://t.me/dezmincomjesus',
      '',
      '🌐 +Info: http://10minutoscomjesus.org',
    ].join('\n'));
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
