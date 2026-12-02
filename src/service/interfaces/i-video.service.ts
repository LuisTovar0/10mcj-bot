export type VideoInput = 'audio' | 'photo';

export class VideoInputError extends Error {
  constructor(readonly input: VideoInput, message: string) {
    super(message);
  }
}

export default interface IVideoService {
  /** Resolves with the decoded audio duration in seconds. */
  createVideo(audio: string, image: string, output: string, signal: AbortSignal): Promise<number>;
}
