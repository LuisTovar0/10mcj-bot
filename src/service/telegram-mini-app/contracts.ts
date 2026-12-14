import type { Choice } from '../meditations/meditation';
export { emptyFile, photoUploadHint, uploadLimitBytes, uploadLimitMb, uploadTooLarge, videoAudioLimitMinutes } from '../media-limits';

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
export interface MiniAppShare { id: string }

export interface MiniAppCoverDefaults {
  date: string;
  layout: 'horizontal' | 'vertical';
  template: 'regular' | 'special';
  separatorColor: string;
  separatorColors: { blue: string; yellow: string };
  backgroundHash: string;
  backgroundLabel: string;
}

export type { Choice, Meditation, MeditationLookup } from '../meditations/meditation';
export { meditationCheckIcon, meditationStatusLabels } from '../meditations/meditation';

export const cmsFields = ['title', 'author', 'tags', 'audio', 'image'] as const;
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
