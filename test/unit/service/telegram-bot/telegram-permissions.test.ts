import { createCanvas } from "canvas";
import { imageSize } from "image-size";
import { after, afterEach, before, beforeEach, describe, it } from "mocha";
import moment from "moment";
import assert from "node:assert/strict";
import type { ReadStream } from "node:fs";
import { mkdir, readFile, rm, rmdir, stat, truncate, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import { setImmediate, setTimeout as delay } from "node:timers/promises";
import { Container } from "typedi";
import { filesFolder, tempFolder } from "../../../../src/config/constants";
import InRequest from "../../../../src/domain/in-request";
import SimpleUser, { type ThumbnailBackground } from "../../../../src/domain/simple-user";
import type { ThumbnailStyle } from "../../../../src/domain/thumbnail-style";
import type {
  default as IMediaQuotaRepo, MediaReservation,
} from "../../../../src/persistence/repos/interfaces/i-media-quota.repo";
import ListLocalRepo from "../../../../src/persistence/repos/local/list.local.repo";
import type IInRequestService from "../../../../src/service/interfaces/i-in-request.service";
import type ISimpleUserService from "../../../../src/service/interfaces/i-simple-user.service";
import type IVideoService from "../../../../src/service/interfaces/i-video.service";
import { VideoInputError } from "../../../../src/service/interfaces/i-video.service";
import { mediaDirectory, TagSuggestions } from "../../../../src/service/meditations/media";
import { displayDate, lisbonDay } from "../../../../src/service/meditations/meditation";
import { MeditationSite } from "../../../../src/service/meditations/site";
import { MeditationWorkflows } from "../../../../src/service/meditations/workflows";
import { YoutubeCatalog } from "../../../../src/service/meditations/youtube";
import LocalConvoMemoryService from "../../../../src/service/telegram-bot/local-convo-memory.service";
import { TelegramChatUnavailable } from "../../../../src/service/telegram-bot/telegram-rejection";
import { parseTelegramUserId } from "../../../../src/service/telegram-bot/telegram-user-id";
import { getFullInfo, theDate } from "../../../../src/service/telegram-bot/text-formatting.service";
import type { Bot } from "../../../../src/service/telegram-bot/types/botgram";
import type { InlineKeyboardButton } from "../../../../src/service/telegram-bot/types/model";
import type AiThumbnailService from "../../../../src/service/thumbnail/ai-thumbnail.service";
import { telegramDownloadLimitBytes, uploadLimitBytes, uploadTooLarge } from "../../../../src/service/media-limits";

const adminId = 9000000401;
const editorId = 9000000402;
const visitorId = 9000000403;
const text = "https://youtu.be/example\n\n▶ Meditation";
const audio = { audio: { file_id: "audio", duration: 1 } };
const photo = { photo: [ { file_id: "photo", width: 100, height: 100 } ] };
const audioPath = `${ tempFolder }/${ editorId }`;

class TestList extends ListLocalRepo {}

class TestQuotaRepo implements IMediaQuotaRepo {
  private readonly holds = new Map<string, {
    key: string; state: 'reserved' | 'uploading' | 'delivered'; leaseUntil: Date
  }>();
  fail = false;

  async reserve({ key, id }: MediaReservation, now: Date, leaseUntil: Date, limit: number): Promise<boolean> {
    if (this.fail) throw new Error('Database unavailable');
    for (const [ token, slot ] of this.holds) {
      if (slot.state === 'reserved' && slot.leaseUntil <= now) this.holds.delete(token);
    }
    if ([ ...this.holds.values() ].filter(slot => slot.key === key).length >= limit) return false;
    this.holds.set(id, { key, state: 'reserved', leaseUntil });
    return true;
  }

  async beginUpload({ id }: MediaReservation, now: Date): Promise<boolean> {
    const slot = this.holds.get(id);
    if (slot?.state !== 'reserved' || slot.leaseUntil <= now) return false;
    slot.state = 'uploading';
    return true;
  }

  async complete({ id }: MediaReservation): Promise<void> {
    const slot = this.holds.get(id);
    if (slot?.state === 'uploading') slot.state = 'delivered';
  }

  async release({ id }: MediaReservation, state: 'reserved' | 'uploading'): Promise<void> {
    if (this.holds.get(id)?.state === state) this.holds.delete(id);
  }

  count(userId: number, kind: 'image' | 'video', state?: 'reserved' | 'uploading' | 'delivered') {
    return [ ...this.holds.values() ].filter(slot =>
        slot.key.startsWith(`${ userId }:${ kind }:`) && (!state || slot.state === state)).length;
  }
}

interface TestBot extends Bot {
  processMessage(message: object): Promise<void>;
}

describe("Telegram user IDs", () => {
  it("accepts positive decimal IDs through Telegram's 52-bit limit", () => {
    assert.equal(parseTelegramUserId("1"), 1);
    assert.equal(parseTelegramUserId(" 00042 "), 42);
    assert.equal(parseTelegramUserId("4503599627370495"), 4503599627370495);
  });

  it("rejects missing, non-decimal, zero, multiple and out-of-range IDs", () => {
    for (const value of [ "", "0", "-1", "+1", "1.5", "1e3", "0x10", "@name",
      "12 34", "12\n34", "4503599627370496", "9007199254740993" ]) {
      assert.equal(parseTelegramUserId(value), undefined, value);
    }
  });
});

describe("Telegram permissions through Botgram", () => {
  let config: typeof import("../../../../src/config").default;
  let BotUtilsService: typeof import("../../../../src/service/telegram-bot/bot-utils.service").default;
  let BotService: typeof import("../../../../src/service/telegram-bot/bot.service").default;
  let ListsService: typeof import("../../../../src/service/telegram-bot/commands/lists.service").default;
  let PtService: typeof import("../../../../src/service/telegram-bot/commands/pt.service").default;
  let ThumbnailCommands: typeof import("../../../../src/service/telegram-bot/commands/images/thumbnail.commands").default;
  let MediaQuota: typeof import("../../../../src/service/telegram-bot/media-quota").default;
  const botgram: (token: string, options: { autodetect: boolean }) => TestBot = require("botgram");
  const testEnv = {
    RUNNING_ENV: "test", DB_TYPE: "mongodb", BOT_TOKEN: "test-token", ADMIN_CHAT_ID: String(adminId),
    CHANNEL: "test_channel",
    MEDITATIONS_URL: "https://meditations.example.invalid", MEDITATIONS_USERNAME: "fixture-editor",
    MEDITATIONS_PASSWORD: "fixture-password",
  };
  const previousEnv = new Map(Object.keys(testEnv).map(key => [ key, process.env[key] ]));
  const originalFetch = globalThis.fetch;
  let originalRunningEnv: string;
  let memory: LocalConvoMemoryService;
  let whitelist: TestList;
  let blacklist: TestList;
  let bot: TestBot;
  let botService: InstanceType<typeof BotService>;
  let replies: string[];
  let keyboard: InlineKeyboardButton[][] | undefined;
  let messageId: number;
  let keyboardMessageId: number;
  let menuEdits: { method: string; messageId: number }[];
  let missingNextEdit: boolean;
  let keyboardEdits: { chat_id: number; message_id: number; reply_markup: { inline_keyboard: unknown[] } }[];
  let rejectKeyboardEdits: boolean;
  let rejectNextPrompt: boolean;
  let callbackAnswers: { callback_query_id: string; text?: string; show_alert?: boolean }[];
  let updateId: number;
  let activity: { id: number, username?: string }[];
  let notifications: string[];
  let adminDeliveryFails: boolean;
  let downloadedFiles: string[];
  let telegramMethods: string[];
  let telegramUploads: Awaited<ReturnType<Request["formData"]>>[];
  let reviewPhotos: { chatId: number; photo: Buffer; caption?: string }[];
  let quotaRepo: TestQuotaRepo;
  let currentTime: Date;
  let registerBot: (channel: string | null) => void;
  let renderer: IVideoService;
  let media: import("../../../../src/service/mini-app-media/media").MiniAppMedia;
  let videoOutput: string | undefined;
  let failUpload: boolean;
  let loseUploadResponse: boolean;
  let ai: Pick<AiThumbnailService, 'state' | 'start'>;
  let aiRequests: Parameters<AiThumbnailService['start']>[0][];
  let nextUpload: Promise<void>;
  let legacyBackgrounds: Map<number, string>;
  let savedBackgrounds: Map<number, ThumbnailBackground>;
  let savedStyles: Map<number, ThumbnailStyle>;
  let writePreferences: ISimpleUserService['saveThumbnailPreferences'];
  let gallery: Map<string, Buffer>;
  let unavailableFiles: Set<string>;
  let downloadFile: (id: string) => Promise<Response>;
  const retiredGalleryCommands = [ 'images', 'img_add', 'img_choose', 'chosen_img' ];
  const galleryPhoto = Buffer.from('selected gallery photo');
  const uploadedBackground = Buffer.from('photo bytes');
  let tempFolderCreated: boolean;

  function mockFetch(handler: (request: Request) => Promise<Response>) {
    globalThis.fetch = Object.assign(
        (input: string | URL | Request, options?: RequestInit) => {
          const request = input instanceof Request ? new Request(input, options) : new Request(String(input), options);
          return handler(request);
        },
        { preconnect: originalFetch.preconnect },
    );
  }

  before(async () => {
    Object.assign(process.env, testEnv);
    config = require("../../../../src/config").default;
    originalRunningEnv = config.runningEnv;
    BotUtilsService = require("../../../../src/service/telegram-bot/bot-utils.service").default;
    BotService = require("../../../../src/service/telegram-bot/bot.service").default;
    ListsService = require("../../../../src/service/telegram-bot/commands/lists.service").default;
    PtService = require("../../../../src/service/telegram-bot/commands/pt.service").default;
    ThumbnailCommands = require("../../../../src/service/telegram-bot/commands/images/thumbnail.commands").default;
    MediaQuota = require("../../../../src/service/telegram-bot/media-quota").default;
    tempFolderCreated = !!(await mkdir(tempFolder, { recursive: true }));
  });

  after(async () => {
    if (tempFolderCreated) await rmdir(tempFolder);
    config.runningEnv = originalRunningEnv;
    for (const [ key, value ] of previousEnv) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });

  beforeEach(() => {
    config.runningEnv = "production";
    memory = new LocalConvoMemoryService();
    whitelist = new TestList();
    blacklist = new TestList();
    replies = [];
    keyboard = undefined;
    messageId = 1;
    keyboardMessageId = 1;
    menuEdits = [];
    missingNextEdit = false;
    keyboardEdits = [];
    rejectKeyboardEdits = false;
    rejectNextPrompt = false;
    callbackAnswers = [];
    updateId = 0;
    activity = [];
    notifications = [];
    downloadedFiles = [];
    telegramMethods = [];
    telegramUploads = [];
    reviewPhotos = [];
    quotaRepo = new TestQuotaRepo();
    currentTime = new Date('2026-07-14T16:00:00Z');
    const quota = new MediaQuota(quotaRepo, () => currentTime);
    videoOutput = undefined;
    renderer = {
      async createVideo(audio, image, output) {
        videoOutput = output;
        assert.equal(await readFile(audio, 'utf8'), 'audio bytes');
        assert.deepEqual(await readFile(image), uploadedBackground);
        await writeFile(output, 'test video');
        return 12.345;
      },
    };
    failUpload = false;
    loseUploadResponse = false;
    aiRequests = [];
    legacyBackgrounds = new Map();
    savedBackgrounds = new Map();
    savedStyles = new Map();
    writePreferences = async (id, background, style) => {
      savedBackgrounds.set(id, background);
      if (style) savedStyles.set(id, style);
    };
    gallery = new Map([ [ 'gallery', galleryPhoto ] ]);
    unavailableFiles = new Set();
    downloadFile = async id => new Response(id === 'photo' ? new Uint8Array(uploadedBackground) : id + ' bytes');
    ai = {
      state: 'enabled',
      start(request) {
        aiRequests.push(request);
        return {
          status: 'started', result: request.acknowledge().then(() => {
            return { status: 'ready', png: Buffer.from('ai-thumbnail'), quality: 'below-target' };
          }),
        };
      },
    };
    let uploaded!: () => void;
    nextUpload = new Promise<void>(resolve => { uploaded = resolve; });
    Container.set(config.deps.service.convoMemory.name, memory);

    const botUtils = new BotUtilsService();
    adminDeliveryFails = false;
    botUtils.sendMessage = async (chatId, message) => {
      notifications.push(message);
      if (adminDeliveryFails && chatId === adminId) throw new Error('Bad Request: chat not found');
    };
    const requests = {
      async addInRequest(user: typeof activity[number]) {
        activity.push(user);
        return InRequest.create(new SimpleUser(user), Date.now());
      },
      async getLastWeekRequests() { return [ { user: "editor", requests: 2 } ]; },
    } as IInRequestService;
    const lists = new ListsService(whitelist, blacklist, botUtils);
    const { CoverPreferences }: typeof import("../../../../src/service/thumbnail/cover-preferences") = require("../../../../src/service/thumbnail/cover-preferences");
    const uploadedPhotos = new Map<number, Buffer>();
    const preferences = new CoverPreferences({
      async getById(id) {
        const file = gallery.get(id);
        return file ? { domainId: id, file: { domainId: id, file, id } } : null;
      },
    }, {
      async getUserById(id) {
        return new SimpleUser({
          id, chosenPhotoId: legacyBackgrounds.get(id), lastThumbnailBackground: savedBackgrounds.get(id),
          lastAiThumbnailStyle: savedStyles.get(id),
        });
      },
      async saveThumbnailPreferences(id, background, style, uploaded) {
        await writePreferences(id, background, style);
        if (uploaded) uploadedPhotos.set(id, uploaded);
      },
      async uploadedBackground(id, hash) {
        const source = savedBackgrounds.get(id);
        return source?.kind === 'uploaded' && source.id === hash ? uploadedPhotos.get(id) : undefined;
      },
    } as ISimpleUserService);
    const images = new ThumbnailCommands(lists, memory, preferences, botUtils, ai, quota);
    const { MiniAppMedia }: typeof import("../../../../src/service/mini-app-media/media") = require("../../../../src/service/mini-app-media/media");
    media = new MiniAppMedia(preferences, ai, renderer, quota, botUtils);

    bot = botgram(testEnv.BOT_TOKEN, { autodetect: false });
    bot.stop();
    bot.callMethod = (method, parameters, callback) => {
      if (method === "answerCallbackQuery") {
        callbackAnswers.push(parameters as typeof callbackAnswers[number]);
        queueMicrotask(() => callback(null, true));
        return;
      }
      if (method === "editMessageReplyMarkup") {
        keyboardEdits.push(parameters as typeof keyboardEdits[number]);
        queueMicrotask(() => callback(rejectKeyboardEdits ? {
          req: {
            method, parameters: [ parameters ], stack: "",
          },
        } : null));
        return;
      }
      const payload = parameters as {
        text?: string; caption?: string; photo?: Buffer; chat_id: number; message_id?: number;
        media?: { type: string; media: string; caption: string }; background?: Buffer;
        reply_markup?: { inline_keyboard: InlineKeyboardButton[][] };
      };
      if (payload.reply_markup && rejectNextPrompt) {
        rejectNextPrompt = false;
        const error = Object.assign(new Error('Test prompt delivery failed'), {
          req: {
            method, parameters: [ parameters ], stack: '',
          },
        });
        queueMicrotask(() => callback(error));
        return;
      }
      if (payload.message_id !== undefined) {
        menuEdits.push({ method, messageId: payload.message_id });
        if (missingNextEdit) {
          missingNextEdit = false;
          const error = Object.assign(new Error('Bad Request: message to edit not found'), {
            req: { method, parameters: [ parameters ], stack: '' },
          });
          queueMicrotask(() => callback(error));
          return;
        }
      }
      if (method === 'editMessageMedia') {
        assert.equal(payload.media?.type, 'photo');
        assert.equal(payload.media.media, 'attach://background');
        assert.ok(Buffer.isBuffer(payload.background));
        reviewPhotos.push({
          chatId: payload.chat_id, photo: Buffer.from(payload.background), caption: payload.media.caption,
        });
      } else if (method === 'sendPhoto') {
        assert.ok(Buffer.isBuffer(payload.photo));
        reviewPhotos.push({ chatId: payload.chat_id, photo: Buffer.from(payload.photo), caption: payload.caption });
      }
      replies.push(payload.media?.caption ?? payload.caption ?? payload.text ?? 'Media');
      keyboard = payload.reply_markup?.inline_keyboard;
      const sentId = payload.message_id ?? ++messageId;
      keyboardMessageId = sentId;
      const respond = () => callback(null, {
        message_id: sentId,
        date: 1,
        chat: { id: payload.chat_id, type: "private", first_name: "Test" },
        from: { id: 100, first_name: "Bot" },
        ...(method === 'sendPhoto'
            ? { ...structuredClone(photo), caption: payload.caption }
            : { text: payload.text ?? 'Media' }),
      });
      if (method === "sendAudio") {
        telegramMethods.push(method);
        const { audio: stream } = parameters as { audio: ReadStream };
        stream.on("error", callback);
        stream.on("end", respond);
        stream.resume();
      } else {
        queueMicrotask(respond);
      }
    };
    mockFetch(async request => {
      const url = new URL(request.url);
      assert.equal(url.origin, "https://api.telegram.org");
      if (url.pathname.endsWith('/getFile')) {
        const id = (await request.formData()).get('file_id');
        downloadedFiles.push(String(id));
        if (unavailableFiles.has(String(id))) return Response.json({ ok: false }, { status: 400 });
        return Response.json({ ok: true, result: { file_path: id } });
      }
      if (url.pathname.startsWith('/file/')) return downloadFile(url.pathname.split('/').at(-1)!);
      assert.equal(request.method, "POST");
      telegramMethods.push(url.pathname.split("/").at(-1)!);
      telegramUploads.push(await request.formData());
      uploaded();
      if (loseUploadResponse) throw new Error('Lost Telegram response');
      return Response.json({ ok: !failUpload });
    });

    registerBot = (channel) => {
      const previousChannel = process.env.CHANNEL;
      if (channel === null) delete process.env.CHANNEL;
      else process.env.CHANNEL = channel;
      const pt = new PtService(memory, botUtils, lists);
      if (previousChannel === undefined) delete process.env.CHANNEL;
      else process.env.CHANNEL = previousChannel;
      botService = new BotService(requests, botUtils, memory, lists, pt, images, renderer, quota);
      botService.registerCommands(bot);
    };
    registerBot(testEnv.CHANNEL);
  });

  afterEach(async () => {
    Container.remove(config.deps.service.convoMemory.name);
    globalThis.fetch = originalFetch;
    await rm(audioPath, { force: true });
  });

  function send(id: number, input: object | string, username?: string, chatId = id) {
    return bot.processMessage({
      message_id: 1,
      date: 1,
      chat: { id: chatId, type: "private", first_name: "Test" },
      from: { id, first_name: "Test", username },
      ...(typeof input === "string" ? { text: input } : structuredClone(input)),
    });
  }

  function press(id: number, button: { data: string; messageId: number }, {
    chatId = id, type = "private", inaccessible = false,
  } = {}): Promise<void> {
    updateId++;
    const update = {
      update_id: updateId,
      callback_query: {
        id: String(updateId),
        from: { id, first_name: "Test" },
        data: button.data,
        message: {
          message_id: button.messageId,
          date: inaccessible ? 0 : 1,
          chat: { id: chatId, type, first_name: "Test", title: "Test" },
          ...(inaccessible ? {} : { from: { id: 100, first_name: "Bot" }, text: "Menu" }),
        },
      },
    };
    return bot.processUpdate(update);
  }

  function button(label: string) {
    const data = keyboard?.flat().find(key => key.text === label)?.callback_data;
    assert.ok(data, `Expected a button labeled ${ label }`);
    assert.ok(Buffer.byteLength(data) <= 64);
    return { data, messageId: keyboardMessageId };
  }

  async function eventually(check: () => boolean | Promise<boolean>) {
    const deadline = Date.now() + 1500;
    while (!await check()) {
      assert.ok(Date.now() < deadline, 'Timed out waiting for the background job');
      await delay(5);
    }
  }

  async function videoCleaned() {
    return videoOutput !== undefined && !(await stat(dirname(videoOutput)).catch(() => undefined));
  }

  it('completes bot startup when Telegram rejects the admin notification', async () => {
    const prototype: TestBot = botgram.prototype;
    const autodetect = prototype.autodetect;
    prototype.autodetect = function (this: TestBot) { this.stop(); };
    adminDeliveryFails = true;
    try {
      await botService.run();
      assert.deepEqual(notifications, [ 'Bot is running in production' ]);
    } finally {
      await setImmediate();
      prototype.autodetect = autodetect;
    }
  });

  it('sets the default Telegram Mini App button only when an HTTPS URL is configured', async () => {
    const { configureMiniAppButton } = require('../../../../src/service/telegram-bot/bot.service') as
        typeof import('../../../../src/service/telegram-bot/bot.service');
    const api = new BotUtilsService();
    await configureMiniAppButton(api);
    await assert.rejects(configureMiniAppButton(api, 'http://example.test/mini-app'), /HTTPS/);
    assert.deepEqual(telegramMethods, []);
    const url = 'https://example.test/mini-app';
    await configureMiniAppButton(api, url);
    assert.deepEqual(telegramMethods, [ 'setChatMenuButton' ]);
    assert.equal(telegramUploads[0].has('chat_id'), false);
    assert.deepEqual(JSON.parse(String(telegramUploads[0].get('menu_button'))), {
      type: 'web_app', text: 'Abrir', web_app: { url },
    });
  });

  it('restricts the meditations menu and rechecks access on navigation, uploads and confirmation', async () => {
    await send(visitorId, '/pt_meditacoes');
    assert.match(replies.at(-1)!, /approved editors/);
    await send(adminId, '/pt_meditacoes');
    assert.ok(button('Obter meditação'));
    await send(adminId, '/cancel');
    assert.equal(await memory.exists(adminId), false);

    await whitelist.add(editorId);
    await send(editorId, '/pt_meditacoes');
    const get = button('Obter meditação');
    await whitelist.remove(editorId);
    await press(editorId, get);
    assert.equal(await memory.exists(editorId), false);

    await whitelist.add(editorId);
    await send(editorId, '/pt_meditacoes');
    await press(editorId, button('Alterar imagem'));
    const record = { date: '2031-02-01', id: '1', title: 'Título', author: 'Autor' };
    await memory.setData(editorId, { meditation: { step: 'photo', page: 0, date: record.date, record } });
    await whitelist.remove(editorId);
    await send(editorId, photo);
    assert.equal(await memory.exists(editorId), false);
    assert.deepEqual(downloadedFiles, []);

    await whitelist.add(editorId);
    await send(editorId, '/pt_meditacoes');
    await memory.setData(editorId, {
      meditation: {
        step: 'imageReview', page: 0, record, date: record.date, file: 'photo',
      },
    });
    await send(editorId, 'review');
    const confirm = button('Confirmar');
    await whitelist.remove(editorId);
    await press(editorId, confirm);
    await press(editorId, confirm);
    assert.equal(await memory.exists(editorId), false);
    assert.deepEqual(downloadedFiles, []);
    assert.ok(callbackAnswers.at(-1)?.show_alert);
  });

  it('submits a meditation image confirmation once when its keyboard button is tapped twice', async () => {
    const replaceImage = MeditationSite.prototype.replaceImage;
    let submissions = 0;
    MeditationSite.prototype.replaceImage = async (_record, _image, authorize) => {
      await authorize();
      submissions++;
    };
    try {
      await whitelist.add(editorId);
      await send(editorId, '/pt_meditacoes');
      const record = { date: '2031-02-01', id: '1', title: 'Título', author: 'Autor' };
      await memory.setData(editorId, {
        meditation: { step: 'imageReview', page: 0, record, date: record.date, file: 'photo' },
      });
      await send(editorId, 'review');
      const confirm = button('Confirmar');
      await Promise.all([ press(editorId, confirm), press(editorId, confirm) ]);
      assert.equal(submissions, 1);
      assert.deepEqual(downloadedFiles, [ 'photo' ]);
      assert.equal(await memory.exists(editorId), false);
      assert.ok(callbackAnswers.at(-1)?.show_alert);
    } finally {
      MeditationSite.prototype.replaceImage = replaceImage;
    }
  });

  it('lists general and meditation commands by permission and preserves the AI draft buttons', async () => {
    const listed = (name: string) => new RegExp(`(?:^|[ ,])/${ name }(?: |,|$)`, 'm');
    const localized = (reply: string) => reply.match(/\/(?:pt|en|fr|es|de)_\w+/g) ?? [];
    const editorLocalizedCommands = [
      '/pt_menu',
      '/pt_testar', '/pt_enviar', '/pt_meditacoes', '/pt_med_list', '/pt_med_get', '/pt_med_suggest',
      '/pt_med_image', '/pt_med_publish', '/pt_med_tomorrow', '/pt_med_previous', '/pt_med_next', '/pt_med_confirm',
    ];
    await send(visitorId, '/pt');
    const visitorCommands = replies.at(-1)!;
    for (const name of [ 'pt', 'pt_menu', 'start', 'cancel', 'mystatus', 'en', 'fr', 'es', 'de' ]) {
      assert.match(visitorCommands, listed(name));
    }
    for (const name of [ 'info', 'help', 'info_pt', 'menu', 'video', 'report', 'blacklist_all', 'debug', ...retiredGalleryCommands ]) {
      assert.doesNotMatch(visitorCommands, listed(name));
    }
    assert.deepEqual(localized(visitorCommands), [ '/pt_menu', '/pt_testar' ]);
    assert.match(visitorCommands, /ainda por implementar/);

    await whitelist.add(editorId);
    await send(editorId, '/pt_img_ai Uma capa');
    const create = button('CRIAR IMAGEM');
    const draft = await memory.wholeConvo(editorId);
    await send(editorId, '/pt');
    const editorCommands = replies.at(-1)!;
    assert.match(editorCommands, listed('cancel'));
    assert.deepEqual(localized(editorCommands), editorLocalizedCommands);
    assert.doesNotMatch(editorCommands, listed('report'));
    for (const name of retiredGalleryCommands) assert.doesNotMatch(editorCommands, listed(name));
    assert.equal(await memory.wholeConvo(editorId), draft);
    await press(editorId, create);
    await nextUpload;
    assert.equal(aiRequests.length, 1);

    config.runningEnv = 'development';
    await send(adminId, '/pt');
    const adminCommands = replies.at(-1)!;
    for (const name of [ 'report', 'whitelist_add', 'blacklist_all', 'debug' ]) {
      assert.match(adminCommands, listed(name));
    }
    assert.deepEqual(localized(adminCommands), editorLocalizedCommands);
    await blacklist.add(editorId);
    await send(editorId, '/pt');
    assert.match(replies.at(-1)!, /blacklisted/);
  });

  it('opens the meditation publisher directly from the private editor menu', async () => {
    const previous = process.env.MINI_APP_URL;
    process.env.MINI_APP_URL = 'https://bot.example.test/mini-app';
    try {
      await whitelist.add(editorId);
      await send(editorId, '/pt_meditacoes');
      const publish = keyboard?.flat().find(item => item.text === 'Publicar meditação');
      assert.deepEqual(publish, {
        text: 'Publicar meditação', web_app: { url: 'https://bot.example.test/mini-app?view=publicar' },
      });
    } finally {
      if (previous === undefined) delete process.env.MINI_APP_URL;
      else process.env.MINI_APP_URL = previous;
    }
  });

  it('lets editors suggest emojis from a meditation title and MP3 without site credentials', async () => {
    const workflows = MeditationWorkflows.prototype;
    const transcriptEnabled = Object.getOwnPropertyDescriptor(workflows, 'transcriptEnabled')!;
    const textEnabled = Object.getOwnPropertyDescriptor(workflows, 'textEnabled')!;
    const { transcript, emojis } = workflows;
    const previousEnv = new Map([ 'MEDITATIONS_URL', 'MINI_APP_URL' ].map(key => [ key, process.env[key] ]));
    const calls: string[][] = [];
    const options = [ '🙏🕊️', '🌿📖', '❤️🌅🤲', '💡🎧🌱🫶', '🕯️🤫' ];
    const sent: { text: string; reply_markup?: { inline_keyboard: InlineKeyboardButton[][] } }[] = [];
    try {
      for (const key of previousEnv.keys()) delete process.env[key];
      Object.defineProperty(workflows, 'transcriptEnabled', { ...transcriptEnabled, get: () => true });
      Object.defineProperty(workflows, 'textEnabled', { ...textEnabled, get: () => true });
      workflows.transcript = async audio => {
        calls.push([ await audio.text() ]);
        return 'Transcrição da meditação';
      };
      workflows.emojis = async (title, transcript) => {
        calls.push([ title, transcript ]);
        return options;
      };
      const withEmojiSuggestions = botgram(testEnv.BOT_TOKEN, { autodetect: false });
      withEmojiSuggestions.stop();
      const callMethod = bot.callMethod;
      withEmojiSuggestions.callMethod = (method, parameters, callback) => {
        if (method === 'sendMessage') sent.push(parameters as typeof sent[number]);
        callMethod(method, parameters, callback);
      };
      bot = withEmojiSuggestions;
      registerBot(testEnv.CHANNEL);

      await send(visitorId, '/pt');
      assert.doesNotMatch(replies.at(-1)!, /\/pt_med_emojis\b/);
      await send(visitorId, '/pt_med_emojis');
      assert.match(replies.at(-1)!, /approved editors/);
      await whitelist.add(editorId);
      await send(editorId, '/pt');
      assert.match(replies.at(-1)!, /\/pt_med_emojis\b/);
      assert.doesNotMatch(replies.at(-1)!, /\/pt_med_publish\b/);
      await send(editorId, '/pt_meditacoes');
      await press(editorId, button('Sugerir emojis com IA'));
      assert.match(replies.at(-1)!, /Envia o título/);
      await send(editorId, '/cancel');
      assert.equal(await memory.exists(editorId), false);

      await send(editorId, '/pt_med_emojis');
      assert.match(replies.at(-1)!, /Envia o título/);
      await send(editorId, '  A verdadeira paz  ');
      assert.match(replies.at(-1)!, /MP3/);
      await send(editorId, { audio: { file_id: 'ogg', mime_type: 'audio/ogg', duration: 1 } });
      assert.match(replies.at(-1)!, /Envia um ficheiro MP3/);

      const originalDownload = downloadFile;
      downloadFile = async id => id === 'too-big'
          ? new Response('audio', { headers: { 'content-length': String(telegramDownloadLimitBytes + 1) } })
          : originalDownload(id);
      await send(editorId, { audio: { ...audio.audio, file_id: 'too-big' } });
      await eventually(() => replies.at(-1)!.includes('descarregar ficheiros até 20 MB'));
      assert.deepEqual(calls, []);

      const beforeAudio = sent.length;
      await send(editorId, audio);
      await eventually(() => replies.at(-1) === options.at(-1));
      const [ progress, ...suggestions ] = sent.slice(beforeAudio);
      assert.match(progress.text, /transcrever/);
      assert.deepEqual(suggestions.map(message => message.text), options);
      assert.ok(suggestions.slice(0, -1).every(message => !message.reply_markup));
      assert.ok(button('Meditações'));
      assert.deepEqual(downloadedFiles, [ 'too-big', 'audio' ]);
      assert.deepEqual(calls, [ [ 'audio bytes' ], [ 'A verdadeira paz', 'Transcrição da meditação' ] ]);
      assert.equal(await memory.exists(editorId), false);
    } finally {
      Object.defineProperty(workflows, 'transcriptEnabled', transcriptEnabled);
      Object.defineProperty(workflows, 'textEnabled', textEnabled);
      workflows.transcript = transcript;
      workflows.emojis = emojis;
      for (const [ key, value ] of previousEnv) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    }
  });

  it('starts meditation commands directly and preserves other active drafts', async () => {
    const upcoming = MeditationSite.prototype.upcoming;
    const findWithAssets = MeditationSite.prototype.findWithAssets;
    const choices = MeditationSite.prototype.choices;
    const audio = MeditationWorkflows.prototype.audio;
    const check = YoutubeCatalog.prototype.check;
    const enabled = Object.getOwnPropertyDescriptor(TagSuggestions.prototype, 'enabled')!;
    const previousLabel = process.env.PODCAST_LABEL;
    let requestedDate = '';
    const record = {
      date: '2031-02-01', id: '1', title: 'Título', author: 'Autor', assets: { image: true, audio: false },
    };
    MeditationSite.prototype.upcoming = async () => [ record ];
    MeditationSite.prototype.findWithAssets = async date => ({
      ...record, date, assets: { image: true, audio: date !== record.date },
    });
    MeditationSite.prototype.choices = async () => ({ authors: [], tags: [] });
    MeditationWorkflows.prototype.audio = async date => {
      requestedDate = date;
      return { title: record.title, audio: new Blob([ 'fixture MP3' ], { type: 'audio/mpeg' }) };
    };
    YoutubeCatalog.prototype.check = async records => records.map(() => true);
    Object.defineProperty(TagSuggestions.prototype, 'enabled', { ...enabled, get: () => true });
    try {
      delete process.env.PODCAST_LABEL;
      await send(visitorId, '/pt_med_get');
      assert.match(replies.at(-1)!, /approved editors/);
      await whitelist.add(editorId);

      await send(editorId, '/pt_med_get');
      assert.match(replies.at(-1)!, /Escolhe amanhã/);
      await send(editorId, '/cancel');
      await send(editorId, '/pt_med_list');
      assert.match(replies.at(-1)!, /✅ Imagem · ❌ Áudio · ✅ YouTube · ❔ Podcast/);
      process.env.PODCAST_LABEL = '  Publicação áudio  ';
      await send(editorId, '/pt_med_get');
      assert.match(replies.at(-1)!, /Escolhe amanhã/);
      assert.ok(button('Cancelar'));
      const active = await memory.wholeConvo(editorId);
      await send(editorId, '/pt_med_image');
      assert.match(replies.at(-1)!, /tarefa em curso/);
      assert.equal(await memory.wholeConvo(editorId), active);
      await send(editorId, '01/02/2031');
      assert.match(replies.at(-1)!, /01\/02\/2031 · Título · Autor\n✅ Imagem · ❌ Áudio · ✅ YouTube · ❔ Publicação áudio/);
      assert.equal(telegramMethods.includes('sendAudio'), false);

      await send(editorId, '/pt_med_image');
      assert.match(replies.at(-1)!, /DD\/MM\/AAAA/);
      await send(editorId, '/cancel');
      await send(editorId, '/pt_med_publish');
      assert.match(replies.at(-1)!, /DD\/MM\/AAAA/);
      await send(editorId, '/cancel');
      await send(editorId, '/pt_med_suggest');
      assert.match(replies.at(-1)!, /MP3/);
      await send(editorId, '/cancel');
      await send(editorId, '/pt_med_get');
      process.env.PODCAST_LABEL = '   ';
      const tomorrow = lisbonDay(new Date(), 1);
      await press(editorId, button('Amanhã · ' + displayDate(tomorrow)));
      assert.equal(requestedDate, tomorrow);
      assert.match(replies.at(-1)!, /✅ Imagem · ✅ Áudio · ✅ YouTube · ❔ Podcast/);
      assert.equal(telegramMethods.filter(method => method === 'sendAudio').length, 1);
      assert.equal(await memory.exists(editorId), false);

      await send(editorId, '/pt_img_ai Uma capa');
      await send(editorId, '/pt_med_get');
      assert.match(replies.at(-1)!, /tarefa em curso/);
      assert.equal(await memory.getCommand(editorId), 'pt_img_ai');
    } finally {
      if (previousLabel === undefined) delete process.env.PODCAST_LABEL;
      else process.env.PODCAST_LABEL = previousLabel;
      MeditationSite.prototype.upcoming = upcoming;
      MeditationSite.prototype.findWithAssets = findWithAssets;
      MeditationSite.prototype.choices = choices;
      MeditationWorkflows.prototype.audio = audio;
      YoutubeCatalog.prototype.check = check;
      Object.defineProperty(TagSuggestions.prototype, 'enabled', enabled);
    }
  });

  it('keeps thumbnail configuration on buttons', async () => {
    await whitelist.add(editorId);
    await send(editorId, '/thumbnail_date');
    assert.match(replies.at(-1)!, /Comando desconhecido/);
    await send(editorId, '/pt_img_ai Uma capa');
    await press(editorId, button('Alterar data'));
    assert.match(replies.at(-1)!, /DD\/MM\/AAAA/);
    await press(editorId, button('Voltar à revisão'));
    assert.ok(button('CRIAR IMAGEM'));
  });

  it('exposes administrative commands in the menu and asks for IDs safely', async () => {
    await send(visitorId, '/pt_menu');
    assert.ok(!keyboard?.flat().some(key => key.text === 'Adicionar editor'));
    await send(adminId, '/pt_menu');
    await press(adminId, button('Adicionar editor'));
    assert.match(replies.at(-1)!, /ID do utilizador/);
    await send(adminId, 'invalid');
    assert.match(replies.at(-1)!, /positive Telegram user ID/);
    assert.equal(await memory.exists(adminId), true);
    await send(adminId, String(editorId));
    assert.equal(await whitelist.contains(editorId), true);
    assert.equal(await memory.exists(adminId), false);

    await send(adminId, '/pt_menu');
    await press(adminId, button('Listar editores'));
    assert.match(replies.at(-1)!, new RegExp(String(editorId)));
    await send(adminId, '/pt_menu');
    await press(adminId, button('Remover editor'));
    await send(adminId, '/cancel');
    assert.equal(await whitelist.contains(editorId), true);
    assert.equal(await memory.exists(adminId), false);
  });

  it('omits unavailable channel publishing and opens the walkthrough through its command and menu button', async () => {
    const withoutChannel = botgram(testEnv.BOT_TOKEN, { autodetect: false });
    withoutChannel.stop();
    withoutChannel.callMethod = bot.callMethod;
    bot = withoutChannel;
    registerBot(null);
    await send(adminId, '/pt');
    assert.match(replies.at(-1)!, /\/pt_meditacoes\b/);
    assert.doesNotMatch(replies.at(-1)!, /\/pt_enviar\b/);
    await send(adminId, '/pt_menu');
    assert.ok(button('Pré-visualizar meditação'));
    assert.ok(!keyboard?.flat().some(key => key.text === 'Publicar meditação no canal'));
    for (const command of [ '/info', '/help', '/info_pt', '/pt_enviar', '/menu', '/video', '/meditacoes', '/med_get' ]) {
      await send(adminId, command);
      assert.match(replies.at(-1)!, /Comando desconhecido/);
    }
    await send(adminId, '/pt_info');
    assert.match(replies.at(-1)!, /Telegram e Signal/);
    assert.match(replies.at(-1)!, /\/pt_video\b/);
    assert.doesNotMatch(replies.at(-1)!, /\/pt_img\b/);
    await send(adminId, '/pt_menu');
    await press(adminId, button('Ajuda'));
    assert.match(replies.at(-1)!, /Telegram e Signal/);
  });

  it('enforces separate daily delivery quotas and retries a saved draft after Lisbon midnight', async () => {
    async function renderVideo() {
      await send(adminId, '/pt_video');
      await send(adminId, audio);
      await send(adminId, photo);
    }

    for (let count = 1; count <= 3; count++) {
      await send(adminId, '/pt_img_ai Uma capa');
      await press(adminId, button('CRIAR IMAGEM'));
      await eventually(() => quotaRepo.count(adminId, 'image', 'delivered') === count);
      await renderVideo();
      await eventually(async () => quotaRepo.count(adminId, 'video', 'delivered') === count && await videoCleaned());
    }
    await send(adminId, '/pt_img_ai Outra capa');
    await press(adminId, button('CRIAR IMAGEM'));
    assert.match(replies.at(-1)!, /3 vagas.*capas.*meia-noite/);
    assert.equal(aiRequests.length, 3);
    assert.equal(await memory.getCommand(adminId), 'pt_img_ai');
    await send(adminId, '/cancel');
    await renderVideo();
    assert.match(replies.at(-1)!, /3 vagas.*vídeos.*meia-noite/);
    assert.deepEqual(await memory.getData(adminId), { video: { audio: 'audio', photo: 'photo' } });
    assert.equal(telegramMethods.filter(method => method === 'sendVideo').length, 3);

    await whitelist.add(editorId);
    await send(editorId, '/pt_img_ai Uma capa');
    await press(editorId, button('CRIAR IMAGEM'));
    await eventually(() => quotaRepo.count(editorId, 'image', 'delivered') === 1);

    currentTime = new Date('2026-07-14T23:00:00Z');
    await send(adminId, '/pt_video');
    await eventually(() => quotaRepo.count(adminId, 'video', 'delivered') === 4);
  });

  it('keeps both drafts when the quota database is unavailable and frees a Telegram rejection', async () => {
    await send(adminId, '/pt_img_ai Uma capa');
    quotaRepo.fail = true;
    await press(adminId, button('CRIAR IMAGEM'));
    assert.match(replies.at(-1)!, /Não consegui verificar o limite diário/);
    assert.equal(await memory.getCommand(adminId), 'pt_img_ai');
    assert.equal(aiRequests.length, 0);

    quotaRepo.fail = false;
    failUpload = true;
    await press(adminId, button('CRIAR IMAGEM'));
    await eventually(() => notifications.some(notice => notice.includes('Não consegui enviar')));
    assert.equal(quotaRepo.count(adminId, 'image'), 0);
    failUpload = false;
    await send(adminId, '/pt_img_ai Outra capa');
    await press(adminId, button('CRIAR IMAGEM'));
    await eventually(() => quotaRepo.count(adminId, 'image', 'delivered') === 1);

    quotaRepo.fail = true;
    await send(adminId, '/pt_video');
    await send(adminId, audio);
    await send(adminId, photo);
    assert.match(replies.at(-1)!, /Não consegui verificar o limite diário/);
    assert.deepEqual(await memory.getData(adminId), { video: { audio: 'audio', photo: 'photo' } });
    assert.deepEqual(downloadedFiles, []);
    quotaRepo.fail = false;
    await send(adminId, '/pt_video');
    await eventually(() => quotaRepo.count(adminId, 'video', 'delivered') === 1);
    await eventually(videoCleaned);
  });

  it('holds a slot when Telegram loses the upload response', async () => {
    loseUploadResponse = true;
    await send(adminId, '/pt_img_ai Uma capa');
    await press(adminId, button('CRIAR IMAGEM'));
    await eventually(() => notifications.some(notice => notice.includes('Não consegui enviar')));
    assert.equal(quotaRepo.count(adminId, 'image', 'uploading'), 1);
    assert.equal(quotaRepo.count(adminId, 'image', 'delivered'), 0);
  });

  it("collects video file IDs in order through the editor menu and delivers a streaming MP4 privately", async () => {
    await send(visitorId, '/pt_menu');
    assert.ok(keyboard?.flat().every(key => key.text !== 'Criar vídeo'));
    await send(visitorId, '/pt_video');
    assert.equal(await memory.exists(visitorId), false);
    await whitelist.add(editorId);
    await send(editorId, '/pt_menu');
    await press(editorId, button('Criar vídeo'));
    await send(editorId, photo);
    assert.match(replies.at(-1)!, /Envia o ficheiro de áudio/);
    await send(editorId, audio);
    for (const input of [ 'texto', audio, { voice: { file_id: 'voice', duration: 7 } }, { dice: { value: 3 } } ]) {
      const before = replies.length;
      await send(editorId, input);
      assert.equal(replies.length, before + 1);
      assert.match(replies.at(-1)!, /Agora envia a foto/);
    }
    assert.deepEqual(await memory.getData(editorId), { video: { audio: 'audio' } });
    assert.deepEqual(downloadedFiles, []);
    await send(editorId, photo);
    await eventually(videoCleaned);
    assert.equal(await memory.exists(editorId), false);
    assert.deepEqual(downloadedFiles, [ 'audio', 'photo' ]);
    assert.deepEqual(telegramMethods, [ 'sendVideo' ]);
    assert.equal(telegramUploads[0].get('chat_id'), String(editorId));
    assert.equal(telegramUploads[0].get('supports_streaming'), 'true');
    assert.deepEqual([ 'width', 'height', 'duration' ].map(k => telegramUploads[0].get(k)), [ '1280', '720', '12' ]);
    const file = telegramUploads[0].get('video') as File;
    assert.equal(file.type, 'video/mp4');
    assert.equal(file.name, 'meditacao.mp4');
    assert.equal(await file.text(), 'test video');
  });

  it('retains the web video after private delivery fails and respects the chat renderer lock', async () => {
    await whitelist.add(editorId);
    await mediaDirectory(async dir => {
      const files = { audio: new Blob([ 'audio bytes' ]), photo: new Blob([ 'photo bytes' ]) };
      const signal = new AbortController().signal;
      let unpause!: () => void;
      const paused = new Promise<void>(resolve => { unpause = resolve; });
      const create = renderer.createVideo;
      renderer.createVideo = async (...args) => {
        const seconds = await create(...args);
        await paused;
        return seconds;
      };
      const job = media.createVideo(editorId, files, dir, signal, async () => {});
      try {
        await eventually(() => !!videoOutput);
        await send(editorId, '/pt_testar');
        assert.equal(await memory.getCommand(editorId), 'pt_testar');
        await send(editorId, '/pt_video');
        assert.match(replies.at(-1)!, /tarefa em curso/);
        await send(editorId, '/cancel');
        assert.equal(await memory.wholeConvo(editorId), null);
        assert.equal(signal.aborted, false);
        for (const msg of [ '/pt_video', audio, photo ]) await send(adminId, msg);
        assert.match(replies.at(-1)!, /outro vídeo/);
        assert.equal(quotaRepo.count(adminId, 'video'), 0);
      } finally { unpause(); }
      const result = await job;
      failUpload = true;
      await assert.rejects(result.deliver());
      assert.equal(quotaRepo.count(editorId, 'video', 'delivered'), 1);
      assert.equal(await readFile(result.path, 'utf8'), 'test video');
      assert.equal(await memory.getCommand(adminId), 'pt_video');
      assert.equal(telegramUploads[0].get('chat_id'), String(editorId));
    });
  });

  it('recognizes when Telegram cannot deliver to the private chat', async () => {
    const telegram = new BotUtilsService();
    for (const [ status, description ] of [
      [ 400, "Bad Request: chat not found" ],
      [ 403, "Forbidden: bot was blocked by the user" ],
      [ 403, "Forbidden: bot can't initiate conversation with a user" ],
    ] as const) {
      mockFetch(async () => Response.json({ ok: false, description }, { status }));
      await assert.rejects(telegram.apiMethod("sendVideo", new FormData()), TelegramChatUnavailable);
    }
  });

  it('retries a connection failure once with the complete MP3 and the original destination', async () => {
    const form = new FormData();
    form.set('chat_id', String(editorId));
    form.set('audio', new Blob([ 'recording' ], { type: 'audio/mpeg' }), 'meditacao.mp3');
    let attempts = 0;
    mockFetch(async request => {
      const body = await request.formData();
      assert.equal(body.get('chat_id'), String(editorId));
      assert.equal(await (body.get('audio') as File).text(), 'recording');
      if (++attempts === 1) throw Object.assign(new Error('Connection refused'), { code: 'ECONNREFUSED' });
      return Response.json({ ok: true });
    });
    await new BotUtilsService().apiMethod('sendAudio', form, AbortSignal.timeout(5000));
    assert.equal(attempts, 2);
  });

  it('does not replay a media upload when Telegram may have received it', async () => {
    for (const method of [ 'sendAudio', 'sendPhoto' ]) {
      let attempts = 0;
      mockFetch(async request => {
        attempts++;
        throw Object.assign(new Error(request.url), { code: 'ECONNRESET' });
      });
      await assert.rejects(new BotUtilsService().apiMethod(method, new FormData()),
          { message: `Telegram ${ method } request failed.` });
      assert.equal(attempts, 1);
    }
  });

  it('releases web render capacity and its quota when cancelled, even if the encoder has produced an output', async () => {
    await mediaDirectory(async dir => {
      const files = { audio: new Blob([ 'audio bytes' ]), photo: new Blob([ 'photo bytes' ]) };
      const controller = new AbortController();
      const create = renderer.createVideo;
      renderer.createVideo = async (...args) => {
        const seconds = await create(...args);
        controller.abort();
        return seconds;
      };
      await assert.rejects(media.createVideo(adminId, files, dir, controller.signal, async () => {}), { name: 'AbortError' });
      assert.equal(quotaRepo.count(adminId, 'video'), 0);
      assert.deepEqual(telegramMethods, []);
      renderer.createVideo = create;
      await mediaDirectory(retry => media.createVideo(adminId, files, retry, new AbortController().signal, async () => {}));
      assert.equal(quotaRepo.count(adminId, 'video', 'delivered'), 1);
    });
  });

  it('resizes a 6544 × 4365 Mini App background before sending it to the AI cover provider', async () => {
    await mediaDirectory(async dir => {
      const { date, style } = await media.coverDefaults(editorId);
      const jpeg = createCanvas(6544, 4365).toBuffer('image/jpeg');
      const background = new File([ new Uint8Array(jpeg) ], 'fundo.jpg', { type: 'image/jpeg' });
      await media.createCover(editorId, { date, style, title: 'Oração', background }, dir,
          new AbortController().signal, async () => {});

      assert.equal(aiRequests.length, 1);
      const prepared = await aiRequests[0].background();
      assert.deepEqual(imageSize(prepared), { type: 'jpg', width: 2000, height: 1334 });
      assert.deepEqual(await media.coverBackground(editorId), prepared);
    });
  });

  it('restores a privately uploaded cover background for chat and rejects a stale web review', async () => {
    await mediaDirectory(async dir => {
      const { date, style, backgroundHash } = await media.coverDefaults(editorId);
      const input = { date, style, backgroundHash, title: 'Oração' };
      const signal = new AbortController().signal;
      const background = new Uint8Array(await readFile(`${ filesFolder }/rapaz.jpg`));
      const result = await media.createCover(editorId, {
        ...input, background: new Blob([ background ]),
      }, dir, signal, async () => {});
      assert.equal(savedBackgrounds.get(editorId)?.kind, 'uploaded');
      assert.equal(quotaRepo.count(editorId, 'image', 'delivered'), 1);
      await result.deliver();
      const stale = { ...input, backgroundHash: 'unreviewed' };
      await assert.rejects(media.createCover(editorId, stale, dir, signal, async () => {}), /fundo mudou/);
      assert.equal(quotaRepo.count(editorId, 'image'), 1);
      await whitelist.add(editorId);
      await send(editorId, '/pt_img_ai Outro título');
      assert.match(replies.at(-1)!, /Imagem enviada na aplicação/);
      assert.deepEqual(reviewPhotos.at(-1)?.photo, await media.coverBackground(editorId));
      assert.equal((await media.coverDefaults(adminId)).backgroundLabel, 'Imagem incluída (rapaz.jpg)');
    });
  });

  it("keeps a busy editor's draft and cancels the running render before delivery", async () => {
    await whitelist.add(editorId);
    let release!: () => void;
    const waiting = new Promise<void>(resolve => { release = resolve; });
    const create = renderer.createVideo;
    let running: AbortSignal | undefined;
    renderer.createVideo = async (...args) => {
      const seconds = await create(...args);
      running = args[3];
      await waiting;
      return seconds;
    };
    for (const id of [ adminId, editorId ]) {
      await send(id, '/pt_video');
      await send(id, audio);
      await send(id, photo);
    }
    await eventually(() => !!running);
    assert.match(replies.at(-1)!, /outro vídeo.*\/pt_video/);
    assert.deepEqual(await memory.getData(editorId), { video: { audio: 'audio', photo: 'photo' } });
    assert.equal(quotaRepo.count(adminId, 'video', 'reserved'), 1);
    assert.equal(quotaRepo.count(editorId, 'video'), 0);
    await send(adminId, '/cancel');
    assert.ok(running?.aborted);
    await send(adminId, '/pt_testar');
    release();
    await eventually(videoCleaned);
    await eventually(() => quotaRepo.count(adminId, 'video') === 0);
    assert.deepEqual(telegramMethods, []);
    assert.equal(await memory.getCommand(adminId), 'pt_testar');
    renderer.createVideo = create;
    await send(editorId, '/pt_video');
    await eventually(() => telegramUploads.length === 1);
    await eventually(videoCleaned);
    assert.equal(telegramUploads[0].get('chat_id'), String(editorId));
  });

  it("rechecks the editor grant before sending a finished video", async () => {
    await whitelist.add(editorId);
    const create = renderer.createVideo;
    renderer.createVideo = async (...args) => {
      const seconds = await create(...args);
      await whitelist.remove(editorId);
      return seconds;
    };
    await send(editorId, '/pt_video');
    await send(editorId, audio);
    await send(editorId, photo);
    await eventually(videoCleaned);
    assert.deepEqual(telegramMethods, []);
    assert.match(replies.at(-1)!, /permissão/);
    assert.equal(await memory.exists(editorId), false);
  });

  it("enforces the download limit when Telegram omits the size in the update", async () => {
    const limit = telegramDownloadLimitBytes;
    let advertisedAt: 'getFile' | 'header' | undefined = 'getFile';
    let downloadCount = 0;
    let cancelled = false;
    mockFetch(async request => {
      if (request.url.endsWith('/getFile')) {
        return Response.json({
          ok: true, result: { file_path: 'audio', file_size: advertisedAt === 'getFile' ? limit + 1 : undefined },
        });
      }
      downloadCount++;
      const body = new ReadableStream<Uint8Array>({
        pull(controller) { controller.enqueue(new Uint8Array(1024 * 1024)); },
        cancel() { cancelled = true; },
      });
      return new Response(body, advertisedAt === 'header' ? { headers: { 'content-length': String(limit + 1) } } : {});
    });
    await send(adminId, '/pt_video');
    await send(adminId, audio);
    await send(adminId, photo);
    await eventually(() => replies.at(-1)!.includes('20 MB'));
    assert.equal(downloadCount, 0);
    advertisedAt = 'header';
    await send(adminId, audio);
    await eventually(() => replies.at(-1)!.includes('20 MB'));
    assert.equal(downloadCount, 1);
    assert.ok(cancelled);
    advertisedAt = undefined;
    cancelled = false;
    await send(adminId, audio);
    await eventually(() => replies.at(-1)!.includes('20 MB'));
    assert.equal(downloadCount, 2);
    assert.ok(cancelled);
    assert.deepEqual(await memory.getData(adminId), { video: { photo: 'photo' } });
    assert.equal(videoOutput, undefined);
  });

  it('rejects large preview attachments before lookup and offers the appropriate upload tool', async () => {
    const previous = process.env.MINI_APP_URL;
    process.env.MINI_APP_URL = 'https://bot.example.test/mini-app';
    try {
      await send(editorId, '/pt_testar');
      await send(editorId, text);
      await send(editorId, { audio: { ...audio.audio, file_size: telegramDownloadLimitBytes + 1 } });
      assert.deepEqual(downloadedFiles, []);
      assert.match(replies.at(-1)!, /Na aplicação, podes enviar ficheiros até 30 MB/);
      assert.deepEqual(keyboard?.flat().find(key => key.web_app)?.web_app,
          { url: 'https://bot.example.test/mini-app?view=audio' });
      assert.equal(await memory.hasAudio(editorId), false);
      assert.ok(await memory.getText(editorId));

      await send(editorId, { audio: { ...audio.audio, file_size: uploadLimitBytes + 1 } });
      assert.deepEqual(downloadedFiles, []);
      assert.equal(replies.at(-1), uploadTooLarge);
      assert.ok(keyboard?.flat().every(key => !key.web_app));
      await send(editorId, { audio: { ...audio.audio, file_size: telegramDownloadLimitBytes } });
      assert.deepEqual(downloadedFiles, [ 'audio' ]);
      assert.deepEqual(telegramMethods, [ 'sendAudio' ]);
    } finally {
      if (previous === undefined) delete process.env.MINI_APP_URL;
      else process.env.MINI_APP_URL = previous;
    }
  });

  it('keeps the cover draft when a replacement photo is too large', async () => {
    await send(adminId, '/pt_img_ai Uma capa');
    await press(adminId, button('Alterar imagem'));
    await send(adminId, { photo: [ { ...photo.photo[0], file_size: telegramDownloadLimitBytes + 1 } ] });
    assert.deepEqual(downloadedFiles, []);
    assert.match(replies.at(-1)!, /descarregar ficheiros até 20 MB/);
    await send(adminId, photo);
    assert.match(replies.at(-1)!, /Título: Uma capa/);
    assert.deepEqual(downloadedFiles, [ 'photo' ]);
  });

  it("checks input sizes, asks for the unreadable file again and keeps the accepted input", async () => {
    await send(adminId, '/pt_video');
    await send(adminId, { audio: { ...audio.audio, file_size: 20 * 1024 ** 2 + 1 } });
    assert.match(replies.at(-1)!, /descarregar ficheiros até 20 MB/);
    await send(adminId, audio);
    await send(adminId, { photo: [ { ...photo.photo[0], file_size: 20 * 1024 ** 2 + 1 } ] });
    assert.match(replies.at(-1)!, /descarregar ficheiros até 20 MB/);
    assert.deepEqual(downloadedFiles, []);
    unavailableFiles.add('photo');
    await send(adminId, photo);
    await eventually(() => replies.at(-1)!.includes('obter a foto'));
    assert.deepEqual(await memory.getData(adminId), { video: { audio: 'audio' } });
    unavailableFiles.clear();
    const create = renderer.createVideo;
    renderer.createVideo = async (...args) => {
      await create(...args);
      throw new VideoInputError('audio', 'Envia um áudio mais longo.');
    };
    await send(adminId, photo);
    await eventually(() => replies.at(-1)!.includes('mais longo'));
    assert.ok(await videoCleaned());
    assert.deepEqual(await memory.getData(adminId), { video: { photo: 'photo' } });
    renderer.createVideo = create;
    await send(adminId, audio);
    await eventually(() => telegramUploads.length === 1);
    await eventually(videoCleaned);
  });

  it("checks the output size and cleans partial files after a render or upload failure", async () => {
    const create = renderer.createVideo;
    renderer.createVideo = async (...args) => {
      const seconds = await create(...args);
      await truncate(args[2], 50 * 1024 ** 2 + 1);
      return seconds;
    };
    await send(adminId, '/pt_video');
    await send(adminId, audio);
    await send(adminId, photo);
    await eventually(() => replies.at(-1)!.includes('50 MB'));
    assert.ok(await videoCleaned());
    assert.equal(quotaRepo.count(adminId, 'video'), 0);
    assert.deepEqual(telegramMethods, []);
    assert.deepEqual(await memory.getData(adminId), { video: { photo: 'photo' } });
    renderer.createVideo = async (...args) => {
      await create(...args);
      throw new Error('test render failure');
    };
    await send(adminId, audio);
    await eventually(() => replies.at(-1)!.includes('tentar novamente'));
    assert.ok(await videoCleaned());
    assert.equal(quotaRepo.count(adminId, 'video'), 0);
    renderer.createVideo = create;
    failUpload = true;
    await send(adminId, '/pt_video');
    await eventually(() => replies.at(-1)!.includes('tentar novamente'));
    assert.ok(await videoCleaned());
    assert.deepEqual(telegramMethods, [ 'sendVideo' ]);
    assert.deepEqual(await memory.getData(adminId), { video: { audio: 'audio', photo: 'photo' } });
    assert.equal(quotaRepo.count(adminId, 'video'), 0);
  });

  it('starts an AI cover from the editor menu and generates once after confirmation', async () => {
    await send(adminId, '/start');
    await press(adminId, button('Ajuda'));
    assert.match(replies.at(-1)!, /Telegram e Signal/);
    await press(adminId, button('Voltar ao menu'));
    await press(adminId, button('Criar capa com IA'));
    assert.match(replies.at(-1)!, /Envia o título/);
    await send(adminId, '   ');
    assert.match(replies.at(-1)!, /Envia o título/);
    await send(adminId, '  Meditação de hoje  ');

    const bundled = await readFile(`${ filesFolder }/rapaz.jpg`);
    const { day, month, year } = theDate();
    const date = moment([ year, month - 1, day ]).locale('pt-pt').format('DD MMMM YYYY');
    assert.deepEqual(reviewPhotos.at(-1)?.photo, bundled);
    assert.ok(replies.at(-1)!.startsWith(`Título: Meditação de hoje\nData: ${ date }\nFundo: Imagem incluída (rapaz.jpg)`));
    assert.equal(aiRequests.length, 0);
    assert.equal(telegramUploads.length, 0);

    const create = button('CRIAR IMAGEM');
    await Promise.all([ press(adminId, create), press(adminId, create) ]);
    await nextUpload;
    assert.equal(aiRequests.length, 1);
    assert.equal(aiRequests[0].title, 'Meditação de hoje');
    assert.equal(aiRequests[0].date, date);
    assert.deepEqual(await aiRequests[0].background(), bundled);
    assert.deepEqual(telegramMethods, [ 'sendPhoto' ]);
    assert.equal(telegramUploads[0].get('chat_id'), String(adminId));
    const uploadedPhoto = telegramUploads[0].get('photo');
    assert.ok(uploadedPhoto instanceof File);
    assert.equal(uploadedPhoto.name, 'capa.png');
    assert.equal(uploadedPhoto.type, 'image/png');
    assert.equal(await uploadedPhoto.text(), 'ai-thumbnail');
    assert.equal(await memory.exists(adminId), false);
    assert.equal(callbackAnswers.at(-1)?.show_alert, true);
  });

  it('remembers the delivered AI style per user, including a custom separator color', async () => {
    await send(adminId, '/pt_img_ai Uma capa');
    const firstCreate = button('CRIAR IMAGEM');
    await press(adminId, button('Usar horizontal'));
    await press(adminId, button('Usar especial'));
    assert.match(replies.at(-1)!, /Modelo: Horizontal\nEtiqueta de dia especial: <i>\(vazia\)<\/i>/);
    assert.ok(button('CRIAR IMAGEM'));
    await press(adminId, button('Alterar etiqueta'));
    assert.match(replies.at(-1)!, /Envia o texto da etiqueta especial/);
    await send(adminId, '   ');
    await send(adminId, photo);
    assert.match(replies.at(-1)!, /Envia o texto da etiqueta especial/);
    await press(adminId, firstCreate);
    assert.equal(aiRequests.length, 0);
    await send(adminId, '  São José  ');
    assert.match(replies.at(-1)!, /Modelo: Horizontal\nEtiqueta de dia especial: São José/);
    await press(adminId, button('Alterar etiqueta'));
    await press(adminId, button('Voltar à revisão'));
    assert.match(replies.at(-1)!, /Modelo: Horizontal\nEtiqueta de dia especial: São José/);
    await press(adminId, button('Alterar etiqueta'));
    await send(adminId, 'Festa de São José');
    await press(adminId, button('Cor da linha'));
    await press(adminId, button('Amarela'));
    assert.match(replies.at(-1)!, /Modelo: Horizontal\nEtiqueta de dia especial: Festa de São José\nLinha separadora: Amarela/);
    await press(adminId, button('Cor da linha'));
    await press(adminId, button('Azul'));
    assert.match(replies.at(-1)!, /Linha separadora: Azul/);
    await press(adminId, button('Cor da linha'));
    await send(adminId, 'verde');
    assert.match(replies.at(-1)!, /Linha separadora: #008000/);
    await press(adminId, button('Cor da linha'));
    await send(adminId, '#badcolor');
    assert.match(replies.at(-1)!, /Cor inválida/);
    await press(adminId, button('Voltar à revisão'));
    assert.match(replies.at(-1)!, /Linha separadora: #008000/);
    await press(adminId, button('Cor da linha'));
    await send(adminId, '#A3F');
    await press(adminId, button('Alterar título'));
    await send(adminId, 'Título final');
    assert.match(replies.at(-1)!, /Modelo: Horizontal\nEtiqueta de dia especial: Festa de São José\nLinha separadora: #aa33ff/);
    assert.equal(messageId, firstCreate.messageId);
    assert.ok(menuEdits.length > 0);
    assert.ok(menuEdits.every(edit => edit.messageId === firstCreate.messageId && edit.method === 'editMessageCaption'));
    await press(adminId, firstCreate);
    assert.equal(aiRequests.length, 0);
    assert.ok(keyboardEdits.every(edit => edit.message_id !== firstCreate.messageId));
    await press(adminId, button('CRIAR IMAGEM'));
    const generated = aiRequests[0];
    assert.deepEqual(generated.style, { layout: 'horizontal', template: 'special', separatorColor: '#aa33ff' });
    assert.equal(generated.title, 'Título final');
    assert.equal(generated.specialTag, 'Festa de São José');
    await nextUpload;
    await send(adminId, '/pt_img_ai Outra capa');
    assert.match(replies.at(-1)!, /Modelo: Horizontal\nEtiqueta de dia especial: <i>\(vazia\)<\/i>/);
    await press(adminId, button('Alterar etiqueta'));
    await press(adminId, button('Voltar à revisão'));
    assert.ok(button('Usar regular'));
    await press(adminId, button('Cancelar'));
    await send(adminId, '/pt_img_ai');
    await send(adminId, 'Nova capa com IA');
    await press(adminId, button('Alterar etiqueta'));
    await send(adminId, 'Advento');
    assert.match(replies.at(-1)!, /Modelo: Horizontal\nEtiqueta de dia especial: Advento\nLinha separadora: #aa33ff/);
    await press(adminId, button('Alterar etiqueta'));
    await press(adminId, button('Limpar etiqueta'));
    assert.match(replies.at(-1)!, /Modelo: Horizontal\nEtiqueta de dia especial: <i>\(vazia\)<\/i>/);
    await press(adminId, button('CRIAR IMAGEM'));
    assert.equal(aiRequests.at(-1)?.specialTag, null);
    assert.equal(aiRequests.at(-1)?.style?.template, 'special');

    await whitelist.add(editorId);
    await send(editorId, '/pt_img_ai Outra conta');
    assert.match(replies.at(-1)!, /Modelo: Vertical\nEtiqueta de dia especial: <i>\(vazia\)<\/i>\nLinha separadora: Azul/);
  });

  it('italicizes only the empty special tag and displays entered text literally', async () => {
    await send(adminId, '/pt_img_ai Título & <exemplo>');
    assert.match(replies.at(-1)!, /Título: Título &amp; &lt;exemplo&gt;/);
    assert.match(replies.at(-1)!, /Etiqueta de dia especial: <i>\(vazia\)<\/i>/);
    await press(adminId, button('Usar especial'));
    await press(adminId, button('Alterar etiqueta'));
    await send(adminId, 'Dia & <Festa>');
    assert.match(replies.at(-1)!, /Etiqueta de dia especial: Dia &amp; &lt;Festa&gt;/);
    assert.doesNotMatch(replies.at(-1)!, /<i>/);
    await press(adminId, button('Usar regular'));
    assert.match(replies.at(-1)!, /Etiqueta de dia especial: <i>\(vazia\)<\/i>/);
  });

  it('accepts a typed leap day and requires a fresh review before rendering', async () => {
    await send(adminId, '/pt_img_ai Uma capa');
    const oldCreate = button('CRIAR IMAGEM');
    await press(adminId, button('Alterar data'));
    assert.match(replies.at(-1)!, /DD\/MM\/AAAA/);
    assert.deepEqual(keyboard?.flat().map(key => key.text), [ 'Voltar à revisão', 'Cancelar tarefa' ]);
    await send(adminId, '29/02/2024');
    assert.match(replies.at(-1)!, /Data: 29 fevereiro 2024/);
    await press(adminId, oldCreate);
    assert.equal(callbackAnswers.at(-1)?.show_alert, true);
    assert.equal(aiRequests.length, 0);
    await press(adminId, button('CRIAR IMAGEM'));
    assert.equal(aiRequests[0]?.date, '29 fevereiro 2024');
  });

  it('keeps the reviewed date when backing out of an edit and lets users cancel the draft', async () => {
    await send(adminId, '/pt_img_ai Uma capa');
    await press(adminId, button('Alterar data'));
    await send(adminId, '01/03/2024');
    await press(adminId, button('Alterar data'));
    assert.match(replies.at(-1)!, /Data atual: 01\/03\/2024/);
    await send(adminId, '31/02/2024');
    assert.match(replies.at(-1)!, /Data inválida/);
    await press(adminId, button('Voltar à revisão'));
    assert.match(replies.at(-1)!, /Data: 01 março 2024/);

    await press(adminId, button('Alterar data'));
    await press(adminId, button('Cancelar tarefa'));
    assert.equal(await memory.exists(adminId), false);
    assert.equal(aiRequests.length, 0);
  });

  it('pages a long AI review on the same photo and rejects a tap from the previous page', async () => {
    const title = '🙏'.repeat(1200) + ' fim';
    await send(adminId, `/pt_img_ai ${ title }`);
    const first = replies.at(-1)!;
    const create = button('CRIAR IMAGEM');
    await press(adminId, button('Seguinte (2/2)'));
    assert.ok((first + replies.at(-1)).startsWith(`Título: ${ title }\n`));
    assert.equal(button('Anterior (1/2)').messageId, create.messageId);
    await press(adminId, create);
    assert.equal(callbackAnswers.at(-1)?.show_alert, true);
    assert.equal(aiRequests.length, 0);
    await press(adminId, button('Anterior (1/2)'));
    assert.equal(replies.at(-1), first);
    assert.equal(messageId, create.messageId);
  });

  it('replaces a missing AI review and continues editing the replacement', async () => {
    await send(adminId, '/pt_img_ai Uma capa');
    const original = button('Usar especial');
    missingNextEdit = true;
    await press(adminId, original);
    const replacement = button('Usar regular');
    assert.notEqual(replacement.messageId, original.messageId);
    assert.equal(reviewPhotos.length, 2);
    await press(adminId, original);
    assert.equal(callbackAnswers.at(-1)?.show_alert, true);
    await press(adminId, replacement);
    assert.equal(button('CRIAR IMAGEM').messageId, replacement.messageId);
    assert.equal(messageId, replacement.messageId);
  });

  it("delivers a preview in the chat after receiving audio and text", async () => {
    await send(editorId, "/pt_menu");
    await press(editorId, button("Pré-visualizar meditação"));
    await send(editorId, audio);
    assert.match(replies.at(-1)!, /envia o texto/);
    const cancel = button("Cancelar tarefa");
    await send(editorId, text);
    assert.deepEqual(telegramMethods, [ "sendAudio" ]);
    assert.match(replies.at(-1)!, /youtu\.be\/example/);
    assert.equal(keyboard, undefined);
    assert.equal(await memory.exists(editorId), false);
    await assert.rejects(stat(audioPath), { code: "ENOENT" });
    assert.ok(keyboardEdits.some(edit => edit.message_id === cancel.messageId));
    await press(editorId, cancel);
    assert.equal(callbackAnswers.at(-1)?.show_alert, true);
  });

  it('requires editor access for the AI menu, slash command and confirmation', async () => {
    await send(visitorId, '/pt_menu');
    assert.ok(keyboard?.flat().every(key => key.text !== 'Criar capa com IA'));
    await send(visitorId, '/pt_img_ai Um título');
    assert.match(replies.at(-1)!, /approved editors/);

    await whitelist.add(editorId);
    await send(editorId, '/pt_menu');
    const aiMenu = button('Criar capa com IA');
    await whitelist.remove(editorId);
    await press(editorId, aiMenu);
    assert.match(replies.at(-1)!, /approved editors/);
    assert.equal(await memory.exists(editorId), false);

    await whitelist.add(editorId);
    await send(editorId, '/pt_img_ai Um título');
    assert.match(replies.at(-1)!, /Título: Um título/);
    await whitelist.remove(editorId);
    await press(editorId, button('CRIAR IMAGEM'));
    assert.match(replies.at(-1)!, /approved editors/);
    assert.equal(await memory.exists(editorId), false);
    assert.deepEqual(aiRequests, []);
    assert.deepEqual(savedBackgrounds, new Map());
  });

  it('checks editor access again after reloading the reviewed photo', async () => {
    await whitelist.add(editorId);
    await send(editorId, '/pt_img_ai');
    assert.match(replies.at(-1)!, /Envia o título/);
    await send(editorId, 'Uma capa');
    await press(editorId, button('Alterar imagem'));
    await send(editorId, photo);
    const originalDownload = downloadFile;
    downloadFile = async id => {
      await whitelist.remove(editorId);
      return originalDownload(id);
    };

    await press(editorId, button('CRIAR IMAGEM'));
    assert.match(replies.at(-1)!, /approved editors/);
    assert.equal(await memory.exists(editorId), false);
    assert.equal(aiRequests.length, 0);
  });

  it('reviews all AI menu edits before sending the confirmed inputs to the renderer', async () => {
    legacyBackgrounds.set(adminId, 'gallery');
    await send(adminId, '/pt_menu');
    await press(adminId, button('Criar capa com IA'));
    const promptId = button('Cancelar tarefa').messageId;
    assert.match(replies.at(-1)!, /Envia o título/);
    await send(adminId, { ...photo, caption: 'Isto está na legenda' });
    assert.match(replies.at(-1)!, /Envia o título/);
    assert.deepEqual(downloadedFiles, []);
    await send(adminId, 'A fé e a oração');
    assert.match(replies.at(-1)!, /Fundo: Galeria \(gallery\)/);
    assert.deepEqual(reviewPhotos.at(-1)?.photo, galleryPhoto);

    await press(adminId, button('Alterar título'));
    await send(adminId, 'O valor da oração');
    await press(adminId, button('Alterar data'));
    for (const invalid of [ '31/04/2026', '29/02/2025', '9/02/2024', '12/10/0000', '2024-02-29', audio ]) {
      await send(adminId, invalid);
      assert.match(replies.at(-1)!, /Data inválida.*DD\/MM\/AAAA/);
      assert.equal(await memory.getCommand(adminId), 'pt_img_ai');
    }
    await send(adminId, '29/02/2024');
    assert.match(replies.at(-1)!, /Data: 29 fevereiro 2024/);
    await press(adminId, button('Alterar imagem'));
    await send(adminId, 'gallery');
    assert.match(replies.at(-1)!, /Envia uma foto para o fundo/);
    assert.deepEqual(downloadedFiles, []);
    await send(adminId, photo);
    assert.deepEqual(reviewPhotos.at(-1)?.photo, uploadedBackground);
    assert.match(replies.at(-1)!, /Título: O valor da oração\nData: 29 fevereiro 2024\nFundo: Foto enviada no Telegram/);
    assert.equal(button('CRIAR IMAGEM').messageId, promptId);
    assert.equal(messageId, promptId);
    assert.deepEqual(menuEdits.filter(edit => edit.method === 'editMessageMedia'), [
      { method: 'editMessageMedia', messageId: promptId }, { method: 'editMessageMedia', messageId: promptId },
    ]);
    assert.equal(aiRequests.length, 0);
    assert.equal(telegramUploads.length, 0);

    await press(adminId, button('CRIAR IMAGEM'));
    await nextUpload;
    await setImmediate();
    assert.deepEqual(notifications, [ 'Vou criar a capa com IA.' ]);
    assert.equal(await memory.exists(adminId), false);
    assert.deepEqual(downloadedFiles, [ 'photo', 'photo' ]);
    assert.equal(aiRequests[0]?.title, 'O valor da oração');
    assert.equal(aiRequests[0]?.date, '29 fevereiro 2024');
    assert.deepEqual(await aiRequests[0].background(), uploadedBackground);
    assert.equal(telegramUploads[0].get('chat_id'), String(adminId));
    assert.match(String(telegramUploads[0].get('caption')), /objetivo de qualidade/);
    assert.equal(await (telegramUploads[0].get('photo') as File).text(), 'ai-thumbnail');

    await send(adminId, '/pt_img_ai A próxima capa');
    assert.deepEqual(reviewPhotos.at(-1)?.photo, uploadedBackground);
    assert.match(replies.at(-1)!, /Fundo: Foto enviada no Telegram/);
  });

  it('delivers an unreviewed AI thumbnail with no quality caption', async () => {
    ai.start = () => ({
      status: 'started',
      result: Promise.resolve({ status: 'ready', png: Buffer.from('ai-thumbnail'), quality: 'unreviewed' }),
    });
    await send(adminId, '/pt_img_ai Uma capa');
    await press(adminId, button('CRIAR IMAGEM'));
    await nextUpload;
    assert.equal(telegramUploads[0].get('caption'), null);
    assert.equal(await (telegramUploads[0].get('photo') as File).text(), 'ai-thumbnail');
  });

  it('keeps an AI draft while busy and rechecks availability when the user retries', async () => {
    let finish!: (result: { status: 'failed' }) => void;
    const result = new Promise<{ status: 'failed' }>(resolve => { finish = resolve; });
    ai.start = request => {
      if (aiRequests.length) return { status: 'busy' };
      aiRequests.push(request);
      void request.acknowledge();
      return { status: 'started', result };
    };
    await send(adminId, '/pt_img_ai Primeiro título');
    await press(adminId, button('CRIAR IMAGEM'));
    await send(adminId, '/pt_img_ai Segundo título');
    const busyCreate = button('CRIAR IMAGEM');
    await press(adminId, busyCreate);
    assert.match(replies.at(-1)!, /Já está a ser criada/);
    assert.match(replies.at(-1)!, /Segundo título/);
    assert.equal(aiRequests.length, 1);
    assert.equal(await memory.getCommand(adminId), 'pt_img_ai');
    const retryCreate = button('CRIAR IMAGEM');
    await press(adminId, busyCreate);
    assert.equal(callbackAnswers.at(-1)?.show_alert, true);

    Object.assign(ai, { state: 'disabled' });
    await press(adminId, retryCreate);
    assert.match(replies.at(-1)!, /indisponível/);
    assert.equal(aiRequests.length, 1);
    finish({ status: 'failed' });
    await setImmediate();
    assert.equal(quotaRepo.count(adminId, 'image'), 0);
    assert.match(notifications.at(-1)!, /Não consegui criar a capa/);
    assert.equal(savedBackgrounds.has(adminId), false);
    assert.equal(savedStyles.has(adminId), false);

    Object.assign(ai, { state: 'enabled' });
    ai.start = request => {
      aiRequests.push(request);
      return {
        status: 'started', result: Promise.resolve({
          status: 'ready', png: Buffer.from('ai-thumbnail'), quality: 'accepted',
        }),
      };
    };
    await press(adminId, button('CRIAR IMAGEM'));
    await nextUpload;
    assert.equal(aiRequests[1]?.title, 'Segundo título');
    assert.equal(await memory.exists(adminId), false);
  });

  it('reports a bad AI configuration and hides the cover action', async () => {
    Object.assign(ai, { state: 'misconfigured' });
    await send(adminId, '/pt_menu');
    assert.ok(keyboard?.flat().every(key => key.text !== 'Criar capa com IA'));
    await send(adminId, '/pt_img_ai');
    assert.match(replies.at(-1)!, /erro de configuração/);
    assert.deepEqual(telegramMethods, []);
  });

  it('uses uploaded backgrounds only for the user who delivered the cover', async () => {
    await send(adminId, '/pt_img_ai Uma capa');
    await press(adminId, button('Alterar imagem'));
    await send(adminId, photo);
    await press(adminId, button('CRIAR IMAGEM'));
    await eventually(() => savedBackgrounds.get(adminId)?.kind === 'telegram');
    assert.deepEqual(savedBackgrounds.get(adminId), { kind: 'telegram', id: 'photo' });

    await whitelist.add(editorId);
    await send(editorId, '/pt_img_ai Outra conta');
    assert.match(replies.at(-1)!, /rapaz\.jpg/);
    await send(adminId, '/pt_img_ai Outra capa');
    assert.deepEqual(reviewPhotos.at(-1)?.photo, uploadedBackground);
    assert.match(replies.at(-1)!, /Fundo: Foto enviada no Telegram/);
    assert.equal(aiRequests.length, 1);
  });

  it('previews the legacy gallery or bundled background when a saved reference is unavailable', async () => {
    savedBackgrounds.set(adminId, { kind: 'telegram', id: 'missing-photo' });
    unavailableFiles.add('missing-photo');
    legacyBackgrounds.set(adminId, 'gallery');
    await send(adminId, '/pt_img_ai A capa');
    assert.deepEqual(reviewPhotos.at(-1)?.photo, galleryPhoto);
    await send(adminId, '/cancel');
    assert.deepEqual(savedBackgrounds.get(adminId), { kind: 'telegram', id: 'missing-photo' });

    gallery.delete('gallery');
    await send(adminId, '/pt_img_ai A capa');
    assert.deepEqual(reviewPhotos.at(-1)?.photo, await readFile(`${ filesFolder }/rapaz.jpg`));
  });

  it('requires a new review when the selected background disappears or changes', async () => {
    await send(adminId, '/pt_img_ai Uma capa');
    await press(adminId, button('Alterar imagem'));
    await send(adminId, photo);
    unavailableFiles.add('photo');
    const missingPhotoCreate = button('CRIAR IMAGEM');
    await press(adminId, missingPhotoCreate);
    assert.match(replies.at(-1)!, /não está disponível/);
    assert.equal(aiRequests.length, 0);
    unavailableFiles.delete('photo');
    await send(adminId, photo);
    assert.deepEqual(reviewPhotos.at(-1)?.photo, uploadedBackground);
    await press(adminId, missingPhotoCreate);
    assert.equal(callbackAnswers.at(-1)?.show_alert, true);

    const replacement = Buffer.from('replacement photo');
    downloadFile = async () => new Response(new Uint8Array(replacement));
    await press(adminId, button('CRIAR IMAGEM'));
    assert.match(replies.at(-1)!, /imagem de fundo mudou/);
    assert.deepEqual(reviewPhotos.at(-1)?.photo, replacement);
    assert.equal(aiRequests.length, 0);
    await press(adminId, button('CRIAR IMAGEM'));
    assert.deepEqual(await aiRequests[0]?.background(), replacement);
  });

  it('saves the background in delivery order across overlapping AI deliveries', async () => {
    const fastBackground: ThumbnailBackground = { kind: 'built-in' };
    const aiBackground: ThumbnailBackground = { kind: 'telegram', id: 'photo' };
    let finishAi!: () => void;
    const aiCanFinish = new Promise<void>(resolve => { finishAi = resolve; });
    ai.start = request => {
      const first = aiRequests.length === 0;
      aiRequests.push(request);
      return {
        status: 'started', result: (first ? aiCanFinish : Promise.resolve()).then(() => ({
          status: 'ready', png: Buffer.from(first ? 'slow-cover' : 'fast-cover'), quality: 'accepted',
        })),
      };
    };
    let beginWrite!: () => void;
    let releaseWrite!: () => void;
    const firstWriteStarted = new Promise<void>(resolve => { beginWrite = resolve; });
    const firstWriteCanFinish = new Promise<void>(resolve => { releaseWrite = resolve; });
    let releaseQuotaWrite!: () => void;
    const firstQuotaWriteCanFinish = new Promise<void>(resolve => { releaseQuotaWrite = resolve; });
    const complete = quotaRepo.complete.bind(quotaRepo);
    let awaitingFirstQuotaWrite = true;
    quotaRepo.complete = async reservation => {
      if (awaitingFirstQuotaWrite) {
        awaitingFirstQuotaWrite = false;
        await firstQuotaWriteCanFinish;
      }
      await complete(reservation);
    };
    const writes: ThumbnailBackground[] = [];
    const save = writePreferences;
    writePreferences = async (id, background, style) => {
      writes.push(background);
      if (writes.length === 1) {
        beginWrite();
        await firstWriteCanFinish;
      }
      await save(id, background, style);
    };

    await send(adminId, '/pt_img_ai Capa demorada');
    await press(adminId, button('Usar especial'));
    await press(adminId, button('Alterar etiqueta'));
    await send(adminId, 'Páscoa');
    await press(adminId, button('Alterar imagem'));
    await send(adminId, photo);
    await press(adminId, button('CRIAR IMAGEM'));

    await send(adminId, '/pt_img_ai Capa rápida');
    await press(adminId, button('CRIAR IMAGEM'));
    await firstWriteStarted;
    finishAi();
    await setImmediate();
    assert.deepEqual(await Promise.all(telegramUploads.map(form => (form.get('photo') as File).text())),
        [ 'fast-cover', 'slow-cover' ]);
    assert.deepEqual(writes, [ fastBackground ]);
    releaseWrite();
    releaseQuotaWrite();
    await eventually(() => quotaRepo.count(adminId, 'image', 'delivered') === 2);

    await send(adminId, '/pt_img_ai Próxima capa');
    assert.deepEqual(writes, [ fastBackground, aiBackground ]);
    assert.deepEqual(savedBackgrounds.get(adminId), aiBackground);
    assert.equal(savedStyles.get(adminId)?.template, 'special');
    assert.deepEqual(reviewPhotos.at(-1)?.photo, uploadedBackground);
  });

  it('keeps the previous background and style when an asynchronous AI upload fails', async () => {
    const previous: ThumbnailBackground = { kind: 'gallery', id: 'gallery' };
    const previousStyle: ThumbnailStyle = { layout: 'vertical', template: 'special', separatorColor: '#ab7722' };
    savedBackgrounds.set(adminId, previous);
    savedStyles.set(adminId, { ...previousStyle });
    failUpload = true;
    await send(adminId, '/pt_img_ai Capa com IA');
    await press(adminId, button('Alterar etiqueta'));
    await send(adminId, 'Pentecostes');
    await press(adminId, button('Usar horizontal'));
    await press(adminId, button('Cor da linha'));
    await press(adminId, button('Amarela'));
    await press(adminId, button('Alterar imagem'));
    await send(adminId, photo);
    await press(adminId, button('CRIAR IMAGEM'));
    await nextUpload;
    await setImmediate();
    assert.match(notifications.at(-1)!, /Não consegui enviar a capa/);
    assert.deepEqual(savedBackgrounds.get(adminId), previous);
    assert.deepEqual(savedStyles.get(adminId), previousStyle);
  });

  it("encodes Telegram message parameters and rejects an HTTP error", async () => {
    const message = "Olá & bem-vindo?";
    mockFetch(async request => {
      const url = new URL(request.url);
      assert.equal(request.method, "GET");
      assert.equal(url.pathname, `/bot${ testEnv.BOT_TOKEN }/sendMessage`);
      assert.equal(url.searchParams.get("chat_id"), String(adminId));
      assert.equal(url.searchParams.get("text"), message);
      return Response.json({ ok: false }, { status: 400 });
    });
    await assert.rejects(new BotUtilsService().sendMessage(adminId, message), /Telegram sendMessage failed with HTTP 400/);
  });

  it("allows cancellation only from the latest workflow prompt", async () => {
    await send(visitorId, "/pt_menu");
    const preview = button("Pré-visualizar meditação");
    await press(visitorId, preview);
    const oldCancel = button("Cancelar tarefa");
    await send(visitorId, text);
    assert.match(replies.at(-1)!, /envia o áudio/);
    const newCancel = button("Cancelar tarefa");
    assert.notEqual(newCancel.messageId, oldCancel.messageId);
    await press(visitorId, oldCancel);
    assert.equal(callbackAnswers.at(-1)?.show_alert, true);
    assert.equal(await memory.getCommand(visitorId), "pt_testar");
    await press(visitorId, newCancel);
    assert.equal(await memory.exists(visitorId), false);
  });

  it('only accepts one tap from the latest menu even when Telegram cannot remove old buttons', async () => {
    rejectKeyboardEdits = true;
    await send(adminId, '/pt_menu');
    const previousCover = button('Criar capa com IA');
    await send(adminId, '/pt_menu');
    const cover = button('Criar capa com IA');
    const preview = button('Pré-visualizar meditação');
    assert.deepEqual(keyboardEdits[0], {
      chat_id: adminId, message_id: previousCover.messageId, reply_markup: { inline_keyboard: [] },
    });

    await Promise.all([ press(adminId, previousCover), press(adminId, cover), press(adminId, preview), press(adminId, cover) ]);
    assert.deepEqual(callbackAnswers.map(answer => answer.show_alert), [ true, undefined, true, true ]);
    assert.equal(await memory.getCommand(adminId), 'pt_img_ai');
    await send(adminId, 'Meditação de hoje');
    await press(adminId, preview);
    assert.equal(callbackAnswers.at(-1)?.show_alert, true);
    assert.equal(await memory.getCommand(adminId), 'pt_img_ai');
    assert.equal(aiRequests.length, 0);
    assert.equal(activity.length, 4);
  });

  it('keeps the chat idle when sending the first workflow prompt fails', async () => {
    await send(adminId, '/pt_menu');
    rejectNextPrompt = true;
    await press(adminId, button('Criar capa com IA'));
    assert.equal(await memory.exists(adminId), false);
    await send(adminId, text);
    assert.match(replies.at(-1)!, /youtu\.be\/example/);
    assert.deepEqual(aiRequests, []);
  });

  it('rechecks editor access when a current menu button is pressed', async () => {
    await whitelist.add(editorId);
    const editorActions = [ 'Publicar meditação no canal', 'Criar vídeo', 'Criar capa com IA' ];
    for (const label of editorActions) {
      await send(editorId, '/pt_menu');
      const editorButton = button(label);
      await whitelist.remove(editorId);
      await press(editorId, editorButton);
      assert.match(replies.at(-1)!, /approved editors/);
      assert.equal(await memory.exists(editorId), false);
      await whitelist.add(editorId);
    }

    await whitelist.remove(editorId);
    await send(editorId, '/pt_menu');
    assert.ok(keyboard?.flat().every(key => !editorActions.includes(key.text)));
    assert.deepEqual(telegramMethods, []);
  });

  it("acknowledges invalid and inaccessible buttons and applies chat admission to valid buttons", async () => {
    await send(visitorId, "/pt_menu");
    const preview = button("Pré-visualizar meditação");
    await press(visitorId, preview, { chatId: editorId });
    await press(visitorId, preview, { chatId: -42, type: "group" });
    await press(visitorId, preview, { inaccessible: true });
    await press(visitorId, { ...preview, data: "menu:unknown" });
    assert.equal(callbackAnswers.length, 4);
    assert.ok(callbackAnswers.every(answer => answer.show_alert && answer.text?.includes("/pt_menu")));
    await blacklist.add(visitorId);
    await press(visitorId, preview);
    assert.match(replies.at(-1)!, /blacklisted/);
    await blacklist.remove(visitorId);
    await send(visitorId, "/pt_menu");
    config.runningEnv = "development";
    await press(visitorId, button("Pré-visualizar meditação"));
    assert.match(replies.at(-1)!, /developing/);
    assert.equal(await memory.exists(visitorId), false);
    assert.equal(activity.length, 2);
    assert.equal(callbackAnswers.length, 6);
  });

  it("validates the configured admin user ID", () => {
    try {
      process.env.ADMIN_CHAT_ID = "4.2e1";
      assert.throws(() => new BotUtilsService(), /ADMIN_CHAT_ID must be a positive decimal/);
    } finally {
      process.env.ADMIN_CHAT_ID = testEnv.ADMIN_CHAT_ID;
    }
  });

  it('retires static covers and gallery commands for visitors and the admin', async () => {
    await send(visitorId, text);
    assert.ok(replies.some(reply => reply.includes('[▶ YouTube]')));
    assert.equal(activity[0].username, undefined);
    for (const user of [ visitorId, adminId ]) {
      for (const name of [ 'pt_img', ...retiredGalleryCommands ]) {
        await send(user, '/' + name);
        assert.match(replies.at(-1)!, /Comando desconhecido/);
      }
      assert.equal(await memory.exists(user), false);
      await send(user, '/pt_menu');
      const labels = keyboard?.flat().map(key => key.text);
      assert.ok(labels && !labels.includes('Imagens') && !labels.includes('Adicionar imagem à galeria'));
      assert.equal(labels.includes('Criar capa com IA'), user === adminId);
      await send(user, '/pt_info');
      assert.doesNotMatch(replies.at(-1)!, /\/(?:images|img_add|img_choose|chosen_img)\b/);
    }
    await send(visitorId, '/pt_enviar');
    assert.match(replies.at(-1)!, /approved editors/);
    assert.equal(await memory.exists(visitorId), false);
    assert.deepEqual(telegramMethods, []);
  });

  it("blocks before recording activity or dispatching commands, even for an allowlisted sender", async () => {
    await whitelist.add(editorId);
    await blacklist.add(editorId);
    await send(editorId, "/pt_enviar", "new_handle");
    assert.deepEqual(activity, []);
    assert.equal(await memory.exists(editorId), false);
    assert.match(replies.at(-1)!, /blacklisted/);
  });

  it("preserves development admission when Telegram rejects admin notifications", async () => {
    config.runningEnv = "development";
    adminDeliveryFails = true;
    await whitelist.add(editorId);
    await send(visitorId, "/start");
    await send(adminId, "/start");
    await send(editorId, "/start");
    assert.deepEqual(activity.map(user => user.id), [ adminId, editorId ]);
    assert.match(replies[0], /developing/);
    assert.match(notifications[0], new RegExp(String(visitorId)));
    assert.equal(notifications.length, 2);
  });

  it("allows the admin to use editor commands without a whitelist entry", async () => {
    assert.deepEqual(await whitelist.fullList(), []);
    await send(adminId, '/pt_img_ai Uma capa');
    assert.equal(await memory.getCommand(adminId), 'pt_img_ai');
    assert.ok(button('CRIAR IMAGEM'));
    assert.deepEqual(await whitelist.fullList(), []);
  });

  it("restricts list management and reporting to the admin sender", async () => {
    for (const name of [ "whitelist", "blacklist" ]) {
      for (const operation of [ "add", "rm", "all" ]) {
        await send(visitorId, `/${ name }_${ operation } ${ editorId }`, "admin_handle", adminId);
        assert.match(replies.at(-1)!, /Not allowed/);
      }
    }
    assert.deepEqual(await whitelist.fullList(), []);
    assert.deepEqual(await blacklist.fullList(), []);
    await send(visitorId, "/report", "admin_handle", adminId);
    assert.match(replies.at(-1)!, /can't report/);
    await send(adminId, "/report");
    assert.equal(replies.at(-1), "@editor: 2\n");
  });

  for (const name of [ "whitelist", "blacklist" ]) {
    it(`validates ${ name } inputs and manages numeric entries idempotently`, async () => {
      await send(adminId, `/${ name }_add ${ editorId } 111`);
      assert.match(replies.at(-1)!, /positive Telegram user ID/);
      await send(adminId, `/${ name }_rm @editor`);
      assert.match(replies.at(-1)!, /positive Telegram user ID/);
      await send(adminId, `/${ name }_all`);
      assert.equal(replies.at(-1), "List is empty");
      for (const value of [ String(editorId), `0${ editorId }` ]) {
        await send(adminId, `/${ name }_add ${ value }`);
        assert.equal(replies.at(-1), "Done");
      }
      await send(adminId, `/${ name }_all`);
      assert.equal(replies.at(-1), String(editorId));
      await send(adminId, `/${ name }_rm ${ editorId }`);
      assert.equal(replies.at(-1), "Done");
      await send(adminId, `/${ name }_all`);
      assert.equal(replies.at(-1), "List is empty");
    });
  }

  it("keeps editor access after a handle changes or disappears", async () => {
    await whitelist.add(editorId);
    await send(visitorId, "/pt_enviar", "old_handle");
    assert.equal(await memory.exists(visitorId), false);
    await send(editorId, "/pt_enviar", "old_handle");
    await Promise.all([ send(editorId, audio, "new_handle"), send(editorId, text) ]);
    assert.deepEqual(telegramMethods, [ "sendAudio" ]);
    const upload = telegramUploads[0];
    assert.equal(upload.get("chat_id"), "@test_channel");
    assert.equal(upload.get("parse_mode"), "Markdown");
    assert.match(String(upload.get("caption")), /youtu\.be\/example/);
    assert.match(String(upload.get("duration")), /^\d+$/);
    const uploadedAudio = upload.get("audio");
    assert.ok(uploadedAudio instanceof File);
    assert.equal(uploadedAudio.name, String(editorId));
    assert.equal(await uploadedAudio.text(), "audio bytes");
    assert.equal(await memory.exists(editorId), false);
    await assert.rejects(stat(audioPath), { code: "ENOENT" });
  });

  const workflows = [
    { command: "pt_enviar", inputs: [ audio, text ] },
  ];
  for (const { command, inputs } of workflows) {
    for (const [ index, first ] of inputs.entries()) {
      it(`cleans up /${ command } after revocation with ${ typeof first === "string" ? "text" : "media" } first`, async () => {
        await send(adminId, `/whitelist_add ${ editorId }`);
        await send(editorId, `/${ command }`);
        await send(editorId, first);
        assert.equal(await memory.exists(editorId), true);
        await send(adminId, `/whitelist_rm ${ editorId }`);
        await send(editorId, inputs[1 - index]);
        assert.match(replies.at(-1)!, /approved editors/);
        assert.deepEqual(telegramMethods, []);
        assert.equal(await memory.exists(editorId), false);
        await assert.rejects(stat(audioPath), { code: "ENOENT" });
      });
    }

    it(`checks /${ command } permissions again after the final media download`, async () => {
      await whitelist.add(editorId);
      await send(editorId, `/${ command }`);
      await send(editorId, inputs[1]);
      const originalDownload = downloadFile;
      downloadFile = async id => {
        await whitelist.remove(editorId);
        return originalDownload(id);
      };
      await send(editorId, inputs[0]);
      assert.match(replies.at(-1)!, /approved editors/);
      assert.deepEqual(telegramMethods, []);
      assert.equal(await memory.exists(editorId), false);
      await assert.rejects(stat(audioPath), { code: "ENOENT" });
    });
  }

  it("clears an active upload when a new block prevents the next update from reaching it", async () => {
    await whitelist.add(editorId);
    await send(editorId, "/pt_enviar");
    await send(editorId, audio);
    await blacklist.add(editorId);
    await send(editorId, text);
    assert.equal(await memory.exists(editorId), false);
    assert.equal(activity.length, 2);
    assert.deepEqual(telegramMethods, []);
  });
});
