import { randomUUID } from "node:crypto";
import { mkdir, readdir, rm, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { Service } from "typedi";
import { codexCredentials } from "../../config/codex";
import { filesFolder, tempFolder } from "../../config/constants";
import { defaultThumbnailStyle, type ThumbnailStyle } from "../../domain/thumbnail-style";
import { configuredMediaWorker, MediaWorkerClient, MediaWorkerError } from '../media-worker/client';
import type {
  AiThumbnailProvider, ThumbnailImage, ThumbnailState, ThumbnailText,
} from "./interfaces/i-ai-thumbnail.provider";
import ChatGptThumbnailProvider from "./providers/chatgpt-thumbnail.provider";
import CodexThumbnailService from "./providers/codex-thumbnail.service";
import { pngSignature, ThumbnailError, thumbnailLog } from "./thumbnail-job";

const jobTimeoutMs = 8 * 60_000;

interface ThumbnailRequest extends ThumbnailText {
  signal?: AbortSignal;
  style?: ThumbnailStyle;

  acknowledge(): Promise<void>;

  background(): Promise<Buffer>;
}

export type ThumbnailResult = ({ status: 'ready' } & ThumbnailImage) | { status: 'failed'; message: string };
type StartResult = { status: 'started'; result: Promise<ThumbnailResult> }
    | { status: 'busy' | Exclude<ThumbnailState, 'enabled'> };

interface ThumbnailOptions {
  files?: string;
  temp?: string;
  timeoutMs?: number;
}

function failureMessage(error?: ThumbnailError): string {
  if (error?.category === 'timeout') return 'A criação da capa excedeu o tempo disponível. Tenta novamente.';
  switch (error?.reason) {
    case 'authentication':
    case 'access-denied':
    case 'session-expired':
    case 'verification-required':
      return 'O bot perdeu o acesso ao serviço de imagens. Pede ao administrador para verificar a conta.';
    case 'usage-limit':
      return 'O serviço de imagens atingiu o limite de utilização. Tenta mais tarde ou escolhe uma imagem do dispositivo.';
    case 'invalid-input-image':
      return 'O serviço de imagens não conseguiu ler uma das fotos. Experimenta outra imagem de fundo.';
    case 'connection':
      return 'Não foi possível contactar o serviço de imagens. Tenta novamente mais tarde.';
    case 'process-signaled':
    case 'exit-137':
      return 'O servidor interrompeu a criação da capa. Aguarda que as outras tarefas terminem e tenta novamente.';
    case 'invalid-cli-config':
    case 'model-unavailable':
    case 'executable-not-found':
    case 'executable-not-permitted':
      return 'O serviço de imagens está mal configurado. Contacta o administrador.';
  }
  switch (error?.category) {
    case 'configuration':
    case 'setup':
      return 'Não foi possível preparar o serviço de imagens. Contacta o administrador.';
    case 'quality':
      return 'Nenhuma das capas respeitou o modelo escolhido. Tenta outra disposição ou imagem de fundo.';
    case 'review':
    case 'artifact':
      return 'Não foi possível validar a capa gerada. Tenta novamente ou escolhe uma imagem do dispositivo.';
    default:
      return 'O serviço de imagens não devolveu uma capa. Tenta novamente ou escolhe uma imagem do dispositivo.';
  }
}

export function selectThumbnailProvider(env: NodeJS.ProcessEnv = process.env): AiThumbnailProvider {
  switch (env.AI_THUMBNAIL_PROVIDER?.trim() || 'codex') {
    case 'codex':
      return new CodexThumbnailService(codexCredentials(env));
    case 'chatgpt-web':
      return new ChatGptThumbnailProvider(env.CHATGPT_SESSION_COOKIE);
    default:
      thumbnailLog('configuration', { state: 'misconfigured', reason: 'unknown-provider' }, 'warn');
      return { state: 'misconfigured', async generate() { throw new ThumbnailError('configuration'); } };
  }
}

@Service({ factory: () => new AiThumbnailService() })
export default class AiThumbnailService {
  private running = false;

  constructor(private readonly provider = configuredMediaWorker() ?? selectThumbnailProvider(), private readonly options: ThumbnailOptions = {}) {}

  get state(): ThumbnailState {
    return this.provider.state;
  }

  start(request: ThumbnailRequest): StartResult {
    if (this.state !== 'enabled') return { status: this.state };
    const special = request.style?.template === 'special';
    const specialTag = special ? request.specialTag?.trim() || null : null;
    if (this.running) return { status: 'busy' };
    this.running = true;
    return { status: 'started', result: this.generate(request, specialTag).finally(() => { this.running = false; }) };
  }

  private async generate(request: ThumbnailRequest, specialTag: string | null): Promise<ThumbnailResult> {
    const started = performance.now();
    const timeoutMs = this.options.timeoutMs ?? jobTimeoutMs;
    const controller = new AbortController();
    const signal = request.signal ? AbortSignal.any([ controller.signal, request.signal ]) : controller.signal;
    const timer = setTimeout(() => controller.abort(new ThumbnailError('timeout')), timeoutMs);
    const jobId = randomUUID();
    const directory = resolve(this.options.temp ?? tempFolder, `new-thumbnail-${ jobId }`);
    const log: typeof thumbnailLog = (event, fields, level) => thumbnailLog(event, { jobId, ...fields }, level);
    let stage = 'acknowledgement';
    let image: ThumbnailImage | undefined;
    let failure: ThumbnailError | undefined;

    log('job-start', { timeoutMs });
    try {
      await beforeDeadline(signal, () => request.acknowledge());
      stage = 'background';
      const photo = await beforeDeadline(signal, () => request.background());
      const details = {
        title: request.title, date: request.date, specialTag, style: request.style ?? defaultThumbnailStyle,
      };
      if (this.provider instanceof MediaWorkerClient) {
        stage = 'worker';
        const result = await this.provider.cover(details, photo, signal);
        if (result.status === 'ready') image = result;
        return result;
      }
      stage = 'job-files';
      await mkdir(directory, { recursive: true, mode: 0o700 });
      const backgroundPath = join(directory, photo.subarray(0, 8).equals(pngSignature) ? 'background.png' : 'background.jpg');
      const references = await referenceImages(resolve(this.options.files ?? filesFolder, 'thumbnail-examples'));
      await writeFile(backgroundPath, photo);
      signal.throwIfAborted();
      stage = 'provider';
      image = await this.provider.generate({
        ...details, directory, backgroundPath, ...references, log,
      }, signal);
    } catch (error) {
      if (error instanceof MediaWorkerError) return { status: 'failed', message: error.message };
      if (error instanceof ThumbnailError) failure = error;
      log('stage-failed', {
        stage, failure: error instanceof ThumbnailError ? error.category : stage,
        reason: error instanceof ThumbnailError ? error.reason : undefined,
      }, 'warn');
    } finally {
      clearTimeout(timer);
      try {
        await rm(directory, { recursive: true, force: true });
      } catch {
        log('stage-failed', { stage: 'cleanup', failure: 'cleanup' }, 'warn');
      }
      const outcome = image?.quality === 'below-target' ? 'fallback' : image?.quality ?? 'failed';
      log('job-finished', { durationMs: Math.round(performance.now() - started), outcome });
    }

    return image ? { status: 'ready', ...image } : { status: 'failed', message: failureMessage(failure) };
  }
}

async function referenceImages(directory: string) {
  let names: string[];
  try {
    names = (await readdir(directory, { withFileTypes: true }))
        .filter(entry => entry.isFile() && /\.(?:jpe?g|png)$/i.test(entry.name)).map(entry => entry.name);
  } catch (error) {
    const reason = error.code === 'ENOENT' ? 'missing-reference-directory' : 'unreadable-reference-directory';
    throw new ThumbnailError('setup', reason);
  }
  const guide = names.find(name => name.toLowerCase() === 'instructions.jpg');
  const referencePaths = names.filter(name => name.toLowerCase() !== 'instructions.jpg').sort().map(name => join(directory, name));
  if (!referencePaths.length) throw new ThumbnailError('setup', 'insufficient-reference-images');
  return { referencePaths, guidePath: guide && join(directory, guide) };
}

async function beforeDeadline<T>(signal: AbortSignal, work: () => Promise<T>): Promise<T> {
  signal.throwIfAborted();
  let abort!: () => void;
  const expired = new Promise<never>((_, reject) => {
    abort = () => reject(signal.reason);
    signal.addEventListener('abort', abort, { once: true });
  });
  try {
    return await Promise.race([ work(), expired ]);
  } finally {
    signal.removeEventListener('abort', abort);
  }
}
