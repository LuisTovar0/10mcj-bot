import moment from "moment";
import { Inject, Service } from "typedi";
import config from "../../../../config";
import { CoverPreferences, backgroundHash, coverDateLabel, coverDate } from "../../../thumbnail/cover-preferences";
import type { ThumbnailBackground } from "../../../../domain/simple-user";
import {
  defaultThumbnailStyle, parseSeparatorColor, separatorColors, type ThumbnailStyle,
} from "../../../../domain/thumbnail-style";
import type { MediaReservation } from "../../../../persistence/repos/interfaces/i-media-quota.repo";
import type AiThumbnailService from "../../../thumbnail/ai-thumbnail.service";
import type { ThumbnailState } from "../../../thumbnail/interfaces/i-ai-thumbnail.provider";
import { VideoInputError } from "../../../interfaces/i-video.service";
import { telegramDownloadLimitMb } from "../../../media-limits";
import { checkTelegramAttachmentSize, readTelegramAttachment, TelegramAttachmentTooLarge } from "../../attachments";
import type { RegisterCommand } from "../../bot-commands";
import BotError from "../../bot-error";
import { type BotMenu, menuButton, type RegisterMenuAction, startWorkflow } from "../../bot-menu";
import type IBotUtilsService from "../../interfaces/i-bot-utils.service";
import type { default as IConvoMemoryService, Convo, ThumbnailDraft } from "../../interfaces/i-convo-memory.service";
import type IListsService from "../../interfaces/i-lists.service";
import type MediaQuota from "../../media-quota";
import { type PrivateChatUpdate, privateSender } from "../../telegram-user-id";
import type { Bot } from "../../types/botgram";
import type { File } from "../../types/model";
import { thumbnailReview } from "./thumbnail-review";

const thumbnailCommand = 'pt_img_ai';
type ThumbnailCommand = typeof thumbnailCommand;
type ThumbnailWorkflow = Convo & { command: ThumbnailCommand; data: { thumbnail: ThumbnailDraft } };

const draftDateFormat = 'YYYY-MM-DD';
const inputDateFormat = 'DD/MM/YYYY';
const draftPrompts = {
  title: 'Envia o título que queres pôr na capa do vídeo.',
  date: 'Envia a nova data no formato DD/MM/AAAA.',
  background: `Envia uma foto para o fundo da capa (até ${ telegramDownloadLimitMb } MB).`,
  color: 'Escolhe uma cor para a linha ou escreve um nome (por exemplo, verde) ou um código hexadecimal (#33AA77).',
  tag: 'Envia o texto da etiqueta especial tal como queres que apareça na capa.',
};
const unavailableBackground = 'A imagem de fundo não está disponível.';
const aiRetry = 'Não consegui criar a capa com IA. Tenta novamente daqui a pouco.';

function isThumbnailWorkflow(convo: Convo | null): convo is ThumbnailWorkflow {
  return convo?.command === thumbnailCommand && 'thumbnail' in convo.data;
}

@Service()
export default class ThumbnailCommands {

  constructor(
      @Inject(config.deps.service.lists.name) private readonly listsService: IListsService,
      @Inject(config.deps.service.convoMemory.name) private readonly convoService: IConvoMemoryService,
      @Inject(() => CoverPreferences) private readonly preferences: CoverPreferences,
      @Inject(config.deps.service.botUtils.name) private readonly botUtils: IBotUtilsService,
      @Inject(config.deps.service.aiThumbnails.name) private readonly aiThumbnails: Pick<AiThumbnailService, 'state' | 'start'>,
      @Inject(config.deps.service.mediaQuota.name) private readonly quota: MediaQuota,
  ) {}

  get aiEnabled(): boolean {
    return this.aiThumbnails.state === 'enabled';
  }

  registerCommands(menu: BotMenu, registerCommand: RegisterCommand, registerMenuAction: RegisterMenuAction): void {
    registerMenuAction(thumbnailCommand, msg => this.startThumbnail(menu, msg), false);
    registerCommand(thumbnailCommand, msg => this.startThumbnail(menu, msg, msg.args().trim()));

    registerMenuAction('thumbnail_create', msg => this.confirmThumbnail(menu, msg), false);
    for (const direction of [ 'prev', 'next' ] as const) {
      registerMenuAction(`thumbnail_${ direction }`, async msg => {
        const workflow = await this.activeThumbnail(msg);
        if (workflow?.data.thumbnail.step !== 'review') return;
        const page = (workflow.data.thumbnail.reviewPage ?? 0) + (direction === 'next' ? 1 : -1);
        await this.showReview(menu, msg.chat.id, workflow, undefined, undefined, page);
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
        await this.showReview(menu, msg.chat.id, workflow);
      }, false);
    }
    for (const preset of [ 'yellow', 'blue' ] as const) {
      registerMenuAction(`thumbnail_${ preset }`, async msg => {
        const workflow = await this.activeThumbnail(msg);
        if (workflow?.data.thumbnail.step !== 'color' || !workflow.data.thumbnail.style) return;
        workflow.data.thumbnail.style.separatorColor = separatorColors[preset];
        await this.showReview(menu, msg.chat.id, workflow);
      }, false);
    }
    for (const field of [ 'date', 'color', 'tag' ] as const) {
      registerMenuAction(`thumbnail_${ field }_back`, async msg => {
        const workflow = await this.activeThumbnail(msg);
        if (workflow?.data.thumbnail.step !== field) return;
        const draft = workflow.data.thumbnail;
        if (field === 'tag' && !draft.specialTag && draft.style) draft.style.template = 'regular';
        await this.showReview(menu, msg.chat.id, workflow);
      }, false);
    }
  }

  async handleInput(bot: Bot, menu: BotMenu, msg: PrivateChatUpdate,
                    input: { text?: string; photo?: File } = {}): Promise<boolean> {
    const workflow = await this.activeThumbnail(msg);
    if (!workflow) return false;
    const chatId = msg.chat.id;
    const draft = workflow.data.thumbnail;
    switch (draft.step) {
      case 'title':
        if (input.text) {
          draft.title = input.text;
          await this.showReview(menu, chatId, workflow);
        } else await this.promptForDraftField(menu, chatId, workflow, 'title');
        break;
      case 'tag':
        if (input.text) {
          draft.specialTag = input.text;
          await this.showReview(menu, chatId, workflow);
        } else await this.promptForDraftField(menu, chatId, workflow, 'tag');
        break;
      case 'date': {
        const date = moment.utc(input.text ?? '', inputDateFormat, true);
        if (date.isValid() && date.year() > 0) {
          draft.date = date.format(draftDateFormat);
          await this.showReview(menu, chatId, workflow);
        } else await this.promptForDraftField(menu, chatId, workflow, 'date', 'Data inválida.');
        break;
      }
      case 'color': {
        if (!draft.style) break;
        const color = parseSeparatorColor(input.text ?? '');
        if (color) {
          draft.style.separatorColor = color;
          await this.showReview(menu, chatId, workflow);
        } else await this.promptForDraftField(menu, chatId, workflow, 'color', 'Cor inválida.');
        break;
      }
      case 'background':
        if (input.photo) {
          await this.changeBackground(menu, chatId, workflow, input.photo);
        } else await this.promptForDraftField(menu, chatId, workflow, 'background');
        break;
      case 'review':
        bot.reply(chatId).text('Usa os botões da revisão para alterar a capa ou criar a imagem.');
        break;
    }
    return true;
  }

  private async startThumbnail(menu: BotMenu, msg: PrivateChatUpdate, title = ''): Promise<void> {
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
      if (title && draft.step !== 'background') await this.showReview(menu, chatId, current);
      else await this.showDraftStep(menu, chatId, current);
      return;
    }

    const date = coverDate();
    const workflow: ThumbnailWorkflow = {
      command: thumbnailCommand,
      data: {
        thumbnail: {
          title: title || undefined, date, specialTag: null, step: title ? 'review' : 'title',
        },
      },
    };
    await startWorkflow(this.convoService, menu, chatId, workflow,
        () => this.showDraftStep(menu, chatId, workflow));
  }

  private async activeThumbnail(msg: PrivateChatUpdate): Promise<ThumbnailWorkflow | undefined> {
    const workflow = await this.convoService.wholeConvo(msg.chat.id);
    if (!isThumbnailWorkflow(workflow)) return;
    workflow.data.thumbnail.specialTag ??= null;
    await this.listsService.ensureEditor(msg, true);
    return workflow;
  }

  private async showDraftStep(menu: BotMenu, chatId: number, workflow: ThumbnailWorkflow): Promise<void> {
    const { step } = workflow.data.thumbnail;
    if (step === 'review') await this.showReview(menu, chatId, workflow);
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
        photo && { bytes: photo, hash: backgroundHash(photo) });
  }

  private async showReview(menu: BotMenu, chatId: number, workflow: ThumbnailWorkflow,
                           photo?: Buffer, notice?: string, page = 0): Promise<void> {
    const draft = workflow.data.thumbnail;
    if (!draft.title) {
      await this.promptForDraftField(menu, chatId, workflow, 'title');
      return;
    }

    if (!draft.background || !draft.style) {
      const defaults = await this.preferences.defaults(chatId, id => this.readBackground(id));
      draft.style ??= defaults.style;
      if (!draft.background) {
        const resolved = defaults.background;
        draft.background = resolved?.source;
        photo = resolved?.photo;
      }
    }
    if (draft.background) photo ??= await this.preferences.load(chatId, draft.background, id => this.readBackground(id));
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
      date: coverDateLabel(draft.date),
      background: draft.background,
      style: style ?? defaultThumbnailStyle,
      specialTag: draft.specialTag,
      notice,
    }, page);
    const hash = backgroundHash(photo);
    await menu.updateThumbnailMenu(chatId, workflow, review.caption, review.rows, { bytes: photo, hash });
    draft.reviewPage = review.page;
    draft.reviewedPhotoHash = hash;
    draft.step = 'review';
  }

  private readBackground(id: string) {
    return readTelegramAttachment(this.botUtils, 'photo', id, AbortSignal.timeout(30_000));
  }

  private async changeBackground(menu: BotMenu, chatId: number, workflow: ThumbnailWorkflow,
                                 file: File): Promise<void> {
    let photo: Buffer;
    try {
      checkTelegramAttachmentSize('photo', file.size);
      photo = await this.readBackground(file.id);
    } catch (error) {
      if (error instanceof VideoInputError) return menu.attachmentPrompt(chatId, workflow, error, 'capa');
      return this.promptForDraftField(menu, chatId, workflow, 'background', unavailableBackground);
    }
    workflow.data.thumbnail.background = { kind: 'telegram', id: file.id };
    await this.showReview(menu, chatId, workflow, photo);
  }

  private async confirmThumbnail(menu: BotMenu, msg: PrivateChatUpdate): Promise<void> {
    const sender = privateSender(msg);
    if (!sender) return;
    const chatId = msg.chat.id;
    const workflow = await this.activeThumbnail(msg);
    if (!workflow) return;
    const { step, title, background, reviewedPhotoHash, style, specialTag } = workflow.data.thumbnail;
    if (step !== 'review' || !title || !background) return;

    let photo: Buffer | undefined;
    if (background.kind === 'telegram') {
      try {
        photo = await this.readBackground(background.id);
      } catch (error) {
        if (error instanceof TelegramAttachmentTooLarge) {
          workflow.data.thumbnail.step = 'background';
          return menu.attachmentPrompt(chatId, workflow, error, 'capa');
        }
      }
    } else photo = await this.preferences.load(chatId, background, id => this.readBackground(id));
    await this.listsService.ensureEditor(msg, true);
    if (!photo?.length) {
      await this.promptForDraftField(menu, chatId, workflow, 'background', unavailableBackground);
      return;
    }
    if (backgroundHash(photo) !== reviewedPhotoHash) {
      await this.showReview(menu, chatId, workflow, photo, 'A imagem de fundo mudou. Revê a nova imagem.');
      return;
    }

    const date = coverDateLabel(workflow.data.thumbnail.date);
    const unavailable = this.aiUnavailableMessage(this.aiThumbnails.state);
    if (unavailable) {
      await this.showReview(menu, chatId, workflow, photo, unavailable);
      return;
    }
    const confirmedStyle = { ...(style ?? defaultThumbnailStyle) };
    if (confirmedStyle.template === 'special' && !specialTag?.trim()) {
      await this.promptForDraftField(menu, chatId, workflow, 'tag', undefined, photo);
      return;
    }
    const slot = await this.quota.reserve(sender.id, 'image');
    if (slot.status === 'denied') {
      await this.showReview(menu, chatId, workflow, photo,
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
        await this.showReview(menu, chatId, workflow, photo, notice);
      }
      return;
    }

    // The chat can prepare another draft while the provider works.
    void job.result.then(async result => {
      if (result.status === 'failed') {
        await this.quota.release(reservation);
        await this.botUtils.sendMessage(chatId, aiRetry);
      } else if (!await this.listsService.canEdit(msg)) {
        await this.quota.release(reservation);
        await this.botUtils.sendMessage(chatId, 'Já não tens permissão para criar capas.');
      } else {
        await this.deliverThumbnail(reservation, chatId, result.png, background, confirmedStyle, photo,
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
                                 background: ThumbnailBackground, style: ThumbnailStyle, photo: Buffer, caption?: string): Promise<void> {
    const form = new FormData();
    form.set('photo', new Blob([ new Uint8Array(thumbnail) ], { type: 'image/png' }), 'capa.png');
    form.set('chat_id', String(chatId));
    if (caption) form.set('caption', caption);
    let preferenceWrite: Promise<void> | undefined;
    await this.quota.deliver(reservation, async () => {
      await this.botUtils.apiMethod('sendPhoto', form);
      preferenceWrite = this.preferences.save(chatId, background, style, background.kind === 'uploaded' ? photo : undefined);
    });
    await preferenceWrite;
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
