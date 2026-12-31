import 'reflect-metadata';
import { mkdir, rm } from 'node:fs/promises';
import { tempFolder } from './config/constants';
import FfmpegService from './service/ffmpeg.service';
import { workerToken } from './service/media-worker/client';
import { serveMediaWorker } from './service/media-worker/server';
import { localTranscriptionAvailable, transcribeAudio } from './service/meditations/media';

async function start() {
  if (process.env.MEDIA_WORKER_URL) throw new Error('MEDIA_WORKER_URL belongs on the bot only');
  const token = workerToken(process.env);
  if (!localTranscriptionAvailable()) throw new Error('Missing transcription tools');
  await rm(tempFolder, { recursive: true, force: true });
  await mkdir(tempFolder, { recursive: true, mode: 0o700 });
  const server = serveMediaWorker({ transcript: transcribeAudio, renderer: new FfmpegService() },
      token, Number(process.env.PORT ?? 15000), '0.0.0.0');
  console.log(`[media-worker] ready port=${ server.port }`);
}

void start();
