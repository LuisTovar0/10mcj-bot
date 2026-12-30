import { randomUUID } from 'node:crypto';
import { AudioDeliveryUncertain, prepareAudio, sendPreparedAudio } from '../meditation-workflows/audio';
import type { CoverInput } from '../mini-app-media/media';
import { normalizePhoto } from '../mini-app-media/photo';
import { TelegramChatUnavailable, TelegramRejection } from '../telegram-bot/telegram-rejection';
import type { MiniAppServices } from '../telegram-mini-app/api';
import type {
  CmsSelection, MiniAppJob, PublisherAction, PublisherCapabilities, PublisherDraft, PublisherEdits, PublisherResult,
} from '../telegram-mini-app/contracts';
import { publisherConflict } from '../telegram-mini-app/contracts';
import { publicError } from '../telegram-mini-app/jobs';
import { MiniAppError } from '../telegram-mini-app/mini-app-error';
import { type CmsDraft, compareCms, fileHash } from './cms';
import { mediaDirectory, normalizeMeditationUpload } from './media';
import { MeditationError } from './meditation';
import { type PodcastProvider, podcastSchedule } from './podcast';
import { publisherActions, PublisherStore, type StoredDraft } from './publisher-store';
import { emojiCount, publisherTexts, youtubeLink } from './publisher-text';
import type { MeditationWorkflows } from './workflows';

const publications = new Set<PublisherAction>([ 'cms', 'podcast', 'telegram' ]);
const deliveries = new Set<PublisherAction>([ ...publications, 'audio', 'photo' ]);
const privateUploadTimeout = 5 * 60_000;

function unconfirmedDelivery(action: PublisherAction) {
  if (action !== 'audio' && action !== 'photo') return 'Não foi possível confirmar a publicação. Verifica o destino.';
  const file = action === 'audio' ? 'do MP3' : 'da imagem';
  return `Não foi possível confirmar o envio ${ file }. Verifica a tua conversa privada antes de repetir.`;
}

function interruptedTask(action: PublisherAction) {
  if (action === 'transcript') return 'A transcrição foi interrompida. Volta a gerar a transcrição.';
  if (action === 'image') return 'A criação da capa foi interrompida. Volta a gerar a imagem ou escolhe uma do dispositivo.';
  if (action === 'video') return 'A criação ou o envio do vídeo foi interrompido. Verifica a conversa no Telegram antes de repetir.';
  return 'A tarefa foi interrompida. Podes tentar novamente.';
}

type Authorize = () => Promise<void>;

interface PublisherWork {
  owner: number;
  draftId: string;
  action: PublisherAction;
  controller: AbortController;
  cancelId?: string;
  queuePosition?: number;
}

interface ActionOptions {
  cover?: Omit<CoverInput, 'title' | 'date'>;
  imageId?: string;
  withoutEmojis?: boolean;
  podcastScheduled?: boolean;
  cms?: CmsSelection;
}

type Services = Pick<MiniAppServices, 'channel' | 'telegram' | 'jobs' | 'media'> & {
  site: Pick<MeditationWorkflows, 'enabled' | 'textEnabled' | 'transcriptEnabled' | 'transcript' | 'transcriptTags' | 'emojis' | 'cmsPost' | 'publishCms'>;
};
const switched = () => new MiniAppError(409, 'O rascunho mudou. Reabre a meditação para continuar.');

export class MeditationPublisher {
  private readonly worker = randomUUID();
  private readonly running = new Set<PublisherWork>();
  private readonly resetting = new Set<number>();

  constructor(private readonly services: Services, private readonly podcast: PodcastProvider,
              private readonly store: PublisherStore = new PublisherStore()) {}

  get capabilities(): PublisherCapabilities {
    const { site, media, channel } = this.services;
    return {
      transcript: site.transcriptEnabled, tags: site.enabled && site.textEnabled,
      emojis: site.textEnabled, image: media.coverEnabled, cms: site.enabled,
      podcast: !!this.podcast.publish && !!this.podcast.dateOccupied, telegram: !!channel,
    };
  }

  private tasks(owner: number, draftId: string) {
    return [ ...this.running ].filter(work => work.owner === owner && work.draftId === draftId);
  }

  // Reserve before looking up the draft so two simultaneous requests cannot both pass the check.
  private reserve(owner: number, draftId: string, action: PublisherAction): PublisherWork {
    if (this.resetting.has(owner)) throw switched();
    const tasks = this.tasks(owner, draftId);
    const conflict = publisherConflict(action, other => tasks.some(task => task.action === other) ||
        (other === 'video' && !!this.services.jobs.activeVideo(owner, draftId)));
    if (conflict) throw new MiniAppError(409, conflict);
    const work: PublisherWork = { owner, draftId, action, controller: new AbortController() };
    this.running.add(work);
    return work;
  }

  private view(draft: StoredDraft): PublisherDraft {
    const { _id, audioId, audioNormalized, duration, sourceHashes, generatedTags, actions, ...fields } = draft;
    const visible: PublisherDraft['actions'] = {};
    const tasks = this.tasks(_id, draft.id);
    for (const action of publisherActions) {
      const result = actions[action];
      if (!result) continue;
      const { worker, ...status } = result;
      const task = tasks.find(work => work.action === action);
      const interrupted = status.state === 'running' && (worker !== this.worker || !task);
      const lostVideo = action === 'video' && status.jobId && !status.message && worker !== this.worker;
      visible[action] = interrupted && deliveries.has(action)
          ? { state: 'uncertain', message: unconfirmedDelivery(action) }
          : interrupted || lostVideo
              ? { state: 'failed', message: interruptedTask(action) }
              : status.state === 'running'
                  ? { ...status, cancelId: task?.cancelId, queuePosition: task?.queuePosition }
                  : status;
    }
    return { ...fields, actions: visible };
  }

  async current(owner: number) {
    const draft = await this.store.get(owner);
    return draft && this.view(draft);
  }

  private async requireDraft(owner: number, id: string) {
    const draft = await this.store.get(owner);
    if (!draft || draft.id !== id) throw switched();
    return draft;
  }

  private async prepareTrack(audio: Blob, date: string, title: string, origin: 'upload' | 'cms' = 'upload') {
    const track = await normalizeMeditationUpload(audio, AbortSignal.timeout(90_000), origin);
    const { duration } = await prepareAudio(track, { date, descr1: title, telegram: '' });
    const name = audio instanceof File ? audio.name : 'meditacao.mp3';
    const stem = name.replace(/[\x00-\x1f\x7f]/gu, '').replace(/\.[^.]*$/u, '').slice(0, 250);
    return { track, duration, audioName: (stem || 'meditacao') + '.mp3', hash: await fileHash(audio) };
  }

  private async releaseMedia(draft: StoredDraft) {
    if (draft.audioId) await this.store.remove(draft.audioId);
    if (draft.image) await this.store.remove(draft.image.id);
  }

  private async exclusive<T>(owner: number, work: () => Promise<T>) {
    if (this.resetting.has(owner)) throw switched();
    this.resetting.add(owner);
    try { return await work(); } finally { this.resetting.delete(owner); }
  }

  private requireIdle(draft: StoredDraft) {
    if (this.tasks(draft._id, draft.id).length || this.services.jobs.activeVideo(draft._id, draft.id))
      throw new MiniAppError(409, 'Aguarda a conclusão da tarefa em curso.');
  }

  async open(owner: number, date: string, cmsId: string, replace: {
    id: string; revision: number
  } | undefined, authorize: Authorize) {
    return this.exclusive(owner, async () => {
      const current = await this.store.get(owner);
      if (current?.cmsId === cmsId && current.date === date) return this.view(current);
      if (current && (current.id !== replace?.id || current.revision !== replace.revision)) throw switched();
      if (current) this.requireIdle(current);
      const post = await this.services.site.cmsPost(date, AbortSignal.timeout(90_000));
      if (!post || post.id !== cmsId || post.date !== date) throw new MeditationError('changed');
      const draft: StoredDraft = {
        _id: owner, id: randomUUID(), cmsId, title: post.title, date, revision: 0, version: 0,
        author: post.author, tags: post.tags, subtitle: '', youtube: '', emojis: '', actions: {}, sourceHashes: {},
      };
      const audio = post.audio && await this.prepareTrack(post.audio, date, post.title, 'cms');
      const image = post.image && await normalizePhoto(post.image);
      await authorize();
      try {
        if (audio) {
          draft.audioId = await this.store.put(audio.track, audio.audioName);
          draft.audioName = audio.audioName;
          draft.audioNormalized = true;
          draft.duration = audio.duration;
          draft.sourceHashes!.audio = audio.hash;
        }
        if (image && post.image) {
          const picture = new Blob([ new Uint8Array(image) ], { type: 'image/jpeg' });
          draft.image = { id: await this.store.put(picture, 'imagem.jpg'), name: 'imagem.jpg' };
          draft.sourceHashes!.image = await fileHash(post.image);
        }
        await authorize();
        if (current) await this.store.replace(current, draft);
        else await this.store.insert(draft);
      } catch (error) {
        const saved = await this.store.get(owner);
        if (saved?.id !== draft.id) {
          await this.releaseMedia(draft);
          throw error;
        }
      }
      if (current) await this.releaseMedia(current);
      return this.view(draft);
    });
  }

  async details(owner: number, id: string, revision: number, title: string, audio: File | undefined, authorize: Authorize) {
    return this.exclusive(owner, async () => {
      const draft = await this.requireDraft(owner, id);
      if (draft.revision !== revision) throw switched();
      if (/[\r\n]/u.test(title)) throw new MiniAppError(400, 'Escreve o título numa só linha.');
      this.requireIdle(draft);
      const next = {
        ...draft, title, revision: revision + 1, version: (draft.version ?? 0) + 1, actions: { ...draft.actions },
      };
      if (audio || draft.title !== title) delete next.actions.emojis;
      if (audio) {
        const prepared = await this.prepareTrack(audio, draft.date, title);
        await authorize();
        next.audioId = await this.store.put(prepared.track, prepared.audioName);
        next.audioName = prepared.audioName;
        next.audioVersion = (draft.audioVersion ?? 0) + 1;
        next.duration = prepared.duration;
        next.audioNormalized = true;
        next.sourceHashes = { ...draft.sourceHashes, audio: prepared.hash };
        delete next.transcript;
        if (draft.generatedTags && JSON.stringify(draft.generatedTags) === JSON.stringify(draft.tags.map(tag => tag.id)))
          next.tags = [];
        delete next.generatedTags;
        for (const action of [ 'audio', 'transcript', 'tags', 'video' ] as const) delete next.actions[action];
      }
      try {
        await authorize();
        await this.store.replace(draft, next);
      } catch (error) {
        if (audio && next.audioId && (await this.store.get(owner))?.audioId !== next.audioId)
          await this.store.remove(next.audioId);
        throw error;
      }
      if (audio && draft.audioId) await this.store.remove(draft.audioId);
      return this.view(next);
    });
  }

  async create(owner: number, input: { id: string; date: string; title: string; audio: File }, authorize: Authorize) {
    const current = await this.store.get(owner);
    if (current?.id === input.id) return this.view(current);
    if (current) throw switched();
    const { id, title, date, audio } = input;
    if (/[\r\n]/u.test(title)) throw new MiniAppError(400, 'Escreve o título numa só linha.');
    const { track, duration, audioName, hash } = await this.prepareTrack(audio, date, title);
    await authorize();
    const audioId = await this.store.put(track, audioName);
    const draft: StoredDraft = {
      _id: owner, id, revision: 0, version: 0, date, title, audioId, audioName, audioNormalized: true, duration,
      sourceHashes: { audio: hash },
      author: null, tags: [], subtitle: '', youtube: '', emojis: '', actions: {},
    };
    try {
      await this.store.insert(draft);
    } catch (error) {
      const existing = await this.store.get(owner);
      if (existing?.audioId !== audioId) await this.store.remove(audioId);
      if (existing?.id === id) return this.view(existing);
      throw error;
    }
    return this.view(draft);
  }

  async save(owner: number, id: string, revision: number, edits: PublisherEdits) {
    const draft = await this.requireDraft(owner, id);
    if (draft.revision !== revision) throw switched();
    const manualTags = draft.generatedTags && JSON.stringify(draft.tags) !== JSON.stringify(edits.tags);
    const result = await this.store.set(draft, manualTags ? {
      ...edits, generatedTags: [],
    } : { ...edits }, { revision }, true);
    if (!result) throw switched();
    return this.view(result);
  }

  async asset(owner: number, id: string, kind: 'audio' | 'image') {
    const draft = await this.requireDraft(owner, id);
    const file = kind === 'audio' ? draft.audioId : draft.image?.id;
    if (!file) throw new MiniAppError(404, 'Ficheiro indisponível.');
    return this.store.read(file, kind === 'audio' ? 'audio/mpeg' : 'image/jpeg');
  }

  async reset(owner: number, id: string) {
    await this.exclusive(owner, async () => {
      const draft = await this.requireDraft(owner, id);
      const tasks = this.tasks(owner, id);
      const video = this.services.jobs.activeVideo(owner, id);
      if (tasks.some(task => deliveries.has(task.action)) || video?.delivery === 'pending')
        throw new MiniAppError(409, 'Aguarda a conclusão do envio antes de começar de novo.');
      for (const task of tasks) task.controller.abort();
      if (video) this.services.jobs.cancel(owner, video.id);
      if (!(await this.store.delete(draft)).deletedCount) throw switched();
      await this.releaseMedia(draft);
    });
  }

  async cancel(owner: number, id: string, cancelId: string): Promise<void> {
    await this.requireDraft(owner, id);
    const task = this.tasks(owner, id).find(work => work.cancelId === cancelId);
    if (!task) return;
    task.cancelId = undefined;
    task.controller.abort();
  }

  private async selectImage(draft: StoredDraft, file: Blob, name: string, authorize: Authorize) {
    const picture = new Blob([ new Uint8Array(await normalizePhoto(file)) ], { type: 'image/jpeg' });
    await authorize();
    const hash = await fileHash(file);
    const id = await this.store.put(picture, name);
    let updated: StoredDraft | null;
    try {
      updated = await this.store.set(draft, { image: { id, name }, 'sourceHashes.image': hash }, {
        'image.id': draft.image?.id ?? { $exists: false },
      }, true, 'photo');
    } catch (error) {
      const current = await this.store.get(draft._id);
      if (current?.image?.id !== id) await this.store.remove(id);
      throw error;
    }
    if (!updated) {
      await this.store.remove(id);
      throw new MiniAppError(409, 'A seleção da imagem mudou. Mantive a imagem selecionada.');
    }
    if (draft.image) await this.store.remove(draft.image.id);
    return this.view(updated);
  }

  async uploadImage(owner: number, id: string, file: File, authorize: Authorize, imageId?: string) {
    const work = this.reserve(owner, id, 'image');
    try {
      const draft = await this.requireDraft(owner, id);
      if (imageId !== undefined && imageId !== (draft.image?.id ?? '')) throw switched();
      const name = file.name.replace(/[\x00-\x1f\x7f]/gu, '').slice(0, 255) || 'imagem.jpg';
      return await this.selectImage(draft, file, name, async () => {
        await authorize();
        work.controller.signal.throwIfAborted();
      });
    } finally {
      this.running.delete(work);
    }
  }

  private async cmsDraft(draft: StoredDraft): Promise<CmsDraft> {
    const { id, revision, date, cmsId, title, author, tags, sourceHashes } = draft;
    return {
      id, revision, date, cmsId, title, author, tags, sourceHashes,
      audio: draft.audioId ? await this.store.read(draft.audioId, 'audio/mpeg') : undefined,
      image: draft.image ? await this.store.read(draft.image.id, 'image/jpeg') : undefined,
    };
  }

  private async comparison(owner: number, id: string, revision: number) {
    const draft = await this.requireDraft(owner, id);
    if (draft.revision !== revision) throw switched();
    const post = await this.services.site.cmsPost(draft.date, AbortSignal.timeout(90_000));
    const review = await compareCms(await this.cmsDraft(draft), post);
    return { post, review };
  }

  async reviewCms(owner: number, id: string, revision: number) {
    return (await this.comparison(owner, id, revision)).review;
  }

  async cmsAsset(owner: number, id: string, revision: number, key: string, kind: 'audio' | 'image') {
    const { post, review } = await this.comparison(owner, id, revision);
    const file = post?.[kind];
    if (!file || key !== review.key || !review.changes.includes(kind)) throw switched();
    if (kind === 'audio') return normalizeMeditationUpload(file, AbortSignal.timeout(90_000), 'cms');
    return new Blob([ new Uint8Array(await normalizePhoto(file)) ], { type: 'image/jpeg' });
  }

  private podcastKey(date: string) {
    return 'podcast:' + this.podcast.publicationScope + ':' + date;
  }

  async checkPodcast(owner: number, id: string) {
    const draft = await this.requireDraft(owner, id);
    const state = await this.store.publicationState(this.podcastKey(draft.date));
    const occupied = state ? state === 'ready' ? true : null : await this.podcast.dateOccupied?.(draft.date) ?? null;
    const verification = !state && occupied === null ? this.podcast.verification : undefined;
    const message = state === 'running' || state === 'uncertain'
        ? 'Já existe uma tentativa de publicação para esta data. Verifica o episódio na plataforma de podcast.'
        : undefined;
    return { occupied, scheduledAt: podcastSchedule(draft.date), verification, message };
  }

  async verifyPodcast(code: string, expiresAt: number) {
    if (!this.podcast.verify) throw new MiniAppError(403, 'A verificação do podcast está indisponível.');
    await this.podcast.verify(code, expiresAt);
  }

  async start(owner: number, id: string, revision: number, action: PublisherAction, authorize: Authorize,
              options: ActionOptions) {
    const work = this.reserve(owner, id, action);
    try {
      const draft = await this.requireDraft(owner, id);
      // Editing text during a multipart upload must not invalidate an unchanged image.
      const usesImage = action === 'image' || action === 'video' || action === 'photo';
      if (usesImage && options.imageId !== undefined && options.imageId !== (draft.image?.id ?? '')) throw switched();
      const checkRevision = publications.has(action) || action === 'tags' ||
          (usesImage && options.imageId === undefined);
      if (checkRevision && draft.revision !== revision) throw switched();
      this.validate(draft, action, options);
      const status = this.view(draft).actions[action];
      if (publications.has(action) && ((status?.state === 'ready' && action !== 'cms') || status?.state === 'uncertain')) {
        this.running.delete(work);
        return this.view(draft);
      }
      if (!deliveries.has(action) && action !== 'video') work.cancelId = randomUUID();
      const updated = await this.store.set(draft, {
        ['actions.' + action]: { state: 'running', worker: this.worker },
      }, checkRevision ? { revision } : {});
      if (!updated) throw switched();
      void this.run(updated, work, options, authorize).finally(() => this.running.delete(work));
      return this.view(updated);
    } catch (error) {
      this.running.delete(work);
      throw error;
    }
  }

  private validate(draft: StoredDraft, action: PublisherAction, options: ActionOptions) {
    const caps = this.capabilities;
    if ((action !== 'audio' && action !== 'photo' && action !== 'video' && !caps[action]) ||
        (action === 'tags' && !draft.transcript && !caps.transcript))
      throw new MiniAppError(403, 'Esta ferramenta não está disponível.');
    if (action === 'photo' && !draft.image) throw new MiniAppError(400, 'Seleciona a imagem a enviar.');
    if (action === 'emojis' && !draft.transcript) throw new MiniAppError(409, 'Gera a transcrição primeiro.');
    if (action === 'video' && !draft.image) throw new MiniAppError(400, 'Seleciona a imagem para o vídeo.');
    if (action === 'image' && !options.cover) throw new MiniAppError(400, 'Revê as definições da imagem.');
    if (!draft.audioId && [ 'audio', 'transcript', 'tags', 'video', 'podcast', 'telegram' ].includes(action))
      throw new MiniAppError(400, 'Adiciona o áudio da meditação.');
    if (action === 'cms' && !options.cms) throw new MiniAppError(409, 'Revê as alterações antes de publicar.');
    if (action === 'telegram') {
      if (!draft.emojis && !options.withoutEmojis) throw new MiniAppError(409, 'Confirma o envio sem emojis.');
      const text = publisherTexts(draft);
      if (text.telegramText.length > 1024) throw new MiniAppError(400, 'Encurta a legenda para publicar no Telegram.');
    }
  }

  private async run(draft: StoredDraft, work: PublisherWork, options: ActionOptions, authorize: Authorize) {
    const { action, controller: { signal } } = work;
    const auth = async () => {
      signal.throwIfAborted();
      await authorize();
      await this.requireDraft(draft._id, draft.id);
      signal.throwIfAborted();
    };
    const recorded = Promise.withResolvers<void>();
    let result: PublisherResult;
    try {
      const execute = async () => {
        await auth();
        return this.execute(draft, work, options, auth, recorded.promise);
      };
      const { jobs } = this.services;
      const transcribing = (action === 'transcript' || action === 'tags') && !draft.transcript;
      // Video joins the same queue via its cancellable history job. Never enqueue the parent as well.
      const output = action === 'image' || transcribing
          ? await jobs.runMedia(signal, work, execute, options.cover)
          : action === 'tags' || action === 'emojis'
              ? await jobs.text.run(signal, execute, work)
              : await execute();
      result = { ...output, state: 'ready' };
    } catch (error) {
      if (signal.aborted) result = { state: 'cancelled' };
      else if ((action === 'audio' || action === 'photo') && error instanceof TelegramChatUnavailable) {
        const file = action === 'audio' ? 'o MP3' : 'a imagem';
        result = { state: 'failed', message: `Inicia uma conversa com o bot no Telegram e volta a enviar ${ file }.` };
      } else if (error instanceof AudioDeliveryUncertain || error instanceof MeditationError && error.kind === 'uncertain') {
        result = { state: 'uncertain', message: unconfirmedDelivery(action) };
      } else result = { state: 'failed', message: publicError(error, action) };
    }
    work.cancelId = undefined;
    try {
      await this.store.set(draft, { ['actions.' + action]: { ...result, worker: this.worker } });
    } catch {
      console.warn('[meditations] Could not save publishing task result.');
    } finally {
      recorded.resolve();
    }
  }

  private async execute(draft: StoredDraft, work: PublisherWork, options: ActionOptions, authorize: Authorize,
                        recorded: Promise<void>): Promise<Omit<PublisherResult, 'state'>> {
    const { site, media, jobs, telegram, channel } = this.services;
    const { action, controller } = work;
    const signal = AbortSignal.any([ controller.signal, AbortSignal.timeout(25 * 60_000) ]);
    const beginCommit = () => {
      signal.throwIfAborted();
      work.cancelId = undefined;
    };
    const readAudio = () => this.store.read(draft.audioId!, 'audio/mpeg');
    const readImage = () => this.store.read(draft.image!.id, 'image/jpeg');
    const transcript = async () => {
      if (draft.transcript) {
        if (action === 'transcript') beginCommit();
        return draft.transcript;
      }
      const generated = await site.transcript(await readAudio(), signal);
      await authorize();
      signal.throwIfAborted();
      if (action === 'transcript') beginCommit();
      await this.store.set(draft, { transcript: generated });
      return generated;
    };
    switch (action) {
      case 'audio':
        await sendPreparedAudio(telegram, draft._id, await readAudio(), {
          title: draft.title, performer: publisherTexts(draft).date, duration: draft.duration!, caption: '',
        }, authorize, AbortSignal.timeout(privateUploadTimeout), draft.audioName);
        return {};
      case 'photo': {
        const form = new FormData();
        form.set('chat_id', String(draft._id));
        form.set('photo', await readImage(), 'meditacao.jpg');
        await authorize();
        try {
          await telegram.apiMethod('sendPhoto', form, AbortSignal.timeout(privateUploadTimeout));
        } catch (error) {
          if (error instanceof TelegramRejection) throw error;
          throw new MeditationError('uncertain');
        }
        return {};
      }
      case 'transcript':
        await transcript();
        return {};
      case 'tags': {
        const text = await transcript();
        signal.throwIfAborted();
        const tags = await site.transcriptTags(text, signal);
        await authorize();
        beginCommit();
        const applied = await this.store.set(draft, {
          tags, generatedTags: tags.map(tag => tag.id),
        }, { tags: { $eq: draft.tags } }, true);
        return applied ? {} : { message: 'A seleção mudou durante a geração. Mantive a tua edição.' };
      }
      case 'emojis': {
        const emojiOptions = await site.emojis(draft.title, draft.transcript!, signal);
        await authorize();
        beginCommit();
        return { emojiOptions };
      }
      case 'image':
        return mediaDirectory(async dir => {
          const image = await media.createCover(draft._id, { ...options.cover!, title: draft.title, date: draft.date },
              dir, signal, authorize);
          await this.selectImage(draft, Bun.file(image.path), image.name, async () => {
            await authorize();
            beginCommit();
          });
          return {};
        });
      case 'video': {
        signal.throwIfAborted();
        const job = jobs.start(draft._id, 'video', randomUUID(), async (dir, signal) => {
          await authorize();
          signal.throwIfAborted();
          const [ audio, photo ] = await Promise.all([ readAudio(), readImage() ]);
          const { deliver, ...file } = await media.createVideo(draft._id, { audio, photo }, dir, signal, authorize);
          return { file, deliver };
        }, {
          publisher: {
            draftId: draft.id,
            onComplete: async job => {
              await recorded;
              await this.completeVideo(draft, job);
            },
          },
        });
        return { jobId: job.id };
      }
      case 'cms':
        return this.publish('cms:' + draft.date, async () => {
          const selection = options.cms!;
          const cmsId = await site.publishCms(await this.cmsDraft(draft), selection, async () => {
            await authorize();
            if ((await this.requireDraft(draft._id, draft.id)).revision !== draft.revision) throw switched();
          }, signal);
          await this.store.set(draft, { cmsId }).catch(() => { throw new MeditationError('uncertain'); });
          return selection.fields.length ? { message: 'Meditação atualizada no site.' } : {};
        });
      case 'podcast':
        return this.publish(this.podcastKey(draft.date), async () => {
          const result = await this.podcast.publish!({
            date: draft.date, title: draft.title, audio: await readAudio(),
            scheduled: options.podcastScheduled === true,
          }, authorize, signal);
          return { message: result.scheduledAt ? 'Episódio agendado para as 00:00 (Lisboa).' : 'Episódio enviado para publicação.' };
        });
      case 'telegram':
        return this.publish('telegram:' + channel + ':' + draft.date, async () => {
          const text = publisherTexts(draft);
          await sendPreparedAudio(telegram, channel!, await readAudio(), {
            title: draft.title, performer: text.date, duration: draft.duration!, caption: text.telegram,
            parseMode: 'HTML',
          }, authorize, AbortSignal.timeout(120_000));
          return {};
        });
    }
  }

  private async completeVideo(draft: StoredDraft, job: MiniAppJob) {
    const ready = job.state === 'ready';
    const message = ready
        ? job.delivery === 'sent' ? 'Vídeo enviado no Telegram.' : 'Vídeo pronto. Consulta o estado do envio no Histórico.'
        : job.error ?? (job.state === 'cancelled' ? 'Vídeo cancelado.' : 'Não foi possível gerar o vídeo.');
    await this.store.set(draft, {
      'actions.video': {
        state: job.state === 'cancelled' ? 'cancelled' : ready ? 'ready' : 'failed',
        jobId: job.id, worker: this.worker, message,
      },
    }, { 'actions.video.jobId': job.id });
  }

  private async publish(key: string, send: () => Promise<Omit<PublisherResult, 'state'>>) {
    await this.store.claimPublication(key);
    let result: Omit<PublisherResult, 'state'>;
    try {
      result = await send();
    } catch (error) {
      const uncertain = error instanceof AudioDeliveryUncertain || error instanceof MeditationError && error.kind === 'uncertain';
      await this.store.finishPublication(key, uncertain ? 'uncertain' : 'failed').catch(() => {});
      throw error;
    }
    try {
      await this.store.finishPublication(key, 'ready');
    } catch {
      throw new AudioDeliveryUncertain();
    }
    return result;
  }
}

export function validPublisherEdits(edits: PublisherEdits) {
  return emojiCount(edits.emojis) !== undefined && !/[\r\n]/u.test(edits.subtitle) && (!edits.youtube || youtubeLink(edits.youtube));
}
