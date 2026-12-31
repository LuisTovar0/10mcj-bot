import { normalizePhoto } from '../mini-app-media/photo';
import type { CmsSelection } from '../telegram-mini-app/contracts';
import { MiniAppError } from '../telegram-mini-app/mini-app-error';
import type { CmsDraft } from './cms';
import { cleanAudio, TagSuggestions, type TextRequest } from './media';
import {
  type Choice, displayDate, lisbonDay, type Meditation, MeditationError, type MeditationLookup, parseDate,
} from './meditation';
import { configuredPodcastProvider, type PodcastProvider } from './podcast';
import { meditationCredentials } from './session';
import { MeditationSite, type SiteMeditation } from './site';
import { YoutubeCatalog } from './youtube';

type Authorize = () => Promise<void>;

async function prepareImage(file: Blob) {
  const bytes = await normalizePhoto(file);
  return new Blob([ new Uint8Array(bytes) ], { type: 'image/jpeg' });
}

function validDate(date: string): string {
  if (parseDate(displayDate(date)) !== date) throw new MeditationError('rejected');
  return date;
}

export class MeditationWorkflows {
  constructor(private readonly site: MeditationSite | undefined, private readonly suggestions: TagSuggestions,
              private readonly youtube: Pick<YoutubeCatalog, 'check'>,
              private readonly podcast: PodcastProvider) {}

  get enabled() { return !!this.site; }

  get transcriptEnabled() { return this.suggestions.transcriptEnabled; }

  get textEnabled() { return this.suggestions.textEnabled; }

  get suggestionsEnabled() { return this.enabled && this.suggestions.enabled; }

  private get catalog(): MeditationSite {
    if (!this.site) throw new MeditationError('unavailable');
    return this.site;
  }

  private async withStatus(records: SiteMeditation[]): Promise<MeditationLookup[]> {
    if (!records.length) return [];
    const [ youtube, podcast ] = await Promise.allSettled([ this.youtube.check(records), this.podcast.check(records) ]);
    const podcastNotice = podcast.status === 'rejected' && podcast.reason instanceof MiniAppError
        ? podcast.reason.message : 'Não foi possível verificar os episódios do podcast.';
    return records.map(({ assets, ...record }, index) => {
      const checked = (podcast.status === 'fulfilled' ? podcast.value[index] : null) ?? null;
      return {
        ...record,
        ...(checked === null && { podcastNotice }),
        status: {
          ...assets, youtube: (youtube.status === 'fulfilled' ? youtube.value[index] : null) ?? null, podcast: checked,
        },
      };
    });
  }

  async upcoming() { return this.withStatus(await this.catalog.upcoming(lisbonDay())); }

  async find(date: string) {
    const [ record ] = await this.withStatus([ await this.catalog.findWithAssets(validDate(date)) ]);
    return record;
  }

  findForImage(date: string) { return this.catalog.find(validDate(date)); }

  choices() { return this.catalog.choices(); }

  cmsPost(date: string, signal: AbortSignal) { return this.catalog.cmsPost(validDate(date), signal); }

  publishCms(input: CmsDraft, selection: CmsSelection, authorize: Authorize, signal: AbortSignal) {
    validDate(input.date);
    return this.catalog.publishCms(input, selection, authorize, signal);
  }

  async audio(date: string, signal: AbortSignal) {
    const result = await this.catalog.audio(validDate(date), signal);
    return { title: result.title, audio: await cleanAudio(result.bytes, signal) };
  }

  async replaceImage(record: Meditation, image: Blob, authorize: Authorize,
                     prepare: (file: Blob) => Blob | Promise<Blob> = prepareImage) {
    validDate(record.date);
    return this.catalog.replaceImage(record, await prepare(image), authorize);
  }

  async create(input: {
                 date: string; title: string; author: Choice; tags: Choice[]; audio: Blob; image?: Blob; audioNormalized?: true
               },
               authorize: Authorize, signal: AbortSignal) {
    validDate(input.date);
    if (!input.title.trim() || input.title.length > 255 || new Set(input.tags.map(tag => tag.id)).size !== input.tags.length) {
      throw new MeditationError('rejected');
    }
    const site = this.catalog;
    const audio = input.audioNormalized ? input.audio : await cleanAudio(Buffer.from(await input.audio.arrayBuffer()), signal);
    const image = input.image && await prepareImage(input.image);
    return site.create({ ...input, title: input.title.trim(), audio, image }, authorize, signal);
  }

  async transcript(audio: Blob, signal: AbortSignal) {
    return this.suggestions.transcript(Buffer.from(await audio.arrayBuffer()), signal);
  }

  async transcriptTags(transcript: string, signal: AbortSignal, request?: TextRequest) {
    return this.suggestions.tags(transcript, (await this.catalog.choices()).tags, signal, request);
  }

  emojis(title: string, transcript: string, signal: AbortSignal, request?: TextRequest) {
    return this.suggestions.emojis(title, transcript, signal, request);
  }

  async suggest(transcript: string, signal: AbortSignal, request?: TextRequest) {
    if (!this.suggestionsEnabled) throw new MeditationError('tags');
    const tags = await this.catalog.tags(signal);
    return (await this.suggestions.tags(transcript, tags, signal, request)).map(tag => tag.name);
  }
}

let suggestions: TagSuggestions | undefined;
let youtube: YoutubeCatalog | undefined;
let podcast: PodcastProvider | undefined;

export function getPodcastProvider() {
  return podcast ??= configuredPodcastProvider();
}

export function getMeditationWorkflows() {
  const credentials = meditationCredentials();
  // Both entry points must share the transcription slot, even if they have separate site sessions.
  suggestions ??= new TagSuggestions();
  youtube ??= new YoutubeCatalog();
  return new MeditationWorkflows(credentials && new MeditationSite(credentials), suggestions, youtube, getPodcastProvider());
}
