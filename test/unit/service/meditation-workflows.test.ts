import { describe, it } from 'mocha';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { AudioDeliveryUncertain, formatMeditation, prepareAudio, sendPreparedAudio } from '../../../src/service/meditation-workflows/audio';
import { TelegramRejection } from '../../../src/service/telegram-bot/telegram-rejection';
import type IBotUtilsService from '../../../src/service/telegram-bot/interfaces/i-bot-utils.service';

describe('Meditation form workflows', () => {
  const fields = { url: 'https://youtu.be/example', title: 'Dar graças', subtitle: 'Todos os dias' };
  const metadata = { title: fields.title, performer: '10-12-26', duration: 12, caption: '*Dar graças*' };
  const audio = new Blob(['content'], {type: 'audio/mpeg'});

  it('prepares the same messages from form fields and a pasted chat draft', () => {
    const formatted = formatMeditation(fields);
    assert.deepEqual(formatted, formatMeditation({text: [fields.url, '', '*' + fields.title + '*', '_' + fields.subtitle + '_'].join('\n')}));
    assert.equal(formatMeditation({url: fields.url, title: 'Um só título'}).descr2, undefined);
    assert.throws(() => formatMeditation({...fields, url: 'javascript:alert(1)'}));
  });

  it('reads the uploaded MP3 and rejects non-audio content', async () => {
    const mp3 = execFileSync('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', 'sine=frequency=250',
      '-t', '1.2', '-f', 'mp3', 'pipe:1']);
    const formatted = formatMeditation(fields);
    const prepared = await prepareAudio(new Blob([new Uint8Array(mp3)]), formatted);
    assert.deepEqual(prepared, {title: fields.title, performer: formatted.date, duration: 1, caption: formatted.telegram});
    await assert.rejects(prepareAudio(audio, formatted), /MP3 válido/);
  });

  it('addresses the selected destination after the final permission check', async () => {
    const destinations: string[] = [];
    const api: Pick<IBotUtilsService, 'apiMethod'> = {apiMethod: async (method, body) => {
      assert.equal(method, 'sendAudio');
      assert.ok(body instanceof FormData);
      assert.equal(body.get('caption'), metadata.caption);
      destinations.push(String(body.get('chat_id')));
    }};
    const authorize = async () => {};
    for (const target of [322, 'canal', '@canal', '-100123']) await sendPreparedAudio(api, target, audio, metadata, authorize);
    await assert.rejects(sendPreparedAudio(api, 200, audio, metadata, async () => { throw new Error('revoked'); }), /revoked/);
    assert.deepEqual(destinations, ['322', '@canal', '@canal', '-100123']);
  });

  it('distinguishes confirmed rejections from uncertain delivery', async () => {
    const dispatch = (error: Error) => sendPreparedAudio({apiMethod: async () => { throw error; }},
      42, audio, metadata, async () => {});
    await assert.rejects(dispatch(new TelegramRejection()), TelegramRejection);
    await assert.rejects(dispatch(new Error('timeout')), AudioDeliveryUncertain);
  });
});
