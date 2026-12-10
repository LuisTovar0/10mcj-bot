import { Inject, Service } from "typedi";
import config from "../../../config";
import IBlacklistRepo from "../../../persistence/repos/interfaces/i-blacklist.repo";
import IListRepo from "../../../persistence/repos/interfaces/i-list.repo";
import IWhitelistRepo from "../../../persistence/repos/interfaces/i-whitelist.repo";
import type { RegisterCommand } from "../bot-commands";
import BotError from "../bot-error";
import IBotUtilsService from "../interfaces/i-bot-utils.service";
import IListsService from "../interfaces/i-lists.service";
import { parseTelegramUserId, type PrivateChatUpdate, privateSender } from "../telegram-user-id";
import { messageCommand } from "../types/model";

@Service()
export default class ListsService implements IListsService {

  constructor(
      @Inject(config.deps.repo.whitelist.name) private whitelistRepo: IWhitelistRepo,
      @Inject(config.deps.repo.blacklist.name) private blacklistRepo: IBlacklistRepo,
      @Inject(config.deps.service.botUtils.name) private botUtils: IBotUtilsService,
  ) {}

  isAdmin(msg: PrivateChatUpdate): boolean {
    return privateSender(msg)?.id === this.botUtils.adminChatId;
  }

  private async isApproved(userId: number): Promise<boolean> {
    return userId === this.botUtils.adminChatId || await this.whitelistRepo.contains(userId);
  }

  async admission(userId: number): Promise<'allowed' | 'blocked' | 'development'> {
    if (await this.blacklistRepo.contains(userId)) return 'blocked';
    if (config.runningEnv !== 'development' || await this.isApproved(userId)) return 'allowed';
    return 'development';
  }

  async canEditUser(userId: number): Promise<boolean> {
    return !(await this.blacklistRepo.contains(userId)) && await this.isApproved(userId);
  }

  async canEdit(msg: PrivateChatUpdate): Promise<boolean> {
    const sender = privateSender(msg);
    return !!sender && await this.canEditUser(sender.id);
  }

  async ensureEditor(msg: PrivateChatUpdate, activeWorkflow = false): Promise<void> {
    if (await this.canEdit(msg)) return;
    if (activeWorkflow) await this.botUtils.deleteUserData(msg.chat.id);
    throw new BotError('Only approved editors can use this command.');
  }

  registerCommands(registerCommand: RegisterCommand): void {
    this.registerList(registerCommand, 'whitelist', this.whitelistRepo);
    this.registerList(registerCommand, 'blacklist', this.blacklistRepo);
  }

  private registerList(registerCommand: RegisterCommand, name: 'whitelist' | 'blacklist', repo: IListRepo): void {
    const ensureAdmin = (msg: messageCommand) => {
      if (!this.isAdmin(msg)) throw new BotError('Not allowed.');
    };
    const getUserId = (msg: messageCommand) => {
      const userId = parseTelegramUserId(msg.args());
      if (userId === undefined) throw new BotError(`Usage: /${ msg.command } <positive Telegram user ID>`);
      return userId;
    };

    registerCommand(`${ name }_add`, async (msg, reply) => {
      ensureAdmin(msg);
      await repo.add(getUserId(msg));
      reply.text('Done');
    });

    registerCommand(`${ name }_rm`, async (msg, reply) => {
      ensureAdmin(msg);
      const removed = await repo.remove(getUserId(msg));
      reply.text(removed ? 'Done' : 'This user ID is absent from the list.');
    });

    registerCommand(`${ name }_all`, async (msg, reply) => {
      ensureAdmin(msg);
      const ids = await repo.fullList();
      reply.text(ids.join('\n') || 'List is empty');
    });
  }

}
