import { createHash } from 'node:crypto';
import { cmsFields, type CmsField, type CmsReview, type CmsSelection } from '../telegram-mini-app/contracts';
import { type Choice, MeditationError } from './meditation';

type Media = 'audio' | 'image';

interface CmsContent {
  id: string;
  date: string;
  title: string;
  author: Choice | null;
  tags: Choice[];
}

// Missing and unreadable files are distinct. Neither implies a request to delete a file.
export interface CmsPost extends CmsContent {
  audio?: Blob | null;
  image?: Blob | null;
}

export interface CmsDraft extends CmsContent {
  revision: number;
  cmsId?: string;
  audio?: Blob;
  image?: Blob;
  sourceHashes?: Partial<Record<Media, string>>;
}

export async function fileHash(file: Blob) {
  const hash = createHash('sha256');
  for await (const chunk of file.stream()) hash.update(chunk);
  return hash.digest('hex');
}

function tagIds(tags: Choice[]) {
  return JSON.stringify(tags.map(tag => tag.id).sort());
}

export async function compareCms(draft: CmsDraft, post: CmsPost | null): Promise<CmsReview> {
  if (draft.cmsId && draft.cmsId !== post?.id) throw new MeditationError('changed');
  const changes: CmsField[] = [];
  const hashes: Partial<Record<Media, string>> = {};
  const current = post ? {
    id: post.id, title: post.title, author: post.author, tags: post.tags,
    audio: post.audio === null ? null : !!post.audio, image: post.image === null ? null : !!post.image,
  } : undefined;
  if (post) {
    if (post.date !== draft.date) throw new MeditationError('changed');
    if (post.title !== draft.title) changes.push('title');
    if (draft.author && post.author?.id !== draft.author.id) changes.push('author');
    if (draft.tags.length && tagIds(post.tags) !== tagIds(draft.tags)) changes.push('tags');
    for (const kind of [ 'audio', 'image' ] as const) {
      const saved = post[kind];
      const proposed = draft[kind];
      const hash = saved ? await fileHash(saved) : undefined;
      hashes[kind] = hash;
      // Imported files can have different bytes after conversion to MP3 or JPEG.
      if (proposed && (!hash || (hash !== draft.sourceHashes?.[kind] && hash !== await fileHash(proposed))))
        changes.push(kind);
    }
  }
  const key = createHash('sha256').update(JSON.stringify([
    draft.id, draft.revision, draft.date, current, hashes, changes,
  ])).digest('hex');
  return { key, current, changes };
}

export function selectedCmsFields(review: CmsReview, selection: CmsSelection) {
  const fields = new Set(selection.fields);
  if (review.key !== selection.key || fields.size !== selection.fields.length ||
      selection.fields.some(field => !review.changes.includes(field)) || (!!review.current !== !!fields.size))
    throw new MeditationError('changed');
  return review.current ? fields : new Set(cmsFields);
}
