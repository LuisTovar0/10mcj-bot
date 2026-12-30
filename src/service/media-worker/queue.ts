export interface QueueProgress {
  /** One-based position among waiting requests. Absent once processing starts. */
  queuePosition?: number;
}

export class MediaQueueFull extends Error {
  constructor() {
    super('A fila de multimédia está cheia. Tenta novamente daqui a pouco.');
  }
}

export const maxMediaRequests = 6;

/** One running task, with bounded FIFO admission and no replay after failure. */
export class MediaQueue {
  private readonly requests: { progress: QueueProgress; wake: () => void }[] = [];

  async run<T>(signal: AbortSignal, work: () => Promise<T>, progress: QueueProgress = {},
               onWait?: () => Promise<void>): Promise<T> {
    signal.throwIfAborted();
    if (this.requests.length >= maxMediaRequests) throw new MediaQueueFull();
    const turn = Promise.withResolvers<void>();
    const request = { progress, wake: () => turn.resolve() };
    const position = this.requests.push(request) - 1;
    try {
      if (position) {
        progress.queuePosition = position;
        signal.addEventListener('abort', request.wake, { once: true });
        try {
          // Reserve the position before staging inputs, even if a later upload is smaller.
          await onWait?.();
          await turn.promise;
        } finally {
          signal.removeEventListener('abort', request.wake);
        }
      }
      signal.throwIfAborted();
      return await work();
    } finally {
      delete progress.queuePosition;
      const index = this.requests.indexOf(request);
      this.requests.splice(index, 1);
      for (let i = index; i < this.requests.length; i++) {
        const next = this.requests[i];
        if (i) next.progress.queuePosition = i;
        else {
          delete next.progress.queuePosition;
          next.wake();
        }
      }
    }
  }
}
