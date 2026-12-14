import fs from "fs";
import { rm, writeFile } from "node:fs/promises";
import { setTimeout as delay } from "node:timers/promises";
import { Container, Service } from "typedi";
import config, { loadEnvVar } from "../../config";
import { tempFolder } from "../../config/constants";
import IBotUtilsService from "./interfaces/i-bot-utils.service";
import IConvoMemoryService from "./interfaces/i-convo-memory.service";
import { TelegramChatUnavailable, TelegramRejection } from "./telegram-rejection";
import { parseTelegramUserId } from "./telegram-user-id";
import { Bot, ReplyQueue } from "./types/botgram";

import { FileLike } from "./types/model";

const unavailableChatDescriptions = new Set([
  "Bad Request: chat not found",
  "Forbidden: bot was blocked by the user",
  "Forbidden: bot can't initiate conversation with a user",
]);

// Only retry errors that precede an HTTP connection. A reset or lost response can mean Telegram already sent the file.
const connectionFailures = new Set(["ECONNREFUSED", "ENETUNREACH", "EHOSTUNREACH", "EAI_AGAIN", "ENOTFOUND"]);

async function telegramRequest(url: URL, method: string, options: RequestInit, signal?: AbortSignal) {
  const upload = options.body instanceof FormData && (method === "sendAudio" || method === "sendPhoto");
  for (let attempt = 0; ; attempt++) {
    try {
      // Avoid reusing an idle socket for a multipart upload that cannot safely be replayed.
      return await fetch(url, { ...options, signal, ...(upload && { keepalive: false }) });
    } catch (error) {
      const disconnected = connectionFailures.has(error?.code);
      if (upload && !attempt && disconnected && !signal?.aborted) {
        await delay(500, undefined, { signal });
        continue;
      }
      // Fetch errors can include the token in the URL. Only log known transport codes.
      if (upload) {
        const code = disconnected || ["ECONNRESET", "EPIPE", "ETIMEDOUT"].includes(error?.code) ? error.code : "network error";
        console.warn(`[telegram] ${ method } upload failed (${ signal?.aborted ? "aborted" : code }).`);
      }
      throw new Error(`Telegram ${ method } request failed.`);
    }
  }
}

@Service()
export default class BotUtilsService implements IBotUtilsService {

  readonly token = loadEnvVar('botToken');
  readonly filesUrl = `https://api.telegram.org/file/bot${ this.token }`;
  readonly methodsUrl = `https://api.telegram.org/bot${ this.token }`;
  readonly adminChatId: number;

  constructor() {
    const adminChatId = parseTelegramUserId(loadEnvVar('adminChatId'));
    if (adminChatId === undefined) throw new Error('ADMIN_CHAT_ID must be a positive decimal Telegram user ID.');
    this.adminChatId = adminChatId;
  }

  async apiMethod(method: string, params: Record<string, string | number> | FormData, signal?: AbortSignal): Promise<void> {
    await this.apiResult(method, params, signal);
  }

  async apiResult(method: string, params: Record<string, string | number> | FormData, signal?: AbortSignal): Promise<unknown> {
    const url = new URL(`${ this.methodsUrl }/${ method }`);
    let options: RequestInit = {};
    if (params instanceof FormData) {
      options = { method: "POST", body: params };
    } else {
      for (const [ key, value ] of Object.entries(params)) url.searchParams.set(key, String(value));
    }
    const response = await telegramRequest(url, method, options, signal);
    const result = await response.json().catch(() => undefined) as {
      ok?: boolean; result?: unknown; description?: unknown;
    } | undefined;
    const httpFailure = `Telegram ${ method } failed with HTTP ${ response.status }.`;
    if (result?.ok === false) {
      const message = response.ok ? `Telegram ${ method } was rejected.` : httpFailure;
      const chatUnavailable = typeof result.description === "string" && unavailableChatDescriptions.has(result.description);
      if (chatUnavailable) throw new TelegramChatUnavailable(message);
      throw new TelegramRejection(message);
    }
    if (!response.ok) throw new Error(httpFailure);
    if (result?.ok !== true) throw new Error(`Telegram ${ method } returned an invalid response.`);
    console.log(`posted: /${ method }`);
    return result.result;
  }

  async sendMessage(chatId: number, message: string, signal?: AbortSignal) {
    await this.apiMethod('sendMessage', { chat_id: chatId, text: message }, signal);
  }

  notifyAdmin(message: string): void {
    void this.sendMessage(this.adminChatId, message, AbortSignal.timeout(10_000)).catch(error => {
      console.warn('[telegram] Could not notify ADMIN_CHAT_ID.', error.message);
    });
  }

  loadFile(bot: Bot, file: FileLike): Promise<Buffer> {
    return new Promise((resolve, reject) => {
      bot.fileLoad(file, (error, buffer) => {
        if (error || !buffer) reject(error ?? new Error('Telegram returned no file data.'));
        else resolve(buffer);
      });
    });
  }

  async saveFile(bot: Bot, file: FileLike, fileName: fs.PathLike): Promise<void> {
    await writeFile(fileName, await this.loadFile(bot, file));
  }

  async deleteUserData(chatId: number): Promise<void> {
    // delete audio if exists
    await rm(`${ tempFolder }/${ String(chatId) }`, { recursive: true, force: true });
    // delete tracked information
    const convoService = Container.get(config.deps.service.convoMemory.name) as IConvoMemoryService;
    await convoService.delete(chatId);
  }

  markdownHideLinks(reply: ReplyQueue, text: string): void {
    reply.sendGeneric("sendMessage",
        { text: text, parse_mode: "Markdown", disable_web_page_preview: true });
  }

  textHideLinks(reply: ReplyQueue, text: string): void {
    reply.sendGeneric("sendMessage", { text: text, disable_web_page_preview: true });
  }

}
