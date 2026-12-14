import { serve } from "bun";
import mongoose from "mongoose";
import { readFile } from "node:fs/promises";
import { Container } from "typedi";

import config from "./config";
import { filesFolder } from "./config/constants";
import type IImageService from "./legacy/gallery/i-image.service";
import { createMiniAppMedia } from "./service/mini-app-media/media";
import { MeditationPublisher } from "./service/meditations/publisher";
import { getMeditationWorkflows, getPodcastProvider } from "./service/meditations/workflows";
import { MiniAppJobs } from "./service/telegram-mini-app/jobs";
import { maxUploadBytes } from "./service/telegram-mini-app/input";
import IBotUtilsService from "./service/telegram-bot/interfaces/i-bot-utils.service";
import type IListsService from "./service/telegram-bot/interfaces/i-lists.service";
import { createMiniAppRoutes, type MiniAppServices } from "./service/telegram-mini-app/api";
import { serveMiniApp } from "./service/telegram-mini-app/static-site";

const htmlHeaders = { 'Content-Type': 'text/html; charset=utf-8' };

export default (miniApp?: MiniAppServices) => {

  const imageService = Container.get(config.deps.service.image.name) as IImageService;
  const botUtils = Container.get(config.deps.service.botUtils.name) as IBotUtilsService;
  const lists = Container.get<IListsService>(config.deps.service.lists.name);

  const services = miniApp ?? (() => {
    const base = {
      telegram: botUtils, lists, media: createMiniAppMedia(), site: getMeditationWorkflows(),
      channel: process.env.CHANNEL, jobs: new MiniAppJobs(),
    };
    return { ...base, publisher: new MeditationPublisher(base, getPodcastProvider()) };
  })();

  const getImage = async (encodedId: string) => {
    let id: string;
    try {
      id = decodeURIComponent(encodedId);
    } catch {
      return new Response('Bad ID', { status: 400 });
    }
    const img = await imageService.getById(id);
    if (!img)
      return new Response('Image not found', { status: 404 });
    return new Response(new Uint8Array(img.file.file), { headers: { 'Content-Type': 'application/octet-stream' } });
  };

  const getGallery = async () => {
    const allImages = await imageService.getAll();
    return new Response(`
<!DOCTYPE html>
<html lang="en">
<head>
    <meta charset="UTF-8">
    <title>The images</title>
</head>
<body>
    <div style="height: 80px; width: 100%"></div>
    <div style="text-align: center; font-family: Ubuntu,'Comic Sans MS',emoji">
    Available images
        <table> ${ allImages.map(i => `
          <tr>
              <td>${ i.file.id }</td>
              <td><img style="max-height: 300px; max-width: 500px" src="/image/${ i.file.id }" alt=""></td>
          </tr> `) }
        </table>
    </div>
</body>
</html>`, { headers: htmlHeaders });
  };

  const server = serve({
    port: Number(process.env.PORT || 15000),
    hostname: '::',
    maxRequestBodySize: maxUploadBytes,
    routes: createMiniAppRoutes(services),
    async fetch(request) {
      const path = new URL(request.url).pathname.replace(/\/$/, '');
      if (request.method !== 'GET' && request.method !== 'HEAD')
        return new Response('Not found', { status: 404 });

      if (path === '/mini-app' || path.startsWith('/mini-app/')) return serveMiniApp(path);

      switch (path.toLowerCase()) {
        case '': {
          try {
            const html = await readFile(`${ filesFolder }/index.html`, 'utf8');
            return new Response(html, { headers: htmlHeaders });
          } catch {
            return new Response('Sorry, out of order', { status: 500 });
          }
        }
        case '/health': {
          const connected = mongoose.connection.readyState === 1;
          return Response.json({ status: connected ? 'ok' : 'unavailable' }, { status: connected ? 200 : 503 });
        }
        case '/images':
          return getGallery();
        default: {
          // Match the literal suffix before decoding an ID that may itself end in .png.
          const imagePath = /^\/image\/([^/]+?)(?:\.png)?$/i.exec(path);
          return imagePath ? getImage(imagePath[1]) : new Response('Not found', { status: 404 });
        }
      }
    },
    error(error) {
      console.error(error);
      return new Response('Internal Server Error', { status: 500 });
    },
  });

  Container.set('server', server);
  botUtils.notifyAdmin('Site is up in ' + config.runningEnv);
}
