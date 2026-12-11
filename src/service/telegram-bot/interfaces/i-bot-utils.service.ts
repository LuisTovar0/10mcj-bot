import fs from "fs";

import { Bot, ReplyQueue } from "../types/botgram";
import { FileLike } from "../types/model";

export default interface IBotUtilsService {
  token: string;
  methodsUrl: string;
  filesUrl: string;
  adminChatId: number;

  apiMethod(method: string, params: Record<string, string | number> | FormData, signal?: AbortSignal): Promise<void>;
  apiResult(method: string, params: Record<string, string | number> | FormData, signal?: AbortSignal): Promise<unknown>;

  sendMessage(chatId: number, message: string, signal?: AbortSignal): Promise<void>;

  notifyAdmin(message: string): void;

  markdownHideLinks(reply: ReplyQueue, text: string): void;

  textHideLinks(reply: ReplyQueue, text: string): void;

  deleteUserData(chatId: number): Promise<void>;

  loadFile(bot: Bot, file: FileLike): Promise<Buffer>;

  saveFile(bot: Bot, file: FileLike, fileName: fs.PathLike): Promise<void>;
}
