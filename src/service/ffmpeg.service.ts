import { execFile } from "node:child_process";
import { mkdtemp, rename, rm } from "node:fs/promises";
import { dirname, join } from "node:path";
import { promisify } from "node:util";
import { Service } from "typedi";
import { filesFolder } from "../config/constants";
import type IVideoService from "./interfaces/i-video.service";
import { VideoInputError } from "./interfaces/i-video.service";
import { videoAudioLimitSeconds, videoAudioTooLong } from "./media-limits";
import { configuredMediaWorker } from './media-worker/client';

const exec = promisify(execFile);
const animation = join(filesFolder, 'animation.mp4');
const frameRate = 30;

async function run(program: string, args: string[], signal: AbortSignal) {
  signal.throwIfAborted();
  const task = exec(program, [ '-v', 'error', ...args ]);
  // Wait for process exit before releasing the slot or removing its working files.
  const kill = () => { task.child.kill('SIGKILL'); };
  signal.addEventListener('abort', kill, { once: true });
  try {
    return (await task).stdout;
  } finally {
    signal.removeEventListener('abort', kill);
    signal.throwIfAborted();
  }
}

async function duration(path: string, stream: string, signal: AbortSignal) {
  const seconds = Number(await run('ffprobe', [ '-select_streams', stream, '-show_entries', 'stream=duration',
    '-of', 'default=nw=1:nk=1', path ], signal));
  if (!Number.isFinite(seconds) || seconds <= 0) throw new Error('Missing stream duration');
  return seconds;
}

@Service({ factory: () => configuredMediaWorker() ?? new FfmpegService() })
export default class FfmpegService implements IVideoService {
  async createVideo(audio: string, image: string, output: string, signal: AbortSignal): Promise<number> {
    const work = await mkdtemp(join(dirname(output), 'encode-'));
    const track = join(work, 'audio.m4a');
    const still = join(work, 'still.yuv');
    const video = join(work, 'video.mp4');
    const decode = [ '-nostdin', '-xerror', '-abort_on', 'empty_output', '-threads', '1',
      '-protocol_whitelist', 'file', '-format_whitelist' ];
    try {
      const intro = await duration(animation, 'v:0', signal);
      // Decode once, including MP3 gapless trimming. Container/Telegram durations can include encoder padding.
      // Stop decoding shortly after the cutoff. The decoded track still determines whether the input fits.
      let seconds: number;
      try {
        await run('ffmpeg', [ ...decode, 'mp3,mov,aac,ogg,flac,wav,matroska', '-i', audio,
          '-map', '0:a:0', '-map_metadata', '-1', '-af', 'asetpts=N/SR/TB', '-ar', '48000', '-ac', '2',
          '-t', String(videoAudioLimitSeconds + 1), '-c:a', 'aac', '-b:a', '96k', '-movie_timescale', '48000', track ], signal);
        seconds = await duration(track, 'a:0', signal);
      } catch (error) {
        signal.throwIfAborted();
        if (error.code === 'ENOENT' || error.signal || error.code === 137) throw error;
        throw new VideoInputError('audio', 'Não consegui ler o áudio. Envia outro ficheiro de áudio.');
      }
      if (seconds >= videoAudioLimitSeconds) throw new VideoInputError('audio', videoAudioTooLong);
      if (seconds <= intro) {
        throw new VideoInputError('audio', 'O áudio termina durante a animação. Envia um áudio mais longo (pelo menos 11 segundos).');
      }

      // Scale the image once, then clone the padded frame for the rest of the meditation.
      try {
        await run('ffmpeg', [ ...decode, 'image2,jpeg_pipe,png_pipe,webp_pipe', '-i', image, '-map', '0:v:0',
          '-vf', 'scale=1280:720:force_original_aspect_ratio=decrease:force_divisible_by=2:out_color_matrix=bt709:out_range=tv,' +
          'format=yuv444p,pad=1280:720:(ow-iw)/2:(oh-ih)/2',
          '-frames:v', '1', '-threads', '1', '-f', 'rawvideo', still ], signal);
      } catch (error) {
        signal.throwIfAborted();
        if (error.code === 'ENOENT' || error.signal || error.code === 137) throw error;
        throw new VideoInputError('photo', 'Não consegui ler a foto. Envia outra foto.');
      }

      // The bundled intro is full-range BT.709. Blend both sources in the same limited-range pixel format.
      const graph = '[0:v:0]scale=out_range=tv:out_color_matrix=bt709,format=yuv444p,setsar=1,fps=30:start_time=0[intro];' +
          '[1:v:0]setsar=1,tpad=stop_mode=clone:stop=61,fps=30[photo];' +
          `[intro][photo]xfade=duration=2:offset=${ intro - 2 },format=yuv420p,` +
          `tpad=stop_mode=clone:stop=-1,trim=end_frame=${ Math.ceil(seconds * frameRate) }[video]`;
      await run('ffmpeg', [ '-nostdin', '-xerror', '-threads', '1', '-i', animation,
        '-f', 'rawvideo', '-pixel_format', 'yuv444p', '-color_range', 'tv', '-colorspace', 'bt709',
        '-video_size', '1280x720', '-framerate', '30', '-i', still,
        '-i', track, '-filter_complex_threads', '1', '-filter_complex', graph, '-map', '[video]', '-map', '2:a:0',
        '-map_metadata', '-1', '-c:v', 'libx264', '-threads', '2', '-preset', 'veryfast', '-crf', '23',
        '-color_range', 'tv', '-colorspace', 'bt709', '-color_primaries', 'bt709', '-color_trc', 'bt709',
        '-c:a', 'copy', '-movflags', '+faststart', '-movie_timescale', '48000', video ], signal);
      signal.throwIfAborted();
      await rename(video, output);
      return seconds;
    } finally {
      await rm(work, { recursive: true, force: true });
    }
  }
}
