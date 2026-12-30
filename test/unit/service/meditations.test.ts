import { JSDOM, VirtualConsole } from 'jsdom';
import { describe, it } from 'mocha';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import {
  cleanAudio, mediaDirectory, normalizeMeditationUpload, selectedEmojiOptions, selectedTags, TagSuggestions,
} from '../../../src/service/meditations/media';
import { displayDate, lisbonDay, parseDate } from '../../../src/service/meditations/meditation';
import { emojiCount, publisherTexts } from '../../../src/service/meditations/publisher-text';
import { formValues, Session } from '../../../src/service/meditations/session';
import { detailAudio, MeditationSite, readMeditationAssets } from '../../../src/service/meditations/site';
import { textPages } from '../../../src/service/telegram-bot/commands/meditation.commands';

describe('Portuguese meditation tools', () => {
  it('uses the Lisbon calendar across midnight, daylight saving transitions and year end', () => {
    assert.equal(lisbonDay(new Date('2026-07-01T22:59:59Z')), '2026-07-01');
    assert.equal(lisbonDay(new Date('2026-07-01T23:00:00Z')), '2026-07-02');
    assert.equal(lisbonDay(new Date('2026-10-24T23:30:00Z'), 1), '2026-10-26');
    assert.equal(lisbonDay(new Date('2026-12-31T23:59:59Z'), 1), '2027-01-01');
    assert.equal(parseDate('29/02/2027'), undefined);
    assert.equal(parseDate('2/3/2027'), undefined);
    assert.equal(displayDate(parseDate('29/02/2028')!), '29/02/2028');
  });

  it('shows every item exactly once within the Telegram page budget', () => {
    const lines = Array.from({ length: 250 }, (_, i) => '#' + i + ' · Uma meditação');
    const pages = textPages(lines, 120);
    assert.ok(pages.length > 10);
    assert.ok(pages.every(p => p.length <= 120));
    assert.deepEqual(pages.flatMap(p => p.split('\n\n')), lines);
  });

  it('requires every selected ID to be unique and in the catalog', () => {
    const catalog = [ { id: 'b', name: 'Oração' }, { id: 'x', name: 'Fé' } ];
    for (const bad of [ null, {}, { ids: [] }, { ids: [ 1 ] }, { ids: [ 'b', 'z' ] }, { ids: [ 'x', 'x' ] } ]) {
      assert.throws(() => selectedTags(bad, catalog), /seleção válida/);
    }
    assert.deepEqual(selectedTags({ ids: [ 'x', 'b' ] }, catalog), [ 'Fé', 'Oração' ]);
  });

  it('accepts five ordered emoji options and rejects malformed or equivalent combinations', () => {
    const options = [ '🕯️🤫', '👩🏽‍🤝‍👩🏻🇵🇹', '🌿🙏🕊️', '🏳️‍🌈💡🌅🤲', '🛐2️⃣' ];
    assert.deepEqual(selectedEmojiOptions({ emojis: options }), options);
    for (const invalid of [ null, '🕯️🤫', new Array(5), options.slice(1), [ ...options, '🌿📖' ],
      ...[ null, '🕯️', '🌿🙏🕊️💡🌅', '🕯️ 🤫', '🕯️silêncio', '🕯️🤫', '🤫🕯️', '🤫🕯' ]
          .map(option => [ ...options.slice(0, -1), option ]),
    ]) {
      assert.throws(() => selectedEmojiOptions({ emojis: invalid }), /Não consegui gerar emojis válidos/);
    }
  });

  it('replays successful form controls including repeated, nested and unknown fields', () => {
    const dom = new JSDOM(`<form><input name="token" value="current"><select multiple name="tag[]">
      <option selected value="a">A</option><option selected value="b">B</option></select>
      <textarea name="notes">one &amp; two</textarea><input type="checkbox" name="published" checked value="1">
      <input type="checkbox" name="delete" value="1"><input name="nested[0][field]" value="">
      <fieldset disabled><input name="disabled" value="x"></fieldset><input type="file" name="audio"></form>`,
        { virtualConsole: new VirtualConsole() });
    try {
      assert.deepEqual(Array.from(formValues(dom.window.document.forms[0])), [
        [ 'token', 'current' ], [ 'tag[]', 'a' ], [ 'tag[]', 'b' ], [ 'notes', 'one & two' ], [ 'published', '1' ], [ 'nested[0][field]', '' ],
      ]);
    } finally { dom.window.close(); }
  });

  it('restricts destinations to the configured HTTPS origin and keeps failures generic', async () => {
    const origin = 'https://meditations.example.invalid';
    const session = new Session({ url: origin, username: 'editor-fixture', password: 'private-fixture' });
    try {
      assert.equal(session.url('/pt/login').href, origin + '/pt/login');
      for (const target of [ 'http://meditations.example.invalid/', '//other.example.invalid/', 'https://x@meditations.example.invalid/' ]) {
        assert.throws(() => session.url(target), error => error instanceof Error && !error.message.includes('example.invalid'));
      }
      assert.throws(() => session.label(origin + '/secret'), /consultar/);
    } finally { await session.close(); }
  });

  it('reports missing audio even when other downloads are present on the detail page', () => {
    const url = 'https://meditations.example.invalid/pt/admin/podcast/1';
    const dom = new JSDOM('<a download href="/cover.jpg">Capa</a><a href="/related.mp3">Material relacionado</a>', { url });
    try {
      assert.throws(() => detailAudio(dom.window.document, url), /não tem áudio/);
      dom.window.document.body.innerHTML += '<audio><source src="/media/audio.mp3"></audio>';
      assert.equal(detailAudio(dom.window.document, url), new URL('/media/audio.mp3', url).href);
    } finally { dom.window.close(); }
  });

  it('reads CMS availability without confusing absent and unrecognized media markers', () => {
    const dom = new JSDOM('<table><tr><td data-column="audio"> Sim </td><td data-column="image">Não</td></tr></table>');
    try {
      const row = dom.window.document.querySelector('tr')!;
      assert.deepEqual(readMeditationAssets(row), { audio: true, image: false });
      row.cells[1].textContent = 'A processar';
      assert.deepEqual(readMeditationAssets(row), { audio: true, image: null });
      row.cells[0].remove();
      assert.deepEqual(readMeditationAssets(row), { audio: null, image: null });
    } finally { dom.window.close(); }
  });

  it('submits the selected image and audio together in the CMS creation form', async () => {
    const origin = 'https://meditations.example.invalid';
    const formPath = '/pt/admin/podcast/new';
    const previous = Session.prototype.request;
    let authorized = false;
    let submitted: FormData | undefined;
    Session.prototype.request = async (path, _, body) => {
      const fixture = (html: string, url = path) => ({ status: 200, url: origin + url, bytes: Buffer.from(html) });
      if (path === '/pt/login') {
        return body ? fixture('<main>Signed in</main>', '/pt/admin/podcast')
            : fixture('<form method="post"><input name="_csrf_token" value="login"></form>');
      }
      assert.equal(path, formPath);
      if (body) {
        assert.ok(authorized && body instanceof FormData);
        submitted = body;
        return fixture('<table></table>', '/pt/admin/podcast');
      }
      return fixture(`<form method="post">
        <input name="Podcast[_token]" value="create"><input name="Podcast[title]">
        <input type="date" name="Podcast[publishAt]">
        <select name="Podcast[author]"><option value="a">João</option></select>
        <select name="Podcast[categories][]" multiple><option value="b">Oração</option></select>
        <input type="file" name="Podcast[audioFile][file]"><input type="file" name="Podcast[imageFile][file]">
        </form>`);
    };
    try {
      const site = new MeditationSite({ url: origin, username: 'editor-fixture', password: 'fixture-password' });
      await site.create({
        date: '2026-12-14', title: 'Paz', author: { id: 'a', name: 'João' }, tags: [ { id: 'b', name: 'Oração' } ],
        audio: new Blob([ 'audio' ], { type: 'audio/mpeg' }), image: new Blob([ 'image' ], { type: 'image/jpeg' }),
      }, async () => { authorized = true; });
      assert.equal(submitted?.get('Podcast[publishAt]'), '2026-12-14');
      assert.equal(submitted?.get('Podcast[author]'), 'a');
      assert.deepEqual(submitted?.getAll('Podcast[categories][]'), [ 'b' ]);
      assert.equal(await (submitted?.get('Podcast[audioFile][file]') as File).text(), 'audio');
      assert.equal(await (submitted?.get('Podcast[imageFile][file]') as File).text(), 'image');
    } finally {
      Session.prototype.request = previous;
    }
  });

  it('counts joined emojis and formats optional copy and Telegram caption fields', () => {
    assert.equal(emojiCount('👩🏽‍🤝‍👩🏻🇵🇹🕯️2️⃣'), 4);
    for (const invalid of [ '🕯️ 🤫', '🕯️ 🤫', '🕯️A', '1' ]) assert.equal(emojiCount(invalid), undefined);
    const text = publisherTexts({ title: 'Paz < e > fé', date: '2026-12-14', emojis: '', subtitle: '', youtube: '' });
    assert.equal(text.date, '14-12-26');
    assert.equal(text.whatsapp, '*Paz < e > fé*');
    assert.match(text.telegram, /<b>Paz &lt; e &gt; fé<\/b>/);
    assert.ok(!text.telegram.includes('YouTube'));
  });

  it('strips embedded audio tags and cover streams from the outgoing MP3', async () => {
    const audio = execFileSync('ffmpeg', [ '-v', 'error', '-f', 'lavfi', '-i', 'sine=frequency=200',
      '-t', '0.1', '-metadata', 'artist=private-fixture', '-f', 'mp3', 'pipe:1' ]);
    const result = await cleanAudio(audio, AbortSignal.timeout(10_000));
    const data = Buffer.from(await result.arrayBuffer());
    const probe = JSON.parse(execFileSync('ffprobe', [ '-v', 'error', '-show_streams', '-show_format', '-of', 'json', 'pipe:0' ],
        { input: data }).toString());
    assert.deepEqual(probe.streams.map((s: { codec_name: string }) => s.codec_name), [ 'mp3' ]);
    assert.equal(probe.streams[0].bit_rate, '96000');
    assert.equal(probe.format.tags, undefined);
    assert.ok(!data.includes('private-fixture'));
  });

  it('distinguishes an interrupted Whisper process from empty speech and releases the slot', async () => {
    const audio = execFileSync('ffmpeg', [ '-v', 'error', '-f', 'lavfi', '-i', 'sine=frequency=200',
      '-t', '0.1', '-f', 'mp3', 'pipe:1' ]);
    await mediaDirectory(async dir => {
      const originalPath = process.env.PATH;
      const cli = join(dir, 'whisper-cli');
      const suggestions = Object.assign(new TagSuggestions({}), { transcriptEnabled: true });
      const transcribe = () => suggestions.transcript(audio, AbortSignal.timeout(10_000));
      try {
        process.env.PATH = dir + ':' + originalPath;
        await writeFile(cli, '#!/bin/sh\nexit 137\n', { mode: 0o700 });
        await assert.rejects(transcribe, { kind: 'transcriptInterrupted' });
        const output = '#!/usr/bin/env bun\nawait Bun.write(process.argv.at(-1) + ".txt", ';
        await writeFile(cli, output + '" ");');
        await assert.rejects(transcribe, { kind: 'transcriptEmpty' });
        await writeFile(cli, output + '"Texto");');
        assert.equal(await transcribe(), 'Texto');
      } finally {
        process.env.PATH = originalPath;
      }
    });
  });

  const uploadedAudioFormats = [
    { extension: 'mp3', options: [ '-c:a', 'libmp3lame', '-b:a', '192k' ] },
    { extension: 'ogg', options: [ '-c:a', 'libvorbis' ] },
    { extension: 'opus', options: [ '-c:a', 'libopus' ] },
    { extension: 'mp4', options: [ '-f', 'lavfi', '-i', 'color=size=32x32', '-c:v', 'mpeg4', '-c:a', 'aac' ] },
    { extension: 'm4a', options: [ '-c:a', 'aac', '-ar', '8000' ] },
  ];

  for (const { extension, options } of uploadedAudioFormats) {
    it(`converts a publisher ${ extension } upload into an audio-only 128 kbps MP3`, async () => {
      await mediaDirectory(async dir => {
        const path = join(dir, 'source.' + extension);
        execFileSync('ffmpeg', [ '-v', 'error', '-f', 'lavfi', '-i', 'sine=frequency=200',
          ...options, '-t', '0.5', '-metadata', 'title=Upload fixture', path ]);
        const result = await normalizeMeditationUpload(Bun.file(path), AbortSignal.timeout(10_000));
        assert.equal(result.type, 'audio/mpeg');
        const bytes = Buffer.from(await result.arrayBuffer());
        const probe = JSON.parse(execFileSync('ffprobe', [ '-v', 'error', '-show_streams', '-show_format',
          '-of', 'json', 'pipe:0' ], { input: bytes }).toString());
        assert.equal(probe.format.format_name, 'mp3');
        assert.deepEqual(probe.streams.map(({ codec_name }: { codec_name: string }) => codec_name), [ 'mp3' ]);
        assert.equal(probe.streams[0].bit_rate, '128000');
        assert.equal(probe.format.tags, undefined);
      });
    });
  }

  it('rejects MP4 uploads that have no audio track', async () => {
    await mediaDirectory(async dir => {
      const path = join(dir, 'silent.mp4');
      execFileSync('ffmpeg', [ '-v', 'error', '-f', 'lavfi', '-i', 'color=size=32x32',
        '-c:v', 'mpeg4', '-t', '0.5', path ]);
      await assert.rejects(() => normalizeMeditationUpload(Bun.file(path), AbortSignal.timeout(10_000)),
          /Não consegui processar o ficheiro de áudio/);
    });
  });
});
