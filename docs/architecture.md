# Architecture

This is a TypeScript application compiled to CommonJS and executed with Bun. TypeDI wires repositories
and services together using decorators and reflection metadata. Keep compilation with `tsc` to preserve
the existing module layout and erase interface imports in decorated services. Bun 1.4.4 supports decorator
metadata, but direct execution of the current source fails on those interface imports.

## Startup and Telegram

- `src/app.ts` loads dependencies, starts the HTTP server, prepares temporary files, and starts the bot.
- `src/config/` reads environment variables and selects repository implementations.
- `src/loaders.ts` registers dependencies with TypeDI and starts the database connection.
- `src/service/telegram-bot/bot.service.ts` registers Botgram middleware, commands, and message handlers.
- `src/service/telegram-bot/commands/` contains the Portuguese text/audio workflows and access lists.
- `src/service/telegram-bot/commands/images/` handles AI cover drafts and the Telegram review menu.
- `src/service/telegram-bot/interfaces/` defines the bot's internal service contracts.

Keep service contracts in the owning module's `interfaces/` directory. Shared service contracts live
in `src/service/interfaces/`. Use lowercase, hyphen-separated names for TypeScript source and test files.

Botgram receives updates through long polling. Telegram does not call the HTTP server.
Run a single process per bot token. Conversation state lives in memory and is lost on restart.

## Persistence and media

MongoDB stores users, request history, access lists, daily media quotas, image metadata, and file buffers.
The local repository implementations are incomplete, so use MongoDB for the current application.
`src/domain/` contains entities; `src/mappers/` translates domain, database, and DTO representations.
Repository contracts live in `src/persistence/repos/interfaces/` alongside the adapter directories.

`src/service/thumbnail/` contains the AI thumbnail service and its provider contracts.
`src/legacy/` houses the standalone static thumbnail renderer and the gallery service used by the
web gallery and previously saved cover backgrounds.
`src/service/thumbnail/providers/` contains the Codex CLI and ChatGPT browser implementations.
The renderers use the assets in `files/`.
Downloaded media is temporary and kept in `files/temp/`, which is cleared at startup.
The video conversation keeps Telegram file IDs until both inputs arrive. A background job downloads
them into its own directory, renders with FFmpeg, and rechecks editor access before delivery. A job
has a 20-minute deadline. The renderer measures the decoded audio, crossfades the last two seconds of
the bundled animation into the padded photo, and holds it through the last audio frame.
Formatting text for Signal does not send messages to Signal.

## HTTP server

`src/server.ts` serves the public landing page and the legacy gallery at `/images` and
`/image/:id` (also with a `.png` suffix). It serves the compiled Angular app at `/mini-app`.
Existing Mini App tool URLs still serve `index.html` and open the tools menu. The server
revalidates the HTML and caches bundles by their content hashes.
`/health` reports whether MongoDB is connected and is used by Fly's readiness check.

## Telegram Mini App

The Mini App is an Angular CLI application in the root Bun workspace. Its Portuguese forms use
Angular Material components and theme tokens, with Tailwind CSS for layout utilities. The production build writes
to `dist/mini-app/browser/`. Docker builds and serves the browser assets and the matching API
in the same worker image.

Angular sends Telegram’s signed launch data to the same-origin `/mini-app/api/` endpoints.
The backend verifies it on each request. The session returns the user's available tools and
recent jobs. Each workflow calls application services using the verified user ID. The chat
commands use the same formatter, media generators, cover preferences, quotas and site operations.
Web uploads and form drafts are independent of active chat conversations.

Each chat has one interactive workflow. The Mini App tracks submissions per action and
keeps uploads active across tool changes. The bot admits three history jobs per user
and eight overall. Within those limits, videos, covers and tag suggestions from audio
can occupy at most two slots per user and six overall. Pending deliveries count under
the original job type, including retries. The publisher tracks actions separately by
editor and draft. A publisher video enters history once, before it waits to render.

The Mini App and publisher share separate FIFO queues for covers and for video
rendering and transcription. A tag request releases the transcription slot before
looking up tags and joining the text queue. An existing transcript skips that step.
The shared `TagSuggestions` service serializes Codex tags and emojis from chat and
the Mini App. A waiting job stays in the `running` state with a one-based
`queuePosition` for its current queue. The field clears when that stage starts.

Publisher edits use an optimistic revision. A separate version increments for every
draft update, including task progress, so late HTTP responses cannot replace newer
state. On reset the worker cancels preparation for that draft, including a linked video,
and rejects the reset if a delivery is in progress.

The same publisher opens a CMS post by date and verifies its record ID. A confirmed
switch stages new media in GridFS and replaces the previous draft only if its ID and
revision still match. Imported files retain their original content hashes so conversion
for playback does not count as an edit. Drafts created before these fields were added
can still be resumed.

CMS review binds the draft revision to the current post, editable fields and media
hashes. The server repeats the lookup under the date's publication lock and applies
only confirmed differences to the fresh CMS form. A completed CMS write permits
another reviewed update or a new post if the site confirms the date is free.
Running or uncertain attempts block competing writes.
Podcast and Telegram publication keys remain single-use after success.

Form submissions that start a job use a client-generated idempotency key. The worker accepts
bounded multipart uploads and exposes authenticated status, cancellation and result endpoints.
A finished media file is available in the app even if delivery to the user's private chat fails.
The worker removes results one hour after completion and clears temporary files on startup.
Publishing a preview to the configured Telegram channel requires an explicit confirmation.
Site publication and image replacement have their own confirmation forms.

Run `bun run dev:mini-app` alongside the bot for live reload. The dev server proxies API calls
to the bot. See [local Mini App testing](docker.md#testing-the-mini-app) for testing in Telegram.

## Builds and tests

GitHub Actions runs the typecheck and the domain and service suites in the Docker `test` target.
The target uses the same Bun, FFmpeg and Chromium setup as the production image.
Run the same checks locally with Docker:

```sh
docker build --target test .
```

For host runs, install FFmpeg and ffprobe for the video tests, then install dependencies and the
headless Chromium used by the browser provider tests.

```sh
bun install --frozen-lockfile
bun --bun run playwright install --only-shell chromium
bun run typecheck
bun run test
```

`bun run test` builds the Mini App, rebuilds `build-test/` from `tsconfig.test.json`, and runs the domain
and service tests offline with Mocha. The HTTP and browser tests exercise the compiled Mini App.
Compilation preserves the decorator metadata used by TypeDI. Clearing the compiled test directory
keeps tests that moved or were deleted from running again. The Telegram and thumbnail tests are
grouped under `test/unit/service/`.
Use `bun run test-services` for the service suite alone. The shorter `bun test` command invokes Bun's
built-in test runner.

After the service suite builds the app and test files, run the publisher integration
tests with `MEDITATION_TEST_MONGO` set to a disposable MongoDB instance. They use
temporary databases and simulated publication destinations. Without that setting they skip.

```sh
bun --no-env-file --bun run mocha --require reflect-metadata build-test/test/integration/service/meditation-publisher.test.js
```

For the repository tests, create an ignored `.test.env` with `RUNNING_ENV=test`, `DB_TYPE=mongodb`,
and a `MONGODB_URL` pointing to a disposable database. Run `bun run test-repos`. This command
overrides inherited settings with values from `.test.env`. The tests write records to that database.

For a production build on the host, run `bun run build` to compile the bot and the Mini App. With the
[runtime configuration](docker.md#configuration) in place, `bun run start` launches the compiled bot.

The Mocha-only `glob` and `minimatch` overrides in `package.json` preserve security fixes.
Keep them scoped to Mocha because Botgram uses an older minimatch API. Remove the overrides
when Mocha's dependency ranges include the fixes.
