import { afterEach, beforeEach, describe, it } from "mocha";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";
import FfmpegService from "../../../src/service/ffmpeg.service";
import { VideoInputError } from "../../../src/service/interfaces/i-video.service";
import { videoAudioLimitSeconds, videoAudioTooLong } from "../../../src/service/media-limits";

const exec = promisify(execFile);
const renderer = new FfmpegService();
const animation = 'files/animation.mp4';

describe('Local meditation videos', function () {
  this.timeout(30_000);
  let dir: string;
  let audio: string;
  let photo: string;
  let output: string;

  beforeEach(async () => {
    dir = await mkdtemp('./video-test-');
    audio = join(dir, 'audio.wav');
    photo = join(dir, 'portrait.jpg');
    output = join(dir, 'meditation.mp4');
  });
  afterEach(async () => { await rm(dir, { recursive: true, force: true }); });

  function makeAudio(seconds: number) {
    return exec('ffmpeg', [ '-v', 'error', '-y', '-f', 'lavfi', '-i', 'sine=frequency=220:sample_rate=48000',
      '-t', String(seconds), audio ]);
  }

  function render(signal = new AbortController().signal) {
    return renderer.createVideo(audio, photo, output, signal);
  }

  it('rejects decoded audio at and above 20 minutes before decoding the photo', async () => {
    audio = join(dir, 'audio.flac');
    for (const [ seconds, input ] of [
      [ videoAudioLimitSeconds - 0.001, 'photo' ],
      [ videoAudioLimitSeconds, 'audio' ],
      [ videoAudioLimitSeconds + 1, 'audio' ],
    ] as const) {
      await exec('ffmpeg', [ '-v', 'error', '-y', '-f', 'lavfi', '-i', 'anullsrc=r=48000:cl=mono',
        '-t', String(seconds), '-c:a', 'flac', audio ]);
      // The absent photo proves that audio just below the limit proceeds to image validation.
      await assert.rejects(render(), (error: unknown) => error instanceof VideoInputError && error.input === input &&
          (input === 'photo' || error.message === videoAudioTooLong));
      assert.deepEqual(await readdir(dir), [ 'audio.flac' ]);
    }
  });

  async function frame(input: string, index: number, fit = false) {
    const padding = fit ? 'scale=1280:720:force_original_aspect_ratio=decrease,pad=1280:720:(ow-iw)/2:(oh-ih)/2,' : '';
    const seek = index ? [ '-ss', (index / 30).toFixed(6) ] : [];
    const result = await exec('ffmpeg', [ '-v', 'error', ...seek, '-i', input,
          '-frames:v', '1', '-vf', padding + 'format=rgb24,scale=160:90', '-threads', '1', '-f', 'rawvideo', '-' ],
        { encoding: 'buffer' });
    assert.equal(result.stdout.length, 160 * 90 * 3);
    return result.stdout;
  }

  it('crossfades into the complete padded portrait and holds it through the last audio frame', async () => {
    const seconds = 12.345;
    await makeAudio(seconds);
    await exec('ffmpeg', [ '-v', 'error', '-f', 'lavfi', '-i', 'testsrc2=size=480x800',
      '-frames:v', '1', '-threads', '1', photo ]);
    await render();
    const probe = await exec('ffprobe', [ '-v', 'error', '-show_streams', '-of', 'json', output ]);
    const [ video, track, ...others ] = JSON.parse(probe.stdout).streams;
    assert.equal(others.length, 0);
    assert.deepEqual([ video.codec_name, video.width, video.height, video.r_frame_rate, track.codec_name ],
        [ 'h264', 1280, 720, '30/1', 'aac' ]);
    assert.equal(Number(track.start_time), 0);
    assert.equal(Number(video.start_time), 0);
    assert.ok(Math.abs(Number(track.duration) - seconds) < 0.001);
    assert.ok(Math.abs(Number(video.duration) - seconds) <= 1 / 30);
    const bytes = await readFile(output);
    assert.ok(bytes.indexOf('moov') > 0 && bytes.indexOf('moov') < bytes.indexOf('mdat'));

    const padded = await frame(photo, 0, true);
    for (const index of [ 255, 256, 271, 286, 301, 315, 316, Number(video.nb_frames) - 1 ]) {
      const expectedPhotoWeight = Math.max(0, Math.min(1, (index - 256) / 60));
      const intro = await frame(animation, Math.min(index, 315));
      const actual = await frame(output, index);
      let error = 0;
      for (let pixel = 0; pixel < actual.length; pixel++) {
        const expected = (1 - expectedPhotoWeight) * intro[pixel] + expectedPhotoWeight * padded[pixel];
        error += Math.abs(actual[pixel] - expected);
      }
      // Allow for chroma subsampling and compression across the image. The intro's white corner
      // fades into the black padding, giving a separate timing check to within one 30 fps frame.
      assert.ok(error / actual.length < 3, `Unexpected image at frame ${ index }`);
      const corner = (1 - expectedPhotoWeight) * intro[0] + expectedPhotoWeight * padded[0];
      assert.ok(Math.abs(actual[0] - corner) <= 4, `Unexpected fade at frame ${ index }`);
    }
    assert.deepEqual((await readdir(dir)).sort(), [ 'audio.wav', 'meditation.mp4', 'portrait.jpg' ]);
  });

  it('rejects short and exactly intro-length audio, and identifies the unreadable input', async () => {
    await writeFile(photo, 'bad photo');
    for (const seconds of [ 2, 316 / 30 ]) {
      await makeAudio(seconds);
      await assert.rejects(render, (error: Error) => error instanceof VideoInputError &&
          error.input === 'audio' && /mais longo/.test(error.message));
    }
    await writeFile(audio, 'bad audio');
    await assert.rejects(render, (error: Error) => error instanceof VideoInputError && error.input === 'audio');
    await makeAudio(12);
    await assert.rejects(render, (error: Error) => error instanceof VideoInputError && error.input === 'photo');
    assert.deepEqual((await readdir(dir)).sort(), [ 'audio.wav', 'portrait.jpg' ]);
  });

  it('stops the subprocess and removes intermediate files on cancellation', async () => {
    await makeAudio(20);
    const controller = new AbortController();
    const rendering = render(controller.signal);
    const timer = setTimeout(() => controller.abort(), 50);
    try {
      await assert.rejects(rendering, { name: 'AbortError' });
    } finally {
      clearTimeout(timer);
    }
    assert.deepEqual(await readdir(dir), [ 'audio.wav' ]);
  });
});
