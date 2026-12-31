import { createHash } from 'node:crypto';
import { join } from 'node:path';
import type { Page } from 'playwright';
import { filesFolder } from '../../config/constants';
import { AudioDeliveryUncertain } from '../meditation-workflows/audio';
import { MiniAppError } from '../telegram-mini-app/mini-app-error';
import { type Meditation, type MeditationCheck, meditationCheckLabels, type PodcastVerification } from './meditation';
import { datesInTitle, titleIncludesMeditation } from './publication-title';

export interface PodcastProvider {
  check(records: readonly Meditation[]): Promise<MeditationCheck[]>;

  publicationScope?: string;

  readonly verification?: PodcastVerification;

  verify?(code: string, expiresAt: number): Promise<void>;

  dateOccupied?(date: string): Promise<MeditationCheck>;

  publish?(input: PodcastPublication, authorize: () => Promise<void>, signal: AbortSignal): Promise<{
    scheduledAt?: string
  }>;
}

interface PodcastEnvironment {
  PODCAST_CREATOR_URL?: string;
  PODCAST_API_URL?: string;
  PODCAST_PROGRAM_ID?: string;
  PODCAST_EMAIL?: string;
  PODCAST_PASSWORD?: string;
  PODCAST_UPLOAD_URL?: string;
}

interface Episode {
  id?: string | number;
  programId: string | number;
  title: string;
  status: string;
  type: string;
  visible: boolean;
}

interface PodcastPublication {
  date: string;
  title: string;
  audio: Blob;
  scheduled: boolean;
}

const lisbonOffset = new Intl.DateTimeFormat('en', { timeZone: 'Europe/Lisbon', timeZoneName: 'longOffset' });

export function podcastSchedule(date: string, now = Date.now()): string | undefined {
  const utc = Date.parse(date + 'T00:00:00Z');
  const offset = lisbonOffset.formatToParts(utc).find(part => part.type === 'timeZoneName')?.value;
  const match = offset?.match(/GMT([+-])(\d{2}):(\d{2})/);
  const minutes = match ? (Number(match[2]) * 60 + Number(match[3])) * (match[1] === '-' ? -1 : 1) : 0;
  const release = utc - minutes * 60_000;
  return release - now > 2 * 60 * 60_000 ? new Date(release).toISOString() : undefined;
}

export function podcastTitle(date: string, title: string): string {
  return date.slice(2).split('-').reverse().join('-') + ' ' + title + '. 10 Minutos com Jesus';
}

function titleHasDate(title: string, date: string) {
  return datesInTitle(title, 4).includes(date) || datesInTitle(title, 2).includes(date.slice(2));
}

const episodeTags = [ 'meditation', 'spirituality', 'Jesus', 'prayer', 'Christianity' ];

function httpsUrl(value: unknown): URL | undefined {
  if (typeof value !== 'string') return;
  const address = URL.parse(value);
  if (address?.protocol === 'https:' && !address.username && !address.password && !address.hash) return address;
}

function publicationSettings(creator: string, api: string, uploadUrl?: string): URL | undefined {
  if (uploadUrl) return httpsUrl(uploadUrl.trim());
  const parent = (origin: string) => new URL(origin).hostname.split('.').slice(1).join('.');
  const domain = parent(creator);
  if (domain && domain === parent(api) && domain.includes('.'))
    return new URL('https://files.' + domain + '/ffmpeg/uploadHTML5.php');
}

function formatProviderDate(instant: string, timeZone: unknown): string {
  if (typeof timeZone !== 'string' || !timeZone) throw publicationError('O fuso horário da conta de podcast não está disponível.');
  try {
    return new Intl.DateTimeFormat('sv-SE', {
      timeZone: timeZone.replace(/^(?:GMT|UTC)(?=[+-])/, ''), year: 'numeric', month: '2-digit', day: '2-digit',
      hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23',
    }).format(new Date(instant));
  } catch {
    throw publicationError('O fuso horário da conta de podcast não está disponível.');
  }
}

function publicationError(message: string) {
  return new MiniAppError(502, message);
}

const pageSize = 30; // Maximum accepted by the creator API.
const loginTimeout = 45_000;
// Both checks include a cold Chromium launch and sign-in. Availability also reads the full archive.
const lookupTimeout = 60_000;
const availabilityTimeout = 80_000;

interface LoginChallenge extends PodcastVerification {
  challenge: string;
}

function loginToken(data: unknown): string {
  if (typeof data !== 'string' || !/^[\w-]+\.[\w-]+\.[\w-]+$/.test(data))
    throw publicationError('A plataforma de podcast não confirmou o início de sessão.');
  return data;
}

export function podcastLabel() {
  return process.env.PODCAST_LABEL?.trim() || meditationCheckLabels.podcast;
}

function httpsOrigin(value: string | undefined): string | undefined {
  if (!value) return;
  try {
    const url = new URL(value.trim());
    if (url.protocol === 'https:' && url.href === url.origin + '/') return url.origin;
  } catch {
    return undefined;
  }
}

function isEpisode(value: unknown, program: string): value is Episode {
  if (!value || typeof value !== 'object') return false;
  const episode = value as Partial<Episode>;
  return String(episode.programId) === program && typeof episode.title === 'string' &&
      typeof episode.status === 'string' && typeof episode.type === 'string' && typeof episode.visible === 'boolean';
}

function matchesEpisode(episode: Episode, record: Meditation) {
  return episode.type === 'PUBLIC' &&
      (episode.status === 'SCHEDULED' || (episode.status === 'ACTIVE' && episode.visible)) &&
      titleHasDate(episode.title, record.date) && titleIncludesMeditation(episode.title, record);
}

export async function submitPodcastLogin(page: Page, creator: string, api: string, email: string, password: string):
    Promise<string | LoginChallenge> {
  page.setDefaultTimeout(loginTimeout);
  // The creator landing page loads a large gallery that competes with the login form.
  await page.route(creator + '/**', route =>
      [ 'image', 'media', 'font' ].includes(route.request().resourceType()) ? route.abort() : route.fallback());
  const consent = page.getByRole('button', { name: /Aceptar y cerrar/ });
  await page.addLocatorHandler(consent, button => button.click());
  await page.goto(creator, { waitUntil: 'commit' });
  const enter = page.getByRole('button', { name: 'Entrar', exact: true });
  await enter.first().click();
  const emailInput = page.getByRole('textbox', { name: 'Email' });
  await emailInput.waitFor();
  if (new URL(page.url()).origin !== creator) throw new Error('Unexpected podcast login page');
  await emailInput.fill(email);
  await page.locator('input[type=password]:visible').fill(password);
  const [ response ] = await Promise.all([
    page.waitForResponse(response => response.url() === api + '/v1/authentication/login' &&
        response.request().method() === 'POST'),
    enter.last().click(),
  ]);
  if (!response.ok()) throw publicationError('A plataforma de podcast recusou o início de sessão. Contacta o administrador.');
  const { data } = await response.json();
  if (data?.twoFactorRequired === true && typeof data.challenge === 'string' && data.challenge &&
      Number.isSafeInteger(data.codeLength) && data.codeLength >= 4 && data.codeLength <= 12 &&
      Number.isSafeInteger(data.expiresIn) && data.expiresIn > 0) {
    return {
      challenge: data.challenge, codeLength: data.codeLength, expiresAt: Date.now() + data.expiresIn * 1000,
    };
  }
  return loginToken(data);
}

async function signIn(creator: string, api: string, email: string, password: string) {
  const { chromium } = await import('playwright');
  const browser = await chromium.launch({ timeout: 8_000 });
  const expiry = setTimeout(() => { void browser.close().catch(() => {}); }, loginTimeout);
  try {
    const page = await browser.newPage({ locale: 'es-ES' });
    return await submitPodcastLogin(page, creator, api, email, password);
  } finally {
    clearTimeout(expiry);
    await browser.close().catch(() => {});
  }
}

export class PodcastClient implements PodcastProvider {
  private session?: Promise<string>;
  private pending?: LoginChallenge & { attempts: number };
  private verifying = false;

  constructor(private readonly api: string, private readonly program: string,
              private readonly login: () => Promise<string | LoginChallenge>,
              private readonly request: (url: URL, options: RequestInit) => Promise<Response> = fetch) {}

  get verification(): PodcastVerification | undefined {
    if (!this.pending) return;
    const { codeLength, expiresAt } = this.pending;
    return { codeLength, expiresAt };
  }

  private token() {
    // Keep a single challenge across list lookups, draft checks and concurrent editors.
    if (this.pending && this.pending.expiresAt <= Date.now() && !this.verifying) {
      this.pending = undefined;
      this.session = undefined;
    }
    return this.session ??= this.login().then(result => {
      if (typeof result === 'string') return result;
      this.pending = { ...result, attempts: 0 };
      throw new MiniAppError(409, 'Confirma o código enviado por email para consultar o podcast.');
    }, error => {
      this.session = undefined;
      // Playwright errors can include form values and URLs. Keep them out of the logs.
      console.warn('[podcast] Could not sign in to the creator account.');
      if (error instanceof MiniAppError) throw error;
      throw publicationError('Não foi possível iniciar sessão no podcast. Tenta novamente mais tarde.');
    });
  }

  async verify(code: string, expiresAt: number) {
    const pending = this.pending;
    if (!pending || expiresAt !== pending.expiresAt || Date.now() >= pending.expiresAt)
      throw new MiniAppError(409, 'O código expirou ou a sessão mudou. Volta a verificar os episódios.');
    if (this.verifying) throw new MiniAppError(409, 'Aguarda a confirmação do código em curso.');
    if (pending.attempts >= 5)
      throw new MiniAppError(429, 'Atingiste o limite de tentativas. Aguarda que o código expire e pede outro.');
    if (code.length !== pending.codeLength || !/^[a-zA-Z0-9]+$/.test(code))
      throw new MiniAppError(400, `Introduz os ${ pending.codeLength } caracteres do código recebido por email.`);
    this.verifying = true;
    pending.attempts++;
    try {
      const response = await this.request(new URL('/v1/authentication/login/two-factor', this.api), {
        method: 'POST', redirect: 'error', signal: AbortSignal.timeout(15_000),
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ challenge: pending.challenge, code: code.toUpperCase(), app: 'podcasters' }),
      });
      if (!response.ok) {
        await response.body?.cancel();
        if (response.status === 429) throw new MiniAppError(429, 'Demasiadas tentativas. Aguarda antes de repetir.');
        if (response.status >= 400 && response.status < 500)
          throw new MiniAppError(400, 'A plataforma de podcast recusou o código. Confirma o último email recebido.');
        throw publicationError('A plataforma de podcast está indisponível. Tenta novamente mais tarde.');
      }
      const { data } = await response.json();
      this.session = Promise.resolve(loginToken(data));
      this.pending = undefined;
    } catch (error) {
      if (error instanceof MiniAppError) throw error;
      throw publicationError('Não foi possível confirmar o código com a plataforma de podcast. Tenta novamente.');
    } finally {
      this.verifying = false;
    }
  }

  private async page(url: URL, signal: AbortSignal) {
    const session = this.token();
    const get = async (token: Promise<string>) => this.request(url, {
      headers: { authorization: 'Bearer ' + await token },
      redirect: 'error',
      signal,
    });
    const response = await get(session);
    if (response.status !== 401) return response;
    await response.body?.cancel();
    if (this.session === session) this.session = undefined;
    return get(this.token());
  }

  private async findEpisode(query: string | undefined, signal: AbortSignal,
                            matches: (episode: Episode) => boolean): Promise<MeditationCheck> {
    // Leaving out the upload date includes both published and scheduled episodes.
    const filters = JSON.stringify({ program: { eq: this.program }, name: query ? { ct: query } : undefined });
    const seen = new Set<string>();
    let total: number | undefined;
    const searchPage = async (page: number): Promise<MeditationCheck> => {
      signal.throwIfAborted();
      const url = new URL('/v1/private/audios', this.api);
      url.search = new URLSearchParams({
        filters, orders: JSON.stringify({ uploadDate: 'desc' }), page: String(page), limit: String(pageSize),
      }).toString();
      const response = await this.page(url, signal);
      if (!response.ok) {
        await response.body?.cancel();
        if (response.status === 401 || response.status === 403)
          throw publicationError('A conta de podcast não conseguiu consultar o programa. Contacta o administrador.');
        if (response.status === 429)
          throw publicationError('A plataforma de podcast atingiu o limite de consultas. Tenta novamente mais tarde.');
        return null;
      }
      const { data } = await response.json();
      if (!Number.isSafeInteger(data?.total) || data.total < 0 || !Array.isArray(data.items)) return null;
      if (data.items.some((item: unknown) => isEpisode(item, this.program) && matches(item))) return true;
      total ??= data.total;
      if (total !== data.total || data.items.length !== Math.min(data.total - (page - 1) * pageSize, pageSize)) return null;
      for (const item of data.items) {
        if (!isEpisode(item, this.program)) return null;
        // A moving or repeated page cannot establish that a date is free.
        if (data.total > pageSize) {
          if (!/^\d+$/.test(String(item.id)) || seen.has(String(item.id))) return null;
          seen.add(String(item.id));
        }
      }
      return false;
    };
    const unavailable = (error: unknown) => {
      // Status lists can still show the other services. An editor checking a publication needs the reason.
      if (query !== undefined || this.pending) return null;
      if (error instanceof MiniAppError) throw error;
      if (signal.aborted) throw publicationError('A consulta dos episódios excedeu o tempo disponível. Tenta novamente.');
      throw publicationError('Não foi possível consultar os episódios na plataforma de podcast. Tenta novamente mais tarde.');
    };
    const first = await searchPage(1).catch(unavailable);
    if (first !== false) return first;
    if (total === undefined) return null;
    if (total <= pageSize) return false;
    const pages = Math.ceil(total / pageSize);
    // Title checks already run concurrently across records.
    const workers = Math.min(query ? 1 : 4, pages - 1);
    let next = 2;
    let stopped = false;
    const results = await Promise.all(Array.from({ length: workers }, async () => {
      while (!stopped && next <= pages) {
        const found = await searchPage(next++).catch(error => {
          stopped = true;
          return unavailable(error);
        });
        if (found !== false) {
          stopped = true;
          return found;
        }
      }
      return false;
    }));
    return results.includes(true) ? true : results.includes(null) ? null : false;
  }

  dateOccupied(date: string): Promise<MeditationCheck> {
    // The title search ignores two-digit terms, so DD-MM-YY returns the entire program.
    return this.findEpisode(undefined, AbortSignal.timeout(availabilityTimeout), episode =>
        titleHasDate(episode.title, date) && [ 'ACTIVE', 'SCHEDULED', 'CONVERTING', 'WAITING' ].includes(episode.status));
  }

  get publicationScope() {
    return createHash('sha256').update(this.api + ':' + this.program).digest('hex');
  }

  publisher(uploadUrl: URL): NonNullable<PodcastProvider['publish']> {
    return async (input, authorize, parentSignal) => {
      const currentSchedule = () => {
        const scheduledAt = podcastSchedule(input.date);
        if (!!scheduledAt !== input.scheduled) throw new MiniAppError(409, 'A hora de publicação mudou. Atualiza a disponibilidade e confirma novamente.');
        return scheduledAt;
      };
      const initialSchedule = currentSchedule();
      const signal = AbortSignal.any([ parentSignal, AbortSignal.timeout(5 * 60_000) ]);
      const api = (path: string) => new URL('/v1/private/' + path, this.api);
      const options = { signal, redirect: 'error' as const };
      const authorization = async () => ({ authorization: 'Bearer ' + await this.token() });
      const pendingError = () => publicationError('A plataforma de podcast não confirmou os dados do episódio.');
      const readJson = async (result: Response) => {
        if (!result.ok) {
          await result.body?.cancel();
          throw pendingError();
        }
        try { return await result.json(); } catch { throw pendingError(); }
      };
      const checkedAvailability = async () => {
        const occupied = await this.dateOccupied(input.date);
        if (occupied === true) throw new MiniAppError(409, 'Já existe um episódio para esta data.');
        if (occupied === null && this.pending)
          throw new MiniAppError(409, 'Confirma o código do podcast antes de voltares a publicar.');
        if (occupied === null) throw publicationError('Não foi possível verificar se já existe um episódio para esta data.');
      };
      await checkedAvailability();
      const { data: program } = await readJson(await this.page(api('programs/' + this.program), signal));
      if (String(program?.id) !== this.program || typeof program.description !== 'string' || !program.description.trim() ||
          ![ program.languageId, program.genderId, program.subcategoryId ].every(value => /^\d+$/.test(String(value))))
        throw publicationError('Não foi possível obter a descrição e as definições do programa.');
      const scheduleDate = initialSchedule ? formatProviderDate(initialSchedule,
          (await readJson(await this.page(api('users/me'), signal))).data?.timeZone) : undefined;
      const { data: target } = await readJson(await this.request(api('audios/upload/presigned-url'), {
        ...options, headers: await authorization(), method: 'POST',
      }));
      const upload = httpsUrl(target?.uploadUrl);
      const download = httpsUrl(target?.downloadUrl);
      if (!target?.key || !upload || !download) throw pendingError();
      await authorize();
      const put = await this.request(upload, {
        method: 'PUT', body: input.audio, signal, redirect: 'error', headers: { 'content-type': 'audio/mpeg' },
      });
      await put.body?.cancel();
      if (!put.ok) throw publicationError('Não foi possível carregar o áudio do episódio.');
      const receipt = await readJson(await this.request(uploadUrl, {
        ...options, headers: await authorization(), method: 'POST',
        body: new URLSearchParams({
          file: download.href, size: String(input.audio.size), mimeType: 'audio/mpeg', programId: this.program,
        }),
      }));
      if (receipt?.error || ![ receipt?.name, receipt?.ref, receipt?.server, receipt?.ext ].every(value =>
          (typeof value === 'string' && value.length > 0) || Number.isSafeInteger(value))) throw pendingError();
      const imageBody = new FormData();
      imageBody.set('image', Bun.file(join(filesFolder, 'podcast.jpeg'), { type: 'image/jpeg' }), 'podcast.jpeg');
      const { data: uploaded } = await readJson(await this.request(api('image-file-upload?objectType=AUDIO'), {
        ...options, headers: await authorization(), method: 'POST', body: imageBody,
      }));
      const image = httpsUrl(uploaded?.[0]?.url);
      if (!image) throw publicationError('Não foi possível carregar a imagem do episódio.');
      await checkedAvailability();
      await authorize();
      const scheduledAt = currentSchedule();
      const episode = {
        programId: program.id, title: podcastTitle(input.date, input.title), description: program.description,
        languageId: program.languageId, genderId: program.genderId, subcategoryId: program.subcategoryId,
        uploadReference: receipt.ref, uploadExtension: receipt.ext, uploadServer: receipt.server,
        fileName: receipt.name,
        tags: episodeTags, iTunesType: 'full', type: 'PUBLIC', visible: true, image: image.href,
        schedule: !!scheduledAt, scheduleDate,
      };
      let response: Response;
      try {
        response = await this.request(api('audios'), {
          ...options, method: 'POST', headers: { ...await authorization(), 'content-type': 'application/json' },
          body: JSON.stringify(episode),
        });
      } catch {
        throw new AudioDeliveryUncertain();
      }
      if ([ 400, 401, 403, 409, 422 ].includes(response.status)) {
        await response.body?.cancel();
        throw publicationError('A plataforma de podcast recusou a publicação. Verifica as definições do programa.');
      }
      try {
        const { data } = await readJson(response);
        const id = String(data?.id);
        if (!/^\d+$/.test(id)) throw new Error();
        const matches = (entry: typeof data) => String(entry?.programId) === this.program &&
            entry.title === episode.title && (!scheduledAt || entry.status === 'SCHEDULED');
        if (!matches(data)) {
          const saved = await readJson(await this.page(api('audios/' + id), signal));
          if (!matches(saved.data)) throw new Error();
        }
      } catch {
        throw new AudioDeliveryUncertain();
      }
      return { scheduledAt };
    };
  }

  async check(records: readonly Meditation[]): Promise<MeditationCheck[]> {
    const checks: MeditationCheck[] = records.map(() => null);
    if (!records.length) return checks;
    const signal = AbortSignal.timeout(lookupTimeout);
    // Sign in once before starting workers so a failed login does not leave a queue of retries.
    try {
      await this.token();
    } catch (error) {
      if (this.pending) return checks;
      throw error;
    }
    let next = 0;
    await Promise.all(Array.from({ length: Math.min(4, records.length) }, async () => {
      while (next < records.length && !signal.aborted) {
        const index = next++;
        const record = records[index];
        checks[index] = await this.findEpisode(record.title, signal, episode => matchesEpisode(episode, record));
      }
    }));
    return checks;
  }
}

export function configuredPodcastProvider(env: PodcastEnvironment = process.env as PodcastEnvironment): PodcastProvider {
  const creator = httpsOrigin(env.PODCAST_CREATOR_URL);
  const api = httpsOrigin(env.PODCAST_API_URL);
  const program = env.PODCAST_PROGRAM_ID?.trim();
  const { PODCAST_EMAIL: email, PODCAST_PASSWORD: password } = env;
  if (creator && api && program && /^\d+$/.test(program) && email?.trim() && password) {
    const client = new PodcastClient(api, program, () => signIn(creator, api, email, password));
    const uploadUrl = publicationSettings(creator, api, env.PODCAST_UPLOAD_URL);
    return {
      check: records => client.check(records),
      get verification() { return client.verification; },
      verify: (code, expiresAt) => client.verify(code, expiresAt),
      dateOccupied: date => client.dateOccupied(date),
      publicationScope: client.publicationScope,
      publish: uploadUrl && client.publisher(uploadUrl),
    };
  }
  return {
    check: async records => {
      if (records.length) throw new MiniAppError(503, 'A conta de podcast não está configurada. Contacta o administrador.');
      return [];
    },
  };
}
