import { describe, it } from 'mocha';
import mongoose from 'mongoose';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { chromium } from 'playwright';
import { type CmsPost, compareCms, selectedCmsFields } from '../../../src/service/meditations/cms';
import { MeditationPublisher } from '../../../src/service/meditations/publisher';
import { PublisherStore, type StoredDraft } from '../../../src/service/meditations/publisher-store';
import { createMiniAppRoutes } from '../../../src/service/telegram-mini-app/api';
import { MiniAppError } from '../../../src/service/telegram-mini-app/mini-app-error';
import { serveMiniApp } from '../../../src/service/telegram-mini-app/static-site';
import { launchData, miniAppFixture, testEditor, testRecord } from '../../support/mini-app';

function assertUploadEncoding(input: Buffer) {
  const stream = execFileSync('ffprobe', [ '-v', 'error', '-show_entries', 'stream=codec_name,bit_rate',
    '-of', 'csv=p=0', '-i', 'pipe:0' ], { input, encoding: 'utf8' });
  assert.equal(stream.trim(), 'mp3,128000');
}

describe('Meditation publisher with MongoDB and the Mini App', () => {
  it('opens both lookup results, keeps unchecked edits and guards switches and podcast dates', async function () {
    this.timeout(60_000);
    const uri = process.env.MEDITATION_TEST_MONGO;
    if (!uri) return this.skip();
    const root = await mkdtemp('.meditation-publisher-test-');
    await mongoose.connect(uri, { dbName: 'meditation_publisher_' + crypto.randomUUID().replaceAll('-', '') });
    const { services, sends } = miniAppFixture(root);
    services.media = { ...services.media, coverEnabled: false };
    const mp3 = (hz: number) => new Blob([ new Uint8Array(execFileSync('ffmpeg', [ '-v', 'error', '-f', 'lavfi',
      '-i', 'sine=frequency=' + hz, '-t', '3', '-f', 'mp3', 'pipe:1' ])) ], { type: 'audio/mpeg' });
    const { authors, tags } = await services.site.choices();
    const second = {
      ...testRecord, id: 'm2', title: 'Outra meditação', date: '2099-12-15',
      status: { ...testRecord.status, audio: false, image: false, podcast: false },
    };
    const post: CmsPost = {
      ...testRecord, author: authors[0], tags, audio: mp3(250), image: Bun.file('files/rapaz.jpg'),
    };
    const empty: CmsPost = { ...second, author: authors[0], tags };
    const submissions: string[][] = [];
    let occupied: boolean | null = true;
    let failed = false;
    let verification: { codeLength: number; expiresAt: number } | undefined = {
      codeLength: 6, expiresAt: Date.now() + 300_000,
    };
    let codes = 0;
    services.site.upcoming = async () => [ { ...testRecord, podcastVerification: verification }, second ];
    services.site.cmsPost = async date => {
      if (failed) throw new Error('Simulated outage');
      return date === post.date ? post : empty;
    };
    services.site.publishCms = async (input, selection, authorize) => {
      const selected = selectedCmsFields(await compareCms(input, post), selection);
      await authorize();
      submissions.push([ ...selected ]);
      if (selected.has('title')) post.title = input.title;
      if (selected.has('audio')) post.audio = input.audio;
      return post.id;
    };
    const publisher = new MeditationPublisher({
      ...services,
      site: {
        ...services.site, transcriptEnabled: true, textEnabled: true,
        transcript: async () => 'Transcrição', transcriptTags: async () => [], emojis: async () => [ '🙏' ],
      },
    }, {
      check: async () => [], publicationScope: 'test', dateOccupied: async () => verification ? null : occupied,
      get verification() { return verification; },
      verify: async (code, expiresAt) => {
        codes++;
        assert.equal(expiresAt, verification?.expiresAt);
        if (code !== 'AB0123') throw new MiniAppError(400, 'Código incorreto.');
        verification = undefined;
      },
      publish: async () => { throw new Error('Unexpected episode'); },
    });
    const server = Bun.serve({
      hostname: '127.0.0.1', port: 0, routes: createMiniAppRoutes({ ...services, publisher }),
      fetch: request => serveMiniApp(new URL(request.url).pathname.replace(/\/$/, '')),
    });
    try {
      const browser = await chromium.launch();
      try {
        const page = await browser.newPage({ viewport: { width: 360, height: 780 }, isMobile: true, hasTouch: true });
        page.setDefaultTimeout(7500);
        const errors: Error[] = [];
        page.on('pageerror', error => errors.push(error));
        await page.route('https://telegram.org/js/telegram-web-app.js?65', route => route.fulfill({
          contentType: 'text/javascript',
          body: `window.Telegram = { WebApp: { initData: ${ JSON.stringify(launchData()) },
            ready() {}, expand() {}, isVersionAtLeast() { return true; } } };`,
        }));
        const button = (name: string) => page.getByRole('button', { name, exact: true });
        const edit = page.getByRole('button', { name: /^Editar meditação ·/ });
        const text = (value: string) => page.getByText(value, { exact: true }).waitFor();
        const screenshot = async (suffix: string) => {
          if (process.env.MEDITATION_TEST_SCREENSHOT)
            await page.screenshot({ path: process.env.MEDITATION_TEST_SCREENSHOT + '-' + suffix + '.png' });
        };
        await page.goto(server.url.origin + '/mini-app?view=upcoming');
        await edit.last().waitFor();
        assert.equal(await edit.count(), 2);
        const code = page.getByLabel('Código do podcast');
        const verify = button('Confirmar código');
        const denied = await fetch(new URL('/mini-app/api/publisher/podcast-verify', server.url), {
          method: 'POST', headers: { authorization: 'tma ' + launchData(17), 'content-type': 'application/json' },
          body: JSON.stringify({ code: 'AB0123', expiresAt: verification.expiresAt }),
        });
        assert.equal(denied.status, 403);
        assert.equal(codes, 0);
        await code.fill('BAD123');
        await verify.tap();
        await text('Código incorreto.');
        assert.equal(await code.inputValue(), '');
        await code.fill('AB0123');
        await verify.tap();
        await verify.waitFor({ state: 'hidden' });
        await edit.last().waitFor();
        assert.equal(codes, 2);
        await screenshot('upcoming');
        verification = { codeLength: 6, expiresAt: Date.now() + 300_000 };
        await edit.first().tap();
        await code.waitFor();
        assert.equal(await button('Publicar em Podcast').count(), 0);
        await code.fill('AB0123');
        await verify.tap();
        await text('Já existe um episódio para esta data.');
        assert.equal(codes, 3);
        assert.equal(await button('Publicar em Podcast').count(), 0);
        await page.getByRole('img', { name: 'Imagem selecionada para a meditação' }).waitFor();
        assert.equal(await page.getByLabel('Autor da meditação').inputValue(), 'a1');
        await button('Remover Oração').waitFor();
        const initial = await publisher.current(testEditor);
        assert.equal(initial?.cmsId, post.id);
        assert.ok(initial?.image);
        await button('Enviar MP3 para mim').tap();
        await button('Enviar imagem para mim').tap();
        await text('MP3 enviado para a tua conversa privada.');
        await text('Imagem enviada para a tua conversa privada.');
        assert.equal(sends.length, 2);
        for (const [ method, kind, field ] of [ [ 'sendAudio', 'audio', 'audio' ], [ 'sendPhoto', 'image', 'photo' ] ] as const) {
          const copy = sends.find(sent => sent.method === method);
          assert.ok(copy);
          assert.equal(copy.form.get('chat_id'), String(testEditor));
          assert.equal(copy.form.has('caption'), false);
          const file = copy.form.get(field) as File;
          const selected = await publisher.asset(testEditor, initial.id, kind);
          assert.equal(file.type, selected.type);
          assert.deepEqual(await file.arrayBuffer(), await selected.arrayBuffer());
        }
        assert.equal(submissions.length, 0);
        assert.equal((await publisher.current(testEditor))?.actions.telegram, undefined);
        const api = (path: string) => new URL('/mini-app/api/publisher/' + path, server.url);
        const forbidden = await fetch(api('open'), {
          method: 'POST',
          headers: { authorization: 'tma ' + launchData(testEditor + 1), 'content-type': 'application/json' },
          body: JSON.stringify({ date: post.date, cmsId: post.id }),
        });
        assert.equal(forbidden.status, 403);
        const tampered = new FormData();
        tampered.set('id', initial!.id);
        tampered.set('revision', String(initial!.revision));
        tampered.set('date', second.date);
        tampered.set('title', 'Mover');
        const move = await fetch(api('details'), {
          method: 'POST', headers: { authorization: 'tma ' + launchData() }, body: tampered,
        });
        assert.equal(move.status, 400);
        await assert.rejects(publisher.open(testEditor, second.date, second.id, undefined, async () => {}), { status: 409 });
        assert.equal((await publisher.current(testEditor))?.date, post.date);
        await button('Atualizar no site').tap();
        await text('A meditação já está atualizada no site.');
        await button('Gerar transcrição').tap();
        await text('Transcrição concluída.');
        await button('Editar título e áudio').tap();
        await page.getByLabel('Título', { exact: true }).fill('Um novo título');
        await page.getByLabel('Substituir áudio').setInputFiles({
          name: 'outra.mp3', mimeType: 'audio/mpeg', buffer: Buffer.from(await mp3(440).arrayBuffer()),
        });
        await button('Guardar no rascunho').tap();
        await text('outra.mp3');
        const changed = await publisher.current(testEditor);
        assert.equal(changed?.transcript, undefined);
        const replacement = await publisher.asset(testEditor, initial!.id, 'audio');
        assertUploadEncoding(Buffer.from(await replacement.arrayBuffer()));
        await assert.rejects(publisher.reviewCms(testEditor, initial!.id, initial!.revision), { status: 409 });
        assert.deepEqual(changed?.tags, tags);
        await button('Atualizar no site').tap();
        const dialog = page.getByRole('dialog', { name: 'Rever alterações no site' });
        await dialog.waitFor();
        const checks = dialog.getByRole('checkbox');
        assert.equal(await checks.count(), 2);
        assert.ok(await checks.first().isChecked() && await checks.last().isChecked());
        await button('Ouvir áudio do site').tap();
        await dialog.locator('audio').nth(1).waitFor();
        await screenshot('review');
        assert.ok(await dialog.evaluate(el => el.scrollWidth <= el.clientWidth));
        await checks.last().uncheck();
        await checks.first().uncheck();
        await dialog.getByRole('button', { name: 'Aplicar alterações', disabled: true }).waitFor();
        await checks.first().check();
        await button('Aplicar alterações').tap();
        await text('Meditação atualizada no site.');
        assert.deepEqual(submissions, [ [ 'title' ] ]);
        assert.equal((await publisher.current(testEditor))?.audioName, 'outra.mp3');
        await button('Atualizar no site').tap();
        await dialog.waitFor();
        assert.equal(await checks.count(), 1);
        const secondSave = page.waitForResponse('**/publisher/action/cms');
        await button('Aplicar alterações').tap();
        assert.ok((await secondSave).ok());
        await text('Meditação atualizada no site.');
        assert.deepEqual(submissions, [ [ 'title' ], [ 'audio' ] ]);
        await button('Voltar ao menu').tap();
        await button('Meditações').tap();
        await page.getByRole('menuitem', { name: 'Procurar por data' }).tap();
        await page.getByLabel('Data da meditação').fill(testRecord.date);
        await button('Procurar meditação').tap();
        await edit.tap();
        await text('outra.mp3');
        assert.equal((await publisher.current(testEditor))?.id, initial?.id);
        await button('Voltar às meditações').tap();
        await edit.waitFor();
        assert.equal(await page.getByLabel('Data da meditação').inputValue(), testRecord.date);
        await button('Voltar ao menu').tap();
        await button('Meditações').tap();
        await page.getByRole('menuitem', { name: 'Próximas meditações' }).tap();
        await edit.last().tap();
        await button('Cancelar').tap();
        await edit.last().waitFor();
        assert.equal((await publisher.current(testEditor))?.id, initial?.id);
        failed = true;
        await edit.last().tap();
        await button('Trocar de meditação').tap();
        await button('Tentar novamente').waitFor();
        assert.equal((await publisher.current(testEditor))?.id, initial?.id);
        failed = false;
        occupied = null;
        await button('Tentar novamente').tap();
        await button('Trocar de meditação').tap();
        await button('Verificar novamente').waitFor();
        assert.equal(await button('Agendar em Podcast').count(), 0);
        const missing = await publisher.current(testEditor);
        assert.equal(missing?.cmsId, second.id);
        assert.equal(missing?.audioName, undefined);
        assert.equal(await button('Enviar imagem para mim').count(), 0);
        await assert.rejects(publisher.start(testEditor, missing!.id, 0, 'photo', async () => {}, {}), /Seleciona a imagem/);
        await assert.rejects(publisher.start(testEditor, missing!.id, 0, 'podcast', async () => {}, {}), /Adiciona o áudio/);
        assert.equal(await mongoose.connection.db!.collection('meditation_draft_media.files').countDocuments(), 0);

        await button('Começar de novo').tap();
        await page.getByRole('dialog').getByRole('button', { name: 'Começar de novo' }).tap();
        await page.getByLabel('Data da meditação').fill(post.date);
        await page.getByLabel('Título', { exact: true }).fill('Mesmo dia');
        await page.getByLabel('Áudio da meditação').setInputFiles({
          name: 'novo.mp3', mimeType: 'audio/mpeg', buffer: Buffer.from(await mp3(550).arrayBuffer()),
        });
        await button('Confirmar data, título e áudio').tap();
        await page.getByLabel('Autor da meditação').waitFor();
        await button('Publicar no site').tap();
        await dialog.waitFor();
        await dialog.getByText('Um novo título', { exact: true }).first().waitFor();
        await checks.last().uncheck();
        await button('Aplicar alterações').tap();
        await text('Meditação atualizada no site.');
        assert.deepEqual(submissions.at(-1), [ 'title' ]);
        assert.equal(post.title, 'Mesmo dia');
        assert.equal((await publisher.current(testEditor))?.cmsId, post.id);

        const store = new PublisherStore();
        await store.claimPublication('cms:' + post.date);
        await assert.rejects(store.claimPublication('cms:' + post.date), { status: 409 });
        await store.finishPublication('cms:' + post.date, 'uncertain');
        await assert.rejects(store.claimPublication('cms:' + post.date), { status: 409 });
        assert.deepEqual(errors, []);
      } finally { await browser.close(); }
    } finally {
      await server.stop(true);
      await mongoose.connection.dropDatabase();
      await mongoose.disconnect();
      await rm(root, { recursive: true, force: true });
    }
  });

  it('protects private image and video deliveries and cancels remaining preparation on reset', async function () {
    this.timeout(15_000);
    const uri = process.env.MEDITATION_TEST_MONGO;
    if (!uri) return this.skip();
    const root = await mkdtemp('.meditation-publisher-test-');
    await mongoose.connect(uri, { dbName: 'meditation_publisher_' + crypto.randomUUID().replaceAll('-', '') });
    const { services } = miniAppFixture(root);
    const store = new PublisherStore();
    const id = crypto.randomUUID();
    const sending = Promise.withResolvers<void>();
    const finish = Promise.withResolvers<void>();
    const sendingPhoto = Promise.withResolvers<void>();
    const finishPhoto = Promise.withResolvers<void>();
    const rendering = Promise.withResolvers<void>();
    const generating = Promise.withResolvers<void>();
    const cancelled: string[] = [];
    const prepare = async (label: string, signal: AbortSignal): Promise<never> => {
      signal.throwIfAborted();
      return new Promise((_, reject) => signal.addEventListener('abort', () => {
        cancelled.push(label);
        reject(signal.reason);
      }, { once: true }));
    };
    try {
      await store.insert({
        _id: testEditor, id, revision: 0, date: '2099-12-14', title: 'Teste', duration: 12,
        audioId: await store.put(new Blob([ 'audio' ]), 'audio.mp3'), audioName: 'audio.mp3',
        image: { id: await store.put(new Blob([ 'image' ]), 'image.jpg'), name: 'image.jpg' },
        transcript: 'Teste', author: null, tags: [], subtitle: '', youtube: '', emojis: '', actions: {},
      });
      let attempts = 0;
      const publisher = new MeditationPublisher({
        ...services,
        site: {
          ...services.site, transcriptEnabled: true, textEnabled: true,
          transcript: async () => { throw new Error('Already transcribed'); },
          transcriptTags: async (_, signal) => {
            generating.resolve();
            return prepare('tags', signal);
          },
          emojis: async () => [],
        },
        media: {
          ...services.media,
          createVideo: async (owner, input, dir, signal, authorize) => {
            if (++attempts === 1) {
              const file = await services.media.createVideo(owner, input, dir, signal, authorize);
              return {
                ...file, deliver: async () => {
                  sending.resolve();
                  await finish.promise;
                },
              };
            }
            rendering.resolve();
            return prepare('video', signal);
          },
        },
      }, { check: async () => [] }, store);
      const start = async (action: 'video' | 'tags' | 'photo') => {
        const draft = await publisher.current(testEditor);
        return publisher.start(testEditor, id, draft!.revision, action, async () => {}, {});
      };
      services.telegram.apiMethod = async () => {
        sendingPhoto.resolve();
        await finishPhoto.promise;
        throw new Error('Lost Telegram response');
      };
      await start('photo');
      await sendingPhoto.promise;
      await assert.rejects(start('photo'), { status: 409 });
      await assert.rejects(publisher.reset(testEditor, id), { status: 409 });
      const replacement = new File([ await Bun.file('files/rapaz.jpg').arrayBuffer() ], 'replacement.jpg');
      const replaceImage = () => publisher.uploadImage(testEditor, id, replacement, async () => {});
      await assert.rejects(replaceImage(), { status: 409 });
      finishPhoto.resolve();
      while ((await publisher.current(testEditor))?.actions.photo?.state === 'running') await delay(5);
      const previous = await publisher.current(testEditor);
      assert.equal(previous?.actions.photo?.state, 'uncertain');
      assert.match(previous?.actions.photo?.message ?? '', /imagem.*conversa privada/);
      const updated = await replaceImage();
      assert.equal(updated.actions.photo, undefined);
      await assert.rejects(publisher.start(testEditor, id, updated.revision, 'photo', async () => {},
          { imageId: previous?.image?.id }), { status: 409 });
      await start('video');
      await sending.promise;
      await assert.rejects(publisher.reset(testEditor, id), { status: 409 });
      finish.resolve();
      while (!(await publisher.current(testEditor))?.actions.video?.message) await delay(5);
      await Promise.all([ start('video'), start('tags') ]);
      await Promise.all([ rendering.promise, generating.promise ]);
      const video = services.jobs.activeVideo(testEditor, id);
      assert.ok(video);
      await publisher.reset(testEditor, id);
      assert.deepEqual(cancelled.sort(), [ 'tags', 'video' ]);
      assert.equal(await publisher.current(testEditor), null);
      while (video.state === 'running') await delay(5);
      assert.equal(video.state, 'cancelled');
      assert.equal(await mongoose.connection.db!.collection('meditation_draft_media.files').countDocuments(), 0);
    } finally {
      finishPhoto.resolve();
      finish.resolve();
      await mongoose.connection.dropDatabase();
      await mongoose.disconnect();
      await rm(root, { recursive: true, force: true });
    }
  });

  it('resumes a locked draft and publishes reviewed snapshots through simulated destinations', async function () {
    this.timeout(90_000);
    const uri = process.env.MEDITATION_TEST_MONGO;
    if (!uri) return this.skip();
    const root = await mkdtemp('.meditation-publisher-test-');
    await mongoose.connect(uri, { dbName: 'meditation_publisher_' + crypto.randomUUID().replaceAll('-', '') });
    const { services, sends } = miniAppFixture(root);
    let transcriptionCount = 0;
    let tagAttempts = 0;
    const covers: Parameters<typeof services.media.createCover>[1][] = [];
    const emojiOptions = [ '🙏🕊️', '🌿📖', '❤️🌅🤲', '💡🎧🌱🫶', '🕯️🤫' ];
    const firstTagAttempt = Promise.withResolvers<void>();
    const finishTranscript = Promise.withResolvers<void>();
    const finishAudio = Promise.withResolvers<void>();
    const finishPublications = Promise.withResolvers<void>();
    const changeTags = Promise.withResolvers<void>();
    const send = services.telegram.apiMethod;
    services.telegram.apiMethod = async (...args) => {
      if (args[0] === 'sendAudio') {
        const chat = (args[1] as FormData).get('chat_id');
        await (chat === String(testEditor) ? finishAudio : finishPublications).promise;
      }
      await send(...args);
    };
    let normalizedAudio: Buffer;
    let cmsTitle: string | undefined;
    let podcastTitle: string | undefined;
    const assertDraftAudio = async (audio: Blob) => {
      assert.equal(audio.type, 'audio/mpeg');
      assert.deepEqual(Buffer.from(await audio.arrayBuffer()), normalizedAudio);
    };
    const site = {
      ...services.site, transcriptEnabled: true, textEnabled: true,
      transcript: async (audio: Blob) => {
        await assertDraftAudio(audio);
        transcriptionCount++;
        await finishTranscript.promise;
        return 'Uma meditação sobre o silêncio.';
      },
      transcriptTags: async (_transcript: string, signal?: AbortSignal) => {
        if (++tagAttempts === 1) {
          firstTagAttempt.resolve();
          await new Promise<void>((_, reject) => {
            if (signal?.aborted) reject(signal.reason);
            else signal?.addEventListener('abort', () => reject(signal.reason), { once: true });
          });
        }
        if (tagAttempts === 3) {
          await changeTags.promise;
          return [ { id: 't1', name: 'Oração' }, { id: 't2', name: 'Paz' } ];
        }
        return [ { id: 't1', name: 'Oração' } ];
      },
      emojis: async () => emojiOptions,
      publishCms: async (input: Parameters<typeof services.site.publishCms>[0], _: unknown, authorize: () => Promise<void>) => {
        await authorize();
        assert.equal(input.image?.type, 'image/jpeg');
        assert.ok(input.audio);
        await assertDraftAudio(input.audio);
        await finishPublications.promise;
        cmsTitle = input.title;
        return 'cms1';
      },
    };
    const podcast = {
      check: async () => [],
      dateOccupied: async () => false,
      publicationScope: 'test',
      publish: async (input: {
        title: string; date: string; audio: Blob; scheduled: boolean
      }, authorize: () => Promise<void>) => {
        await authorize();
        assert.equal(input.scheduled, true);
        await assertDraftAudio(input.audio);
        await finishPublications.promise;
        podcastTitle = input.title;
        return { scheduledAt: input.date + 'T00:00:00.000Z' };
      },
    };
    const media = {
      ...services.media,
      createVideo: async (...args: Parameters<typeof services.media.createVideo>) => {
        await assertDraftAudio(args[1].audio);
        return services.media.createVideo(...args);
      },
      createCover: async (_owner: number, input: Parameters<typeof services.media.createCover>[1], dir: string) => {
        covers.push(input);
        const path = join(dir, 'capa.jpg');
        await Bun.write(path, Bun.file('files/rapaz.jpg'));
        return { path, name: 'capa.jpg', type: 'image/jpeg', deliver: async () => {} };
      },
    };
    const newPublisher = () => new MeditationPublisher({ ...services, site, media }, podcast);
    let publisher = newPublisher();
    // The routes use the new publisher after simulating a worker replacement.
    const server = Bun.serve({
      hostname: '127.0.0.1', port: 0,
      routes: createMiniAppRoutes({
        ...services,
        get publisher() {
          return new Proxy({} as MeditationPublisher, {
            get(_, key: keyof MeditationPublisher) {
              const member = publisher[key];
              return typeof member === 'function' ? member.bind(publisher) : member;
            },
          });
        },
      }),
      fetch: request => serveMiniApp(new URL(request.url).pathname.replace(/\/$/, '')),
    });
    try {
      const browser = await chromium.launch();
      try {
        const context = await browser.newContext({
          viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true,
          permissions: [ 'clipboard-read', 'clipboard-write' ],
        });
        await context.route('https://telegram.org/js/telegram-web-app.js?65', route => route.fulfill({
          contentType: 'text/javascript',
          body: `window.Telegram = { WebApp: {
            initData: new URLSearchParams(location.hash.slice(1)).get("tgWebAppData"),
            ready() {}, expand() {}, isVersionAtLeast() { return true; },
            enableClosingConfirmation() { document.documentElement.dataset.confirmClose = "true"; },
            disableClosingConfirmation() { delete document.documentElement.dataset.confirmClose; }
          } };`,
        }));
        const page = await context.newPage();
        const confirmClose = page.locator('html[data-confirm-close]');
        const waitForText = async (text: string) => {
          try { await page.getByText(text, { exact: true }).waitFor({ timeout: 8000 }); } catch (error) { throw new Error(await page.locator('main').innerText(), { cause: error }); }
        };
        const auth = { authorization: 'tma ' + launchData() };
        const launch = '#tgWebAppData=' + encodeURIComponent(launchData());
        await page.goto(server.url.origin + '/mini-app?view=publicar' + launch);
        const button = (name: string) => page.getByRole('button', { name, exact: true });
        const snackBar = page.locator('mat-snack-bar-container');
        const expectBlocked = async (name: string, message: string) => {
          await button(name).tap({ timeout: 5000 });
          await snackBar.getByText(message, { exact: true }).waitFor({ timeout: 3000 });
        };
        await expectBlocked('Confirmar data, título e áudio', 'Indica o título e o áudio para criar o rascunho.');
        await page.getByLabel('Data da meditação').fill('2099-12-14');
        await page.getByLabel('Título', { exact: true }).fill('Paz & <silêncio>');
        const mp4 = join(root, 'silencio.mp4');
        execFileSync('ffmpeg', [ '-v', 'error', '-f', 'lavfi', '-i', 'sine=frequency=250',
          '-f', 'lavfi', '-i', 'color=size=32x32', '-t', '12', '-c:v', 'mpeg4', '-c:a', 'aac', mp4 ]);
        await page.getByLabel('Áudio da meditação').setInputFiles(mp4);
        const rejectUpload = Promise.withResolvers<void>();
        await page.route('**/publisher/start', async route => {
          await rejectUpload.promise;
          await route.fulfill({ status: 503, json: { error: 'Falha no envio.' } });
        }, { times: 1 });
        await button('Confirmar data, título e áudio').click();
        await waitForText('Mantém a aplicação aberta.');
        assert.equal(await confirmClose.count(), 1);
        rejectUpload.resolve();
        await page.getByRole('alert').filter({ hasText: 'Falha no envio.' }).waitFor();
        assert.equal(await confirmClose.count(), 0);

        await button('Confirmar data, título e áudio').click();
        await page.getByRole('heading', { name: 'Paz & <silêncio>' }).waitFor();
        assert.equal(await confirmClose.count(), 0);
        assert.equal(await page.getByLabel('Título', { exact: true }).count(), 0);
        const stored = await publisher.current(testEditor);
        assert.ok(stored);
        assert.equal(stored.date, '2099-12-14');
        assert.equal(stored.audioName, 'silencio.mp3');
        const playback = await fetch(new URL('/mini-app/api/publisher/asset/audio?id=' + stored.id, server.url), { headers: auth });
        assert.equal(playback.headers.get('content-type'), 'audio/mpeg');
        normalizedAudio = Buffer.from(await playback.arrayBuffer());
        assertUploadEncoding(normalizedAudio);
        const forbidden = await fetch(new URL('/mini-app/api/publisher', server.url), {
          headers: { authorization: 'tma ' + launchData(testEditor + 1) },
        });
        assert.equal(forbidden.status, 403);
        const overridden = await fetch(new URL('/mini-app/api/publisher/save', server.url), {
          method: 'POST', headers: { ...auth, 'Content-Type': 'application/json' },
          body: JSON.stringify({ ...stored, date: '2099-01-01', title: 'Novo título' }),
        });
        assert.equal(overridden.status, 400);
        assert.equal((await publisher.current(testEditor))?.title, 'Paz & <silêncio>');

        await page.getByLabel('Autor da meditação').waitFor();
        assert.equal(await page.locator('button:disabled, button[aria-disabled=true]').count(), 0);
        await expectBlocked('Publicar no site', 'Seleciona o autor, uma imagem e pelo menos uma etiqueta.');
        await expectBlocked('Gerar vídeo', 'Seleciona uma imagem para gerar o vídeo.');
        await expectBlocked('Gerar emojis com IA', 'Gera a transcrição para sugerir emojis.');
        assert.equal(await page.getByRole('dialog').count(), 0);
        assert.deepEqual((await publisher.current(testEditor))?.actions, {});

        const sendAudio = button('Enviar MP3 para mim');
        const releaseResponse = Promise.withResolvers<void>();
        const accepted = Promise.withResolvers<void>();
        await page.route('**/publisher/action/audio', async route => {
          const response = await route.fetch();
          accepted.resolve();
          await releaseResponse.promise;
          await route.fulfill({ response });
        });
        const delayed = page.waitForResponse('**/publisher/action/audio');
        await sendAudio.tap();
        await accepted.promise;
        await page.getByRole('progressbar', { name: 'A enviar MP3 para a tua conversa privada' }).waitFor();
        await expectBlocked('Enviar MP3 para mim', 'Aguarda a conclusão da tarefa em curso.');
        await button('Gerar transcrição').click();
        await button('Cancelar · A gerar transcrição').waitFor();
        await expectBlocked('Gerar etiquetas com IA', 'Aguarda a conclusão da transcrição antes de continuar.');
        await button('Gerar imagem com IA').click();
        await page.getByRole('img', { name: 'Imagem de fundo da capa' }).waitFor();
        await page.getByLabel('Alterar fundo').setInputFiles('files/rapaz.jpg');
        const upload = Promise.withResolvers<void>();
        await page.route('**/publisher/action/image', async route => {
          await upload.promise;
          await route.continue();
        }, { times: 1 });
        const uploading = page.waitForRequest('**/publisher/action/image');
        await button('Gerar imagem').click();
        await uploading;
        const edited = page.waitForResponse('**/publisher/save');
        const subtitle = page.getByRole('textbox', { name: 'Subtítulo (opcional)', exact: true });
        await subtitle.fill('Edição durante o carregamento');
        assert.ok((await edited).ok());
        await button('Voltar ao menu').click();
        await button('Preparar mensagens').click();
        assert.equal(await confirmClose.count(), 1);
        const uploaded = page.waitForResponse('**/publisher/action/image');
        upload.resolve();
        assert.ok((await uploaded).ok());
        assert.ok(await page.getByRole('heading', { name: 'Preparar mensagens', exact: true }).isVisible());
        await button('Voltar ao menu').click();
        await button('Meditações').click();
        await page.getByRole('menuitem', { name: 'Publicar meditação' }).click();
        const cancelImage = button('Cancelar · A gerar imagem');
        await cancelImage.waitFor();
        // The image was accepted, but the audio response is still pending.
        assert.equal(await confirmClose.count(), 1);
        const active = await publisher.current(testEditor);
        assert.ok(active);
        for (const action of [ 'audio', 'image', 'transcript' ] as const) assert.equal(active.actions[action]?.state, 'running');
        assert.notEqual(active.actions.image?.cancelId, active.actions.transcript?.cancelId);
        assert.equal(active.actions.image?.queuePosition, 1);
        assert.equal(active.actions.transcript?.queuePosition, undefined);
        const interrupted = await newPublisher().current(testEditor);
        assert.equal(interrupted?.actions.image?.state, 'failed');
        assert.equal(interrupted?.actions.transcript?.state, 'failed');
        assert.equal(interrupted?.actions.audio?.state, 'uncertain');
        await assert.rejects(publisher.start(testEditor, active.id, active.revision, 'audio', async () => {}, {}), { status: 409 });
        await assert.rejects(publisher.reset(testEditor, active.id), { status: 409 });
        await assert.rejects(publisher.uploadImage(testEditor, active.id, new File([], 'test.jpg'), async () => {}), { status: 409 });
        const saved = page.waitForResponse('**/publisher/save');
        await subtitle.fill('Edição durante as tarefas');
        assert.ok((await saved).ok());
        releaseResponse.resolve();
        assert.ok((await delayed).ok());
        await confirmClose.waitFor({ state: 'detached' });
        await waitForText('Na fila · posição 1');
        await cancelImage.click();
        await waitForText('Tarefa cancelada.');
        const afterCancel = await publisher.current(testEditor);
        assert.equal(afterCancel?.actions.transcript?.state, 'running');
        assert.equal(afterCancel?.actions.audio?.state, 'running');
        assert.equal(afterCancel?.actions.image?.state, 'cancelled');
        assert.equal(afterCancel?.actions.image?.queuePosition, undefined);
        assert.equal(covers.length, 0);
        assert.equal(await subtitle.inputValue(), 'Edição durante as tarefas');
        finishAudio.resolve();
        finishTranscript.resolve();
        await waitForText('Transcrição concluída.');
        await waitForText('MP3 enviado para a tua conversa privada.');
        assert.equal(sends.length, 1);
        const [ copy ] = sends;
        assert.equal(copy.method, 'sendAudio');
        assert.equal(copy.form.get('chat_id'), String(testEditor));
        assert.equal(copy.form.get('title'), stored.title);
        assert.equal(copy.form.has('caption'), false);
        const attachment = copy.form.get('audio') as File;
        assert.equal(attachment.name, stored.audioName);
        await assertDraftAudio(attachment);
        assert.ok(await sendAudio.isEnabled());
        assert.equal((await publisher.current(testEditor))?.actions.telegram, undefined);

        await button('Gerar etiquetas com IA').click();
        await firstTagAttempt.promise;
        await page.getByRole('progressbar', { name: /A gerar .*etiquetas/ }).waitFor();
        await button('Cancelar · A gerar etiquetas').click();
        await page.getByText('Tarefa cancelada.', { exact: true }).nth(1).waitFor();
        assert.deepEqual((await publisher.current(testEditor))?.tags, []);
        await button('Gerar etiquetas com IA').click();
        await waitForText('Etiquetas selecionadas.');
        assert.equal(transcriptionCount, 1);
        await button('Remover Oração').waitFor();
        await page.route('**/publisher/save', async route => {
          const before = await publisher.current(testEditor);
          assert.ok(before);
          const { author, tags, emojis, youtube } = before;
          await publisher.save(testEditor, before.id, before.revision, {
            author, tags, emojis, youtube, subtitle: 'Outra edição',
          });
          await route.continue();
        }, { times: 1 });
        const authorSaved = page.waitForResponse(response => new URL(response.url()).pathname.endsWith('/publisher/save') && response.ok());
        await page.getByLabel('Autor da meditação').selectOption('a1');
        await authorSaved;
        assert.deepEqual((await publisher.current(testEditor))?.author, { id: 'a1', name: 'João' });
        const savedDraft = await mongoose.connection.db!.collection<StoredDraft>('meditation_drafts').findOne({ _id: testEditor });
        assert.deepEqual(savedDraft?.author, { id: 'a1', name: 'João' });
        assert.equal(savedDraft?.subtitle, 'Outra edição');
        await page.reload();
        await page.getByLabel('Autor da meditação').waitFor();
        assert.equal(await page.getByLabel('Autor da meditação').inputValue(), 'a1');
        await expectBlocked('Publicar no site', 'Seleciona uma imagem.');
        await expectBlocked('Gerar transcrição', 'A transcrição já está disponível em «Ler transcrição».');
        const generate = button('Gerar imagem com IA');
        assert.equal((await generate.innerText()).trim(), 'Gerar imagem com IA');
        await generate.tap();
        const settings = page.getByRole('dialog', { name: 'Gerar imagem com IA' });
        await settings.getByText('Paz & <silêncio>', { exact: true }).waitFor();
        await settings.getByText('14/12/2099').waitFor();
        await settings.getByRole('img', { name: 'Imagem de fundo da capa' }).waitFor();
        assert.equal(await settings.getByLabel('Modelo', { exact: true }).count(), 0);
        await settings.getByLabel('Hexadecimal').fill('invalid');
        await expectBlocked('Gerar imagem', 'Usa 3 ou 6 dígitos hexadecimais, como #09A ou #0096AA.');
        assert.ok(await settings.isVisible());
        await button('Cancelar').click();
        await settings.waitFor({ state: 'detached' });
        assert.equal((await publisher.current(testEditor))?.actions.image?.state, 'cancelled');
        await generate.click();
        const tag = settings.getByLabel('Etiqueta especial (opcional)');
        assert.equal(await tag.inputValue(), '');
        await tag.fill('  Advento  ');
        await settings.getByLabel('Disposição').selectOption('horizontal');
        await button('Amarela').tap();
        await settings.getByRole('button', { name: 'Amarela', pressed: true }).waitFor();
        assert.equal(await settings.getByLabel('Hexadecimal').inputValue(), '#ffcc00');
        assert.equal(await settings.getByLabel('Escolher outra cor').inputValue(), '#ffcc00');
        assert.equal(covers.length, 0);
        await button('Gerar imagem').tap();
        await page.getByRole('img', { name: 'Imagem selecionada para a meditação' }).waitFor();
        assert.equal(covers.length, 1);
        assert.equal(covers[0].title, stored.title);
        assert.equal(covers[0].date, stored.date);
        assert.deepEqual(covers[0].style, { layout: 'horizontal', template: 'special', separatorColor: '#ffcc00' });
        assert.equal(covers[0].specialTag, 'Advento');
        assert.equal(covers[0].backgroundHash, (await services.media.coverDefaults(testEditor)).backgroundHash);
        const withImage = await publisher.current(testEditor);
        assert.ok(withImage?.image);
        await assert.rejects(publisher.start(testEditor, withImage.id, withImage.revision, 'video', async () => {},
            { imageId: '' }), { status: 409 });

        const telegram = page.getByRole('region', { name: 'Pré-visualização para Telegram' });
        await page.getByLabel('Ligação do YouTube (opcional)').fill('https://example.test');
        await expectBlocked('Copiar mensagem para WhatsApp', 'Introduz uma ligação válida do YouTube.');
        await page.getByLabel('Ligação do YouTube (opcional)').fill('https://youtu.be/example');
        await page.getByLabel('Subtítulo (opcional)').fill('a'.repeat(1024));
        await expectBlocked('Publicar no Telegram', 'Encurta a legenda do Telegram para 1024 caracteres ou menos.');
        assert.equal(await page.getByRole('dialog').count(), 0);
        await page.getByLabel('Subtítulo (opcional)').fill('Escutar');
        await telegram.getByText('Escutar', { exact: true }).waitFor();
        await button('Publicar no Telegram').click();
        await page.getByRole('dialog', { name: 'Tens a certeza?' }).waitFor();
        await button('Cancelar').click();
        const emojiField = page.getByRole('textbox', { name: 'Emojis', exact: true });
        await emojiField.fill('texto');
        await expectBlocked('Publicar no Telegram', 'Usa apenas emojis, sem espaços.');
        await emojiField.fill('🌿');
        await button('Gerar emojis com IA').click();
        const choices = page.getByRole('group', { name: 'Sugestões de emojis' }).getByRole('button');
        await choices.last().waitFor();
        assert.deepEqual((await choices.allTextContents()).map(text => text.trim()), emojiOptions);
        assert.equal(await emojiField.inputValue(), '🌿');
        assert.deepEqual((await publisher.current(testEditor))?.actions.emojis?.emojiOptions, emojiOptions);
        const bounds = await choices.evaluateAll(buttons => buttons.map(button => {
          const { top, left, right, height } = button.getBoundingClientRect();
          return { top, left, right, height };
        }));
        assert.ok(new Set(bounds.map(bound => bound.top)).size > 1, 'Emoji choices should wrap at phone width');
        assert.ok(bounds.every(({ left, right, height }) => left >= 0 && right <= 390 && height >= 44));

        const deniedOption = emojiOptions[2];
        await page.evaluate(() => {
          Object.defineProperty(navigator.clipboard, 'writeText', {
            value: () => Promise.reject(new DOMException('Denied', 'NotAllowedError')), configurable: true,
          });
        });
        const deniedSave = page.waitForResponse(response => new URL(response.url()).pathname.endsWith('/publisher/save') && response.ok());
        await button('Usar e copiar ' + deniedOption).tap();
        await snackBar.getByText('Não foi possível copiar. Usa a opção Copiar do dispositivo.', { exact: true }).waitFor();
        await page.waitForFunction(option => {
          const field = document.activeElement;
          return field instanceof HTMLInputElement && field.value === option
              && field.selectionStart === 0 && field.selectionEnd === option.length;
        }, deniedOption);
        await deniedSave;
        assert.equal((await publisher.current(testEditor))?.emojis, deniedOption);
        await page.evaluate(() => Reflect.deleteProperty(navigator.clipboard, 'writeText'));

        const chosen = emojiOptions[4];
        await button('Usar e copiar ' + chosen).tap();
        await snackBar.getByText('Emojis copiados.', { exact: true }).waitFor();
        assert.equal(await emojiField.inputValue(), chosen);
        assert.equal(await page.evaluate(() => navigator.clipboard.readText()), chosen);
        await telegram.getByText(chosen + ' Paz & <silêncio>', { exact: true }).waitFor();
        const whatsapp = page.getByRole('region', { name: 'Mensagem para WhatsApp' });
        await whatsapp.getByRole('button', { name: 'Copiar mensagem para WhatsApp' }).click();
        await snackBar.getByText('Mensagem copiada.', { exact: true }).waitFor();
        assert.equal(await page.evaluate(() => navigator.clipboard.readText()),
            'https://youtu.be/example\n\n*🕯️🤫 Paz & <silêncio>*\n_Escutar_');
        if (process.env.MEDITATION_TEST_SCREENSHOT)
          await page.screenshot({ path: process.env.MEDITATION_TEST_SCREENSHOT, fullPage: true });

        await button('Gerar etiquetas com IA').click();
        await button('Cancelar · A gerar etiquetas').waitFor();
        await button('Publicar no site').click();
        const review = page.getByRole('dialog', { name: 'Rever publicação no site' });
        await review.getByText('Oração', { exact: false }).waitFor();
        changeTags.resolve();
        await page.locator('mat-chip-row').getByText('Paz', { exact: true }).waitFor();
        await review.getByRole('button', { name: 'Publicar no site' }).click();
        await snackBar.getByText('Os dados mudaram. Revê e confirma novamente.').waitFor();
        assert.equal((await publisher.current(testEditor))?.actions.cms, undefined);
        // A previous publication was removed from the site, but its completed attempt remains.
        const store = new PublisherStore();
        const cmsKey = 'cms:' + stored.date;
        await store.claimPublication(cmsKey);
        await store.finishPublication(cmsKey, 'ready');
        await button('Publicar no site').click();
        await review.getByText('Oração, Paz', { exact: false }).waitFor();
        await review.getByRole('button', { name: 'Publicar no site' }).click();
        await waitForText('A publicar meditação no site');
        await button('Agendar em Podcast').click();
        await button('Agendar episódio').click();
        await waitForText('A enviar episódio');
        await button('Publicar no Telegram').click();
        const dispatched = page.waitForResponse('**/publisher/action/telegram');
        await page.getByRole('dialog').getByRole('button', { name: 'Publicar no Telegram' }).click();
        assert.ok((await dispatched).ok());
        const publishing = await publisher.current(testEditor);
        for (const action of [ 'cms', 'podcast', 'telegram' ] as const) assert.equal(publishing?.actions[action]?.state, 'running');
        await expectBlocked('Começar de novo', 'Aguarda a conclusão do envio antes de começar de novo.');
        finishPublications.resolve();
        await waitForText('Meditação publicada no site.');
        assert.equal(cmsTitle, 'Paz & <silêncio>');
        assert.equal(await store.publicationState(cmsKey), 'ready');
        await waitForText('Episódio agendado para as 00:00 (Lisboa).');
        assert.equal(podcastTitle, 'Paz & <silêncio>');
        await waitForText('Áudio publicado no canal.');
        await assert.rejects(store.claimPublication('podcast:test:' + stored.date), { status: 409 });
        await assert.rejects(store.claimPublication('telegram:' + services.channel + ':' + stored.date), { status: 409 });
        assert.equal(sends.at(-1)?.form.get('chat_id'), '@meditations');
        assert.equal(sends.at(-1)?.form.get('parse_mode'), 'HTML');
        await assertDraftAudio(sends.at(-1)?.form.get('audio') as File);
        assert.match(String(sends.at(-1)?.form.get('caption')), /<b>🕯️🤫 Paz &amp; &lt;silêncio&gt;<\/b>\n<i>Escutar<\/i>/);

        await button('Gerar vídeo').click();
        await waitForText('Vídeo enviado no Telegram.');
        assert.equal(sends.at(-1)?.method, 'sendVideo');
        publisher = newPublisher();
        await page.reload();
        await waitForText('Áudio publicado no canal.');
        assert.equal(await emojiField.inputValue(), chosen);
        assert.deepEqual((await choices.allTextContents()).map(text => text.trim()), emojiOptions);
        await expectBlocked('Publicar no Telegram', 'Este áudio já foi publicado no Telegram.');
        assert.equal(await page.getByRole('dialog').count(), 0);
        await button('Remover Oração').waitFor();
        assert.equal(transcriptionCount, 1);
        await button('Começar de novo').click();
        await page.getByRole('dialog').getByRole('button', { name: 'Começar de novo' }).click();
        await button('Confirmar data, título e áudio').waitFor();
        assert.equal(await publisher.current(testEditor), null);
        assert.equal(await mongoose.connection.db!.collection('meditation_draft_media.files').countDocuments(), 0);

        await page.route('**/mini-app/api/publisher', route => route.fulfill({ status: 401, json: {} }), { times: 1 });
        await page.reload();
        await expectBlocked('Tentar novamente', 'A sessão expirou. Volta a abrir a aplicação no Telegram.');
        await button('Voltar ao menu').click();
        await button('Meditações').click();
        await page.getByRole('menuitem', { name: 'Publicar meditação' }).click();
        await button('Tentar novamente').waitFor();
        assert.equal(await page.getByRole('progressbar').count(), 0);
      } finally {
        await browser.close();
      }
    } finally {
      await server.stop(true);
      await mongoose.connection.dropDatabase();
      await mongoose.disconnect();
      await rm(root, { recursive: true, force: true });
    }
  });
});
