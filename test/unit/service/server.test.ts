import type { Server } from "bun";
import { after, before, describe, it } from "mocha";
import mongoose from "mongoose";
import * as assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { chromium } from "playwright";
import { Container } from "typedi";
import type ImageDto from "../../../src/dto/image.dto";
import { uploadLimitBytes, uploadTooLarge } from "../../../src/service/media-limits";
import { TelegramChatUnavailable } from "../../../src/service/telegram-bot/telegram-rejection";
import { launchData, miniAppFixture } from "../../support/mini-app";

describe("[Unit] HTTP server", () => {
  const environmentKeys = [ "RUNNING_ENV", "DB_TYPE", "PORT", "BOT_TOKEN", "ADMIN_CHAT_ID" ];
  const previousEnvironment = new Map(environmentKeys.map(key => [ key, process.env[key] ]));
  const stateDescriptor = Object.getOwnPropertyDescriptor(mongoose.connection, "readyState");
  const registeredTokens: string[] = [];
  let connectionState = 0;
  let httpServer: Server<undefined> | undefined;
  let baseUrl: string;
  let startupNotification: string;
  const botToken = "test-bot-token";
  const telegramUser = { id: 7000000001, username: "editor" };
  let fixture: ReturnType<typeof miniAppFixture>;
  let jobRoot: string;
  const images: ImageDto[] = [ "cover one", "cover one.png" ].map(id => ({
    domainId: id,
    file: { domainId: id, id, file: Buffer.from(id) },
  }));

  before(async () => {
    process.env.RUNNING_ENV = "test";
    process.env.DB_TYPE = "mongodb";
    process.env.PORT = "0";
    process.env.BOT_TOKEN = botToken;
    process.env.ADMIN_CHAT_ID = "123";
    Object.defineProperty(mongoose.connection, "readyState", {
      configurable: true,
      get: () => connectionState,
    });

    const config = require("../../../src/config").default;
    Container.set(config.deps.service.image.name, {
      getById: async (id: string) => images.find(image => image.file.id === id) ?? null,
      getAll: async () => images,
    });
    const { default: BotUtilsService } = require("../../../src/service/telegram-bot/bot-utils.service") as
        typeof import("../../../src/service/telegram-bot/bot-utils.service");
    const botUtils = new BotUtilsService();
    botUtils.sendMessage = async (_, message) => {
      startupNotification = message;
      throw new Error("Bad Request: chat not found");
    };
    Container.set(config.deps.service.botUtils.name, botUtils);
    Container.set(config.deps.service.lists.name, { admission: async () => "allowed" });
    registeredTokens.push(config.deps.service.image.name, config.deps.service.botUtils.name,
        config.deps.service.lists.name, "server");

    jobRoot = await mkdtemp(".mini-app-server-test-");
    fixture = miniAppFixture(jobRoot);
    require("../../../src/server").default(fixture.services);
    httpServer = Container.get<Server<undefined>>("server");
    baseUrl = `http://127.0.0.1:${ httpServer.port }`;
  });

  after(async () => {
    await httpServer?.stop(true);
    if (jobRoot) await rm(jobRoot, { recursive: true, force: true });
    for (const token of registeredTokens) Container.remove(token);
    if (stateDescriptor) Object.defineProperty(mongoose.connection, "readyState", stateDescriptor);
    else Reflect.deleteProperty(mongoose.connection, "readyState");
    for (const [ key, value ] of previousEnvironment) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });

  it("reports unavailable while MongoDB is disconnected", async () => {
    connectionState = 0;
    const response = await fetch(`${ baseUrl }/health`);
    assert.equal(response.status, 503);
    assert.deepEqual(await response.json(), { status: "unavailable" });
  });

  it("reports ready only while MongoDB is connected", async () => {
    connectionState = 1;
    const response = await fetch(`${ baseUrl }/health`);
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), { status: "ok" });
  });

  it("serves the landing page and gallery as HTML", async () => {
    for (const [ path, title ] of [ [ "/", "10McJ Bot" ], [ "/images", "The images" ] ]) {
      const response = await fetch(`${ baseUrl }${ path }`);
      assert.equal(response.status, 200);
      assert.match(response.headers.get("content-type") ?? "", /^text\/html/);
      assert.ok((await response.text()).includes(`<title>${ title }</title>`));
    }
  });

  it("serves the compiled Angular shell and bundles", async () => {
    let shell: string | undefined;
    for (const path of [ "/mini-app", "/mini-app/", "/mini-app/client-route" ]) {
      const response = await fetch(baseUrl + path);
      assert.equal(response.status, 200);
      assert.match(response.headers.get("content-type") ?? "", /text\/html/);
      assert.equal(response.headers.get("cache-control"), "no-cache");
      const html = await response.text();
      assert.match(html, /<base href="\/mini-app\/">/);
      assert.match(html, /<app-root>/);
      shell ??= html;
      assert.equal(html, shell);
    }
    assert.ok(shell);
    const assets = [ ...shell.matchAll(/(?:src|href)="([^"]+\.(js|css))"/g) ];
    assert.ok(assets.some(asset => asset[2] === "js"));
    assert.ok(assets.some(asset => asset[2] === "css"));
    for (const [ , path, extension ] of assets) {
      const url = new URL(path, baseUrl + "/mini-app/");
      assert.equal(url.origin, baseUrl);
      const response = await fetch(url, { method: "HEAD" });
      assert.equal(response.status, 200);
      assert.match(response.headers.get("content-type") ?? "", extension === "js" ? /javascript/ : /text\/css/);
      assert.match(response.headers.get("cache-control") ?? "", /immutable/);
    }

    for (const path of [
      "src/main.ts", "src/app/app.html", "src/missing", "vendor/manifest.json", "bootstrap.js",
      "missing.js", "package.json", "api/unknown", "api",
    ]) {
      assert.equal((await fetch(`${ baseUrl }/mini-app/${ path }`)).status, 404);
    }
  });

  it("routes Mini App requests through Telegram authentication", async () => {
    const response = await fetch(baseUrl + "/mini-app/api/session", { method: "POST" });
    assert.equal(response.status, 401);
    assert.equal(typeof (await response.json()).error, "string");
  });

  it("serves non-editor Mini App sessions when Telegram rejects the startup notification", async () => {
    assert.match(startupNotification, /^Site is up in /);
    const response = await fetch(baseUrl + "/mini-app/api/session", {
      method: "POST",
      headers: { authorization: "tma " + launchData(telegramUser.id + 1) },
    });
    assert.equal(response.status, 200);
    assert.deepEqual((await response.json()).capabilities, {
      previewAudio: true, createVideo: false, createCover: false, publishChannel: false,
      meditations: false, suggestTags: false,
    });
  });

  it("offers a podcast retry when the session is unavailable and refreshes the status", async function () {
    this.timeout(15_000);
    const browser = await chromium.launch();
    const upcoming = fixture.services.site.upcoming;
    const notice = 'A sessão do podcast já não é válida. Contacta o administrador para a renovar.';
    let firstCheck = true;
    fixture.services.site.upcoming = async () => {
      const result = await upcoming();
      const checked = firstCheck ? result.map(record => ({
        ...record, podcastNotice: notice, status: { ...record.status, podcast: null },
      })) : result;
      firstCheck = false;
      return checked;
    };
    try {
      const page = await browser.newPage();
      await page.route('https://telegram.org/js/telegram-web-app.js?65', route => route.fulfill({
        contentType: 'text/javascript',
        body: `window.Telegram = { WebApp: { initData: ${ JSON.stringify(launchData()) },
          ready() {}, expand() {}, isVersionAtLeast() { return true; } } };`,
      }));
      await page.goto(baseUrl + '/mini-app?view=upcoming');
      await page.getByText(notice, { exact: true }).waitFor();
      await page.getByRole('button', { name: 'Voltar a verificar o podcast' }).click();
      await page.getByText('Uma pausa', { exact: true }).waitFor();
      await page.getByText(notice, { exact: true }).waitFor({ state: 'detached' });
    } finally {
      fixture.services.site.upcoming = upcoming;
      await browser.close();
    }
  });

  it("runs the signed Telegram flow using the compiled Mini App", async function () {
    this.timeout(90_000);
    const appUrl = baseUrl + "/mini-app";
    const previousLabel = process.env.PODCAST_LABEL;
    const browser = await chromium.launch();
    try {
      delete process.env.PODCAST_LABEL;
      const context = await browser.newContext({
        viewport: { width: 390, height: 844 },
        isMobile: true,
        hasTouch: true,
        permissions: [ "clipboard-read", "clipboard-write" ],
      });
      await context.route("https://telegram.org/js/telegram-web-app.js?65", route => route.fulfill({
        contentType: "text/javascript",
        body: `
          window.Telegram = { WebApp: {
            initData: new URLSearchParams(location.hash.slice(1)).get("tgWebAppData") ?? "",
            isVersionAtLeast: () => true,
            ready() {},
            expand() {},
            shareMessage: (id, done) => done(id === "prepared-message"),
            requestWriteAccess: done => {
              const { dataset } = document.documentElement;
              const allowed = dataset.allowMessages === "true";
              dataset.writeAccess = String(allowed);
              done(allowed);
            },
            close: () => { document.documentElement.dataset.closed = "true"; }
          } };
        `,
      }));

      const pageErrors: string[] = [];
      const compilerRequests: string[] = [];
      const openMiniApp = async (launch = "", toolPath = "") => {
        const page = await context.newPage();
        page.on("pageerror", error => pageErrors.push(error.message));
        page.on("request", request => {
          const path = new URL(request.url()).pathname;
          if (/^\/mini-app\/(?:src\/|vendor\/|bootstrap\.js$)/.test(path)) compilerRequests.push(path);
        });
        page.setDefaultTimeout(10_000);
        await page.goto(appUrl + toolPath + launch);
        return page;
      };

      const browserPage = await openMiniApp();
      await browserPage.getByText("Abre a conversa privada com o bot", { exact: false }).waitFor();
      await browserPage.close();

      const expiredPage = await openMiniApp(signedLaunch(3700));
      await expiredPage.getByText("A sessão expirou.", { exact: false }).waitFor();
      await expiredPage.close();

      const memberLaunch = signedLaunch(0, telegramUser.id + 1);
      const memberPage = await openMiniApp(memberLaunch, "/audio");
      const memberMenu = memberPage.getByRole('navigation', { name: 'Ferramentas' });
      await memberMenu.waitFor();
      assert.deepEqual((await memberMenu.getByRole('button').allTextContents()).map(label => label.trim()), [
        'Histórico', 'Preparar mensagens',
      ]);
      assert.equal(memberPage.url(), appUrl + '/audio' + memberLaunch);
      assert.equal(await memberPage.getByRole("banner").innerText(), "10 Minutos com Jesus");
      const themedColors = await memberMenu.getByRole("button", { name: "Preparar mensagens" }).evaluate(button => {
        const root = document.documentElement;
        root.style.setProperty("--tg-theme-bg-color", "#232838");
        root.style.setProperty("--tg-theme-text-color", "#f0eaf7");
        root.style.setProperty("--tg-theme-link-color", "#b9a2ff");
        const colorsFor = (scheme: string) => {
          root.style.setProperty("--tg-color-scheme", scheme);
          const styles = getComputedStyle(root);
          return {
            scheme: styles.colorScheme,
            background: styles.backgroundColor,
            text: styles.color,
            button: getComputedStyle(button).color,
          };
        };
        return { light: colorsFor("light"), dark: colorsFor("dark") };
      });
      assert.deepEqual(themedColors, {
        light: {
          scheme: "light", background: "rgb(245, 250, 251)", text: "rgb(16, 47, 53)", button: "rgb(1, 95, 107)",
        },
        dark: {
          scheme: "dark", background: "rgb(8, 30, 35)", text: "rgb(239, 251, 252)", button: "rgb(3, 194, 220)",
        },
      });
      const { execFileSync } = await import('node:child_process');
      const audioFile = {
        name: 'meditacao.mp3', mimeType: 'audio/mpeg',
        buffer: execFileSync('ffmpeg', [ '-v', 'error', '-f', 'lavfi', '-i', 'sine=frequency=250',
          '-t', '12', '-f', 'mp3', 'pipe:1' ]),
      };
      const meditation = "https://youtu.be/abcd1234\n\n*Bom dia*\n_Descrição_";
      const memberButton = (name: string) => memberPage.getByRole('button', { name, exact: true });
      const openPreview = async (view: string) => {
        await memberPage.goto(appUrl + '?view=' + view + memberLaunch);
        await memberPage.getByRole('heading', { name: 'Preparar mensagens', exact: true }).waitFor();
        await memberButton('Colar texto completo').click();
        await memberPage.getByLabel('Texto da meditação').fill(meditation);
        await memberButton('Pré-visualizar').click();
        await memberPage.getByRole('region', { name: 'Pré-visualização para Telegram' }).waitFor();
      };
      await openPreview('audio');
      const memberAudioSection = memberPage.getByRole('region', { name: 'Áudio para o Telegram' });
      await memberAudioSection.getByRole('button', { name: 'Adicionar áudio' }).click();
      const memberAudio = memberAudioSection.getByLabel('Ficheiro MP3');
      assert.equal(await memberAudio.getAttribute('accept'), '.mp3,audio/mpeg');
      await memberAudio.setInputFiles({ ...audioFile, buffer: Buffer.alloc(0) });
      assert.ok(await memberButton('Enviar áudio com legenda').isDisabled());
      await memberAudio.setInputFiles({ ...audioFile, buffer: Buffer.from('not an MP3') });
      await memberButton('Enviar áudio com legenda').click();
      await memberPage.getByRole('alert').getByText(/Escolhe um ficheiro MP3 válido/).waitFor();
      await memberButton('Substituir áudio').click();
      await memberAudio.setInputFiles(audioFile);
      await memberButton('Enviar áudio com legenda').click();
      await memberPage.locator('audio').waitFor();
      assert.equal(await memberButton('Publicar no canal').count(), 0);
      await memberButton('Substituir áudio').click();
      await memberButton('Cancelar').click();
      await memberPage.locator('audio').waitFor();
      assert.ok(await memberButton('Substituir áudio').evaluate(element => element === document.activeElement));
      await memberButton('Editar texto').click();
      assert.equal(await memberPage.getByLabel('Título', { exact: true }).inputValue(), 'Bom dia');
      await memberButton('Pré-visualizar').click();
      await memberButton('Adicionar áudio').waitFor();
      assert.equal(await memberPage.locator('audio').count(), 0);
      await memberPage.route('**/mini-app/api/session', async route => {
        const response = await route.fetch();
        const session = await response.json();
        session.capabilities.previewAudio = false;
        await route.fulfill({ response, json: session });
      });
      await openPreview('textos');
      assert.equal(await memberButton('Adicionar áudio').count(), 0);
      assert.ok(await memberButton('Copiar Markdown').isVisible());
      await memberPage.close();

      const launch = signedLaunch();
      const uploadPage = await openMiniApp(launch, "?view=video");
      await uploadPage.getByRole('heading', { name: 'Criar vídeo', exact: true }).waitFor();
      const videoAudio = uploadPage.getByLabel('Áudio da meditação');
      const validationMessage = await videoAudio.evaluate((element, size) => {
        const input = element as HTMLInputElement;
        const files = new DataTransfer();
        files.items.add(new File([ new Uint8Array(size) ], 'grande.mp3', { type: 'audio/mpeg' }));
        input.files = files.files;
        input.dispatchEvent(new Event('change', { bubbles: true }));
        return input.validationMessage;
      }, uploadLimitBytes + 1);
      assert.equal(validationMessage, uploadTooLarge);
      await uploadPage.close();

      const page = await openMiniApp(launch);
      const loggedLabels: string[] = [];
      page.on('console', message => {
        if (message.text().includes('Publicação áudio')) loggedLabels.push(message.text());
      });
      const button = (name: string) => page.getByRole('button', { name, exact: true });
      const heading = (name: string) => page.getByRole('heading', { name, exact: true, level: 1 });
      const menu = page.getByRole('navigation', { name: 'Ferramentas' });
      const back = button('Voltar ao menu');
      const checkView = async (name: string) => {
        await heading(name).waitFor();
        assert.ok(await heading(name).evaluate(element => element === document.activeElement));
        assert.equal(await page.evaluate(() => window.scrollY), 0);
        assert.equal(page.url(), appUrl + launch);
      };
      const openTool = async (name: string) => {
        await menu.getByRole('button', { name, exact: true }).click();
        await checkView(name);
      };
      const switchTool = async (name: string) => {
        await back.click();
        await checkView('Ferramentas');
        await openTool(name);
      };
      const result = (heading: string) => page.getByRole('article').filter({
        has: page.getByRole('heading', { name: heading, exact: true }),
      });
      const openResult = async (heading: string, media: 'img' | 'video' | 'audio') => {
        await checkView('Histórico');
        const article = result(heading);
        await article.getByRole('button', { name: 'Abrir resultado' }).click().catch(async error => {
          throw new Error(`The app could not open ${ heading }.\n${ await page.locator('main').innerText() }`, { cause: error });
        });
        await article.locator(media).waitFor();
        assert.match((await article.getByRole('link', { name: /^Descarregar/ }).getAttribute('href')) ?? '', /^blob:/);
      };
      await menu.waitFor();
      assert.deepEqual((await menu.getByRole('button').allTextContents()).map(label => label.trim()), [
        'Meditações do site', 'Criar capa com IA', 'Criar vídeo', 'Histórico', 'Preparar mensagens',
      ]);
      await openTool('Preparar mensagens');
      await button('Colar texto completo').click();
      await page.getByLabel("Texto da meditação").fill(meditation);
      await button('Preencher campos com este texto').click();
      assert.equal(await page.getByLabel('Ligação do YouTube').inputValue(), 'https://youtu.be/abcd1234');
      assert.equal(await page.getByLabel('Título', { exact: true }).inputValue(), 'Bom dia');
      assert.equal(await page.getByLabel('Subtítulo (opcional)').inputValue(), 'Descrição');
      await button('Pré-visualizar').click();
      const preview = page.getByRole("region", { name: "Pré-visualização para Telegram" });
      await preview.waitFor();
      assert.equal(await preview.locator("strong").textContent(), "Bom dia");
      assert.equal(await page.evaluate(() => document.activeElement?.id), "result-title");
      await button('Partilhar texto no Telegram').click();
      await page.getByText("Meditação partilhada.").waitFor();
      const share = fixture.sends.find(s => s.method === 'savePreparedInlineMessage');
      assert.match(String(share?.form.get('result')), /\*Bom dia\*/);
      const snackBar = page.locator("mat-snack-bar-container");
      await button("Copiar Markdown").click();
      await snackBar.getByText("Texto para Telegram copiado.", { exact: true }).waitFor();
      assert.match(await page.evaluate(() => navigator.clipboard.readText()), /\*Bom dia\*/);
      await page.getByText("Signal", { exact: true }).click();
      await page.getByRole("button", { name: "Copiar texto" }).click();
      await snackBar.getByText("Texto para Signal copiado.", { exact: true }).waitFor();
      assert.match(await page.evaluate(() => navigator.clipboard.readText()), /Bom dia\n\nDescrição/);
      assert.equal(await button('Adicionar áudio').count(), 0);
      await switchTool('Preparar mensagens');
      await page.getByRole('region', { name: 'Texto para Signal' }).waitFor();
      await button('Nova mensagem').click();
      assert.equal(await page.getByLabel('Título', { exact: true }).inputValue(), '');
      await page.getByLabel('Ligação do YouTube').fill('https://youtu.be/example');
      await page.getByLabel('Título', { exact: true }).fill('Uma manhã nova');
      await button('Pré-visualizar').click();
      await button('Adicionar áudio').click();
      const mp3 = page.getByLabel('Ficheiro MP3');
      assert.ok(await mp3.evaluate(input => input === document.activeElement));
      await mp3.setInputFiles(audioFile);
      await page.getByText('Signal', { exact: true }).click();
      await mp3.waitFor({ state: 'hidden' });
      await page.getByText('Telegram', { exact: true }).click();
      await mp3.waitFor();
      assert.match(await mp3.inputValue(), /meditacao\.mp3$/);
      const privateAudio = () => fixture.sends.filter(s =>
          s.method === 'sendAudio' && s.form.get('chat_id') === String(telegramUser.id));
      assert.equal(privateAudio().length, 0);
      await page.route('**/mini-app/api/audio/preview', route =>
          route.fulfill({ status: 429, json: { error: 'Tenta novamente daqui a pouco.' } }), { times: 1 });
      await button('Enviar áudio com legenda').click();
      await page.getByText('Tenta novamente daqui a pouco.').waitFor();
      assert.match(await mp3.inputValue(), /meditacao\.mp3$/);
      const releaseAudio = Promise.withResolvers<void>();
      await page.route('**/mini-app/api/audio/preview', async route => {
        await releaseAudio.promise;
        await route.continue();
      }, { times: 1 });
      await button('Enviar áudio com legenda').click();
      await page.getByRole('progressbar', { name: 'A carregar MP3' }).waitFor();
      await back.click();
      await checkView('Ferramentas');
      releaseAudio.resolve();
      const audioSent = page.getByText('Áudio com legenda enviado para a tua conversa privada.', { exact: true });
      await audioSent.waitFor({ state: 'attached' });
      assert.ok(await heading('Ferramentas').isVisible());
      await openTool('Preparar mensagens');
      await audioSent.waitFor();
      assert.equal(privateAudio().length, 1);
      assert.match(String(privateAudio()[0].form.get('caption')), /\*Uma manhã nova\*/);
      await page.waitForFunction(() => (document.querySelector('audio')?.duration ?? 0) > 10);
      await page.locator('audio').evaluate(audio => { (audio as HTMLAudioElement).currentTime = 3; });
      await page.getByText('Signal', { exact: true }).click();
      await button('Copiar texto').waitFor();
      assert.equal(await button('Publicar no canal').count(), 0);
      await page.getByText('Telegram', { exact: true }).click();
      await page.locator('audio[controls]').waitFor();
      assert.equal(await page.locator('audio').evaluate(audio => (audio as HTMLAudioElement).currentTime), 3);
      assert.match(await page.getByRole('link', { name: /^Descarregar/ }).getAttribute('href') ?? '', /^blob:/);
      await button('Publicar no canal').click();
      await page.getByText('meditations', { exact: true }).waitFor();
      const channelSends = () => fixture.sends.filter(s => s.method === 'sendAudio' && s.form.get('chat_id') === '@meditations');
      assert.equal(channelSends().length, 0);
      await button('Confirmar publicação').click();
      await page.getByText('Áudio publicado no canal meditations.').waitFor();
      assert.equal(await button('Publicar no canal').count(), 0);
      await switchTool('Histórico');
      await openResult('Pré-visualização do áudio', 'audio');
      assert.match(await result('Pré-visualização do áudio').innerText(), /Uma manhã nova/);
      assert.equal(await button('Publicar no canal').count(), 0);
      await result('Publicação no canal').getByText('Concluído', { exact: true }).waitFor();
      assert.equal(channelSends().length, 1);
      assert.match(String(channelSends()[0].form.get('caption')), /Uma manhã nova/);

      const { covers } = fixture;
      await switchTool('Criar capa com IA');
      await page.getByLabel('Título', { exact: true }).fill('Dar graças');
      assert.equal(await page.getByLabel('Modelo', { exact: true }).count(), 0);
      await page.getByLabel('Etiqueta especial (opcional)').fill('   ');
      const code = page.getByLabel('Hexadecimal');
      const picker = page.getByLabel('Escolher outra cor');
      await code.fill('xx');
      assert.ok(await button('Criar capa').isDisabled());
      await page.getByRole('alert').getByText(/dígitos hexadecimais/).waitFor();
      await code.fill('#abc');
      await page.getByRole('group', { name: 'Cor da linha' }).getByRole('alert').waitFor({ state: 'detached' });
      assert.equal(await picker.inputValue(), '#aabbcc');
      await picker.fill('#33aa77');
      await page.waitForFunction(() => document.querySelector<HTMLInputElement>('[name="separatorColor"]')?.value === '#33aa77');
      await button('Criar capa').click();
      await openResult('Capa com IA', 'img');
      assert.deepEqual(covers[0].style, { layout: 'vertical', template: 'regular', separatorColor: '#33aa77' });
      assert.equal(covers[0].specialTag, null);

      let videoAttempts = 0;
      const send = fixture.services.telegram.apiMethod;
      fixture.services.telegram.apiMethod = async (...args) => {
        if (args[0] === 'sendVideo' && ++videoAttempts === 1) throw new TelegramChatUnavailable();
        await send(...args);
      };
      await switchTool('Criar vídeo');
      await page.getByLabel('Áudio da meditação').setInputFiles(audioFile);
      const photo = page.getByLabel('Fotografia');
      await photo.setInputFiles('files/rapaz.jpg');
      await page.route('**/mini-app/api/video', async route => {
        await button('Criar vídeo').and(page.locator(':disabled')).waitFor();
        assert.ok(await back.isEnabled());
        await route.fulfill({ status: 422, json: { error: 'Não foi possível criar o vídeo.' } });
      }, { times: 1 });
      await button('Criar vídeo').click();
      await page.getByRole('alert').getByText('Não foi possível criar o vídeo.').waitFor();
      assert.ok(await back.isEnabled());
      assert.ok(await heading('Criar vídeo').isVisible());
      assert.match(await photo.inputValue(), /rapaz\.jpg$/);
      assert.match(await page.getByLabel('Áudio da meditação').inputValue(), /meditacao\.mp3$/);
      assert.equal(page.url(), appUrl + launch);
      const releaseVideo = Promise.withResolvers<void>();
      await page.route('**/mini-app/api/video', async route => {
        await releaseVideo.promise;
        await route.continue();
      }, { times: 1 });
      await button('Criar vídeo').click();
      await page.getByRole('progressbar', { name: 'A enviar vídeo' }).waitFor();
      await back.click();
      await button('Meditações do site').click();
      await page.getByRole('menuitem', { name: 'Sugerir etiquetas' }).click();
      await page.getByLabel('Áudio em MP3').setInputFiles(audioFile);
      await button('Sugerir etiquetas').click();
      await result('Sugestões de etiquetas').getByText('Oração', { exact: true }).waitFor();
      await page.getByRole('progressbar', { name: 'A enviar · Vídeo' }).waitFor();
      await switchTool('Criar vídeo');
      assert.ok(await button('Criar vídeo').isDisabled());
      releaseVideo.resolve();
      await button('Criar vídeo').and(page.locator(':enabled')).waitFor();
      assert.ok(await heading('Criar vídeo').isVisible(), 'A late response must not redirect a new visit to the same tool');
      await switchTool('Histórico');
      await openResult('Vídeo', 'video');
      const video = result('Vídeo');
      const retryVideo = video.getByRole('button', { name: 'Tentar envio novamente' });
      await retryVideo.click();
      assert.equal(await page.locator('html').getAttribute('data-write-access'), 'false');
      assert.equal(videoAttempts, 1);
      await page.locator('html').evaluate(node => node.setAttribute('data-allow-messages', 'true'));
      await retryVideo.click();
      await video.getByText('Cópia enviada para a conversa privada.').waitFor();
      assert.equal(await page.locator('html').getAttribute('data-write-access'), 'true');
      assert.equal(videoAttempts, 2);
      assert.equal(fixture.writes.filter(write => write === 'video:' + telegramUser.id).length, 1);

      const openMeditationAction = async (name: string) => {
        await back.click();
        await checkView('Ferramentas');
        await menu.getByRole('button', { name: 'Meditações do site', exact: true }).click();
        await page.getByRole('menu', { name: 'Meditações do site' }).getByRole('menuitem', {
          name, exact: true,
        }).click();
        await checkView(name);
      };
      await openMeditationAction('Próximas meditações');
      await page.getByText('Uma pausa', { exact: false }).waitFor();
      const checkStatuses = async (label = 'Podcast') => {
        const status = page.locator('.meditation-status');
        await status.getByText('YouTube', { exact: false }).waitFor({ state: 'visible' });
        assert.deepEqual((await status.locator('li').allTextContents()).map(text => text.trim().replace(/\s+/g, ' ')),
            [ '✅ Imagem Sim', '✅ Áudio Sim', '❔ YouTube Por verificar', `✅ ${ label } Sim` ]);
        assert.ok(await status.evaluate(list => [ ...list.children ].every(item => {
          const rect = item.getBoundingClientRect();
          const parent = list.getBoundingClientRect();
          return rect.width > 0 && rect.left >= parent.left && rect.right <= parent.right && rect.bottom <= parent.bottom;
        })));
      };
      await checkStatuses();
      const findByDate = async () => {
        await openMeditationAction('Procurar por data');
        await page.getByLabel('Data da meditação').fill('2026-12-10');
        await button('Procurar meditação').click();
        await page.getByRole('heading', { name: 'Uma pausa' }).waitFor();
      };
      await findByDate();
      await checkStatuses();
      await button('Obter áudio').click();
      await openResult('Áudio do site', 'audio');

      await findByDate();
      await page.getByLabel('Nova imagem').setInputFiles('files/rapaz.jpg');
      await button('Rever alteração').click();
      await page.getByRole('img', { name: 'Nova imagem da meditação' }).waitFor();
      assert.equal(fixture.writes.includes('image'), false);
      await button('Confirmar substituição').click();
      await result('Imagem do site').getByText('Concluído', { exact: true }).waitFor();
      assert.ok(fixture.writes.includes('image'));

      await openMeditationAction('Publicar meditação no site');
      await page.getByLabel('Data da meditação').fill('2026-12-11');
      await page.getByLabel('Título', { exact: true }).fill('Uma nova meditação');
      await page.getByLabel('Autor').selectOption({ label: 'João' });
      const tags = page.getByRole('combobox', { name: 'Procurar etiquetas' });
      const prayer = page.getByRole('option', { name: 'Oração', exact: true });
      const removePrayer = button('Remover Oração');
      await tags.fill('outra');
      await page.getByRole('option', { name: 'Nenhuma etiqueta encontrada.' }).waitFor();
      assert.equal(await prayer.count(), 0);
      await tags.fill('ORACAO');
      await prayer.click();
      await removePrayer.waitFor();
      assert.equal(await tags.inputValue(), '');
      await tags.click();
      await page.getByRole('option', { name: 'Todas as etiquetas estão selecionadas.' }).waitFor();
      assert.equal(await prayer.count(), 0);
      await tags.press('Escape');
      await page.locator('mat-chip-row').getByText('Oração', { exact: true }).click();
      await removePrayer.waitFor({ state: 'detached' });
      await tags.click();
      // Material resets the active option on the first render after reopening the panel.
      // Wait for the option to be stable without selecting it before testing keyboard selection.
      await prayer.click({ trial: true });
      await tags.press('ArrowDown');
      await tags.press('Enter');
      await removePrayer.waitFor();
      await removePrayer.click();
      await removePrayer.waitFor({ state: 'detached' });
      await tags.click();
      await prayer.click();
      await page.getByLabel('Áudio da meditação').setInputFiles(audioFile);
      await button('Gerar imagem com IA').tap();
      const settings = page.getByRole('dialog', { name: 'Gerar imagem com IA' });
      await settings.getByText('Uma nova meditação').waitFor();
      await settings.getByText('11/12/2026').waitFor();
      await settings.getByLabel('Alterar fundo').setInputFiles('files/rapaz.jpg');
      await settings.getByText('rapaz.jpg', { exact: true }).waitFor();
      assert.equal(covers.length, 1);
      await button('Gerar imagem').click();
      await page.getByRole('img', { name: 'Imagem gerada para a meditação' }).waitFor();
      assert.equal(covers.length, 2);
      assert.equal(covers[1].title, 'Uma nova meditação');
      assert.equal(covers[1].date, '2026-12-11');
      assert.equal(covers[1].style.template, 'regular');
      assert.equal(covers[1].background?.size, Bun.file('files/rapaz.jpg').size);
      assert.equal(covers[1].backgroundHash, undefined);
      await button('Rever meditação').click();
      await page.getByRole('heading', { name: 'Rever publicação' }).waitFor();
      await page.getByRole('img', { name: 'Imagem da meditação' }).waitFor();
      await page.getByText('Etiquetas · Oração', { exact: false }).waitFor();
      assert.equal(fixture.writes.includes('create'), false);
      await button('Confirmar publicação no site').click();
      await result('Publicação no site').getByText('Concluído', { exact: true }).waitFor();
      assert.ok(fixture.writes.includes('create'));
      assert.deepEqual(await fixture.publications[0].image?.arrayBuffer(),
          await Bun.file('files/legacy-thumbnail-pieces/symbol.png').arrayBuffer());

      assert.equal(await page.locator("html").getAttribute("data-closed"), null);

      const releaseFailure = Promise.withResolvers<void>();
      await page.route('**/mini-app/api/meditations/suggest', async route => {
        await releaseFailure.promise;
        await route.fulfill({ status: 429, json: { error: 'Já está a decorrer uma transcrição.' } });
      }, { times: 1 });
      await openMeditationAction('Sugerir etiquetas');
      await page.getByLabel('Áudio em MP3').setInputFiles(audioFile);
      await button('Sugerir etiquetas').click();
      await page.getByRole('progressbar', { name: 'A enviar pedido' }).waitFor();
      await switchTool('Histórico');
      releaseFailure.resolve();
      const failure = page.getByRole('alert').filter({ hasText: 'Já está a decorrer uma transcrição.' });
      await failure.waitFor();
      await button('Fechar aviso').click();
      await failure.waitFor({ state: 'detached' });

      const suggest = fixture.services.site.suggest;
      fixture.services.site.suggest = async (_, signal) => {
        signal.throwIfAborted();
        return new Promise((_, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true }));
      };
      try {
        await openMeditationAction('Sugerir etiquetas');
        await page.getByLabel('Áudio em MP3').setInputFiles(audioFile);
        await button('Sugerir etiquetas').click();
        const progress = page.getByRole('progressbar', { name: 'Em curso: Sugestões de etiquetas' });
        await progress.waitFor();
        const cancel = button('Cancelar tarefa');
        assert.equal((await cancel.innerText()).trim(), '');
        await cancel.click();
        await result('Sugestões de etiquetas').getByText('Cancelado', { exact: true }).waitFor();
      } finally {
        fixture.services.site.suggest = suggest;
      }

      await page.reload();
      await menu.waitFor();
      await openTool('Histórico');
      await result('Sugestões de etiquetas').getByText('Oração', { exact: true }).waitFor();

      process.env.PODCAST_LABEL = 'Publicação áudio';
      await page.reload();
      await menu.waitFor();
      await openTool('Histórico');
      await openMeditationAction('Próximas meditações');
      await checkStatuses('Publicação áudio');
      await findByDate();
      await checkStatuses('Publicação áudio');
      assert.deepEqual(loggedLabels, []);
      assert.deepEqual(pageErrors, []);
      assert.deepEqual(compilerRequests, []);
    } finally {
      if (previousLabel === undefined) delete process.env.PODCAST_LABEL;
      else process.env.PODCAST_LABEL = previousLabel;
      await browser.close();
    }
  });

  function signedLaunch(ageInSeconds = 0, id = telegramUser.id): string {
    const params = new URLSearchParams({
      auth_date: String(Math.floor(Date.now() / 1000) - ageInSeconds),
      user: JSON.stringify({ ...telegramUser, id, first_name: "Test" }),
    });
    const data = [ ...params ].map(([ key, value ]) => `${ key }=${ value }`).join("\n");
    const key = createHmac("sha256", "WebAppData").update(botToken).digest();
    params.set("hash", createHmac("sha256", key).update(data).digest("hex"));
    return "#" + new URLSearchParams({ tgWebAppData: params.toString() });
  }

  it("serves both image URL forms and preserves encoded dots in IDs", async () => {
    for (const [ path, id ] of [
      [ "/image/cover%20one", "cover one" ],
      [ "/IMAGE/cover%20one.PNG/", "cover one" ],
      [ "/image/cover%20one%2Epng", "cover one.png" ],
    ]) {
      const response = await fetch(`${ baseUrl }${ path }`);
      assert.equal(response.status, 200);
      assert.equal(response.headers.get("content-type"), "application/octet-stream");
      assert.deepEqual(Buffer.from(await response.arrayBuffer()), Buffer.from(id));
    }

    const head = await fetch(`${ baseUrl }/image/cover%20one.png`, { method: "HEAD" });
    assert.equal(head.status, 200);
    assert.equal(await head.text(), "");
  });

  it("returns 400 for malformed IDs and 404 for missing images", async () => {
    const invalid = await fetch(`${ baseUrl }/image/%E0%A4%A`);
    assert.equal(invalid.status, 400);
    assert.equal(await invalid.text(), "Bad ID");

    const missing = await fetch(`${ baseUrl }/image/missing.png`);
    assert.equal(missing.status, 404);
    assert.equal(await missing.text(), "Image not found");
  });
});
