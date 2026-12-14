import type { BunRequest } from 'bun';
import { createHash } from 'node:crypto';
import { imageSize } from 'image-size';
import { join } from 'node:path';
import { separatorColors } from '../../domain/thumbnail-style';
import type { MiniAppMedia } from '../mini-app-media/media';
import { formatMeditation, prepareAudio, sendPreparedAudio } from '../meditation-workflows/audio';
import { MeditationError } from '../meditations/meditation';
import { podcastLabel } from '../meditations/podcast';
import type { MeditationWorkflows } from '../meditations/workflows';
import BotError from '../telegram-bot/bot-error';
import type IBotUtilsService from '../telegram-bot/interfaces/i-bot-utils.service';
import type IListsService from '../telegram-bot/interfaces/i-lists.service';
import { telegramInfoUrl } from '../telegram-bot/text-formatting.service';
import type { MiniAppCapabilities, MiniAppFormattedText, MiniAppJobKind, MiniAppSession } from './contracts';
import { verifyMiniAppUser } from './init-data';
import {
  dateField, invalid, mediaFile, meditationFields, readInput, reviewedMeditation, selectedAuthor, selectedTags,
  stringField,
} from './input';
import { type JobOutput, type MiniAppJobs, publicError } from './jobs';
import { MiniAppError } from './mini-app-error';
import { prepareShare } from './share';

export interface MiniAppServices {
  telegram: Pick<IBotUtilsService, 'token' | 'apiMethod' | 'apiResult'>;
  lists: Pick<IListsService, 'admission' | 'canEditUser'>;
  site: Pick<MeditationWorkflows, 'enabled' | 'suggestionsEnabled' | 'upcoming' | 'find' | 'choices' | 'audio' | 'suggest' | 'create' | 'replaceImage' | 'cmsPost' | 'publishCms'>;
  media: Pick<MiniAppMedia, 'coverEnabled' | 'coverDefaults' | 'coverBackground' | 'createCover' | 'createVideo'>;
  channel?: string;
  jobs: MiniAppJobs;
}

const jobDefinitions = {
  'audio/preview': { feature: 'previewAudio', multipart: true },
  publish: { feature: 'publishChannel', multipart: false },
  cover: { feature: 'createCover', multipart: true },
  video: { feature: 'createVideo', multipart: true },
  'meditations/audio': { feature: 'meditations', multipart: false },
  'meditations/image': { feature: 'meditations', multipart: true },
  'meditations/create': { feature: 'meditations', multipart: true },
  'meditations/suggest': { feature: 'suggestTags', multipart: true },
} satisfies Record<MiniAppJobKind, { feature: keyof MiniAppCapabilities; multipart: boolean }>;
const apiPrefix = '/mini-app/api';
const privateHeaders = { 'Cache-Control': 'private, no-store', 'X-Content-Type-Options': 'nosniff' };

type ApiRoute = (request: BunRequest, server: { timeout(request: Request, seconds: number): void }) => Response | Promise<Response>;
type ApiHandler = (request: BunRequest, userId: number) => ReturnType<ApiRoute>;
type OwnedJob = ReturnType<MiniAppJobs['find']>;

function json(data: unknown, status = 200) { return Response.json(data, { status, headers: privateHeaders }); }

function unknownRoute() { return json({ error: 'Pedido desconhecido.' }, 404); }

async function capabilities(svc: MiniAppServices, userId: number): Promise<MiniAppCapabilities> {
  const editor = await svc.lists.canEditUser(userId);
  return {
    previewAudio: true, createVideo: editor, createCover: editor && svc.media.coverEnabled,
    publishChannel: editor && !!svc.channel, meditations: editor && svc.site.enabled,
    suggestTags: editor && svc.site.suggestionsEnabled,
  };
}

function requireFeature(caps: MiniAppCapabilities, feature: keyof MiniAppCapabilities) {
  if (!caps[feature]) throw new MiniAppError(403, 'Esta ferramenta não está disponível.');
}

async function access(svc: MiniAppServices, id: number) {
  if (await svc.lists.admission(id) !== 'allowed') throw new MiniAppError(403, 'A tua conta não tem acesso ao bot.');
}

function formattedText(input: Record<string, unknown>, checkPreview: boolean) {
  const values = formatMeditation(meditationFields(input));
  if (checkPreview && input.telegram !== values.telegram)
    throw new MiniAppError(409, 'A pré-visualização mudou. Prepara os textos novamente.');
  const result: MiniAppFormattedText = {
    telegram: values.telegram, signal: values.signal,
    preview: {
      date: values.date, title: values.descr1, subtitle: values.descr2, url: values.url, infoUrl: telegramInfoUrl,
    },
  };
  return { values, result };
}

function coverInput(body: Record<string, unknown>) {
  const { layout } = body;
  if (layout !== 'vertical' && layout !== 'horizontal') invalid('Revê a disposição da capa.');
  const specialTag = body.specialTag == null || (typeof body.specialTag === 'string' && !body.specialTag.trim())
      ? null : stringField(body.specialTag, 255);
  return {
    style: { layout, template: specialTag ? 'special' : 'regular', separatorColor: stringField(body.separatorColor, 32) },
    specialTag,
    background: body.background ? mediaFile(body.background, 'imagem') : undefined,
    backgroundHash: body.background ? undefined : stringField(body.backgroundHash, 128),
  } as const;
}

async function executeJob(kind: MiniAppJobKind, body: Record<string, unknown>, userId: number, dir: string,
                          signal: AbortSignal, authorize: () => Promise<void>, svc: MiniAppServices): Promise<JobOutput> {
  const siteSignal = AbortSignal.any([ signal, AbortSignal.timeout(kind === 'meditations/suggest' ? 25 * 60_000 : 120_000) ]);
  switch (kind) {
    case 'audio/preview': {
      const { values } = formattedText(body, true);
      const audio = mediaFile(body.audio, 'áudio');
      const metadata = await prepareAudio(audio, values);
      const file = { path: join(dir, 'meditacao.mp3'), name: 'meditacao.mp3', type: 'audio/mpeg' };
      await Bun.write(file.path, audio);
      await authorize();
      return {
        file, metadata, caption: values.telegram,
        deliver: () => sendPreparedAudio(svc.telegram, userId, Bun.file(file.path), metadata, authorize, AbortSignal.timeout(120_000)),
      };
    }
    case 'publish': {
      const preview = svc.jobs.find(userId, stringField(body.previewId, 64));
      if (preview.view.kind !== 'audio/preview' || !preview.output?.metadata || !preview.output.file)
        throw new MiniAppError(409, 'Prepara e revê o áudio antes de publicar.');
      await sendPreparedAudio(svc.telegram, svc.channel!, Bun.file(preview.output.file.path),
          preview.output.metadata, authorize, siteSignal);
      return {};
    }
    case 'cover':
    case 'video': {
      let artifact;
      if (kind === 'cover') {
        artifact = await svc.media.createCover(userId, {
          ...coverInput(body), title: stringField(body.title), date: dateField(body.date),
        }, dir, signal, authorize);
      } else {
        artifact = await svc.media.createVideo(userId, {
          audio: mediaFile(body.audio, 'áudio'), photo: mediaFile(body.photo, 'imagem'),
        }, dir, signal, authorize);
      }
      const { deliver, ...file } = artifact;
      return { file, deliver };
    }
    case 'meditations/create':
      await svc.site.create({
        date: dateField(body.date), title: stringField(body.title, 255), author: selectedAuthor(body.author),
        tags: selectedTags(body.tags), audio: mediaFile(body.audio, 'áudio'),
        image: body.image ? mediaFile(body.image, 'imagem') : undefined,
      }, authorize, siteSignal);
      return {};
    case 'meditations/image':
      await svc.site.replaceImage(reviewedMeditation(body.record), mediaFile(body.photo, 'imagem'), authorize);
      return {};
    case 'meditations/suggest': {
      const tags = await svc.site.suggest(mediaFile(body.audio, 'áudio'), siteSignal);
      await authorize();
      return { tags };
    }
    case 'meditations/audio': {
      const { audio, title } = await svc.site.audio(dateField(body.date), siteSignal);
      const file = { path: join(dir, 'meditacao.mp3'), name: 'meditacao.mp3', type: 'audio/mpeg' };
      await Bun.write(file.path, audio);
      await authorize();
      return {
        file, caption: title, deliver: async () => {
          const form = new FormData();
          form.set('chat_id', String(userId));
          form.set('audio', Bun.file(file.path), file.name);
          form.set('caption', title);
          await authorize();
          await svc.telegram.apiMethod('sendAudio', form, AbortSignal.timeout(120_000));
        },
      };
    }
  }
}

function downloadJobResult(entry: OwnedJob) {
  const file = entry.output?.file;
  if (!file)
    throw new MiniAppError(404, 'O ficheiro ainda não está disponível.');
  return new Response(Bun.file(file.path), { headers: { ...privateHeaders, 'Content-Type': file.type } });
}

async function coverBackground(request: Request, svc: MiniAppServices, userId: number) {
  const image = await svc.media.coverBackground(userId);
  const hash = new URL(request.url).searchParams.get('hash');
  if (hash && hash !== createHash('sha256').update(image).digest('hex'))
    throw new MiniAppError(409, 'O fundo mudou. Volta a abrir a capa.');
  const type = imageSize(image).type;
  return new Response(new Uint8Array(image), {
    headers: { ...privateHeaders, 'Content-Type': type === 'jpg' ? 'image/jpeg' : 'image/' + type },
  });
}

async function submitJob(request: Request, svc: MiniAppServices, userId: number, kind: MiniAppJobKind) {
  const key = request.headers.get('idempotency-key');
  if (!key || !/^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/i.test(key))
    invalid('Identificador de pedido inválido.');
  const previous = svc.jobs.previous(userId, kind, key);
  if (previous)
    return json(previous);
  const { feature, multipart } = jobDefinitions[kind];
  const body = await readInput(request, multipart);
  const previewId = kind === 'publish' ? stringField(body.previewId, 64) : undefined;
  if (previewId) {
    const existing = svc.jobs.list(userId).find(job => job.previewId === previewId && job.state !== 'failed');
    if (existing)
      return json(existing);
  }
  const authorize = async () => {
    await access(svc, userId);
    if (kind !== 'audio/preview')
      requireFeature(await capabilities(svc, userId), feature);
  };
  const audioBytes = body.audio instanceof Blob ? body.audio.size : undefined;
  const job = svc.jobs.start(userId, kind, key, (dir, signal) =>
      executeJob(kind, body, userId, dir, signal, authorize, svc), previewId, audioBytes);
  return json(job, 202);
}

export function createMiniAppRoutes(svc: MiniAppServices) {
  function route(method: 'GET' | 'POST', handler: ApiHandler, idleTimeout?: number): ApiRoute {
    return async (request, server) => {
      // Bun decodes parameters, but job URLs require the ID to appear literally in the path.
      const { jobId } = request.params;
      if (jobId !== undefined && (!/^[\w-]+$/.test(jobId) || new URL(request.url).pathname.includes('%')))
        return unknownRoute();
      if (request.method !== method)
        return Response.json({ error: 'Método inválido.' }, {
          status: 405, headers: { ...privateHeaders, Allow: method },
        });
      try {
        const user = verifyMiniAppUser(request.headers.get('authorization'), svc.telegram.token);
        if (!user)
          return json({ error: 'Fecha a janela e volta a abrir a aplicação no Telegram.' }, 401);
        if (idleTimeout) server.timeout(request, idleTimeout);
        await access(svc, user.id);
        return await handler(request, user.id);
      } catch (error) {
        const status = error instanceof MiniAppError ? error.status : error instanceof BotError ? 400 :
            error instanceof MeditationError ? error.kind === 'missing' ? 404 : 409 : 500;
        return json({ error: publicError(error) }, status);
      }
    };
  }

  const get = (handler: ApiHandler, idleTimeout?: number) => route('GET', handler, idleTimeout);
  const post = (handler: ApiHandler, idleTimeout?: number) => route('POST', handler, idleTimeout);

  function withFeature(feature: keyof MiniAppCapabilities, handler: ApiHandler): ApiHandler {
    return async (request, userId) => {
      requireFeature(await capabilities(svc, userId), feature);
      return handler(request, userId);
    };
  }

  function withJob(handler: (entry: OwnedJob, userId: number) => Response): ApiHandler {
    return async (request, userId) => {
      const caps = await capabilities(svc, userId);
      const entry = svc.jobs.find(userId, request.params.jobId);
      requireFeature(caps, jobDefinitions[entry.view.kind].feature);
      return handler(entry, userId);
    };
  }

  const endpoints: Record<string, ApiRoute> = {
    '/session': post(async (_, userId) => {
      const caps = await capabilities(svc, userId);
      return json({
        capabilities: caps, channel: caps.publishChannel ? svc.channel : undefined,
        podcastLabel: caps.meditations ? podcastLabel() : undefined,
        jobs: svc.jobs.list(userId).filter(job => caps[jobDefinitions[job.kind].feature]),
      } satisfies MiniAppSession);
    }),
    '/format': post(async request => json(formattedText(await readInput(request, false), false).result)),
    '/share': post(async (request, userId) => {
      const { result } = formattedText(await readInput(request, false), true);
      return json({ id: await prepareShare(svc.telegram, userId, result) });
    }),
    '/jobs/:jobId': get(withJob(entry => json(entry.view))),
    '/jobs/:jobId/result': get(withJob(downloadJobResult)),
    '/jobs/:jobId/cancel': post(withJob((entry, userId) => json(svc.jobs.cancel(userId, entry.view.id)))),
    '/jobs/:jobId/retry-delivery': post(withJob((entry, userId) => json(svc.jobs.retryDelivery(userId, entry.view.id)))),
    '/cover/defaults': get(withFeature('createCover', async (_, userId) => {
      const { style, ...defaults } = await svc.media.coverDefaults(userId);
      return json({ ...defaults, ...style, separatorColors });
    })),
    '/cover/background': get(withFeature('createCover', (request, userId) => coverBackground(request, svc, userId))),
    // The CMS lookup (up to 22s) precedes the podcast check (up to 60s).
    '/meditations/upcoming': get(withFeature('meditations', async () => json(await svc.site.upcoming())), 90),
    '/meditations/choices': get(withFeature('meditations', async () => json(await svc.site.choices()))),
    '/meditations/find': post(withFeature('meditations', async request => {
      const { date } = await readInput(request, false);
      return json(await svc.site.find(dateField(date)));
    }), 90),
  };
  for (const kind of Object.keys(jobDefinitions) as MiniAppJobKind[]) {
    endpoints['/' + kind] = post(withFeature(jobDefinitions[kind].feature,
        (request, userId) => submitJob(request, svc, userId, kind)));
  }

  const routes: Record<string, ApiRoute> = {
    [apiPrefix]: unknownRoute,
    [apiPrefix + '/*']: unknownRoute,
  };
  for (const [ path, handler ] of Object.entries(endpoints)) {
    routes[apiPrefix + path] = handler;
    routes[apiPrefix + path + '/'] = handler;
  }
  return routes;
}
