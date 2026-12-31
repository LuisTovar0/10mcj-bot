import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { filesFolder } from '../../config/constants';
import { AudioDeliveryUncertain } from '../meditation-workflows/audio';
import { MiniAppError } from '../telegram-mini-app/mini-app-error';
import { type Meditation, type MeditationCheck, meditationCheckLabels } from './meditation';
import { datesInTitle, titleIncludesMeditation } from './publication-title';

export interface PodcastProvider {
  check(records: readonly Meditation[]): Promise<MeditationCheck[]>;

  publicationScope?: string;

  dateOccupied?(date: string): Promise<MeditationCheck>;

  publish?(input: PodcastPublication, authorize: () => Promise<void>, signal: AbortSignal): Promise<{
    scheduledAt?: string
  }>;
}

interface PodcastEnvironment {
  PODCAST_CREATOR_URL?: string;
  PODCAST_API_URL?: string;
  PODCAST_PROGRAM_ID?: string;
  PODCAST_COOKIE?: string;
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
const episodeDescription = `📲 App 10 Minutos com Jesus. Disponível em:
🍎 App Store - https://tinyurl.com/10mcj-ios
👾 Google Play - https://tinyurl.com/10mcj-android

Subscreve aqui: https://youtube.com/@10minuteswithjesus10minutoscon?si=5XIkyM3ytNs-ZRGR

🎙️ Segue-nos no teu serviço habitual de podcast:
🟢 Spotify: https://spoti.fi/3bb5Edp
🟡 Google Podcast: https://bit.ly/2Ny0S1r
🟣 Apple Podcast: https://apple.co/3aqxYt6
🟠 iVoox: https://bit.ly/2ZmpA7t

📩 Recebe uma mensagem com a Meditação via:
🟢 WhatsApp: http://dozz.es/10mjp
🔵 Telegram: https://t.me/dezmincomjesus

🌐 +Info: http://10minutoscomjesus.org`;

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
// Availability reads the full archive when confirming a free date.
const lookupTimeout = 60_000;
const availabilityTimeout = 80_000;

type PodcastRequest = (url: URL, options: RequestInit) => Promise<Response>;
const tokenPattern = /^[\w-]+\.[\w-]+\.[\w-]+$/;
const sessionCookie = 'nxzp_tkn_local=';

function cookieToken(header: string): string | undefined {
  const value = header.trim().replace(/^Cookie:\s*/i, '');
  const cookies = value.split(';')
      .map(value => value.trim()).filter(value => value.startsWith(sessionCookie));
  if (cookies.length > 1) return;
  try {
    const token = decodeURIComponent(cookies[0]?.slice(sessionCookie.length) ?? value).trim()
        .replace(/^"(.*)"$/, '$1').replace(/^Bearer +/i, '');
    if (tokenPattern.test(token)) return token;
  } catch {
    return undefined;
  }
}

class PodcastCookieExpired extends MiniAppError {
  constructor() {
    super(502, 'A sessão do podcast já não é válida. Contacta o administrador para a renovar.');
  }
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

export class PodcastClient implements PodcastProvider {
  private readonly authHeaders: { authorization: string };

  constructor(private readonly api: string, private readonly program: string, accessToken: string,
              private readonly request: PodcastRequest = fetch) {
    this.authHeaders = { authorization: 'Bearer ' + accessToken };
  }

  private async page(url: URL, signal: AbortSignal) {
    const response = await this.request(url, { headers: this.authHeaders, redirect: 'error', signal });
    if (response.status !== 401) return response;
    await response.body?.cancel();
    throw new PodcastCookieExpired();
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
        if (response.status === 403)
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
      if (error instanceof PodcastCookieExpired) throw error;
      if (query !== undefined) return null;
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
      const pendingError = () => publicationError('A plataforma de podcast não confirmou os dados do episódio.');
      const readJson = async (result: Response) => {
        if (!result.ok) {
          await result.body?.cancel();
          if (result.status === 401) throw new PodcastCookieExpired();
          throw pendingError();
        }
        try { return await result.json(); } catch { throw pendingError(); }
      };
      const checkedAvailability = async () => {
        const occupied = await this.dateOccupied(input.date);
        if (occupied === true) throw new MiniAppError(409, 'Já existe um episódio para esta data.');
        if (occupied === null) throw publicationError('Não foi possível verificar se já existe um episódio para esta data.');
      };
      await checkedAvailability();
      const { data: program } = await readJson(await this.page(api('programs/' + this.program), signal));
      if (String(program?.id) !== this.program ||
          ![ program.languageId, program.genderId, program.subcategoryId ].every(value => /^\d+$/.test(String(value))))
        throw publicationError('Não foi possível obter as definições do programa.');
      const scheduleDate = initialSchedule ? formatProviderDate(initialSchedule,
          (await readJson(await this.page(api('users/me'), signal))).data?.timeZone) : undefined;
      const { data: target } = await readJson(await this.request(api('audios/upload/presigned-url'), {
        ...options, headers: this.authHeaders, method: 'POST',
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
        ...options, headers: this.authHeaders, method: 'POST',
        body: new URLSearchParams({
          file: download.href, size: String(input.audio.size), mimeType: 'audio/mpeg', programId: this.program,
        }),
      }));
      if (receipt?.error || ![ receipt?.name, receipt?.ref, receipt?.server, receipt?.ext ].every(value =>
          (typeof value === 'string' && value.length > 0) || Number.isSafeInteger(value))) throw pendingError();
      const imageBody = new FormData();
      imageBody.set('image', Bun.file(join(filesFolder, 'podcast.jpeg'), { type: 'image/jpeg' }), 'podcast.jpeg');
      const { data: uploaded } = await readJson(await this.request(api('image-file-upload?objectType=AUDIO'), {
        ...options, headers: this.authHeaders, method: 'POST', body: imageBody,
      }));
      const image = httpsUrl(uploaded?.[0]?.url);
      if (!image) throw publicationError('Não foi possível carregar a imagem do episódio.');
      await checkedAvailability();
      await authorize();
      const scheduledAt = currentSchedule();
      const episode = {
        programId: program.id, title: podcastTitle(input.date, input.title), description: episodeDescription,
        languageId: program.languageId, genderId: program.genderId, subcategoryId: program.subcategoryId,
        uploadReference: receipt.ref, uploadExtension: receipt.ext, uploadServer: receipt.server,
        fileName: receipt.name,
        tags: episodeTags, iTunesType: 'full', type: 'PUBLIC', visible: true, image: image.href,
        schedule: !!scheduledAt, scheduleDate,
      };
      let response: Response;
      try {
        response = await this.request(api('audios'), {
          ...options, method: 'POST', headers: { ...this.authHeaders, 'content-type': 'application/json' },
          body: JSON.stringify(episode),
        });
      } catch {
        throw new AudioDeliveryUncertain();
      }
      if ([ 400, 401, 403, 409, 422 ].includes(response.status)) {
        await response.body?.cancel();
        if (response.status === 401) throw new PodcastCookieExpired();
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

function unavailablePodcast(message: string): PodcastProvider {
  return {
    check: async records => {
      if (records.length) throw new MiniAppError(503, message);
      return [];
    },
  };
}

export function configuredPodcastProvider(env: PodcastEnvironment = process.env as PodcastEnvironment,
                                          request: PodcastRequest = fetch): PodcastProvider {
  const creator = httpsOrigin(env.PODCAST_CREATOR_URL);
  const api = httpsOrigin(env.PODCAST_API_URL);
  const program = env.PODCAST_PROGRAM_ID?.trim();
  const missing = 'A conta de podcast não está configurada. Contacta o administrador.';
  if (!creator || !api || !program || !/^\d+$/.test(program)) return unavailablePodcast(missing);

  if (!env.PODCAST_COOKIE?.trim()) return unavailablePodcast(missing);
  const token = cookieToken(env.PODCAST_COOKIE);
  if (!token)
    return unavailablePodcast('O cookie da sessão do podcast não é válido. Contacta o administrador para o atualizar.');

  const client = new PodcastClient(api, program, token, request);
  const uploadUrl = publicationSettings(creator, api, env.PODCAST_UPLOAD_URL);
  return {
    check: records => client.check(records),
    dateOccupied: date => client.dateOccupied(date),
    publicationScope: client.publicationScope,
    publish: uploadUrl && client.publisher(uploadUrl),
  };
}
