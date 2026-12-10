FROM oven/bun:1.4.4-debian AS base

WORKDIR /app

RUN apt-get update \
    && apt-get install -y --no-install-recommends ca-certificates fontconfig \
    && rm -rf /var/lib/apt/lists/*

FROM base AS build

COPY package.json bun.lock ./
COPY mini-app/package.json ./mini-app/
RUN bun install --frozen-lockfile

COPY tsconfig.json ./
COPY src ./src
COPY mini-app/angular.json mini-app/tsconfig*.json mini-app/.postcssrc.json ./mini-app/
COPY mini-app/src ./mini-app/src
RUN bun run build

FROM base AS production-dependencies

COPY package.json bun.lock ./
COPY mini-app/package.json ./mini-app/
RUN bun install --frozen-lockfile --production

FROM base AS codex-cli

ARG TARGETARCH
RUN apt-get update && apt-get install -y --no-install-recommends curl \
    && case "$TARGETARCH" in \
        amd64) arch=x86_64; sha=a2342a8f7f68f088be30620ccfe9cb84162c93a6b56177855961cda3ed6be392 ;; \
        arm64) arch=aarch64; sha=0b99526c185a4425fe96a2214fb7b6a6a7f7c1471883b7afbebe97e15e83e79e ;; \
        *) exit 1 ;; \
    esac \
    && curl -fsSL "https://github.com/openai/codex/releases/download/rust-v0.172.0/codex-${arch}-unknown-linux-musl.tar.gz" -o codex.tar.gz \
    && echo "$sha  codex.tar.gz" | sha256sum -c - \
    && tar -xzf codex.tar.gz \
    && install -m 0755 "codex-${arch}-unknown-linux-musl" /usr/local/bin/codex

FROM base AS whisper
RUN apt-get update && apt-get install -y --no-install-recommends curl cmake g++ make \
    && curl --retry 3 -fsSL https://codeload.github.com/ggml-org/whisper.cpp/tar.gz/4979e04f5dcaccb36057e059bbaed8a2f5288315 -o source.tgz \
    && echo "ec8e33f4c838ed459ad0a23da255c0262f150a6f54839a17e504ddf1495305d5  source.tgz" | sha256sum -c - \
    && tar xf source.tgz --strip-components=1 \
    && cmake -B out -DCMAKE_BUILD_TYPE=Release -DBUILD_SHARED_LIBS=OFF -DGGML_NATIVE=OFF -DWHISPER_BUILD_TESTS=OFF \
    && cmake --build out --config Release --target whisper-cli -j2 \
    && curl --retry 3 -fsSL https://huggingface.co/ggerganov/whisper.cpp/resolve/5359861c739e955e79d9a303bcbc70fb988958b1/ggml-base.bin -o ggml-base.bin \
    && echo "60ed5bc3dd14eea856493d334349b405782ddcaf0028d4b5df4088345fba2efe  ggml-base.bin" | sha256sum -c -

FROM base AS runtime

ENV NODE_ENV=production \
    RUNNING_ENV=production \
    DB_TYPE=mongodb \
    HOME=/home/bun \
    PLAYWRIGHT_BROWSERS_PATH=/opt/playwright \
    PORT=15000

COPY --from=production-dependencies --chown=bun:bun /app/node_modules ./node_modules

RUN sed -i 's|http://deb.debian.org|https://deb.debian.org|g' /etc/apt/sources.list.d/debian.sources \
    && apt-get update && apt-get install -y --no-install-recommends ffmpeg \
    && bun --no-env-file node_modules/playwright/cli.js install --with-deps --only-shell chromium \
    && rm -rf /var/lib/apt/lists/*

COPY --from=build --chown=bun:bun /app/build ./build
COPY --from=build --chown=bun:bun /app/dist/mini-app/browser ./dist/mini-app/browser
COPY --from=whisper /app/out/bin/whisper-cli /usr/local/bin/whisper-cli
COPY --from=whisper /app/ggml-base.bin /opt/whisper/ggml-base.bin
COPY --from=codex-cli /usr/local/bin/codex /usr/local/bin/codex
COPY --chown=bun:bun package.json ./
COPY --chown=bun:bun files ./files

RUN mkdir -p files/temp && chown bun:bun /app && chown -R bun:bun files/temp

USER bun

EXPOSE 15000

HEALTHCHECK --interval=15s --timeout=5s --start-period=45s \
    CMD ["bun", "-e", "const response = await fetch(`http://127.0.0.1:${process.env.PORT}/health`); process.exit(response.ok ? 0 : 1);"]

CMD ["bun", "build/app.js"]

FROM runtime AS development

COPY --from=build --chown=bun:bun /app/node_modules ./node_modules
COPY --from=build --chown=bun:bun /app/src ./src
COPY --chown=bun:bun tsconfig.json ./
CMD ["bun", "--watch", "build/app.js"]

FROM development AS test

ENV NODE_ENV=test RUNNING_ENV=test
COPY --from=build --chown=bun:bun /app/mini-app ./mini-app
COPY --chown=bun:bun tsconfig.test.json ./
COPY --chown=bun:bun test ./test
RUN bun run typecheck && bun run test:bot

FROM runtime AS production

RUN test "$(id -u)" -ne 0 \
    && whisper-cli --help >/dev/null 2>&1 \
    && test "$(codex --version)" = 'codex-cli 0.172.0' \
    && bun --no-env-file -e 'const fs = require("node:fs"); const dir = "files/thumbnail-examples"; const images = fs.readdirSync(dir, { withFileTypes: true }).filter(entry => entry.isFile() && /\.(?:jpe?g|png)$/i.test(entry.name)); const isGuide = entry => entry.name.toLowerCase() === "instructions.jpg"; if (!images.some(isGuide)) throw new Error("Missing thumbnail design guide"); if (images.every(isGuide)) throw new Error("Missing thumbnail examples"); for (const entry of images) fs.accessSync(`${dir}/${entry.name}`, fs.constants.R_OK);'

RUN bun --no-env-file -e 'const { chromium } = require("playwright"); const browser = await chromium.launch({ headless: true }); try { await (await browser.newPage()).goto("about:blank"); } finally { await browser.close(); }'

# Exercise the native addon and media assets with only production dependencies.
RUN ffmpeg -v error -f lavfi -i sine=frequency=220 -t 11 files/temp/smoke.wav \
    && bun --no-env-file -r reflect-metadata -e 'const Renderer = require("./build/service/ffmpeg.service").default; await new Renderer().createVideo("files/temp/smoke.wav", "files/rapaz.jpg", "files/temp/smoke.mp4", AbortSignal.timeout(60000));' \
    && ffprobe -v error -show_entries stream=codec_name files/temp/smoke.mp4 \
    && rm files/temp/smoke.wav files/temp/smoke.mp4

RUN bun --no-env-file -e 'require("reflect-metadata"); const fs = require("node:fs"); const CanvasService = require("./build/legacy/static-thumbnail/canvas.service").default; const image = await new CanvasService().generate(fs.readFileSync("files/rapaz.jpg"), "17 Novembro 2026", "10 Minutes with Jesus"); if (image.subarray(0, 8).toString("hex") !== "89504e470d0a1a0a") throw new Error("Thumbnail smoke test failed"); console.log("Production thumbnail smoke test passed");'
