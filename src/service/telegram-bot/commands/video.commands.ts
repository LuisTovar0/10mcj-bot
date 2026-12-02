import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { tempFolder } from "../../../config/constants";
import type IVideoService from "../../interfaces/i-video.service";
import { VideoInputError } from "../../interfaces/i-video.service";
import { type BotMenu, menuButton, type RegisterMenuAction, startWorkflow } from "../bot-menu";
import type IBotUtilsService from "../interfaces/i-bot-utils.service";
import type { default as IConvoMemoryService, Convo, VideoDraft } from "../interfaces/i-convo-memory.service";
import type IListsService from "../interfaces/i-lists.service";
import { type PrivateChatUpdate } from "../telegram-user-id";
import type { Message } from "../types/model";
import { checkInputSize, downloadVideoInput, videoUpload } from "./video-files";

const askAudio = 'Envia o ficheiro de áudio da meditação como áudio no Telegram.';
const askPhoto = 'Áudio recebido. Agora envia a foto que queres mostrar no vídeo.';
const retry = 'O rascunho está guardado. Usa /video para tentar novamente.';
type VideoConvo = Convo & { data: { video: VideoDraft } };

function isVideo(convo: Convo | null): convo is VideoConvo {
  return convo?.command === 'video' && 'video' in convo.data;
}

export class VideoCommands {
  private active?: { convo: VideoConvo; chatId: number; controller: AbortController };

  constructor(private convos: IConvoMemoryService, private lists: IListsService, private api: IBotUtilsService,
              private renderer: IVideoService,
              private inChat: (id: number, work: () => Promise<void>) => Promise<void>) {}

  register(menu: BotMenu, register: RegisterMenuAction) {
    register('video', async msg => {
      await this.lists.ensureEditor(msg);
      const convo = await this.convos.wholeConvo(msg.chat.id);
      if (isVideo(convo)) return this.advance(msg, menu, convo);
      await startWorkflow(this.convos, menu, msg.chat.id, { command: 'video', data: { video: {} } }, askAudio);
    });
  }

  cancel(chatId: number) {
    if (this.active?.chatId === chatId) this.active.controller.abort();
  }

  async handleInput(msg: Message, menu: BotMenu): Promise<boolean> {
    const chatId = msg.chat.id;
    const convo = await this.convos.wholeConvo(chatId);
    if (!isVideo(convo)) return false;
    await this.lists.ensureEditor(msg, true);
    const draft = convo.data.video;
    const input = draft.audio ? 'photo' : 'audio';
    const file = input === 'audio' && msg.type === 'audio' ? msg.file
        : input === 'photo' && !draft.photo && msg.type === 'photo' ? msg.image.file : undefined;
    if (file) {
      try {
        checkInputSize(input, file.size);
      } catch (error) {
        await menu.prompt(chatId, convo, error.message);
        return true;
      }
      draft[input] = file.id;
    } else if (draft.audio && draft.photo && this.active?.convo !== convo) {
      await menu.prompt(chatId, convo, retry);
      return true;
    }
    await this.advance(msg, menu, convo);
    return true;
  }

  private async advance(msg: PrivateChatUpdate, menu: BotMenu, convo: VideoConvo) {
    const chatId = msg.chat.id;
    const { audio, photo } = convo.data.video;
    if (!audio || !photo) return menu.prompt(chatId, convo, audio ? askPhoto : askAudio);
    if (this.active) return menu.prompt(chatId, convo, this.active.convo === convo
        ? 'O teu vídeo está a ser criado. Podes usar /cancel.' : `Está a ser criado outro vídeo. ${ retry }`);

    const controller = new AbortController();
    this.active = { convo, chatId, controller };
    try {
      await menu.prompt(chatId, convo, 'Estou a criar o vídeo. Podes cancelar com /cancel antes do envio.');
    } catch (error) {
      if (this.active?.controller === controller) this.active = undefined;
      throw error;
    }
    // Return to Botgram immediately. Only delivery and draft updates re-enter the per-chat queue.
    void this.run(msg, menu, convo, audio, photo, controller.signal).catch(() => {
      console.error('Could not finish the Telegram video job.');
    });
  }

  private async run(msg: PrivateChatUpdate, menu: BotMenu, convo: VideoConvo, audio: string, photo: string,
                    cancelled: AbortSignal) {
    const chatId = msg.chat.id;
    const timeout = AbortSignal.timeout(20 * 60_000);
    const signal = AbortSignal.any([ cancelled, timeout ]);
    try {
      await this.renderAndDeliver(msg, menu, convo, audio, photo, signal);
    } catch (error) {
      await this.inChat(chatId, async () => {
        if (cancelled.aborted || convo !== await this.convos.wholeConvo(chatId)) return;
        let message = `Não consegui criar ou enviar o vídeo. ${ retry }`;
        if (timeout.aborted) message = `Terminou o tempo para criar o vídeo. ${ retry }`;
        else if (error instanceof VideoInputError) {
          delete convo.data.video[error.input];
          message = error.message;
        }
        this.active = undefined;
        await menu.prompt(chatId, convo, message);
      });
    } finally {
      if (this.active?.controller.signal === cancelled) this.active = undefined;
    }
  }

  private async renderAndDeliver(msg: PrivateChatUpdate, menu: BotMenu, convo: VideoConvo, audio: string, photo: string,
                                 signal: AbortSignal) {
    const chatId = msg.chat.id;
    const dir = await mkdtemp(join(tempFolder, 'video-'));
    try {
      const audioPath = join(dir, 'audio');
      const photoPath = join(dir, 'photo');
      const output = join(dir, 'meditacao.mp4');
      await downloadVideoInput(this.api, 'audio', audio, audioPath, signal);
      await downloadVideoInput(this.api, 'photo', photo, photoPath, signal);
      const seconds = await this.renderer.createVideo(audioPath, photoPath, output, signal);
      const form = await videoUpload(chatId, output, seconds);
      await this.inChat(chatId, async () => {
        if (convo !== await this.convos.wholeConvo(chatId)) return;
        if (!await this.lists.canEdit(msg)) {
          await this.convos.delete(chatId);
          await menu.send(chatId, 'Já não tens permissão para criar vídeos.', [ [ menuButton('Voltar ao menu', 'menu') ] ]);
          return;
        }
        signal.throwIfAborted();
        await this.api.apiMethod('sendVideo', form, signal);
        await this.convos.delete(chatId);
        await menu.retireEndedWorkflow(chatId, this.convos);
      });
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }
}
