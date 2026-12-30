import type { Choice } from '../meditations/meditation';

export {
  emptyFile, photoUploadHint, uploadLimitBytes, uploadLimitMb, uploadTooLarge, videoAudioLimitMinutes,
} from '../media-limits';

export interface MiniAppCapabilities {
  previewAudio: boolean;
  publishChannel: boolean;
  meditations: boolean;
  suggestTags: boolean;
  createCover: boolean;
  createVideo: boolean;
}

export type MiniAppJobKind = 'audio/preview' | 'publish' | 'cover' | 'video' | 'meditations/audio'
    | 'meditations/image' | 'meditations/create' | 'meditations/suggest';

export interface MiniAppJob {
  id: string;
  kind: MiniAppJobKind;
  state: 'running' | 'ready' | 'failed' | 'cancelled' | 'uncertain';
  cancellable: boolean;
  queuePosition?: number;
  createdAt: number;
  expiresAt?: number;
  delivery?: 'pending' | 'sent' | 'failed' | 'uncertain' | 'chat-unavailable';
  error?: string;
  artifact?: { name: string; type: string };
  caption?: string;
  tags?: string[];
  previewId?: string;
}

export interface MiniAppSession {
  capabilities: MiniAppCapabilities;
  channel?: string;
  podcastLabel?: string;
  publisher?: PublisherCapabilities;
  jobs: MiniAppJob[];
}

export interface MeditationFields {
  url: string;
  title: string;
  subtitle?: string;
}

export type MiniAppFormatRequest = { text: string } | MeditationFields;

export interface MiniAppFormattedText {
  telegram: string;
  signal: string;
  preview: { date: string; title: string; subtitle?: string; url: string; infoUrl: string };
}

export type MiniAppShareRequest = MiniAppFormatRequest & { telegram: string };

export interface MiniAppShare {id: string;}

export interface MiniAppCoverDefaults {
  date: string;
  layout: 'horizontal' | 'vertical';
  template: 'regular' | 'special';
  separatorColor: string;
  separatorColors: { blue: string; yellow: string };
  backgroundHash: string;
  backgroundLabel: string;
}

export type { Choice, Meditation, MeditationLookup, PodcastVerification } from '../meditations/meditation';
export { meditationCheckIcon, meditationStatusLabels } from '../meditations/meditation';

export type PublisherAction = 'audio' | 'photo' | 'transcript' | 'tags' | 'emojis' | 'image' | 'video' | 'cms'
    | 'podcast' | 'telegram';

export function publisherConflict(action: PublisherAction, active: (other: PublisherAction) => boolean): string | undefined {
  if (active(action)) return 'Aguarda a conclusão da tarefa em curso.';
  if ((action === 'transcript' && active('tags')) || (action === 'tags' && active('transcript')))
    return 'Aguarda a conclusão da transcrição antes de continuar.';
  if (action === 'image' && active('photo')) return 'Aguarda o envio da imagem antes de a substituir.';
  if (action === 'image' && (active('cms') || active('video')))
    return 'A imagem está a ser usada no site ou no vídeo. Tenta novamente quando terminar.';
  if ((action === 'cms' || action === 'video' || action === 'photo') && active('image'))
    return 'Aguarda a conclusão da imagem antes de continuar.';
}

export interface PublisherResult {
  state: 'running' | 'ready' | 'failed' | 'cancelled' | 'uncertain';
  message?: string;
  jobId?: string;
  cancelId?: string;
  queuePosition?: number;
  emojiOptions?: string[];
}

export interface PublisherCapabilities {
  transcript: boolean;
  tags: boolean;
  emojis: boolean;
  image: boolean;
  cms: boolean;
  podcast: boolean;
  telegram: boolean;
}

export interface PublisherEdits {
  author: Choice | null;
  tags: Choice[];
  emojis: string;
  subtitle: string;
  youtube: string;
}

export interface PublisherDraft extends PublisherEdits {
  id: string;
  revision: number;
  // Orders responses that include background progress without invalidating unrelated edits.
  version?: number;
  date: string;
  title: string;
  cmsId?: string;
  audioName?: string;
  audioVersion?: number;
  image?: { id: string; name: string };
  transcript?: string;
  actions: Partial<Record<PublisherAction, PublisherResult>>;
}

export const cmsFields = [ 'title', 'author', 'tags', 'audio', 'image' ] as const;
export type CmsField = typeof cmsFields[number];

export interface CmsReview {
  key: string;
  current?: {
    id: string;
    title: string;
    author: Choice | null;
    tags: Choice[];
    audio: boolean | null;
    image: boolean | null;
  };
  changes: CmsField[];
}

export interface CmsSelection {
  key: string;
  fields: CmsField[];
}

export { emojiCount, publisherInfoUrl, publisherTexts, youtubeLink } from '../meditations/publisher-text';
