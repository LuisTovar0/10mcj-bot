import moment from "moment";
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { Inject, Service } from "typedi";
import config from "../../../../config";
import { filesFolder } from "../../../../config/constants";
import type { default as SimpleUser, ThumbnailBackground } from "../../../../domain/simple-user";
import {
  defaultThumbnailStyle, parseSeparatorColor, separatorColors, type ThumbnailStyle,
} from "../../../../domain/thumbnail-style";
import type IImageService from "../../../../legacy/gallery/i-image.service";
import type { MediaReservation } from "../../../../persistence/repos/interfaces/i-media-quota.repo";
import type ISimpleUserService from "../../../interfaces/i-simple-user.service";
import type AiThumbnailService from "../../../thumbnail/ai-thumbnail.service";
import type { ThumbnailState } from "../../../thumbnail/interfaces/i-ai-thumbnail.provider";
import type { RegisterCommand } from "../../bot-commands";
import BotError from "../../bot-error";
import { type BotMenu, menuButton, type RegisterMenuAction, startWorkflow } from "../../bot-menu";
import type IBotUtilsService from "../../interfaces/i-bot-utils.service";
import type { default as IConvoMemoryService, Convo, ThumbnailDraft } from "../../interfaces/i-convo-memory.service";
import type IListsService from "../../interfaces/i-lists.service";
import type MediaQuota from "../../media-quota";
import { type PrivateChatUpdate, privateSender } from "../../telegram-user-id";
import * as textFormatting from "../../text-formatting.service";
import type { Bot } from "../../types/botgram";
import { thumbnailReview } from "./thumbnail-review";

const thumbnailCommand = 'pt_img_ai';
type ThumbnailCommand = typeof thumbnailCommand;
type ThumbnailWorkflow = Convo & { command: ThumbnailCommand; data: { thumbnail: ThumbnailDraft } };

const draftDateFormat = 'YYYY-MM-DD';
const inputDateFormat = 'DD/MM/YYYY';
const bundledBackground: ThumbnailBackground = { kind: 'built-in' };
const draftPrompts = {
  title: 'Envia o título que queres pôr na capa do vídeo.',
  date: 'Envia a nova data no formato DD/MM/AAAA.',
  background: 'Envia uma foto para o fundo da capa.',
  color: 'Escolhe uma cor para a linha ou escreve um nome (por exemplo, verde) ou um código hexadecimal (#33AA77).',
  tag: 'Envia o texto da etiqueta especial tal como queres que apareça na capa.',
};
const unavailableBackground = 'A imagem de fundo não está disponível.';
const aiRetry = 'Não consegui criar a capa com IA. Tenta novamente daqui a pouco.';

function isThumbnailWorkflow(convo: Convo | null): convo is ThumbnailWorkflow {
  return convo?.command === thumbnailCommand && 'thumbnail' in convo.data;
}

function photoHash(photo: Buffer): string {
  return createHash('sha256').update(photo).digest('hex');
}

function displayDate(date: string): string {
  return moment.utc(date, draftDateFormat, true).locale('pt-pt').format('DD MMMM YYYY');
}

@Service()
export default class ThumbnailCommands {
  private readonly preferenceWrites = new Map<number, Promise<void>>();

  constructor(
      @Inject(config.deps.service.lists.name) private readonly listsService: IListsService,
      @Inject(config.deps.service.convoMemory.name) private readonly convoService: IConvoMemoryService,
      @Inject(config.deps.service.image.name) private readonly imageService: Pick<IImageService, 'getById'>,
      @Inject(config.deps.service.botUtils.name) private readonly botUtils: IBotUtilsService,
      @Inject(config.deps.service.simpleUser.name) private readonly simpleUserService: ISimpleUserService,
      @Inject(config.deps.service.aiThumbnails.name) private readonly aiThumbnails: Pick<AiThumbnailService, 'state' | 'start'>,
      @Inject(config.deps.service.mediaQuota.name) private readonly quota: MediaQuota,
  ) {}

  get aiEnabled(): boolean {
    return this.aiThumbnails.state === 'enabled';
  }

  registerCommands(bot: Bot, menu: BotMenu, registerCommand: RegisterCommand, registerMenuAction: RegisterMenuAction): void {
    registerMenuAction(thumbnailCommand, msg => this.startThumbnail(bot, menu, msg), false);
    registerCommand(thumbnailCommand, msg => this.startThumbnail(bot, menu, msg, msg.args().trim()));

    registerMenuAction('thumbnail_create', msg => this.confirmThumbnail(bot, menu, msg), false);
    for (const direction of [ 'prev', 'next' ] as const) {
      registerMenuAction(`thumbnail_${ direction }`, async msg => {
        const workflow = await this.activeThumbnail(msg);
        if (workflow?.data.thumbnail.step !== 'review') return;
        const page = (workflow.data.thumbnail.reviewPage ?? 0) + (direction === 'next' ? 1 : -1);
        await this.showReview(bot, menu, msg.chat.id, workflow, undefined, undefined, page);
      }, false);
    }
    for (const field of [ 'title', 'date', 'background', 'color', 'tag' ] as const) {
      registerMenuAction(`thumbnail_${ field }`, async msg => {
        const workflow = await this.activeThumbnail(msg);
        if (workflow?.data.thumbnail.step !== 'review') return;
        if (field === 'color' && !workflow.data.thumbnail.style) return;
        if (field === 'tag' && workflow.data.thumbnail.style?.template !== 'special') return;
        await this.promptForDraftField(menu, msg.chat.id, workflow, field);
      }, false);
    }
    for (const field of [ 'layout', 'template' ] as const) {
      registerMenuAction(`thumbnail_${ field }`, async msg => {
        const workflow = await this.activeThumbnail(msg);
        if (workflow?.data.thumbnail.step !== 'review') return;
        const style = workflow.data.thumbnail.style;
        if (!style) return;
        if (field === 'layout') style.layout = style.layout === 'vertical' ? 'horizontal' : 'vertical';
        else {
          style.template = style.template === 'regular' ? 'special' : 'regular';
          workflow.data.thumbnail.specialTag = null;
        }
        await this.showReview(bot, menu, msg.chat.id, workflow);
      }, false);
    }
    for (const preset of [ 'yellow', 'blue' ] as const) {
      registerMenuAction(`thumbnail_${ preset }`, async msg => {
        const workflow = await this.activeThumbnail(msg);
        if (workflow?.data.thumbnail.step !== 'color' || !workflow.data.thumbnail.style) return;
        workflow.data.thumbnail.style.separatorColor = separatorColors[preset];
        await this.showReview(bot, menu, msg.chat.id, workflow);
      }, false);
    }
    for (const field of [ 'date', 'color', 'tag' ] as const) {
      registerMenuAction(`thumbnail_${ field }_back`, async msg => {
        const workflow = await this.activeThumbnail(msg);
        if (workflow?.data.thumbnail.step !== field) return;
        const draft = workflow.data.thumbnail;
        if (field === 'tag' && !draft.specialTag && draft.style) draft.style.template = 'regular';
        await this.showReview(bot, menu, msg.chat.id, workflow);
      }, false);
    }
  }

  async handleInput(bot: Bot, menu: BotMenu, msg: PrivateChatUpdate,
                    input: { text?: string; photoId?: string } = {}): Promise<boolean> {
    const workflow = await this.activeThumbnail(msg);
    if (!workflow) return false;
    const chatId = msg.chat.id;
    const draft = workflow.data.thumbnail;
    switch (draft.step) {
      case 'title':
        if (input.text) {
          draft.title = input.text;
          await this.showReview(bot, menu, chatId, workflow);
        } else await this.promptForDraftField(menu, chatId, workflow, 'title');
        break;
      case 'tag':
        if (input.text) {
          draft.specialTag = input.text;
          await this.showReview(bot, menu, chatId, workflow);
        } else await this.promptForDraftField(menu, chatId, workflow, 'tag');
        break;
      case 'date': {
        const date = moment.utc(input.text ?? '', inputDateFormat, true);
        if (date.isValid() && date.year() > 0) {
          draft.date = date.format(draftDateFormat);
          await this.showReview(bot, menu, chatId, workflow);
        } else await this.promptForDraftField(menu, chatId, workflow, 'date', 'Data inválida.');
        break;
      }
      case 'color': {
        if (!draft.style) break;
        const color = parseSeparatorColor(input.text ?? '');
        if (color) {
          draft.style.separatorColor = color;
          await this.showReview(bot, menu, chatId, workflow);
        } else await this.promptForDraftField(menu, chatId, workflow, 'color', 'Cor inválida.');
        break;
      }
      case 'background':
        if (input.photoId) {
          await this.changeBackground(bot, menu, chatId, workflow, { kind: 'telegram', id: input.photoId });
        } else await this.promptForDraftField(menu, chatId, workflow, 'background');
        break;
      case 'review':
        bot.reply(chatId).text('Usa os botões da revisão para alterar a capa ou criar a imagem.');
        break;
    }
    return true;
  }

  private async startThumbnail(bot: Bot, menu: BotMenu, msg: PrivateChatUpdate, title = ''): Promise<void> {
    const chatId = msg.chat.id;
    const current = await this.convoService.wholeConvo(chatId);
    const active = isThumbnailWorkflow(current);
    await this.listsService.ensureEditor(msg, active);
    const unavailable = this.aiUnavailableMessage(this.aiThumbnails.state);
    if (unavailable) throw new BotError(unavailable);
    if (active) {
      const draft = current.data.thumbnail;
      draft.specialTag ??= null;
      if (title) draft.title = title;
      if (title && draft.step !== 'background') await this.showReview(bot, menu, chatId, current);
      else await this.showDraftStep(bot, menu, chatId, current);
      return;
    }

    const { day, month, year } = textFormatting.theDate();
    const date = moment.utc([ year, month - 1, day ]).format(draftDateFormat);
    const workflow: ThumbnailWorkflow = {
      command: thumbnailCommand,
      data: {
        thumbnail: {
          title: title || undefined, date, specialTag: null, step: title ? 'review' : 'title',
        },
      },
    };
    await startWorkflow(this.convoService, menu, chatId, workflow,
        () => this.showDraftStep(bot, menu, chatId, workflow));
  }

  private async activeThumbnail(msg: PrivateChatUpdate): Promise<ThumbnailWorkflow | undefined> {
    const workflow = await this.convoService.wholeConvo(msg.chat.id);
    if (!isThumbnailWorkflow(workflow)) return;
    workflow.data.thumbnail.specialTag ??= null;
    await this.listsService.ensureEditor(msg, true);
    return workflow;
  }

  private async showDraftStep(bot: Bot, menu: BotMenu, chatId: number, workflow: ThumbnailWorkflow): Promise<void> {
    const { step } = workflow.data.thumbnail;
    if (step === 'review') await this.showReview(bot, menu, chatId, workflow);
    else await this.promptForDraftField(menu, chatId, workflow, step);
  }

  private async promptForDraftField(menu: BotMenu, chatId: number, workflow: ThumbnailWorkflow,
                                    field: keyof typeof draftPrompts, notice?: string, photo?: Buffer): Promise<void> {
    const prompt = notice ? `${ notice } ${ draftPrompts[field] }` : draftPrompts[field];
    workflow.data.thumbnail.step = field;
    const rows = [];
    let text = prompt;
    if (field === 'color') rows.push([ menuButton('Amarela', 'thumbnail_yellow'), menuButton('Azul', 'thumbnail_blue') ]);
    if (field === 'date') text += `\nData atual: ${ moment.utc(workflow.data.thumbnail.date, draftDateFormat, true).format(inputDateFormat) }`;
    const backLabel = field === 'tag' && !workflow.data.thumbnail.specialTag ? 'Usar regular' : 'Voltar à revisão';
    const back = field === 'date' || field === 'color' || field === 'tag' ? [ menuButton(backLabel, `thumbnail_${ field }_back`) ] : [];
    rows.push([ ...back, menuButton('Cancelar tarefa', 'cancel') ]);
    await menu.updateThumbnailMenu(chatId, workflow, text, rows,
        photo && { bytes: photo, hash: photoHash(photo) });
  }

  private async loadBackground(bot: Bot, background: ThumbnailBackground): Promise<Buffer | undefined> {
    switch (background.kind) {
      case 'built-in':
        return readFile(`${ filesFolder }/rapaz.jpg`).catch(() => undefined);
      case 'gallery':
        return background.id ? (await this.imageService.getById(background.id))?.file.file : undefined;
      case 'telegram':
        return background.id ? this.botUtils.loadFile(bot, background.id).catch(() => undefined) : undefined;
    }
  }

  private async thumbnailUser(chatId: number) {
    await this.preferenceWrites.get(chatId);
    return this.simpleUserService.getUserById(chatId);
  }

  private async defaultBackground(bot: Bot, { lastThumbnailBackground, chosenPhotoId }: SimpleUser) {
    const legacy: ThumbnailBackground | undefined = chosenPhotoId ? { kind: 'gallery', id: chosenPhotoId } : undefined;
    for (const source of [ lastThumbnailBackground, legacy, bundledBackground ]) {
      if (!source) continue;
      const photo = await this.loadBackground(bot, source);
      if (photo?.length) return { source, photo };
    }
  }

  private async showReview(bot: Bot, menu: BotMenu, chatId: number, workflow: ThumbnailWorkflow,
                           photo?: Buffer, notice?: string, page = 0): Promise<void> {
    const draft = workflow.data.thumbnail;
    if (!draft.title) {
      await this.promptForDraftField(menu, chatId, workflow, 'title');
      return;
    }

    if (!draft.background || !draft.style) {
      const user = await this.thumbnailUser(chatId);
      draft.style ??= { ...(user.lastAiThumbnailStyle ?? defaultThumbnailStyle) };
      if (!draft.background) {
        const resolved = await this.defaultBackground(bot, user);
        draft.background = resolved?.source;
        photo = resolved?.photo;
      }
    }
    if (draft.background) photo ??= await this.loadBackground(bot, draft.background);
    if (!photo?.length || !draft.background) {
      await this.promptForDraftField(menu, chatId, workflow, 'background', unavailableBackground);
      return;
    }
    const style = draft.style;
    if (style?.template === 'special' && !draft.specialTag) {
      await this.promptForDraftField(menu, chatId, workflow, 'tag', undefined, photo);
      return;
    }

    const review = thumbnailReview({
      title: draft.title,
      date: displayDate(draft.date),
      background: draft.background,
      style: style ?? defaultThumbnailStyle,
      specialTag: draft.specialTag,
      notice,
    }, page);
    const hash = photoHash(photo);
    await menu.updateThumbnailMenu(chatId, workflow, review.caption, review.rows, { bytes: photo, hash });
    draft.reviewPage = review.page;
    draft.reviewedPhotoHash = hash;
    draft.step = 'review';
  }

  private async changeBackground(bot: Bot, menu: BotMenu, chatId: number, workflow: ThumbnailWorkflow,
                                 source: ThumbnailBackground): Promise<void> {
    const photo = await this.loadBackground(bot, source);
    if (!photo?.length) {
      await this.promptForDraftField(menu, chatId, workflow, 'background', unavailableBackground);
      return;
    }
    workflow.data.thumbnail.background = source;
    await this.showReview(bot, menu, chatId, workflow, photo);
  }

  private async confirmThumbnail(bot: Bot, menu: BotMenu, msg: PrivateChatUpdate): Promise<void> {
    const sender = privateSender(msg);
    if (!sender) return;
    const chatId = msg.chat.id;
    const workflow = await this.activeThumbnail(msg);
    if (!workflow) return;
    const { step, title, background, reviewedPhotoHash, style, specialTag } = workflow.data.thumbnail;
    if (step !== 'review' || !title || !background) return;

    const photo = await this.loadBackground(bot, background);
    await this.listsService.ensureEditor(msg, true);
    if (!photo?.length) {
      await this.promptForDraftField(menu, chatId, workflow, 'background', unavailableBackground);
      return;
    }
    if (photoHash(photo) !== reviewedPhotoHash) {
      await this.showReview(bot, menu, chatId, workflow, photo, 'A imagem de fundo mudou. Revê a nova imagem.');
      return;
    }

    const date = displayDate(workflow.data.thumbnail.date);
    const unavailable = this.aiUnavailableMessage(this.aiThumbnails.state);
    if (unavailable) {
      await this.showReview(bot, menu, chatId, workflow, photo, unavailable);
      return;
    }
    const confirmedStyle = { ...(style ?? defaultThumbnailStyle) };
    if (confirmedStyle.template === 'special' && !specialTag?.trim()) {
      await this.promptForDraftField(menu, chatId, workflow, 'tag', undefined, photo);
      return;
    }
    const slot = await this.quota.reserve(sender.id, 'image');
    if (slot.status === 'denied') {
      await this.showReview(bot, menu, chatId, workflow, photo,
          `${ slot.notice } Carrega em CRIAR IMAGEM para tentares novamente.`);
      return;
    }

    const { reservation } = slot;
    let job: ReturnType<AiThumbnailService['start']>;
    try {
      await this.listsService.ensureEditor(msg, true);
      job = this.aiThumbnails.start({
        title, date, style: confirmedStyle, specialTag,
        acknowledge: () => this.botUtils.sendMessage(chatId, 'Vou criar a capa com IA.'),
        background: async () => photo,
      });
    } catch (error) {
      await this.quota.release(reservation);
      throw error;
    }

    if (job.status !== 'started') {
      await this.quota.release(reservation);
      if (job.status === 'missing-tag') {
        await this.promptForDraftField(menu, chatId, workflow, 'tag', undefined, photo);
      } else {
        const notice = job.status === 'busy'
            ? 'Já está a ser criada uma capa com IA. Tenta novamente daqui a pouco.'
            : this.aiUnavailableMessage(job.status);
        await this.showReview(bot, menu, chatId, workflow, photo, notice);
      }
      return;
    }

    // The chat can prepare another draft while the provider works.
    void job.result.then(async result => {
      if (result.status === 'failed') {
        await this.quota.release(reservation);
        await this.botUtils.sendMessage(chatId, aiRetry);
      } else {
        await this.deliverThumbnail(reservation, chatId, result.png, background, confirmedStyle,
            result.quality === 'below-target' ? 'A melhor capa gerada ficou abaixo do objetivo de qualidade.' : undefined);
      }
    }).catch(async () => {
      await this.quota.release(reservation);
      console.warn('[thumbnail-ai] failure=delivery');
      await this.botUtils.sendMessage(chatId, 'Não consegui enviar a capa com IA. Tenta novamente daqui a pouco.');
    }).catch(() => { console.warn('[thumbnail-ai] failure=notification'); });
    await this.convoService.delete(chatId);
  }

  private async deliverThumbnail(reservation: MediaReservation, chatId: number, thumbnail: Buffer,
                                 background: ThumbnailBackground, style: ThumbnailStyle, caption?: string): Promise<void> {
    const form = new FormData();
    form.set('photo', new Blob([ new Uint8Array(thumbnail) ], { type: 'image/png' }), 'capa.png');
    form.set('chat_id', String(chatId));
    if (caption) form.set('caption', caption);
    let preferenceWrite: Promise<void> | undefined;
    await this.quota.deliver(reservation, async () => {
      await this.botUtils.apiMethod('sendPhoto', form);
      preferenceWrite = this.saveThumbnailPreferences(chatId, background, style);
    });
    await preferenceWrite;
  }

  private async saveThumbnailPreferences(chatId: number, background: ThumbnailBackground, style: ThumbnailStyle): Promise<void> {
    // Queue writes after Telegram accepts each photo so a slow write cannot overwrite a newer delivery.
    const pending = (this.preferenceWrites.get(chatId) ?? Promise.resolve())
        .then(() => this.simpleUserService.saveThumbnailPreferences(chatId, background, style))
        .catch(() => { console.warn('[thumbnail] failure=save-preferences'); });
    this.preferenceWrites.set(chatId, pending);
    try {
      await pending;
    } finally {
      if (this.preferenceWrites.get(chatId) === pending) this.preferenceWrites.delete(chatId);
    }
  }

  private aiUnavailableMessage(state: ThumbnailState): string | undefined {
    switch (state) {
      case 'misconfigured':
        return 'A criação de capas com IA tem um erro de configuração.';
      case 'api-key-unsupported':
        return 'Esta versão do Codex precisa de uma sessão ChatGPT para criar capas com IA.';
      case 'disabled':
        return 'A criação de capas com IA está indisponível.';
    }
  }
}
