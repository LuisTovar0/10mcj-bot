import { uploadLimitBytes } from '../media-limits';
import { cmsFields, type CmsField, type CmsSelection } from '../telegram-mini-app/contracts';
import { type CmsDraft, type CmsPost, compareCms, selectedCmsFields } from './cms';
import {
  type Choice, displayDate, type Meditation, type MeditationAssets, MeditationError, parseDate,
} from './meditation';
import { type Credentials, formValues, loginPath, podcastPath, required, Session } from './session';

const categoriesPath = '/pt/admin/category';
const newPath = podcastPath + '/new';
const fields = {
  token: 'Podcast[_token]', date: 'Podcast[publishAt]', title: 'Podcast[title]', author: 'Podcast[author]',
  tags: 'Podcast[categories][]', audio: 'Podcast[audioFile][file]', image: 'Podcast[imageFile][file]',
};

interface Creation {
  date: string;
  title: string;
  author: Choice;
  tags: Choice[];
  audio: Blob;
  image?: Blob;
}

class AuthorizationFailure {
  constructor(readonly error: unknown) {}
}

function formDate(value: string) {
  return parseDate(value) ?? parseDate(displayDate(value));
}

function idFrom(row: Element, path: string, url: string): string {
  let id = row.getAttribute('data-id');
  for (const link of row.querySelectorAll<HTMLAnchorElement>('a[href]')) {
    if (id) break;
    const target = new URL(link.href, url);
    if (target.origin !== new URL(url).origin || !target.pathname.startsWith(path + '/')) continue;
    id = target.pathname.slice(path.length + 1).match(/^([\w-]+)(?:\/edit)?$/)?.[1] ?? null;
  }
  if (!id || !/^[\w-]+$/.test(id)) throw new MeditationError('changed');
  return id;
}

function optionalCell(row: HTMLTableRowElement, field: string): HTMLTableCellElement | null {
  const named = row.querySelector<HTMLTableCellElement>(`td[data-column="${ field }"], td[data-property="${ field }"]`);
  if (named) return named;
  const headers = row.closest('table')?.querySelectorAll('thead th');
  const index = Array.from(headers ?? []).findIndex(th => {
    const href = th.querySelector<HTMLAnchorElement>('a[href]')?.href;
    return th.getAttribute('data-column') === field || (href && new URL(href).searchParams.has('sort[' + field + ']'));
  });
  return row.cells.item(index);
}

function cell(row: HTMLTableRowElement, field: string): HTMLTableCellElement {
  return required(optionalCell(row, field));
}

function assetStatus(cell: HTMLTableCellElement | null) {
  const value = cell?.textContent.trim().normalize('NFC').toLowerCase();
  if (value === 'sim') return true;
  if (value === 'não') return false;
  return null;
}

export type SiteMeditation = Meditation & { assets: MeditationAssets };

export function readMeditationAssets(row: HTMLTableRowElement): MeditationAssets {
  return { image: assetStatus(optionalCell(row, 'image')), audio: assetStatus(optionalCell(row, 'audio')) };
}

function options(form: HTMLFormElement, name: string, session: Session): Choice[] {
  const select = required(form.querySelector<HTMLSelectElement>(`select[name="${ name }"]`));
  return Array.from(select.options).filter(option => option.value && !option.matches(':disabled')).map(option => ({
    id: option.value, name: session.label(option.textContent),
  }));
}

function audioSource(element: Element, url: string) {
  const player = audioPlayer(element, url);
  if (player) return player;
  const link = element.querySelector<HTMLAnchorElement>('a[type^="audio/"][href], a[href*=".mp3" i], a[href*=".m4a" i], a[href*=".ogg" i]');
  const src = link?.getAttribute('href');
  return src ? new URL(src, url).href : undefined;
}

function audioPlayer(element: ParentNode, url: string) {
  const src = element.querySelector('audio[src], audio source[src]')?.getAttribute('src');
  return src ? new URL(src, url).href : undefined;
}

function imageSource(element: ParentNode) {
  const field = element.querySelector('[data-property="image"], [data-column="image"], .field-image, .field-vich_image, .field-vichimage');
  const href = field?.querySelector('a[href]:has(img), a[download][href], a[href*=".jpg" i], a[href*=".png" i]')?.getAttribute('href');
  return href && !href.startsWith('#') ? href : field?.querySelector('img[src]')?.getAttribute('src');
}

export function detailAudio(doc: Document, url: string): string {
  const player = audioPlayer(doc, url);
  if (player) return player;
  const field = doc.querySelector('[data-property="audio"], .field-audio');
  const link = field && audioSource(field, url);
  if (!link) throw new MeditationError('audio');
  return link;
}

export class MeditationSite {
  constructor(private readonly credentials: Credentials) {}

  private async operation<T>(work: (session: Session) => Promise<T>, signal?: AbortSignal): Promise<T> {
    try {
      const session = new Session(this.credentials, signal);
      try {
        await session.signIn();
        return await work(session);
      } finally {
        await session.close();
      }
    } catch (error) {
      if (error instanceof AuthorizationFailure) throw error.error;
      if (error instanceof MeditationError) throw error;
      throw new MeditationError('unavailable');
    }
  }

  private async rows<T>(session: Session, path: string, params: URLSearchParams,
                        read: (row: HTMLTableRowElement, url: string) => T): Promise<T[]> {
    const result: T[] = [];
    let page = 1;
    for (; ;) {
      params.set('page', String(page));
      const next = await session.html(path + '?' + params, (doc, url) => {
        if (new URL(url).pathname !== path) throw new MeditationError('changed');
        const table = required(doc.querySelector('table.datagrid, main table, table'));
        for (const row of table.querySelectorAll<HTMLTableRowElement>('tbody tr')) {
          if (row.matches('.no-results, .empty-row') || (row.cells.length === 1 && row.cells[0].hasAttribute('colspan'))) continue;
          result.push(read(row, url));
        }
        let nextPage = Infinity;
        for (const link of doc.querySelectorAll<HTMLAnchorElement>('.pagination a[href], a[rel~="next"]')) {
          if (link.closest('.disabled, [aria-disabled="true"]')) continue;
          const target = session.url(link.href, url);
          const number = Number(target.searchParams.get('page'));
          if (target.pathname !== path || !Number.isSafeInteger(number) || number <= 0) throw new MeditationError('changed');
          if (number > page) nextPage = Math.min(nextPage, number);
        }
        return nextPage;
      });
      if (next === Infinity) return result;
      if (next !== page + 1) throw new MeditationError('changed');
      page = next;
    }
  }

  private async records(session: Session, day: string, comparison: '=' | '>') {
    const params = new URLSearchParams({
      'filters[publishAt][comparison]': comparison, 'filters[publishAt][value]': displayDate(day),
      'sort[publishAt]': 'ASC',
    });
    return this.rows(session, podcastPath, params, (row, url) => {
      const dateCell = cell(row, 'publishAt');
      const raw = dateCell.querySelector('time')?.getAttribute('datetime') ?? dateCell.textContent.trim();
      const iso = raw.match(/^\d{4}-\d{2}-\d{2}/)?.[0];
      const date = required(formDate(iso ?? raw));
      const record = {
        id: idFrom(row, podcastPath, url), date, title: session.label(cell(row, 'title').textContent),
        author: session.label(cell(row, 'author').textContent),
      };
      return { record, audio: audioPlayer(row, url), assets: readMeditationAssets(row) };
    });
  }

  upcoming(day: string): Promise<SiteMeditation[]> {
    return this.operation(async session => (await this.records(session, day, '>'))
        .map(({ record, assets }) => ({ ...record, assets }))
        .filter(row => row.date > day).sort((a, b) => a.date.localeCompare(b.date)), AbortSignal.timeout(22_000));
  }

  private async byDate(session: Session, day: string) {
    const rows = (await this.records(session, day, '=')).filter(row => row.record.date === day);
    if (rows.length > 1) throw new MeditationError('ambiguous');
    return rows[0] ?? null;
  }

  private async lookup(session: Session, day: string) {
    const row = await this.byDate(session, day);
    if (!row) throw new MeditationError('missing');
    return row;
  }

  find(day: string) {
    return this.operation(async session => (await this.lookup(session, day)).record);
  }

  findWithAssets(day: string): Promise<SiteMeditation> {
    return this.operation(async session => {
      const { record, assets } = await this.lookup(session, day);
      return { ...record, assets };
    }, AbortSignal.timeout(22_000));
  }

  audio(day: string, signal?: AbortSignal) {
    return this.operation(async session => {
      const { record, audio } = await this.lookup(session, day);
      const src = audio ?? await session.html(podcastPath + '/' + record.id, detailAudio);
      const result = await session.request(src, 50 * 1024 * 1024);
      if (result.status !== 200 || !result.bytes.length) throw new MeditationError('audio');
      return { title: record.title, bytes: result.bytes };
    }, signal);
  }

  tags(signal?: AbortSignal): Promise<Choice[]> {
    return this.operation(session => this.rows(session, categoriesPath, new URLSearchParams(), (row, url) => ({
      id: idFrom(row, categoriesPath, url), name: session.label(cell(row, 'title').textContent),
    })), signal);
  }

  private readForm<T>(session: Session, path: string, read: (form: HTMLFormElement) => T) {
    return session.html(path, (doc, url) => {
      if (session.url(path).href !== url) throw new MeditationError('changed');
      const token = required(doc.querySelector<HTMLInputElement>(`input[name="${ fields.token }"]`));
      required(token.value);
      const form = required(token.form);
      session.checkForm(form, url);
      return read(form);
    });
  }

  choices() {
    return this.operation(session => this.readForm(session, newPath, form => ({
      authors: options(form, fields.author, session), tags: options(form, fields.tags, session),
    })));
  }

  private async readPost(session: Session, date: string) {
    const row = await this.byDate(session, date);
    if (!row) return null;
    const { record, assets } = row;
    const detail = podcastPath + '/' + record.id;
    const sources = await session.html(detail, (doc, url) => {
      if (new URL(url).pathname !== detail) throw new MeditationError('changed');
      let audio = row.audio;
      if (!audio && assets.audio !== false) {
        try { audio = detailAudio(doc, url); } catch (error) {
          if (!(error instanceof MeditationError && error.kind === 'audio')) throw error;
        }
      }
      const image = imageSource(doc);
      return { audio, image: image && new URL(image, url).href };
    });
    const download = async (kind: 'audio' | 'image') => {
      const src = sources[kind];
      if (assets[kind] === false) return;
      if (!src) return assets[kind] ? null : undefined;
      // A failed download is not evidence that the site needs a replacement file.
      const result = await session.request(src, kind === 'audio' ? 50 * 1024 * 1024 : uploadLimitBytes);
      if (result.status === 404) return null;
      if (result.status !== 200 || !result.bytes.length || new URL(result.url).pathname === loginPath)
        throw new MeditationError('unavailable');
      return new Blob([ new Uint8Array(result.bytes) ]);
    };
    const audio = await download('audio');
    const image = await download('image');
    const path = detail + '/edit';
    return this.readForm(session, path, form => {
      const editor = this.editor(session, form);
      const { values, authors, tags } = editor;
      if (formDate(String(values.get(fields.date))) !== date) throw new MeditationError('changed');
      const author = values.get(fields.author);
      const post: CmsPost = {
        id: record.id, date, title: session.label(String(required(values.get(fields.title)))),
        author: author ? required(authors.find(item => item.id === author)) : null,
        tags: values.getAll(fields.tags).map(id => required(tags.find(item => item.id === id))), audio, image,
      };
      return { post, editor, path };
    });
  }

  cmsPost(date: string, signal: AbortSignal) {
    return this.operation(async session => (await this.readPost(session, date))?.post ?? null, signal);
  }

  private editor(session: Session, form: HTMLFormElement) {
    const date = required(form.querySelector<HTMLInputElement>(`[name="${ fields.date }"]`));
    required(form.querySelector(`[name="${ fields.title }"]`));
    const values = formValues(form);
    values.delete('Podcast[audioFile][delete]');
    values.delete('Podcast[imageFile][delete]');
    return {
      values, iso: date.type === 'date', authors: options(form, fields.author, session),
      tags: options(form, fields.tags, session),
      audio: !!form.querySelector(`input[type=file][name="${ fields.audio }"]`),
      image: !!form.querySelector(`input[type=file][name="${ fields.image }"]`),
    };
  }

  private writeFields(editor: ReturnType<MeditationSite['editor']>, input: Creation | CmsDraft, selected: Set<CmsField>) {
    const { values, authors, tags } = editor;
    const available = (item: Choice, choices: Choice[]) => choices.some(c => c.id === item.id && c.name === item.name);
    if (selected.has('title')) values.set(fields.title, input.title);
    if (selected.has('author')) {
      if (!input.author || !available(input.author, authors)) throw new MeditationError('changed');
      values.set(fields.author, input.author.id);
    }
    if (selected.has('tags')) {
      if (!input.tags.length || !input.tags.every(tag => available(tag, tags))) throw new MeditationError('changed');
      values.delete(fields.tags);
      for (const tag of input.tags) values.append(fields.tags, tag.id);
    }
    if (selected.has('audio')) {
      if (!editor.audio || !input.audio) throw new MeditationError('changed');
      values.set(fields.audio, input.audio, 'meditacao.mp3');
    }
    if (selected.has('image') && input.image) {
      if (!editor.image) throw new MeditationError('changed');
      values.set(fields.image, input.image, 'imagem.jpg');
    }
    return values;
  }

  publishCms(input: CmsDraft, selection: CmsSelection, authorize: () => Promise<void>, signal: AbortSignal) {
    return this.operation(async session => {
      const existing = await this.readPost(session, input.date);
      const review = await compareCms(input, existing?.post ?? null);
      const selected = selectedCmsFields(review, selection);
      if (existing) {
        const body = this.writeFields(existing.editor, input, selected);
        await this.submit(session, existing.path, body, authorize);
        return existing.post.id;
      }
      if (!input.image || !input.audio || !input.author) throw new MeditationError('rejected');
      await this.createPost(session, input, authorize);
      // The success redirect points at the list, not the new record.
      try { return (await this.lookup(session, input.date)).record.id; } catch { throw new MeditationError('uncertain'); }
    }, signal);
  }

  private async submit(session: Session, path: string, body: FormData, authorize: () => Promise<void>) {
    body.set('ea[newForm][btn]', 'saveAndReturn');
    try {
      await authorize();
    } catch (error) {
      throw new AuthorizationFailure(error);
    }
    try {
      await session.html(path, (doc, url, status) => {
        const validation = Array.from(doc.querySelectorAll('.invalid-feedback, .form-error-message, .alert-danger, .form-errors, .help-block.error')).map(el => el.textContent).join(' ');
        const date = doc.querySelector(`[name="${ fields.date }"]`);
        const dateError = date?.closest('.form-group, .form-field, .field-date')?.querySelector('.invalid-feedback, .form-error-message');
        if ((date?.matches('.is-invalid, [aria-invalid="true"]') || dateError) &&
            /j[áa].*(?:usad|utilizad|existe)|already.*(?:used|taken)/is.test(dateError?.textContent || validation)) {
          throw new MeditationError('duplicate');
        }
        if (/(?:data|date|dia).*(?:j[áa] (?:existe|está|foi)|duplicad|already|utilizad|em uso)|(?:j[áa] existe|duplicad|already|existe uma medita).*?(?:data|date|dia)/is.test(validation)) {
          throw new MeditationError('duplicate');
        }
        if (validation.trim() || status === 422) throw new MeditationError('rejected');
        if (new URL(url).pathname !== podcastPath || !doc.querySelector('table') || doc.querySelector(`[name="${ fields.token }"]`)) {
          throw new MeditationError('uncertain');
        }
      }, body);
    } catch (error) {
      if (error instanceof MeditationError && [ 'duplicate', 'rejected' ].includes(error.kind)) throw error;
      throw new MeditationError('uncertain');
    }
  }

  replaceImage(record: Meditation, image: Blob, authorize: () => Promise<void>) {
    return this.operation(async session => {
      const { record: current } = await this.lookup(session, record.date);
      if (current.id !== record.id || current.title !== record.title || current.author !== record.author)
        throw new MeditationError('changed');
      const path = podcastPath + '/' + current.id + '/edit';
      const body = await this.readForm(session, path, form => {
        const values = formValues(form);
        if (formDate(String(values.get(fields.date))) !== record.date ||
            !form.querySelector(`input[type=file][name="${ fields.image }"]`)) throw new MeditationError('changed');
        values.set(fields.image, image, 'imagem.jpg');
        return values;
      });
      await this.submit(session, path, body, authorize);
    });
  }

  private async createPost(session: Session, input: Creation | CmsDraft, authorize: () => Promise<void>) {
    const editor = await this.readForm(session, newPath, form => this.editor(session, form));
    const body = this.writeFields(editor, input, new Set(cmsFields));
    body.set(fields.date, editor.iso ? input.date : displayDate(input.date));
    await this.submit(session, newPath, body, authorize);
  }

  create(input: Creation, authorize: () => Promise<void>, signal?: AbortSignal) {
    return this.operation(session => this.createPost(session, input, authorize), signal);
  }
}
