import { VideoInputError } from '../../interfaces/i-video.service';
import { telegramDownloadLimitMb } from '../../media-limits';
import {
  type Choice, displayDate, lisbonDay, type Meditation, meditationCheckIcon, meditationStatusLabels, MeditationError,
  type MeditationLookup, parseDate,
} from '../../meditations/meditation';
import { podcastLabel } from '../../meditations/podcast';
import { getMeditationWorkflows } from '../../meditations/workflows';
import { checkTelegramAttachmentSize, readTelegramAttachment } from '../attachments';
import {
  type BotMenu, menuButton, miniAppToolUrl, type MiniAppUploadView, type RegisterMenuAction, startWorkflow,
} from '../bot-menu';
import type IBotUtilsService from '../interfaces/i-bot-utils.service';
import type { Convo, default as IConvoMemoryService } from '../interfaces/i-convo-memory.service';
import type IListsService from '../interfaces/i-lists.service';
import type { PrivateChatUpdate } from '../telegram-user-id';
import type { InlineKeyboardButton, Message } from '../types/model';

type Step = 'menu' | 'list' | 'getDate' | 'imageDate' | 'photo' | 'imageReview' | 'publishDate'
    | 'title' | 'author' | 'tags' | 'audio' | 'publishPhoto' | 'publishReview' | 'mp3' | 'emojisTitle' | 'emojisMp3'
    | 'transcribing';

export interface MeditationDraft {
  step: Step;
  page: number;
  records?: (Meditation | MeditationLookup)[];
  record?: Meditation;
  date?: string;
  title?: string;
  authors?: Choice[];
  tags?: Choice[];
  author?: Choice;
  selected?: Choice[];
  file?: string;
  photo?: string;
}

type Workflow = Convo & { data: { meditation: MeditationDraft } };
const cancel = [ menuButton('Cancelar', 'cancel') ];
const datePrompt = 'Envia a data no formato DD/MM/AAAA.';
const inactive = 'Esta ação já não está disponível. Abre /pt_meditacoes.';
const back = [ [ menuButton('Meditações', 'pt_meditacoes') ] ];
const attachmentHint = `(até ${ telegramDownloadLimitMb } MB)`;

function uploadView(step: Step): MiniAppUploadView {
  if (step === 'photo' || step === 'imageReview') return 'find';
  return step === 'mp3' ? 'suggest' : 'publicar';
}

function isWorkflow(convo: Convo | null): convo is Workflow {
  return convo?.command === 'pt_meditacoes' && 'meditation' in convo.data;
}

export function textPages(lines: string[], budget = 3300): string[] {
  const pages: string[] = [];
  let page = '';
  for (const line of lines) {
    if (line.length > budget) throw new MeditationError('changed');
    if (page && page.length + line.length + 2 > budget) {
      pages.push(page);
      page = '';
    }
    page += (page ? '\n\n' : '') + line;
  }
  if (page) pages.push(page);
  return pages;
}

function meditationSummary(record: Meditation | MeditationLookup): string {
  const statuses = meditationStatusLabels(podcastLabel()).map(([ key, label ]) =>
      meditationCheckIcon('status' in record ? record.status[key] : null) + ' ' + label);
  return `${ displayDate(record.date) } · ${ record.title } · ${ record.author }\n${ statuses.join(' · ') }`;
}

export class MeditationCommands {
  private readonly workflows = getMeditationWorkflows();
  private readonly jobs = new Map<number, AbortController>();

  constructor(private convos: IConvoMemoryService, private lists: IListsService, private api: IBotUtilsService,
              private inChat: (id: number, work: () => Promise<void>) => Promise<void>) {}

  private get publisherUrl() {
    return miniAppToolUrl('publicar');
  }

  private get emojiSuggestionsEnabled() { return this.workflows.transcriptEnabled && this.workflows.textEnabled; }

  get enabled() { return this.workflows.enabled || !!this.publisherUrl || this.emojiSuggestionsEnabled; }

  cancel(id: number) { this.jobs.get(id)?.abort(); }

  register(menu: BotMenu, register: RegisterMenuAction) {
    if (!this.enabled) return;
    register('pt_meditacoes', async msg => {
      const current = await this.convos.wholeConvo(msg.chat.id);
      await this.lists.ensureEditor(msg, isWorkflow(current));
      const convo: Workflow = { command: 'pt_meditacoes', data: { meditation: { step: 'menu', page: 0 } } };
      const rows: InlineKeyboardButton[][] = [];
      if (this.workflows.enabled) {
        rows.push([ menuButton('Meditações por publicar', 'pt_med_list') ], [ menuButton('Obter meditação', 'pt_med_get') ]);
        if (this.workflows.suggestionsEnabled) rows.push([ menuButton('Sugerir etiquetas', 'pt_med_suggest') ]);
        rows.push([ menuButton('Alterar imagem', 'pt_med_image') ]);
      }
      if (this.emojiSuggestionsEnabled) rows.push([ menuButton('Sugerir emojis com IA', 'pt_med_emojis') ]);
      const url = this.publisherUrl;
      if (url) rows.push([ { text: 'Publicar meditação', web_app: { url } } ]);
      else if (this.workflows.enabled) rows.push([ menuButton('Publicar meditação', 'pt_med_publish') ]);
      rows.push(cancel);
      if (isWorkflow(current)) {
        this.cancel(msg.chat.id);
        await this.convos.delete(msg.chat.id);
      }
      await startWorkflow(this.convos, menu, msg.chat.id, convo, () => menu.send(msg.chat.id, 'Meditações', rows, convo));
    });

    const action = (name: Parameters<RegisterMenuAction>[0], steps: Step[],
                    work: (msg: PrivateChatUpdate, convo: Workflow, draft: MeditationDraft) => Promise<void>) =>
        register(name, async msg => {
          const id = msg.chat.id;
          let convo = await this.convos.wholeConvo(id);
          await this.lists.ensureEditor(msg, isWorkflow(convo));
          const canStart = steps.includes('menu') || name === 'pt_med_tomorrow';
          const initial: MeditationDraft = name === 'pt_med_tomorrow'
              ? { step: 'getDate', page: 0, date: lisbonDay(new Date(), 1) }
              : { step: 'menu', page: 0 };
          if (canStart && !convo) {
            convo = { command: 'pt_meditacoes', data: { meditation: initial } };
            await this.convos.set(id, convo);
          } else if (canStart && isWorkflow(convo) && !steps.includes(convo.data.meditation.step)
              && [ 'menu', 'list' ].includes(convo.data.meditation.step)) {
            convo.data.meditation = initial;
          } else if (canStart && convo && (!isWorkflow(convo) || !steps.includes(convo.data.meditation.step))) {
            return menu.prompt(id, convo, `Já tens uma tarefa em curso (/${ convo.command }). Termina-a ou cancela-a antes de começar outra.`);
          }
          if (!isWorkflow(convo) || !steps.includes(convo.data.meditation.step)) return menu.send(id, inactive, back);
          await this.guarded(id, menu, () => work(msg, convo, convo.data.meditation));
        });

    if (this.emojiSuggestionsEnabled) {
      action('pt_med_emojis', [ 'menu' ], async (msg, convo, draft) => {
        draft.step = 'emojisTitle';
        await menu.prompt(msg.chat.id, convo, 'Envia o título da meditação para sugerir emojis.');
      });
    }
    if (!this.workflows.enabled && !this.publisherUrl) return;

    action('pt_med_list', [ 'menu' ], async (msg, convo, draft) => {
      draft.records = await this.workflows.upcoming();
      draft.step = 'list';
      await this.showPage(msg.chat.id, menu, convo);
    });
    action('pt_med_get', [ 'menu' ], async (msg, convo, draft) => {
      draft.step = 'getDate';
      const tomorrow = lisbonDay(new Date(), 1);
      draft.date = tomorrow;
      await menu.send(msg.chat.id, 'Escolhe amanhã ou envia outra data no formato DD/MM/AAAA.',
          [ [ menuButton('Amanhã · ' + displayDate(tomorrow), 'pt_med_tomorrow') ], cancel ], convo);
    });
    action('pt_med_tomorrow', [ 'getDate' ], (msg, _convo, draft) => this.deliverAudio(msg, menu, draft.date!));
    action('pt_med_image', [ 'menu' ], async (msg, convo, draft) => {
      draft.step = 'imageDate';
      await menu.prompt(msg.chat.id, convo, datePrompt);
    });
    action('pt_med_publish', [ 'menu' ], async (msg, convo, draft) => {
      const url = this.publisherUrl;
      if (url) {
        await menu.send(msg.chat.id, 'Abre a aplicação para preparar e publicar a meditação.',
            [ [ { text: 'Publicar meditação', web_app: { url } } ] ]);
        await this.convos.delete(msg.chat.id);
        return;
      }
      Object.assign(draft, await this.workflows.choices());
      draft.step = 'publishDate';
      await menu.prompt(msg.chat.id, convo, datePrompt);
    });
    action('pt_med_suggest', [ 'menu' ], async (msg, convo, draft) => {
      if (!this.workflows.suggestionsEnabled) throw new MeditationError('tags');
      draft.step = 'mp3';
      await menu.prompt(msg.chat.id, convo, `Envia a meditação em MP3 ${ attachmentHint } para sugerir etiquetas.`);
    });
    for (const [ name, offset ] of [ [ 'pt_med_previous', -1 ], [ 'pt_med_next', 1 ] ] as const) {
      action(name, [ 'list', 'author', 'tags' ], async (msg, convo, draft) => {
        draft.page += offset;
        await this.showPage(msg.chat.id, menu, convo);
      });
    }
    action('pt_med_confirm', [ 'imageReview', 'publishReview' ], (msg, convo, draft) => this.confirm(msg, menu, convo, draft));
  }

  private async guarded(id: number, menu: BotMenu, work: () => Promise<void>) {
    try {
      await work();
    } catch (error) {
      await this.convos.delete(id);
      const notice = error instanceof MeditationError || error instanceof VideoInputError
          ? error.message
          : 'Não consegui concluir a tarefa.';
      await menu.send(id, notice, back);
    }
  }

  private async showPage(id: number, menu: BotMenu, convo: Workflow) {
    const draft = convo.data.meditation;
    const list = draft.step === 'list';
    const choices = draft.step === 'author' ? draft.authors : draft.tags;
    const lines = list ? draft.records!.map(meditationSummary)
        : choices!.map((choice, index) => `${ index + 1 }. ${ choice.name }`);
    const pages = textPages(lines, 1600);
    const index = Math.max(0, Math.min(draft.page, pages.length - 1));
    draft.page = index;
    const nav = [];
    if (index > 0) nav.push(menuButton('Anterior', 'pt_med_previous'));
    if (index + 1 < pages.length) nav.push(menuButton('Seguinte', 'pt_med_next'));
    const title = list ? 'Meditações por publicar' : draft.step === 'author' ? 'Envia o número do autor.'
        : 'Envia os números das etiquetas, separados por vírgulas. Podes escolher de várias páginas.';
    const content = pages.length ? title + ` (${ index + 1 }/${ pages.length })\n\n` + pages[index]
        : list ? 'Não há meditações por publicar.' : 'Não há opções disponíveis.';
    await menu.send(id, content, [ ...(nav.length ? [ nav ] : []), ...(list ? back : []), cancel ], convo);
  }

  async handleInput(msg: Message, menu: BotMenu): Promise<boolean> {
    const id = msg.chat.id;
    const convo = await this.convos.wholeConvo(id);
    if (!isWorkflow(convo)) return false;
    await this.lists.ensureEditor(msg, true);
    await this.guarded(id, menu, async () => {
      try {
        await this.input(msg, menu, convo, convo.data.meditation);
      } catch (error) {
        if (!(error instanceof VideoInputError)) throw error;
        await menu.attachmentPrompt(id, convo, error, uploadView(convo.data.meditation.step));
      }
    });
    return true;
  }

  private async input(msg: Message, menu: BotMenu, convo: Workflow, draft: MeditationDraft) {
    const id = msg.chat.id;
    const text = msg.type === 'text' ? msg.text.trim() : '';
    const prompt = (message: string) => menu.prompt(id, convo, message);
    switch (draft.step) {
      case 'getDate':
      case 'imageDate':
      case 'publishDate': {
        const date = parseDate(text);
        if (!date) return prompt(datePrompt);
        if (draft.step === 'getDate') return this.deliverAudio(msg, menu, date);
        draft.date = date;
        if (draft.step === 'imageDate') {
          draft.record = await this.workflows.findForImage(date);
          draft.step = 'photo';
          return prompt(`Envia a nova foto ${ attachmentHint } para «${ draft.record.title }» (${ displayDate(date) }).`);
        }
        draft.step = 'title';
        return prompt('Envia o título da meditação.');
      }
      case 'title':
      case 'emojisTitle':
        if (!text || text.length > 255) return prompt('Envia um título com 1 a 255 caracteres.');
        draft.title = text;
        if (draft.step === 'emojisTitle') {
          draft.step = 'emojisMp3';
          return prompt(`Envia a meditação em MP3 ${ attachmentHint }.`);
        }
        draft.step = 'author';
        return this.showPage(id, menu, convo);
      case 'author':
      case 'tags': {
        const author = draft.step === 'author';
        const choices = author ? draft.authors! : draft.tags!;
        const parts = text.split(/[,\s]+/);
        const selected = parts.map(n => /^\d+$/.test(n) && choices[Number(n) - 1]);
        if (selected.some(c => !c) || new Set(selected).size !== selected.length || (author && selected.length !== 1)) {
          return this.showPage(id, menu, convo);
        }
        if (author) {
          draft.author = selected[0] as Choice;
          draft.step = 'tags';
          draft.page = 0;
          return this.showPage(id, menu, convo);
        }
        draft.selected = selected as Choice[];
        draft.step = 'audio';
        return prompt(`Envia o ficheiro de áudio da meditação ${ attachmentHint }.`);
      }
      case 'photo':
      case 'publishPhoto':
        if (msg.type !== 'photo') return prompt('Envia a imagem como foto no Telegram.');
        checkTelegramAttachmentSize('photo', msg.image.file.size);
        if (draft.step === 'publishPhoto') draft.photo = msg.image.file.id;
        else draft.file = msg.image.file.id;
        await this.api.apiMethod('sendPhoto', { chat_id: id, photo: msg.image.file.id });
        draft.step = draft.step === 'publishPhoto' ? 'publishReview' : 'imageReview';
        return this.review(id, menu, convo);
      case 'audio':
      case 'emojisMp3':
      case 'mp3': {
        if (msg.type !== 'audio' && msg.type !== 'document') return prompt('Envia o ficheiro de áudio.');
        const suggesting = draft.step !== 'audio';
        if (suggesting && msg.file.mime !== 'audio/mpeg' && !(msg.type === 'document' && /\.mp3$/i.test(msg.filename ?? ''))
            && !(msg.type === 'audio' && !msg.file.mime)) return prompt('Envia um ficheiro MP3.');
        checkTelegramAttachmentSize('audio', msg.file.size);
        if (suggesting) return this.startSuggestions(msg, menu, convo, msg.file.id);
        draft.file = msg.file.id;
        await this.api.apiMethod(msg.type === 'audio' ? 'sendAudio' : 'sendDocument', {
          chat_id: id, [msg.type]: draft.file,
        });
        if (draft.photo) {
          draft.step = 'publishReview';
          return this.review(id, menu, convo);
        }
        draft.step = 'publishPhoto';
        return prompt(`Envia a imagem da meditação como foto no Telegram ${ attachmentHint }.`);
      }
      case 'publishReview':
      case 'imageReview':
        return this.review(id, menu, convo);
      case 'list':
        return this.showPage(id, menu, convo);
      case 'transcribing':
        return prompt('Estou a analisar o áudio. Podes usar /cancel.');
      default:
        return prompt('Escolhe uma ação em /pt_meditacoes.');
    }
  }

  private async review(id: number, menu: BotMenu, convo: Workflow) {
    const draft = convo.data.meditation;
    const text = draft.step === 'imageReview'
        ? `Substituir a imagem de «${ draft.record!.title }» em ${ displayDate(draft.date!) }?`
        : `Publicar em ${ displayDate(draft.date!) }?\n${ draft.title }\nAutor: ${ draft.author!.name }\nEtiquetas: ${ draft.selected!.map(t => t.name).join(', ') }\nÁudio e imagem: ficheiros acima.`;
    await menu.send(id, text, [ [ menuButton('Confirmar', 'pt_med_confirm') ], cancel ], convo);
  }

  private async download(file: string, kind: 'audio' | 'photo', signal: AbortSignal) {
    const bytes = await readTelegramAttachment(this.api, kind, file, signal);
    return new Blob([ new Uint8Array(bytes) ], { type: kind === 'photo' ? 'image/jpeg' : 'audio/mpeg' });
  }

  private async confirm(msg: PrivateChatUpdate, menu: BotMenu, convo: Workflow, draft: MeditationDraft) {
    const id = msg.chat.id;
    const authorize = () => this.lists.ensureEditor(msg);
    const signal = AbortSignal.timeout(120_000);
    const replacing = draft.step === 'imageReview';
    let audio: Blob | undefined;
    let image: Blob;
    try {
      if (!replacing) audio = await this.download(draft.file!, 'audio', signal);
      image = await this.download((replacing ? draft.file : draft.photo)!, 'photo', signal);
    } catch (error) {
      if (!(error instanceof VideoInputError)) throw error;
      if (replacing || error.input === 'audio') delete draft.file;
      else delete draft.photo;
      draft.step = replacing ? 'photo' : error.input === 'audio' ? 'audio' : 'publishPhoto';
      return menu.attachmentPrompt(id, convo, error, uploadView(draft.step));
    }

    await this.convos.delete(id);
    if (replacing) {
      // Telegram's photo attachment is already a JPEG.
      await this.workflows.replaceImage(draft.record!, image, authorize, file => file);
      return menu.send(id, 'Imagem alterada.', back);
    }
    await this.workflows.create({
      date: draft.date!, title: draft.title!, author: draft.author!, tags: draft.selected!, audio: audio!, image,
    }, authorize, signal);
    await menu.send(id, 'Meditação publicada.', back);
  }

  private async deliverAudio(msg: PrivateChatUpdate, menu: BotMenu, date: string) {
    const id = msg.chat.id;
    const record = await this.workflows.find(date);
    await this.lists.ensureEditor(msg, true);
    await this.convos.delete(id);
    await menu.send(id, meditationSummary(record), back);
    if (record.status.audio === false) return;
    const signal = AbortSignal.timeout(120_000);
    const result = await this.workflows.audio(date, signal);
    const body = new FormData();
    body.set('chat_id', String(id));
    body.set('audio', result.audio, 'meditacao.mp3');
    body.set('caption', result.title);
    await this.lists.ensureEditor(msg, true);
    await this.api.apiMethod('sendAudio', body, signal);
  }

  private async startSuggestions(msg: PrivateChatUpdate, menu: BotMenu, convo: Workflow, file: string) {
    const id = msg.chat.id;
    const draft = convo.data.meditation;
    const forEmojis = draft.step === 'emojisMp3';
    if (forEmojis ? !this.emojiSuggestionsEnabled : !this.workflows.suggestionsEnabled) {
      throw new MeditationError(forEmojis ? 'emojis' : 'tags');
    }
    if (this.jobs.size) throw new MeditationError('busy');
    const controller = new AbortController();
    const signal = AbortSignal.any([ controller.signal, AbortSignal.timeout(25 * 60_000) ]);
    this.jobs.set(id, controller);
    draft.step = 'transcribing';
    try {
      await menu.prompt(id, convo, 'Estou a transcrever a meditação. Podes usar /cancel.');
    } catch (error) {
      this.jobs.delete(id);
      throw error;
    }
    const run = async () => {
      let messages: string[];
      try {
        const audio = await this.download(file, 'audio', signal);
        if (forEmojis) {
          const transcript = await this.workflows.transcript(audio, signal);
          signal.throwIfAborted();
          messages = await this.workflows.emojis(draft.title!, transcript, signal);
        } else {
          const names = await this.workflows.suggest(audio, signal);
          messages = [ 'Etiquetas sugeridas para revisão\n' + names.join('\n') ];
        }
      } catch (error) {
        if (error instanceof VideoInputError) {
          return this.inChat(id, async () => {
            if (controller.signal.aborted || await this.convos.wholeConvo(id) !== convo) return;
            await this.lists.ensureEditor(msg, true);
            this.jobs.delete(id);
            draft.step = forEmojis ? 'emojisMp3' : 'mp3';
            await menu.attachmentPrompt(id, convo, error, uploadView(draft.step));
          });
        }
        messages = [ error instanceof MeditationError ? error.message
            : forEmojis ? 'Não consegui sugerir emojis.' : 'Não consegui sugerir etiquetas.' ];
      }
      await this.inChat(id, async () => {
        if (controller.signal.aborted || await this.convos.wholeConvo(id) !== convo) return;
        await this.lists.ensureEditor(msg, true);
        await this.convos.delete(id);
        for (const [ index, message ] of messages.entries()) {
          await menu.send(id, message, index === messages.length - 1 ? back : []);
        }
      });
    };
    void run().catch(() => {}).finally(() => {
      if (this.jobs.get(id) === controller) this.jobs.delete(id);
    });
  }
}
