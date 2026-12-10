import { stat } from 'node:fs/promises';
import { type default as IVideoService, VideoInputError } from '../interfaces/i-video.service';

const occupied = new WeakSet<IVideoService>();
export const videoTimeoutMs = 20 * 60_000;

export function acquireVideoRenderer(renderer: IVideoService) {
  if (occupied.has(renderer)) return;
  occupied.add(renderer);
  let released = false;
  return {
    async render(audio: string, image: string, output: string, signal: AbortSignal) {
      signal.throwIfAborted();
      const seconds = await renderer.createVideo(audio, image, output, signal);
      signal.throwIfAborted();
      if ((await stat(output)).size > 50 * 1024 * 1024)
        throw new VideoInputError('audio', 'O vídeo excede 50 MB. Envia um áudio mais curto para criar outro vídeo.');
      return seconds;
    },
    release() {
      if (!released) occupied.delete(renderer);
      released = true;
    },
  };
}

export type VideoRender = NonNullable<ReturnType<typeof acquireVideoRenderer>>;
