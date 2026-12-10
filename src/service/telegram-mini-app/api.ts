import { createHash } from 'node:crypto';
import { imageSize } from 'image-size';
import { join } from 'node:path';
import type { MiniAppMedia } from '../mini-app-media/media';
import { formatMeditation, prepareAudio, sendPreparedAudio } from '../meditation-workflows/audio';
import { MeditationError } from '../meditations/meditation';
import type { MeditationWorkflows } from '../meditations/workflows';
import BotError from '../telegram-bot/bot-error';
import type IBotUtilsService from '../telegram-bot/interfaces/i-bot-utils.service';
import type IListsService from '../telegram-bot/interfaces/i-lists.service';
import { telegramInfoUrl } from '../telegram-bot/text-formatting.service';
import type { MiniAppCapabilities, MiniAppFormattedText, MiniAppJobKind, MiniAppSession } from './contracts';
import { verifyMiniAppUser } from './init-data';
import { dateField, invalid, mediaFile, meditationFields, readInput, reviewedMeditation, selectedAuthor, selectedTags, stringField } from './input';
import { type JobOutput, MiniAppJobs, publicError } from './jobs';
import { MiniAppError } from './mini-app-error';
import { prepareShare } from './share';

export interface MiniAppServices {
  telegram: Pick<IBotUtilsService, 'token' | 'apiMethod' | 'apiResult'>;
  lists: Pick<IListsService, 'admission' | 'canEditUser'>;
  site: Pick<MeditationWorkflows, 'enabled' | 'suggestionsEnabled' | 'upcoming' | 'find' | 'choices' | 'audio' | 'suggest' | 'create' | 'replaceImage'>;
  media: Pick<MiniAppMedia, 'coverEnabled' | 'coverDefaults' | 'coverBackground' | 'createCover' | 'createVideo'>;
  channel?: string;
  jobs: MiniAppJobs;
}

const jobs = {
  'audio/preview': 'previewAudio', publish: 'publishChannel', cover: 'createCover', video: 'createVideo',
  'meditations/audio': 'meditations', 'meditations/image': 'meditations', 'meditations/create': 'meditations',
  'meditations/suggest': 'suggestTags',
} as const satisfies Record<MiniAppJobKind, keyof MiniAppCapabilities>;
const multipart = new Set(['audio/preview', 'cover', 'video', 'meditations/image', 'meditations/create', 'meditations/suggest']);
const reads = new Set(['cover/defaults', 'cover/background', 'meditations/choices', 'meditations/upcoming']);
const posts = new Set(['session', 'share', 'format', 'meditations/find', ...Object.keys(jobs)]);
const privateHeaders = { 'Cache-Control': 'private, no-store', 'X-Content-Type-Options': 'nosniff' };

function json(data: unknown, status = 200) { return Response.json(data, { status, headers: privateHeaders }); }

function capabilities(svc: MiniAppServices, editor: boolean): MiniAppCapabilities {
  return { previewAudio: true, createVideo: editor, createCover: editor && svc.media.coverEnabled,
    publishChannel: editor && !!svc.channel, meditations: editor && svc.site.enabled,
    suggestTags: editor && svc.site.suggestionsEnabled };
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
    preview: { date: values.date, title: values.descr1, subtitle: values.descr2, url: values.url, infoUrl: telegramInfoUrl },
  };
  return { values, result };
}

async function executeJob(kind: MiniAppJobKind, body: Record<string, unknown>, userId: number, dir: string,
                          signal: AbortSignal, authorize: () => Promise<void>, svc: MiniAppServices): Promise<JobOutput> {
  const siteSignal = AbortSignal.any([signal, AbortSignal.timeout(kind === 'meditations/suggest' ? 25 * 60_000 : 120_000)]);
  switch (kind) {
    case 'audio/preview': {
      const { values } = formattedText(body, true);
      const audio = mediaFile(body.audio, 'áudio');
      const metadata = await prepareAudio(audio, values);
      const file = { path: join(dir, 'meditacao.mp3'), name: 'meditacao.mp3', type: 'audio/mpeg' };
      await Bun.write(file.path, audio);
      await authorize();
      return { file, metadata, caption: values.telegram,
        deliver: () => sendPreparedAudio(svc.telegram, userId, Bun.file(file.path), metadata, authorize, AbortSignal.timeout(120_000)) };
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
        const { layout, template } = body;
        if ((layout !== 'vertical' && layout !== 'horizontal') || (template !== 'regular' && template !== 'special'))
          invalid('Revê o modelo da capa.');
        artifact = await svc.media.createCover(userId, { title: stringField(body.title), date: dateField(body.date),
          style: { layout, template, separatorColor: stringField(body.separatorColor, 32) },
          specialTag: body.specialTag ? stringField(body.specialTag) : undefined,
          background: body.background ? mediaFile(body.background, 'imagem') : undefined,
          backgroundHash: body.background ? undefined : stringField(body.backgroundHash, 128),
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
      await svc.site.create({ date: dateField(body.date), title: stringField(body.title, 255), author: selectedAuthor(body.author),
        tags: selectedTags(body.tags), audio: mediaFile(body.audio, 'áudio') }, authorize, siteSignal);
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
      return { file, caption: title, deliver: async () => {
        const form = new FormData();
        form.set('chat_id', String(userId));
        form.set('audio', Bun.file(file.path), file.name);
        form.set('caption', title);
        await authorize();
        await svc.telegram.apiMethod('sendAudio', form, AbortSignal.timeout(120_000));
      } };
    }
  }
}

export async function handleMiniAppApi(request: Request, svc: MiniAppServices): Promise<Response> {
  const url = new URL(request.url);
  const path = url.pathname.replace(/^\/mini-app\/api\/?/, '').replace(/\/$/, '');
  const jobRoute = /^jobs\/([\w-]+)(?:\/(result|cancel))?$/.exec(path);
  const method = jobRoute ? jobRoute[2] === 'cancel' ? 'POST' : 'GET' : reads.has(path) ? 'GET' : posts.has(path) ? 'POST' : undefined;
  if (!method) return json({ error: 'Pedido desconhecido.' }, 404);
  if (request.method !== method) return Response.json({ error: 'Método inválido.' },
      { status: 405, headers: { ...privateHeaders, Allow: method } });
  try {
    const user = verifyMiniAppUser(request.headers.get('authorization'), svc.telegram.token);
    if (!user) throw new MiniAppError(401, 'Fecha a janela e volta a abrir a aplicação no Telegram.');
    const { id } = user;
    await access(svc, id);
    if (path === 'format' || path === 'share') {
      const { result } = formattedText(await readInput(request, false), path === 'share');
      return json(path === 'format' ? result : { id: await prepareShare(svc.telegram, id, result) });
    }
    const caps = capabilities(svc, await svc.lists.canEditUser(id));
    if (path === 'session') return json({
      capabilities: caps, channel: caps.publishChannel ? svc.channel : undefined,
      jobs: svc.jobs.list(id).filter(job => caps[jobs[job.kind]]),
    } satisfies MiniAppSession);
    if (jobRoute) {
      const entry = svc.jobs.find(id, jobRoute[1]);
      requireFeature(caps, jobs[entry.view.kind]);
      if (jobRoute[2] === 'cancel') return json(svc.jobs.cancel(id, entry.view.id));
      if (jobRoute[2] !== 'result') return json(entry.view);
      const file = entry.output?.file;
      if (!file) throw new MiniAppError(404, 'O ficheiro ainda não está disponível.');
      return new Response(Bun.file(file.path), { headers: { ...privateHeaders, 'Content-Type': file.type } });
    }
    if (path === 'cover/defaults' || path === 'cover/background') {
      requireFeature(caps, 'createCover');
      if (path === 'cover/defaults') {
        const { style, ...defaults } = await svc.media.coverDefaults(id);
        return json({ ...defaults, ...style });
      }
      const image = await svc.media.coverBackground(id);
      const hash = url.searchParams.get('hash');
      if (hash && hash !== createHash('sha256').update(image).digest('hex'))
        throw new MiniAppError(409, 'O fundo mudou. Volta a abrir a capa.');
      const type = imageSize(image).type;
      return new Response(new Uint8Array(image), { headers: { ...privateHeaders, 'Content-Type': type === 'jpg' ? 'image/jpeg' : 'image/' + type } });
    }
    if (path === 'meditations/upcoming' || path === 'meditations/choices' || path === 'meditations/find') {
      requireFeature(caps, 'meditations');
      if (path === 'meditations/upcoming') return json(await svc.site.upcoming());
      if (path === 'meditations/choices') return json(await svc.site.choices());
      return json(await svc.site.find(dateField((await readInput(request, false)).date)));
    }
    const kind = path as MiniAppJobKind;
    requireFeature(caps, jobs[kind]);
    const key = request.headers.get('idempotency-key');
    if (!key || !/^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/i.test(key)) invalid('Identificador de pedido inválido.');
    const previous = svc.jobs.previous(id, kind, key);
    if (previous) return json(previous);
    const body = await readInput(request, multipart.has(kind));
    const previewId = kind === 'publish' ? stringField(body.previewId, 64) : undefined;
    if (previewId) {
      const existing = svc.jobs.list(id).find(job => job.previewId === previewId && job.state !== 'failed');
      if (existing) return json(existing);
    }
    const authorize = async () => {
      await access(svc, id);
      if (kind !== 'audio/preview') requireFeature(capabilities(svc, await svc.lists.canEditUser(id)), jobs[kind]);
    };
    return json(svc.jobs.start(id, kind, key, (dir, signal) =>
        executeJob(kind, body, id, dir, signal, authorize, svc), previewId, body.audio instanceof Blob ? body.audio.size : undefined), 202);
  } catch (error) {
    const status = error instanceof MiniAppError ? error.status : error instanceof BotError ? 400 :
        error instanceof MeditationError ? error.kind === 'missing' ? 404 : 409 : 500;
    return json({ error: publicError(error) }, status);
  }
}
