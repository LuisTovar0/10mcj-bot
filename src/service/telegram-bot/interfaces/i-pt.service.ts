import type { BotMenu, RegisterMenuAction } from "../bot-menu";
import { ReplyQueue } from "../types/botgram";
import { messageAudio, messageText } from "../types/model";

export default interface IPtService {

  registerCommands(menu: BotMenu, registerMenuAction: RegisterMenuAction): void;

  handleAudio(msg: messageAudio, reply: ReplyQueue, menu: BotMenu): Promise<void>;

  handleText(msg: messageText, reply: ReplyQueue, menu: BotMenu): Promise<void>;

  isPtCommand(command?: string): boolean;

}
