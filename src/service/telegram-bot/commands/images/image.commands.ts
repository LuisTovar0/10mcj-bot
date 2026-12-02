import { Inject, Service } from "typedi";
import config from "../../../../config";
import UniqueEntityID from "../../../../domain/core/unique-entity-id";
import ImageDto from "../../../../dto/image.dto";
import type AiThumbnailService from "../../../thumbnail/ai-thumbnail.service";
import IImageCommandsService from "../../interfaces/i-image-commands.service";
import IImageEditingService from "../../../../legacy/static-thumbnail/i-image-editing.service";
import IImageService from "../../../../legacy/gallery/i-image.service";
import ISimpleUserService from "../../../interfaces/i-simple-user.service";
import IBotUtilsService from "../../interfaces/i-bot-utils.service";
import IConvoMemoryService, { ConvoError } from "../../interfaces/i-convo-memory.service";
import IListsService from "../../interfaces/i-lists.service";
import BotError from "../../bot-error";
import { type BotMenu, menuButton, type RegisterMenuAction, startWorkflow } from "../../bot-menu";
import type { PrivateChatUpdate } from "../../telegram-user-id";
import { Bot, Message, ReplyQueue } from "../../types/botgram";
import { messagePhoto, messageText } from "../../types/model";
import { isThumbnailCommand, ThumbnailCommands } from "./thumbnail.commands";

@Service()
export default class ImageCommands implements IImageCommandsService {

  private readonly thumbnails: ThumbnailCommands;

  constructor(
      @Inject(config.deps.service.lists.name) private listsService: IListsService,
      @Inject(config.deps.service.convoMemory.name) private convoService: IConvoMemoryService,
      @Inject(config.deps.service.imageEditing.name) imageEditingService: IImageEditingService,
      @Inject(config.deps.service.image.name) private imageService: IImageService,
      @Inject(config.deps.service.botUtils.name) private botUtils: IBotUtilsService,
      @Inject(config.deps.service.simpleUser.name) simpleUserService: ISimpleUserService,
      @Inject(config.deps.service.aiThumbnails.name) aiThumbnails: Pick<AiThumbnailService, 'state' | 'start'>,
  ) {
    this.thumbnails = new ThumbnailCommands(
        listsService, convoService, imageEditingService, imageService, botUtils, simpleUserService, aiThumbnails);
  }

  registerCommands(bot: Bot, menu: BotMenu, registerMenuAction: RegisterMenuAction): void {
    registerMenuAction('images', async msg => {
      const canEdit = await this.listsService.canEdit(msg);
      const rows = [ [ menuButton('Criar capa para YouTube', 'pt_img') ] ];
      if (canEdit) {
        if (this.thumbnails.aiEnabled) rows.push([ menuButton('Criar capa com IA', 'pt_img_ai') ]);
        rows.push([ menuButton('Adicionar imagem à galeria', 'img_add') ]);
      }
      rows.push([ menuButton('Voltar ao menu', 'menu') ]);
      await menu.send(msg.chat.id, 'Imagens para as capas dos vídeos.', rows);
    });

    registerMenuAction('img_add', async msg => {
      await this.listsService.ensureEditor(msg);
      await startWorkflow(this.convoService, menu, msg.chat.id, { command: 'img_add', data: {} },
          'Envia a foto e o identificador que queres dar-lhe em duas mensagens.');
    });

    this.thumbnails.registerCommands(bot, menu, registerMenuAction);

    bot.command('video', async (msg, reply) => {
      await this.listsService.ensureEditor(msg);
      const chatId = msg.chat.id;
      const existingConvo = await this.convoService.wholeConvo(chatId);
      if (existingConvo) {
        reply.text(`You were using the ${ existingConvo.command } command. Wanna /cancel?`);
        return;
      }

      reply.text('OK! agora um texto para o vídeo, e uma imagem');
    });
  }

  handleOtherInput(bot: Bot, msg: PrivateChatUpdate, menu: BotMenu): Promise<boolean> {
    return this.thumbnails.handleInput(bot, menu, msg);
  }

  private async imgAddHandlePhoto(msg: messagePhoto, menu: BotMenu, imgBuffer: Buffer) {
    const chatId = msg.chat.id;
    const res = await this.convoService.setImg(chatId, imgBuffer);
    if (!res) throw new BotError('Image could not be loaded.');
    const data = await this.convoService.getAddImageData(chatId);
    if (data && data.image && data.name)
      await this.addImageToDb(msg, menu);
    else await menu.prompt(chatId, await this.convoService.wholeConvo(chatId), 'Foto recebida. Agora envia o identificador.');
  }

  async videoHandlePhoto(chatId: number, reply: ReplyQueue, imgBuffer: Buffer) {
    await this.convoService.setVideoImage(chatId, imgBuffer)
    || (() => {throw new BotError('Image could not be saved to the DB');})();
    //todo
  }

  async handlePhoto(bot: Bot, msg: messagePhoto, reply: ReplyQueue, menu: BotMenu): Promise<void> {
    if (await this.thumbnails.handleInput(bot, menu, msg, { photoId: msg.image.file.id })) return;
    const chatId = msg.chat.id;
    const command = await this.convoService.getCommand(chatId);
    if (command === null) throw await ConvoError.new(this.convoService, chatId, 'getCommand at handle photo');

    if (command !== 'img_add' && command !== 'video')
      throw new BotError(`Only images for the 'img_add' command are handled here.`);

    const buffer = await this.botUtils.loadFile(bot, msg.image.file);

    if (command === 'img_add')
      await this.imgAddHandlePhoto(msg, menu, buffer);
    if (command === 'video')
      await this.videoHandlePhoto(chatId, reply, buffer);
  }

  isImageCommand(command: string) {
    return command === 'img_add' || isThumbnailCommand(command);
  }

  async handleText(bot: Bot, msg: messageText, menu: BotMenu): Promise<void> {
    if (await this.thumbnails.handleInput(bot, menu, msg, { text: msg.text.trim() })) return;
    const chatId = msg.chat.id;
    const command = await this.convoService.getCommand(chatId);
    if (command === null) throw await ConvoError.new(this.convoService, chatId, 'getCommand at handle text');

    if (command === 'img_add') {
      const res = await this.convoService.setImgName(chatId, msg.text);
      if (!res) throw new BotError(`Coudn't set the image name`);

      const data = await this.convoService.getAddImageData(chatId);
      if (data && data.image && data.name)
        await this.addImageToDb(msg, menu);
      else await menu.prompt(chatId, await this.convoService.wholeConvo(chatId), 'Identificador recebido. Agora envia a foto.');
    }
  }

  private async addImageToDb(msg: Message, menu: BotMenu) {
    const data = await this.convoService.getAddImageData(msg.chat.id);
    if (!data || !data.name || !data.image)
      throw new BotError('The image or the ID is missing.');
    const dto: ImageDto = {
      domainId: new UniqueEntityID().toString(),
      file: {
        domainId: new UniqueEntityID().toString(),
        file: data.image,
        id: data.name,
      },
    };
    await this.listsService.ensureEditor(msg, true);
    await this.imageService.save(dto);
    await this.botUtils.deleteUserData(msg.chat.id);
    await menu.send(msg.chat.id, 'Imagem guardada.', [ [ menuButton('Voltar ao menu', 'menu') ] ]);
  }

}
