import { normalizePhoto } from '../mini-app-media/photo';
import { cleanAudio, TagSuggestions } from './media';
import { type Choice, displayDate, lisbonDay, type Meditation, MeditationError, parseDate } from './meditation';
import { meditationCredentials } from './session';
import { MeditationSite } from './site';

type Authorize = () => Promise<void>;

async function prepareImage(file: Blob) {
  const bytes = await normalizePhoto(file);
  return new Blob([new Uint8Array(bytes)], {type: 'image/jpeg'});
}

function validDate(date: string): string {
  if (parseDate(displayDate(date)) !== date) throw new MeditationError('rejected');
  return date;
}

export class MeditationWorkflows {
  constructor(private readonly site: MeditationSite | undefined, private readonly suggestions: TagSuggestions) {}

  get enabled() { return !!this.site; }
  get transcriptEnabled() { return this.suggestions.transcriptEnabled; }
  get textEnabled() { return this.suggestions.textEnabled; }
  get suggestionsEnabled() { return this.enabled && this.suggestions.enabled; }

  private get catalog(): MeditationSite {
    if (!this.site) throw new MeditationError('unavailable');
    return this.site;
  }

  upcoming() { return this.catalog.upcoming(lisbonDay()); }

  find(date: string) { return this.catalog.find(validDate(date)); }

  choices() { return this.catalog.choices(); }

  async audio(date: string, signal: AbortSignal) {
    const result = await this.catalog.audio(validDate(date), signal);
    return { title: result.title, audio: await cleanAudio(result.bytes, signal) };
  }

  async replaceImage(record: Meditation, image: Blob, authorize: Authorize,
                     prepare: (file: Blob) => Blob | Promise<Blob> = prepareImage) {
    validDate(record.date);
    return this.catalog.replaceImage(record, await prepare(image), authorize);
  }

  async create(input: {date: string; title: string; author: Choice; tags: Choice[]; audio: Blob},
               authorize: Authorize, signal: AbortSignal) {
    validDate(input.date);
    if (!input.title.trim() || input.title.length > 255 || new Set(input.tags.map(tag => tag.id)).size !== input.tags.length) {
      throw new MeditationError('rejected');
    }
    const site = this.catalog;
    const audio = await cleanAudio(Buffer.from(await input.audio.arrayBuffer()), signal);
    return site.create({...input, title: input.title.trim(), audio}, authorize, signal);
  }

  async transcript(audio: Blob, signal: AbortSignal) {
    return this.suggestions.transcript(Buffer.from(await audio.arrayBuffer()), signal);
  }

  async transcriptTags(transcript: string, signal: AbortSignal) {
    return this.suggestions.tags(transcript, (await this.catalog.choices()).tags, signal);
  }

  emojis(title: string, transcript: string, signal: AbortSignal) {
    return this.suggestions.emojis(title, transcript, signal);
  }

  async suggest(audio: Blob, signal: AbortSignal) {
    if (!this.suggestionsEnabled) throw new MeditationError('tags');
    const tags = await this.catalog.tags(signal);
    return this.suggestions.suggest(Buffer.from(await audio.arrayBuffer()), tags, signal);
  }
}

let suggestions: TagSuggestions | undefined;

export function getMeditationWorkflows() {
  const credentials = meditationCredentials();
  // Both entry points must share the transcription slot, even if they have separate site sessions.
  suggestions ??= new TagSuggestions();
  return new MeditationWorkflows(credentials && new MeditationSite(credentials), suggestions);
}
