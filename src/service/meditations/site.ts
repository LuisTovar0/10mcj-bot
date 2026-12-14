import { type Choice, displayDate, type Meditation, type MeditationAssets, MeditationError, parseDate } from './meditation';
import { type Credentials, formValues, podcastPath, required, Session } from './session';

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

  create(input: Creation, authorize: () => Promise<void>, signal?: AbortSignal) {
    return this.operation(async session => {
      const body = await this.readForm(session, newPath, form => {
        const authors = options(form, fields.author, session);
        const tags = options(form, fields.tags, session);
        const available = (item: Choice, choices: Choice[]) => choices.some(c => c.id === item.id && c.name === item.name);
        if (!available(input.author, authors) || !input.tags.length || !input.tags.every(tag => available(tag, tags))) {
          throw new MeditationError('changed');
        }
        const values = formValues(form);
        const dateInput = required(form.querySelector<HTMLInputElement>(`[name="${ fields.date }"]`));
        required(form.querySelector(`[name="${ fields.title }"]`));
        required(form.querySelector(`input[type=file][name="${ fields.audio }"]`));
        values.set(fields.date, dateInput.type === 'date' ? input.date : displayDate(input.date));
        values.set(fields.title, input.title);
        values.set(fields.author, input.author.id);
        values.delete(fields.tags);
        for (const tag of input.tags) values.append(fields.tags, tag.id);
        values.set(fields.audio, input.audio, 'meditacao.mp3');
        return values;
      });
      await this.submit(session, newPath, body, authorize);
    }, signal);
  }
}
