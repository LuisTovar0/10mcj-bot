import { Inject, Service } from "typedi";
import config, { loadEnvVar } from "../../config";
import IInRequestService from "../interfaces/i-in-request.service";
import IVideoService from "../interfaces/i-video.service";
import { botCommands, commandList, type CommandName, isCommandName, type RegisterCommand } from "./bot-commands";
import BotError from "./bot-error";
import { BotMenu, menuButton, type MenuHandler, menuPrefix, type RegisterMenuAction } from "./bot-menu";
import type ThumbnailCommands from "./commands/images/thumbnail.commands";
import { MeditationCommands } from "./commands/meditation.commands";
import { VideoCommands } from "./commands/video.commands";
import IBotUtilsService from "./interfaces/i-bot-utils.service";
import IBotService from "./interfaces/i-bot.service";
import IConvoMemoryService from "./interfaces/i-convo-memory.service";
import IListsService from "./interfaces/i-lists.service";
import IPtService from "./interfaces/i-pt.service";
import type MediaQuota from "./media-quota";
import { type PrivateChatUpdate, privateSender } from "./telegram-user-id";
import * as textFormatting from "./text-formatting.service";
import { Bot, ReplyQueue } from "./types/botgram";
import type { messageCommand } from "./types/model";

const botgram = require("botgram");

export async function configureMiniAppButton(api: Pick<IBotUtilsService, 'apiMethod'>, url?: string) {
  if (!url) return;
  const parsed = URL.parse(url);
  if (parsed?.protocol !== 'https:' || parsed.username || parsed.password || parsed.hash)
    throw new Error('MINI_APP_URL must be an HTTPS URL without credentials or a fragment.');
  const form = new FormData();
  form.set('menu_button', JSON.stringify({ type: 'web_app', text: 'Abrir', web_app: { url: parsed.href } }));
  await api.apiMethod('setChatMenuButton', form, AbortSignal.timeout(10_000));
}

@Service()
export default class BotService implements IBotService {

  private readonly pendingByChat = new Map<number, Promise<void>>();
  private readonly meditations: MeditationCommands;
  private readonly videos: VideoCommands;

  constructor(
      @Inject(config.deps.service.inRequest.name) private inRequestService: IInRequestService,
      @Inject(config.deps.service.botUtils.name) private botUtils: IBotUtilsService,
      @Inject(config.deps.service.convoMemory.name) private convoService: IConvoMemoryService,
      @Inject(config.deps.service.lists.name) private listsService: IListsService,
      @Inject(config.deps.service.pt.name) private pt: IPtService,
      @Inject(config.deps.service.imageCommands.name) private imageCommands: ThumbnailCommands,
      @Inject(config.deps.service.video.name) renderer: IVideoService,
      @Inject(config.deps.service.mediaQuota.name) quota: MediaQuota,
  ) {
    this.meditations = new MeditationCommands(convoService, listsService, botUtils, (id, work) => this.inChat(id, work));
    this.videos = new VideoCommands(convoService, listsService, botUtils, renderer, quota, (id, work) => this.inChat(id, work));
  }

  token = loadEnvVar('botToken');

  async run() {
    const bot: Bot = botgram(this.token);
    this.registerCommands(bot);
    try {
      await configureMiniAppButton(this.botUtils, process.env.MINI_APP_URL);
    } catch (error) {
      console.error('Could not configure the Telegram Mini App menu button.', error.message);
    }
    await this.botUtils.sendMessage(this.botUtils.adminChatId, 'Bot is running in ' + config.runningEnv);
  }

  private async workflowActions(update: PrivateChatUpdate) {
    const actions: { id: CommandName; label: string }[] = [ { id: 'pt_testar', label: 'Pré-visualizar meditação' } ];
    if (await this.listsService.canEdit(update)) {
      if (this.meditations.enabled) actions.push({ id: 'pt_meditacoes', label: 'Meditações' });
      if (this.imageCommands.aiEnabled) actions.push({ id: 'pt_img_ai', label: 'Criar capa com IA' });
      actions.push({ id: 'pt_video', label: 'Criar vídeo' });
      if (this.pt.isPtCommand('pt_enviar')) actions.push({ id: 'pt_enviar', label: 'Publicar meditação no canal' });
    }
    return actions;
  }

  registerCommands(bot: Bot): void {
    // Let active drafts prompt for newer media types that Botgram does not recognize.
    bot.options.ignoreUnknown = false;
    const menu = new BotMenu(bot);
    const processUpdate = bot.processUpdate.bind(bot);
    bot.processUpdate = update => {
      // Botgram expects a full Message, but Telegram returns only the ID, chat and date for inaccessible messages.
      if (update.callback_query?.message?.date === 0) delete update.callback_query.message;
      return processUpdate(update);
    };

    const menuActions = new Map<string, MenuHandler>();
    const registered = new Set<CommandName>();
    const commandHandlers = new Map<CommandName, Parameters<RegisterCommand>[1]>();
    const invokeCommand = async (name: CommandName, update: PrivateChatUpdate, args = '') => {
      const handler = commandHandlers.get(name);
      if (!handler) return;
      const msg = { ...update, command: name, args: () => args } as messageCommand;
      await handler(msg, bot.reply(update.chat.id), () => {});
    };
    const registerCommand: RegisterCommand = (name, handler) => {
      const metadata = botCommands[name];
      const aliases = 'aliases' in metadata ? metadata.aliases : [];
      bot.command(name, ...aliases, handler);
      registered.add(name);
      commandHandlers.set(name, handler);
      if (!menuActions.has(`${ menuPrefix }${ name }`)) {
        menuActions.set(`${ menuPrefix }${ name }`, async update => {
          if (name === 'whitelist_add' || name === 'whitelist_rm' || name === 'blacklist_add' || name === 'blacklist_rm') {
            if (!this.listsService.isAdmin(update)) throw new BotError('Not allowed.');
            const active = await this.convoService.wholeConvo(update.chat.id);
            if (active) return menu.prompt(update.chat.id, active, `Já tens uma tarefa em curso (/${ active.command }). Termina-a ou cancela-a antes de começar outra.`);
            const workflow = { command: name, data: { adminAction: name } };
            await menu.prompt(update.chat.id, workflow, 'Envia o ID do utilizador do Telegram.');
            await this.convoService.set(update.chat.id, workflow);
            return;
          }
          await invokeCommand(name, update);
        });
      }
    };
    const registerMenuAction: RegisterMenuAction = (action, handler, slashCommand = true) => {
      menuActions.set(`${ menuPrefix }${ action }`, handler);
      if (slashCommand && isCommandName(action)) registerCommand(action, handler);
    };

    // middleware (before all the other message treatment)
    bot.all((msg, reply, next) => {
      if (msg.chat.type === 'channel') return; // ignore channel messages
      if (msg.group) {
        reply.text(`I don't talk in groups. Please remove me.`);
        return;
      }

      return this.handlePrivateUpdate(msg, reply, menu, next);
    });

    bot.callback(query => {
      const message = query.message;
      const data = query.data ?? '';
      const answer = (accepted: boolean) => {
        query.answer(accepted ? {} : {
          text: 'Este botão já não está disponível. Usa os botões mais recentes ou abre /pt_menu.',
          alert: true,
        }, error => {
          if (error) console.error('Could not acknowledge a Telegram button press.');
        });
      };
      if (!message || message.chat.type !== 'user' || message.chat.id !== query.from.id || !data.startsWith(menuPrefix)) {
        answer(false);
        return;
      }

      const { chat } = message;
      const update = { chat, from: query.from };
      const reply = bot.reply(chat.id);
      // Editable menus suffix each action with a revision. consume() checks the complete callback data.
      const action = menuActions.get(data.split('#', 1)[0]);
      return this.handlePrivateUpdate(update, reply, menu, () => action?.(update), () => {
        const accepted = menu.consume(chat.id, message.id, data) && !!action;
        answer(accepted);
        return accepted;
      });
    });

    this.pt.registerCommands(menu, registerMenuAction);
    this.listsService.registerCommands(registerCommand);
    this.imageCommands.registerCommands(bot, menu, registerCommand, registerMenuAction);
    this.meditations.register(menu, registerMenuAction);
    this.videos.register(menu, registerMenuAction);

    const menuKeyboard = async (update: PrivateChatUpdate) => {
      const workflows = await this.workflowActions(update);
      const rows = workflows.map(action => [ menuButton(action.label, action.id) ]);
      rows.push([ menuButton('Ajuda', 'pt_info') ]);
      rows.push([ menuButton('Comandos disponíveis', 'pt'), menuButton('Estado da tarefa', 'mystatus') ]);
      rows.push([ menuButton('Cancelar tarefa', 'cancel'), menuButton('Boas-vindas', 'start') ]);
      rows.push([ menuButton('Outros idiomas', 'en') ]);
      if (config.runningEnv !== 'production') rows.push([ menuButton('Diagnóstico', 'debug') ]);
      if (this.listsService.isAdmin(update)) {
        rows.push([ menuButton('Relatório de atividade', 'report') ]);
        rows.push([ menuButton('Adicionar editor', 'whitelist_add'), menuButton('Remover editor', 'whitelist_rm') ]);
        rows.push([ menuButton('Listar editores', 'whitelist_all') ]);
        rows.push([ menuButton('Bloquear utilizador', 'blacklist_add'), menuButton('Desbloquear utilizador', 'blacklist_rm') ]);
        rows.push([ menuButton('Listar bloqueados', 'blacklist_all') ]);
      }
      return rows;
    };

    const showMenu: MenuHandler = async update => {
      await menu.send(update.chat.id, 'O que queres fazer?', await menuKeyboard(update));
    };
    registerMenuAction('pt_menu', showMenu);
    registerCommand('pt', async (msg, reply) => {
      const role = this.listsService.isAdmin(msg) ? 'admin' : await this.listsService.canEdit(msg) ? 'editor' : 'visitor';
      await reply.text(commandList(registered, role, {
        aiEnabled: this.imageCommands.aiEnabled,
        nonProduction: config.runningEnv !== 'production',
      })).then();
    });

    //#region commands

    //#region info commands
    registerCommand('start', async msg => {
      await menu.send(msg.chat.id, `
\u{1F1F5}\u{1F1F9} Bem-vindo, co-administrador dos @dezmincomjesus!
\u{1F1EC}\u{1F1E7}\u{1F1FA}\u{1F1F8} Welcome, fellow @tenminuteswithjesus admin!
\u{1F1EA}\u{1F1F8} Bienvenido, compañero administrador de @diezminutos!
\u{1F1EB}\u{1F1F7} Bienvenue, ami administrateur de @dixminutesavecjesus!
\u{1F1E9}\u{1F1EA} Willkommen, kollege des @zehnmmj!

Escolhe uma opção abaixo ou usa /pt_menu. Usa /pt para veres os comandos disponíveis e /cancel para cancelares uma tarefa.
Contact @tovawr for an implementation in your language!`, await menuKeyboard(msg));
    });

    const showHelp: MenuHandler = msg => {
      return menu.send(msg.chat.id,
          'Para pré-visualizar uma meditação, envia o áudio e o texto em duas mensagens. Também podes enviar só o texto para receber as versões formatadas para Telegram e Signal.\n\n' +
          'Os editores aprovados e o administrador podem criar capas para YouTube com IA quando a função está disponível. Escolhe Criar capa com IA ou usa /pt_img_ai. ' +
          'Podes escrever o título no comando ou enviá-lo quando o bot o pedir. Revê a foto de fundo, o título e a data, ' +
          'altera o que precisares e carrega em CRIAR IMAGEM.\n\n' +
          'Podes escolher um modelo horizontal ou vertical, regular ou especial. Para o modelo especial, envia o texto da etiqueta de cada capa. Em Cor da linha, escolhe amarela ou azul, ou escreve uma cor como verde ou #33AA77. ' +
          'A próxima capa com IA começa com o modelo e a cor da última capa com IA que recebeste.\n\n' +
          'Para mudar a data, toca em Alterar data e envia a nova data no formato DD/MM/AAAA.\n\n' +
          'Para mudar o fundo, toca em Alterar imagem e envia uma foto. O bot volta a sugerir o fundo da última capa que recebeste.\n\n' +
          'Para criar um vídeo, escolhe Criar vídeo ou usa /pt_video. Envia primeiro o áudio da meditação e depois a foto.\n\n' +
          'Usa /pt para veres os comandos disponíveis, /pt_menu para abrires o menu e /cancel para cancelares uma tarefa.\n\n' +
          'O bot regista a tua atividade para contar as interações. Para ajuda, fala com @tovawr.',
          [ [ menuButton('Voltar ao menu', 'pt_menu') ] ],
      );
    };
    registerMenuAction('pt_info', showHelp);

    registerCommand('mystatus', async (msg, reply) => {
      const convo = await this.convoService.wholeConvo(msg.chat.id);
      if (convo?.command === 'pt_meditacoes') {
        await this.listsService.ensureEditor(msg, true);
        reply.text('Tarefa em curso: /pt_meditacoes.');
        return;
      }
      reply.text(JSON.stringify(convo || {}, null, 3));
    });

    //#endregion

    registerCommand('en', (msg, reply) => {
      reply.html(`<b><i>Not implemented</i></b>\n/pt_info`);
      reply.text(`\u{1F937}\u{200D}\u{2642}\u{FE0F}`);
    });

    registerMenuAction('cancel', msg => this.cancelWorkflow(msg.chat.id, menu));

    registerCommand('debug', async (msg, reply) => {
      if (config.runningEnv === `production`)
        throw new BotError(`\u{26D4} This command is not allowed in production mode \u{26D4}`);

      reply.text(`nothin's testin`);
    });

    registerCommand('report', async (msg, reply) => {
      if (!this.listsService.isAdmin(msg)) {
        reply.text(`I can't report to you.`);
        return;
      }

      reply.text(textFormatting.inRequestsToString(await this.inRequestService.getLastWeekRequests()));
    });

    bot.command(msg => menu.send(msg.chat.id, 'Comando desconhecido.', [ [ menuButton('Abrir menu', 'pt_menu') ] ]));
    //#endregion

    //#region message treatment
    bot.all(async (msg, _reply, next) => {
      const active = await this.convoService.wholeConvo(msg.chat.id);
      if (active && 'adminAction' in active.data) {
        if (!this.listsService.isAdmin(msg)) throw new BotError('Not allowed.');
        if (msg.type !== 'text') {
          await menu.prompt(msg.chat.id, active, 'Envia o ID do utilizador do Telegram.');
          return;
        }
        await invokeCommand(active.data.adminAction, msg, msg.text.trim());
        await this.convoService.delete(msg.chat.id);
        return;
      }
      if (await this.meditations.handleInput(msg, menu)) return;
      if (!await this.videos.handleInput(msg, menu)) return next();
    });

    bot.audio(async (msg, reply) => {
      const chatId = msg.chat.id;
      const exists = await this.convoService.exists(chatId);
      if (!exists) {
        // a command has not been used
        await menu.send(chatId, 'Para usar este áudio, escolhe uma tarefa no menu e volta a enviá-lo.', [ [ menuButton('Abrir menu', 'pt_menu') ] ]);
        return;
      }

      const command = await this.convoService.getCommand(chatId) as string;
      if (this.pt.isPtCommand(command)) {
        await this.pt.handleAudio(bot, msg, reply, menu);
      } else if (!await this.imageCommands.handleInput(bot, menu, msg)) {
        reply.text('Esta tarefa não aceita áudio. Segue as instruções da tarefa ou usa /cancel.');
      }
    });

    bot.photo(async (msg, reply) => {
      const chatId = msg.chat.id;
      const exists = await this.convoService.exists(chatId);
      if (!exists) {
        await menu.send(chatId, 'Para usar esta imagem, escolhe uma tarefa no menu e volta a enviá-la.', [ [ menuButton('Abrir menu', 'pt_menu') ] ]);
        return;
      }

      if (!await this.imageCommands.handleInput(bot, menu, msg, { photoId: msg.image.file.id })) {
        reply.text(`This command doesn't want you to send photos.`);
      }
    });

    bot.text(async (msg, reply) => {
      const chatId = msg.chat.id;
      const exists = await this.convoService.exists(chatId);
      if (!exists) {
        // if a command hasn't been used, just return the formatted texts
        try {
          const texts = textFormatting.getFullInfo(msg.text);
          this.botUtils.markdownHideLinks(reply, texts.telegram);
          this.botUtils.textHideLinks(reply, texts.signal);
          return;
        } catch (e) {
          if (e instanceof BotError) throw e;
          await menu.send(chatId, 'Não consegui formatar esse texto. Abre o menu para escolher uma tarefa.', [ [ menuButton('Abrir menu', 'pt_menu') ] ]);
          return;
        }
      }

      const command = await this.convoService.getCommand(chatId) as string;
      if (this.pt.isPtCommand(command))
        await this.pt.handleText(msg, reply, menu);
      else if (!await this.imageCommands.handleInput(bot, menu, msg, { text: msg.text.trim() }))
        reply.text(`Command incompatible with media. Use /pt_info to learn how to use the bot.`);
    });

    bot.message(msg => this.imageCommands.handleInput(bot, menu, msg));
    //#endregion

  }

  private async cancelWorkflow(chatId: number, menu: BotMenu): Promise<void> {
    this.meditations.cancel(chatId);
    this.videos.cancel(chatId);
    const active = await this.convoService.exists(chatId);
    await this.botUtils.deleteUserData(chatId);
    await menu.send(chatId, active ? 'Tarefa cancelada.' : 'Não tens nenhuma tarefa em curso.', [ [ menuButton('Voltar ao menu', 'pt_menu') ] ]);
  }

  private async handlePrivateUpdate(update: PrivateChatUpdate, reply: ReplyQueue, menu: BotMenu,
                                    next: () => void | Promise<void>, checkButton?: () => boolean): Promise<void> {
    const sender = privateSender(update);
    if (!sender) {
      reply.text(`Only available to users...`);
      return;
    }

    // Botgram dispatches messages and callback queries independently.
    const chatId = update.chat.id;
    await this.inChat(chatId, async () => {
      try {
        if (checkButton && !checkButton()) return;
        const admission = await this.listsService.admission(sender.id);
        if (admission !== 'allowed' && await this.convoService.exists(chatId)) {
          this.meditations.cancel(chatId);
          this.videos.cancel(chatId);
          await this.botUtils.deleteUserData(chatId);
        }
        if (admission === 'blocked') {
          reply.text(`You're blacklisted \u{1F620}`);
          return;
        }

        if (config.runningEnv === 'development' && !this.listsService.isAdmin(update)) {
          const displayName = sender.username ? `@${ sender.username }` : String(sender.id);
          await this.botUtils.sendMessage(this.botUtils.adminChatId, `${ displayName } tried to use the bot while in development.`);
        }
        if (admission === 'development') {
          reply.text(`Our beautiful devs are developing the bot at the moment. Please don't send messages. If using it is urgent, text @tovawr`);
          return;
        }

        await this.inRequestService.addInRequest({ id: sender.id, username: sender.username });
        await next();
      } catch (e) {
        if (!(e instanceof BotError)) {
          reply.text(`An error happened.`);
          console.error(e.name, e.message);
        } else {
          this.botUtils.textHideLinks(reply, e.message);
        }
      } finally {
        await menu.retireEndedWorkflow(chatId, this.convoService);
      }
    });
  }

  private async inChat(chatId: number, work: () => Promise<void>): Promise<void> {
    const previous = this.pendingByChat.get(chatId) ?? Promise.resolve();
    const pending = previous.then(work, work);
    this.pendingByChat.set(chatId, pending);
    try {
      await pending;
    } finally {
      if (this.pendingByChat.get(chatId) === pending) this.pendingByChat.delete(chatId);
    }
  }
}
