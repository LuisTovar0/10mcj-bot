import mongoose from 'mongoose';
import { pipeline } from 'node:stream/promises';
import { MiniAppError } from '../telegram-mini-app/mini-app-error';
import type { PublisherAction, PublisherDraft, PublisherResult } from '../telegram-mini-app/contracts';

export const publisherActions = [ 'audio', 'photo', 'transcript', 'tags', 'emojis', 'image', 'video', 'cms', 'podcast', 'telegram' ] as const;

export interface StoredPublisherResult extends PublisherResult {
  worker: string;
}

export type StoredDraft = Omit<PublisherDraft, 'actions'> & {
  _id: number;
  audioId?: string;
  sourceHashes?: Partial<Record<'audio' | 'image', string>>;
  generatedTags?: string[];
  audioNormalized?: true;
  duration?: number;
  actions: Partial<Record<PublisherAction, StoredPublisherResult>>;
};

type DraftMatch = Parameters<ReturnType<typeof drafts>['findOne']>[0];

function database() {
  const db = mongoose.connection.db;
  if (!db) throw new MiniAppError(503, 'Os rascunhos estão temporariamente indisponíveis.');
  return db;
}

function drafts() {
  return database().collection<StoredDraft>('meditation_drafts');
}

function publicationAttempts() {
  return database().collection<{ _id: string; state: 'running' | 'ready' | 'uncertain' }>('meditation_publications');
}

function bucket() {
  return new mongoose.mongo.GridFSBucket(database(), { bucketName: 'meditation_draft_media' });
}

export class PublisherStore {
  get(owner: number) {
    return drafts().findOne({ _id: owner });
  }

  async insert(draft: StoredDraft) {
    try {
      await drafts().insertOne(draft);
    } catch (error) {
      if (error?.code === 11000) throw new MiniAppError(409, 'Já tens uma meditação em preparação. Reabre o rascunho.');
      throw error;
    }
  }

  async replace(previous: StoredDraft, next: StoredDraft) {
    const result = await drafts().replaceOne({
      _id: previous._id, id: previous.id, revision: previous.revision, version: previous.version ?? { $exists: false },
    }, next);
    if (!result.matchedCount) throw new MiniAppError(409, 'O rascunho mudou. Confirma a troca novamente.');
  }

  async set(draft: StoredDraft, patch: Record<string, unknown>, match: DraftMatch = {}, bumpRevision = false,
            clearAction?: PublisherAction) {
    return drafts().findOneAndUpdate({ ...match, _id: draft._id, id: draft.id }, {
      $set: patch, $inc: bumpRevision ? { version: 1, revision: 1 } : { version: 1 },
      ...(clearAction && { $unset: { ['actions.' + clearAction]: '' as const } }),
    }, { returnDocument: 'after' });
  }

  delete(draft: StoredDraft) {
    return drafts().deleteOne({ _id: draft._id, id: draft.id, revision: draft.revision });
  }

  async put(file: Blob, name: string) {
    const media = bucket();
    const upload = media.openUploadStream(name);
    try {
      await pipeline(file.stream(), upload);
      return upload.id.toHexString();
    } catch (error) {
      await media.delete(upload.id).catch(() => {});
      throw error;
    }
  }

  async read(id: string, type: string) {
    const chunks: Buffer[] = [];
    for await (const chunk of bucket().openDownloadStream(new mongoose.mongo.ObjectId(id))) chunks.push(chunk);
    return new Blob(chunks.map(chunk => new Uint8Array(chunk)), { type });
  }

  async remove(id: string) {
    await bucket().delete(new mongoose.mongo.ObjectId(id)).catch(() => {
      console.warn('[meditations] Could not delete draft media.');
    });
  }

  async publicationState(key: string) {
    return (await publicationAttempts().findOne({ _id: key }))?.state;
  }

  async claimPublication(key: string) {
    try {
      if (key.startsWith('cms:')) {
        // The CMS rechecks the reviewed date under this lock, even if a previous post was removed.
        await publicationAttempts().updateOne({
          _id: key, state: 'ready',
        }, { $set: { state: 'running' } }, { upsert: true });
        return;
      }
      await publicationAttempts().insertOne({ _id: key, state: 'running' });
    } catch (error) {
      if (error?.code === 11000)
        throw new MiniAppError(409, 'Já existe uma tentativa de publicação para esta data. Verifica o destino.');
      throw error;
    }
  }

  async finishPublication(key: string, state: 'ready' | 'failed' | 'uncertain') {
    if (state === 'failed') await publicationAttempts().deleteOne({ _id: key });
    else await publicationAttempts().updateOne({ _id: key }, { $set: { state } });
  }
}
