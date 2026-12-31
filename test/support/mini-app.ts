import { createHash, createHmac } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { videoUpload } from '../../src/service/telegram-bot/commands/video-files';
import type { MiniAppServices } from '../../src/service/telegram-mini-app/api';
import { MiniAppJobs } from '../../src/service/telegram-mini-app/jobs';

export const testBotToken = 'test-bot-token';
export const testEditor = 7000000001;
export const testRecord = {
  id: 'm1', date: '2026-12-10', title: 'Uma pausa', author: 'João',
  status: { image: true, audio: true, youtube: null, podcast: true },
};

export function launchData(id = testEditor, age = 0) {
  const values = new URLSearchParams({
    auth_date: String(Math.floor(Date.now() / 1000) - age), query_id: 'signed query',
    user: JSON.stringify({ id, username: 'editor', first_name: 'Inês & José' }),
  });
  const key = createHmac('sha256', 'WebAppData').update(testBotToken).digest();
  const data = [ ...values ].map(([ k, v ]) => k + '=' + v).join('\n');
  values.set('hash', createHmac('sha256', key).update(data).digest('hex'));
  return values.toString();
}

export function miniAppFixture(root: string) {
  const sends: { method: string; form: FormData }[] = [];
  const writes: string[] = [];
  const covers: Parameters<MiniAppServices['media']['createCover']>[1][] = [];
  const publications: Parameters<MiniAppServices['site']['create']>[0][] = [];
  const background = () => readFile('files/rapaz.jpg');
  const services: MiniAppServices = {
    channel: 'meditations',
    jobs: new MiniAppJobs(root),
    lists: { admission: async () => 'allowed', canEditUser: async id => id === testEditor },
    telegram: {
      token: testBotToken,
      apiResult: async (method, form) => {
        sends.push({ method, form: form as FormData });
        return { id: 'prepared-message' };
      },
      apiMethod: async (method, form) => { sends.push({ method, form: form as FormData }); },
    },
    site: {
      enabled: true, suggestionsEnabled: true, upcoming: async () => [ testRecord ],
      find: async () => testRecord, choices: async () => ({
        authors: [ { id: 'a1', name: 'João' } ], tags: [ { id: 't1', name: 'Oração' } ],
      }),
      transcript: async () => 'Transcrição',
      suggest: async () => [ 'Oração' ],
      audio: async () => ({ title: testRecord.title, audio: new Blob([ 'cleaned audio' ], { type: 'audio/mpeg' }) }),
      create: async (input, check) => {
        await check();
        publications.push(input);
        writes.push('create');
      },
      cmsPost: async () => null,
      publishCms: async (_, __, check) => {
        await check();
        writes.push('cms');
        return testRecord.id;
      },
      replaceImage: async (_, __, check) => {
        await check();
        writes.push('image');
      },
    },
    media: {
      coverEnabled: true, coverBackground: background,
      coverDefaults: async () => ({
        date: testRecord.date, style: { layout: 'vertical', template: 'regular', separatorColor: '#0096aa' },
        backgroundHash: createHash('sha256').update(await background()).digest('hex'),
        backgroundLabel: 'Imagem incluída',
      }),
      createCover: async (owner, input, dir, __, check) => {
        covers.push(input);
        const path = join(dir, 'capa.png');
        await Bun.write(path, Bun.file('files/legacy-thumbnail-pieces/symbol.png'));
        return {
          path, name: 'capa.png', type: 'image/png', deliver: async () => {
            await check();
            writes.push('cover:' + owner);
          },
        };
      },
      createVideo: async (owner, _, dir, __, check) => {
        const path = join(dir, 'meditacao.mp4');
        await Bun.write(path, Bun.file('files/animation.mp4'));
        return {
          path, name: 'meditacao.mp4', type: 'video/mp4',
          deliver: async () => {
            const form = await videoUpload(owner, path, 12);
            await check();
            await services.telegram.apiMethod('sendVideo', form);
            writes.push('video:' + owner);
          },
        };
      },
    },
  };
  return { services, sends, writes, covers, publications };
}
