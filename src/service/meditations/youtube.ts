import mongoose from 'mongoose';
import { fetchChecked } from '../fetch-checked';
import type { Meditation, MeditationCheck } from './meditation';
import { datesInTitle, normalizeTitle, titleIncludesMeditation } from './publication-title';

const origin = 'https://www.youtube.com';
const channel = '@10minutosconJesus';
const channelId = 'UC9RN5vG3C0qlq4pZFx-k9-w';
const videosPath = '/' + channel + '/videos';
const browsePath = '/youtubei/v1/browse';
const recentInterval = 2 * 60_000;
const archiveInterval = 24 * 60 * 60_000;
const headers = { 'accept-language': 'pt-PT,pt;q=0.9' };

interface Video {
  id: string;
  title: string;
}

interface VideoPage {
  videos: Video[];
  next?: string;
}

interface GridEntry {
  richItemRenderer?: {
    content?: {
      lockupViewModel?: {
        contentId?: string;
        contentType?: string;
        metadata?: { lockupMetadataViewModel?: { title?: { content?: string } } };
      };
      videoRenderer?: {
        videoId?: string;
        title?: { simpleText?: string; runs?: { text: string }[] };
      };
    }
  };
  continuationItemRenderer?: {
    continuationEndpoint?: {
      commandMetadata?: { webCommandMetadata?: { apiUrl?: string } };
      continuationCommand?: { token?: string };
    }
  };
}

export function readVideoPage(entries: GridEntry[]): VideoPage {
  if (!Array.isArray(entries) || !entries.length) throw new Error('YouTube video grid missing');
  const videos: Video[] = [];
  let next: string | undefined;
  for (const [ index, entry ] of entries.entries()) {
    const endpoint = entry?.continuationItemRenderer?.continuationEndpoint;
    if (endpoint) {
      next = endpoint.continuationCommand?.token;
      if (!next || endpoint.commandMetadata?.webCommandMetadata?.apiUrl !== browsePath || index !== entries.length - 1) {
        throw new Error('Unexpected YouTube continuation');
      }
      continue;
    }
    const item = entry?.richItemRenderer?.content;
    const lockup = item?.lockupViewModel;
    const legacy = item?.videoRenderer;
    if (lockup?.contentType === 'LOCKUP_CONTENT_TYPE_PLAYLIST') continue;
    const id = lockup?.contentType === 'LOCKUP_CONTENT_TYPE_VIDEO' ? lockup.contentId : legacy?.videoId;
    const title = lockup?.metadata?.lockupMetadataViewModel?.title?.content ??
        legacy?.title?.simpleText ?? legacy?.title?.runs?.map(run => run.text).join('');
    if (typeof id !== 'string' || !/^[\w-]{11}$/.test(id) || typeof title !== 'string' || !title.trim()) {
      throw new Error('Unexpected YouTube video entry');
    }
    videos.push({ id, title });
  }
  return { videos, next };
}

async function* channelVideos(): AsyncGenerator<VideoPage> {
  const first = await fetchChecked(origin + videosPath, 'YouTube Videos', {
    headers, signal: AbortSignal.timeout(7_000),
  });
  const finalUrl = new URL(first.url);
  if (finalUrl.origin !== origin || finalUrl.pathname.toLowerCase() !== videosPath.toLowerCase()) {
    throw new Error('Unexpected YouTube channel URL');
  }
  const html = await first.text();
  const script = html.match(/\bytInitialData\s*=\s*(\{[^]*?\});\s*<\/script>/)?.[1];
  const clientVersion = html.match(/"INNERTUBE_CLIENT_VERSION":"([\d.]+)"/)?.[1];
  if (!script || !clientVersion) throw new Error('YouTube Videos markup missing');
  const data = JSON.parse(script);
  if (data.metadata?.channelMetadataRenderer?.externalId !== channelId) throw new Error('Unexpected YouTube channel');
  const tabs = data.contents?.twoColumnBrowseResultsRenderer?.tabs;
  const selected = Array.isArray(tabs) && tabs.map(tab => tab.tabRenderer).find(tab => tab?.selected);
  if (selected?.endpoint?.commandMetadata?.webCommandMetadata?.url?.toLowerCase() !== videosPath.toLowerCase()) {
    throw new Error('YouTube Videos tab is missing');
  }

  let page = readVideoPage(selected.content?.richGridRenderer?.contents);
  const seen = new Set<string>();
  const deadline = AbortSignal.timeout(20 * 60_000);
  while (true) {
    yield page;
    const continuation = page.next;
    if (!continuation) return;
    if (seen.has(continuation) || seen.size >= 1000) throw new Error('Incomplete YouTube Videos pagination');
    seen.add(continuation);
    const response = await fetchChecked(origin + browsePath, 'YouTube Videos page', {
      method: 'POST',
      redirect: 'error',
      headers: { ...headers, 'content-type': 'application/json' },
      signal: AbortSignal.any([ deadline, AbortSignal.timeout(7_000) ]),
      body: JSON.stringify({
        context: { client: { clientName: 'WEB', clientVersion, hl: 'pt-PT', gl: 'PT' } }, continuation,
      }),
    });
    const payload = await response.json();
    const actions = payload.onResponseReceivedActions ?? payload.onResponseReceivedEndpoints;
    const append = Array.isArray(actions) && actions.find(action => action.appendContinuationItemsAction);
    page = readVideoPage(append?.appendContinuationItemsAction?.continuationItems);
  }
}

export interface VideoSnapshot {
  indexedAt: number;
  checkedAt: number;
  videos: Video[];
}

interface VideoStore {
  load(): Promise<VideoSnapshot | undefined>;

  save(snapshot: VideoSnapshot): Promise<void>;
}

function collection() {
  return mongoose.connection.db?.collection<VideoSnapshot & { _id: string }>('meditation_video_catalogs');
}

const mongoStore: VideoStore = {
  async load() {
    return await collection()?.findOne({ _id: channelId }, { timeoutMS: 1_500 }) ?? undefined;
  },
  async save(snapshot) {
    const coll = collection();
    if (coll) await coll.updateOne({ _id: channelId }, { $set: snapshot }, { upsert: true, timeoutMS: 2_500 });
  },
};

export class YoutubeCatalog {
  private snapshot?: VideoSnapshot;
  private partial: Video[] = [];
  private observedAt = 0;
  private lastAttempt?: number;
  private refresh?: Promise<void>;

  constructor(private readonly pages: () => AsyncIterable<VideoPage> = channelVideos,
              private readonly store: VideoStore = mongoStore, private readonly now = Date.now) {}

  private start() {
    if (!this.refresh && (this.lastAttempt === undefined || this.now() - this.lastAttempt >= recentInterval)) {
      const { promise, resolve } = Promise.withResolvers<void>();
      this.refresh = promise;
      void this.scan(resolve).then(checkedAt => {
        this.lastAttempt = checkedAt;
      }, () => {
        this.lastAttempt = this.now();
        console.warn('[YouTube] Could not verify the full Videos catalog.');
      }).finally(() => {
        this.refresh = undefined;
        resolve();
      });
    }
    return this.refresh;
  }

  private async scan(headReady: () => void) {
    if (!this.snapshot) this.snapshot = await this.store.load().catch(() => undefined);
    const checkedAt = this.now();
    const previous = this.snapshot;
    const overlap = new Map<string, number>();
    if (previous && checkedAt - previous.indexedAt < archiveInterval) {
      previous.videos.forEach((video, index) => overlap.set(video.id, index));
    }
    const collected = new Map<string, Video>();
    let updated: VideoSnapshot | undefined;
    let headCheckedAt: number | undefined;
    this.observedAt = checkedAt;
    this.partial = [];
    for await (const page of this.pages()) {
      headCheckedAt ??= this.now();
      if (page.next && !page.videos.some(video => !collected.has(video.id))) {
        throw new Error('YouTube Videos pagination made no progress');
      }
      let anchor: number | undefined;
      for (const video of page.videos) {
        if (!collected.has(video.id)) this.partial.push(video);
        collected.set(video.id, video);
        anchor = overlap.get(video.id) ?? anchor;
      }
      this.observedAt = this.now();
      if (!page.next) {
        updated = { indexedAt: checkedAt, checkedAt: headCheckedAt, videos: [ ...collected.values() ] };
        break;
      }
      if (anchor !== undefined && previous) {
        for (const video of previous.videos.slice(anchor + 1)) {
          if (!collected.has(video.id)) collected.set(video.id, video);
        }
        updated = { indexedAt: previous.indexedAt, checkedAt: headCheckedAt, videos: [ ...collected.values() ] };
        break;
      }
      // Serve positives as the archive fills. Finishing the scan can take several minutes.
      if (!overlap.size) headReady();
    }
    if (!updated) throw new Error('YouTube Videos pagination ended early');
    this.snapshot = updated;
    this.partial = [];
    headReady();
    await this.store.save(updated).catch(() => {
      console.warn('[YouTube] Could not save the Videos catalog.');
    });
    return updated.checkedAt;
  }

  async check(records: readonly Meditation[]): Promise<MeditationCheck[]> {
    const head = this.start();
    if (head) {
      const { promise, resolve } = Promise.withResolvers<void>();
      const timeout = setTimeout(resolve, 5_000);
      await Promise.race([ head, promise ]);
      clearTimeout(timeout);
    }

    const now = this.now();
    const complete = this.snapshot && now - this.snapshot.indexedAt < archiveInterval &&
    now - this.snapshot.checkedAt < recentInterval * 2 ? this.snapshot : undefined;
    const dates = new Set(records.map(record => record.date.slice(2)));
    const titlesByDate = new Map<string, string[]>();
    const videos = complete?.videos ?? (now - this.observedAt < recentInterval * 2 ? this.partial : []);
    for (const { title } of videos) {
      for (const date of new Set(datesInTitle(normalizeTitle(title), 2))) {
        if (!dates.has(date)) continue;
        const titles = titlesByDate.get(date) ?? [];
        titles.push(title);
        titlesByDate.set(date, titles);
      }
    }
    return records.map(record => titlesByDate.get(record.date.slice(2))?.some(title => titleIncludesMeditation(title, record)) ||
        (complete ? false : null));
  }
}
