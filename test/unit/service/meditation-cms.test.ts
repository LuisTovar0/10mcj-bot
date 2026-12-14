import assert from 'node:assert/strict';
import { describe, it } from 'mocha';
import {
  compareCms, fileHash, selectedCmsFields, type CmsDraft, type CmsPost,
} from '../../../src/service/meditations/cms';
import { Session, podcastPath } from '../../../src/service/meditations/session';
import { MeditationSite } from '../../../src/service/meditations/site';

const date = '2026-12-14';
const author = { id: 'a', name: 'João' };
const tag = { id: 't', name: 'Paz' };
const draft: CmsDraft = {
  id: 'draft', date, revision: 1, title: 'Novo', author, tags: [ tag ],
  audio: new Blob([ 'mp3' ]), image: new Blob([ 'jpeg' ]),
};

describe('Selective CMS publication', () => {
  it('compares media by content, ignores tag order and binds confirmation to the post and revision', async () => {
    const other = { id: 'u', name: 'União' };
    const post: CmsPost = { ...draft, id: '1', tags: [ tag, other ], audio: new Blob([ 'original' ]) };
    const input = { ...draft, tags: [ other, tag ], sourceHashes: { audio: await fileHash(post.audio!) } };
    const review = await compareCms(input, post);
    assert.deepEqual(review.changes, []);
    assert.throws(() => selectedCmsFields(review, { key: review.key, fields: [] }), /mudou/);
    for (const changed of [ { id: '2' }, { title: 'Novo título' }, { image: new Blob([ 'outro' ]) } ]) {
      assert.notEqual((await compareCms(input, { ...post, ...changed })).key, review.key);
    }
    assert.notEqual((await compareCms({ ...input, revision: 2 }, post)).key, review.key);
    await assert.rejects(compareCms({ ...input, cmsId: '2' }, post), /mudou/);
    await assert.rejects(compareCms({ ...input, cmsId: '1' }, null), /mudou/);
    const create = await compareCms(draft, null);
    assert.throws(() => selectedCmsFields(create, { key: review.key, fields: [] }), /mudou/);
    assert.throws(() => selectedCmsFields(create, { key: create.key, fields: [ 'image' ] }), /mudou/);
  });

  it('reads selected CMS values and submits only the reviewed changes with a fresh token and intact unrelated fields', async () => {
    const origin = 'https://cms.example.invalid';
    const site = new MeditationSite({ url: origin, username: 'test-user', password: 'test-password' });
    const detail = podcastPath + '/42';
    const previous = Session.prototype.request;
    let rows = 1;
    let oldTitle = 'Anterior';
    let token = 0;
    let authorized = false;
    const writes: FormData[] = [];
    Session.prototype.request = async (path, _, body) => {
      const fixture = (html: string, url = path) => ({
        status: 200, url: new URL(url, origin).href, bytes: Buffer.from(html),
      });
      if (path === '/pt/login') return body ? fixture('OK', podcastPath)
          : fixture('<form method="post"><input name="_csrf_token" value="login"></form>');
      if (path.startsWith(podcastPath + '?')) {
        const row = `<tr data-id="42"><td data-column="publishAt">14/12/2026</td><td data-column="title">${ oldTitle }</td>
          <td data-column="author">Maria</td><td data-column="audio">Sim</td><td data-column="image">Sim</td></tr>`;
        return fixture('<table><tbody>' + row.repeat(rows) + '</tbody></table>');
      }
      if (path === detail) return fixture(`<img src="/logo"><audio src="/voice"></audio>
          <div class="field-image"><a href="/cover"><img src="/thumb"></a></div>`);
      if (path === origin + '/voice') return fixture('voz');
      if (path === origin + '/cover') return fixture('capa');
      assert.equal(path, detail + '/edit');
      if (body) {
        assert.ok(authorized && body instanceof FormData);
        writes.push(body);
        return fixture('<table></table>', podcastPath);
      }
      return fixture(`<form method="post">
        <input name="Podcast[_token]" value="token-${ ++token }"><input name="Podcast[title]" value="${ oldTitle }">
        <input name="Podcast[publishAt]" value="14/12/2026">
        <select name="Podcast[author]"><option value="a">João</option><option selected value="b">Maria</option></select>
        <select name="Podcast[categories][]" multiple><option value="t">Paz</option>
          <option value="u" selected>União</option><option value="v" selected>Oração</option></select>
        <input name="Podcast[books][0][chapter]" value="2"><input name="Podcast[medias][0][link]" value="abc">
        <textarea name="Podcast[bibleQuote]">Texto original</textarea>
        <input type="file" name="Podcast[audioFile][file]"><input type="file" name="Podcast[imageFile][file]">
        <input type="checkbox" checked name="Podcast[audioFile][delete]" value="1"></form>`);
    };
    const signal = AbortSignal.timeout(10_000);
    try {
      const post = await site.cmsPost(date, signal);
      assert.equal(post?.id, '42');
      assert.equal(post?.author?.id, 'b');
      assert.deepEqual(post?.tags.map(item => item.id), [ 'u', 'v' ]);
      assert.equal(await post?.audio?.text(), 'voz');
      assert.equal(await post?.image?.text(), 'capa');
      const review = await compareCms(draft, post);
      assert.deepEqual(review.changes, [ 'title', 'author', 'tags', 'audio', 'image' ]);
      const send = (fields: typeof review.changes) => site.publishCms(draft, { key: review.key, fields },
          async () => { authorized = true; }, signal);
      assert.equal(await send([ 'title', 'image' ]), '42');
      const [ saved ] = writes;
      assert.equal(saved.get('Podcast[_token]'), 'token-2');
      assert.equal(saved.get('Podcast[title]'), draft.title);
      assert.equal(saved.get('Podcast[author]'), 'b');
      assert.deepEqual(saved.getAll('Podcast[categories][]'), [ 'u', 'v' ]);
      assert.equal(saved.get('Podcast[bibleQuote]'), 'Texto original');
      assert.equal(saved.get('Podcast[books][0][chapter]'), '2');
      assert.equal(saved.get('Podcast[medias][0][link]'), 'abc');
      assert.equal(saved.has('Podcast[audioFile][file]'), false);
      assert.equal(saved.has('Podcast[audioFile][delete]'), false);
      assert.equal(await (saved.get('Podcast[imageFile][file]') as File).text(), 'jpeg');
      await send([ 'audio', 'author', 'tags' ]);
      assert.equal(writes[1].get('Podcast[title]'), oldTitle);
      assert.equal(writes[1].get('Podcast[author]'), 'a');
      assert.deepEqual(writes[1].getAll('Podcast[categories][]'), [ 't' ]);
      assert.equal(writes[1].has('Podcast[imageFile][file]'), false);
      assert.equal(await (writes[1].get('Podcast[audioFile][file]') as File).text(), 'mp3');
      // The date was free at confirmation, but another post exists by the time the lock is acquired.
      const create = await compareCms(draft, null);
      await assert.rejects(site.publishCms(draft, { key: create.key, fields: [] }, async () => {}, signal), /mudou/);
      await assert.rejects(send([]), /mudou/);
      await assert.rejects(send([ 'title', 'title' ]), /mudou/);
      oldTitle = 'Outra edição';
      await assert.rejects(send([ 'image' ]), /mudou/);
      rows = 2;
      await assert.rejects(send([ 'image' ]), /várias/);
      rows = 0;
      await assert.rejects(send([ 'image' ]), /mudou/);
      assert.equal(writes.length, 2);
    } finally { Session.prototype.request = previous; }
  });
});
