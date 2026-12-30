# Fly.io deployment

The `10mcj-bot` app runs as one always-on polling worker in Paris (`cdg`), using the
project's `.fly-account3` account. `fly.toml` requests one shared CPU, 1 GB of RAM and
512 MB of swap. A ten-minute Whisper transcription can exceed 512 MB with the bot
running. Video encoding, cover generation and podcast sign-in can overlap with it.
Keep exactly one active Machine per bot token, including local development processes.

## Container and runtime

Fly and local Docker Compose build the same `Dockerfile`. See the [Docker guide](docker.md) for local
Compose and standalone production container instructions. It pins Bun 1.4.4, compiles TypeScript,
installs production dependencies, and runs as the `bun` user. Its build generates a thumbnail to
verify the native `canvas` addon, font, and media assets with the production dependencies.
`.dockerignore` allows only source, dependency manifests, and the required checked-in assets into
the build context.

After package-manager or lockfile changes, verify a clean installation with an empty
`node_modules`. The initial Bun migration omitted executable metadata that an existing
installation masked; the clean image build caught the missing `prebuild-install` command.
The corrected lockfile preserves all resolved versions and includes the executable metadata.

The worker starts with `bun build/app.js`. The TypeScript compilation preserves the
existing module layout and erases interface imports in decorated services.
`files/temp/` and generated media are disposable; MongoDB stores durable data.

The image server is public at `https://10mcj-bot.fly.dev`. Fly routes HTTP and HTTPS
to port `15000` and redirects HTTP to HTTPS. The `/health` endpoint returns 200 when
MongoDB is connected and 503 otherwise. Traffic-based autostopping is disabled, and
the restart policy keeps the worker running after an exit.

The bot still contains legacy image-gallery links to the previous host and localhost.
The gallery is publicly accessible at `https://10mcj-bot.fly.dev/images`.

## Telegram Mini App

The worker serves the Mini App at `https://10mcj-bot.fly.dev/mini-app`. The bot leaves
Telegram’s menu settings unchanged on startup.

To add or update
the [private-chat menu button](https://core.telegram.org/bots/webapps#launching-mini-apps-from-the-menu-button),
send `/setmenubutton` to [@BotFather](https://t.me/BotFather), select the bot, enter the HTTPS
URL above and use **Abrir** as the label. To also show **Launch app** on the bot’s profile,
configure its [Main Mini App](https://core.telegram.org/bots/webapps#launching-the-main-mini-app)
in BotFather with the same URL.

The meditation publisher stores one active draft per editor in MongoDB. Uploaded media
uses the `meditation_draft_media` GridFS bucket. Keep the existing MongoDB backup and
restore coverage for both the draft metadata and these media collections.

## Configuration and secrets

`fly.toml` sets `NODE_ENV=production`, `RUNNING_ENV=production`, `DB_TYPE=mongodb`, and
`PORT=15000`. Store `BOT_TOKEN`, `ADMIN_CHAT_ID`, and `MONGODB_URL` as Fly secrets.
The runtime image includes FFmpeg, ffprobe and the animation used to render videos locally.

Set the podcast configuration as Fly secrets or in the ignored local `.env`.
`PODCAST_CREATOR_URL` is the HTTPS origin for creator sign-in and
`PODCAST_API_URL` is the HTTPS API origin. Set `PODCAST_PROGRAM_ID` to the numeric
program ID and use `PODCAST_EMAIL` and `PODCAST_PASSWORD` for the creator account.
`PODCAST_LABEL` controls the name shown to meditation editors and defaults to **Podcast**.

Podcast publishing uses the Portuguese program's description, genre, language, and
category from the creator account. The application uses the configured creator and API
origins to derive the sibling files host. Set `PODCAST_UPLOAD_URL` to the full HTTPS
audio registration endpoint if that host differs. Scheduled episodes require a
publishing plan that supports scheduling.

If the creator account requires email verification, an approved editor can enter
the latest code in the Mini App's meditation list, date search or publisher. The bot
shares a single pending sign-in and the resulting session across these tools. The
challenge and session live in worker memory. A restart can require a new code.
Verification only refreshes the episode checks. Publishing still requires confirmation.

The YouTube lookup reads the public Videos tab and stores its catalog in MongoDB.

For AI thumbnails, use the default Codex provider as described in the
[Docker guide](docker.md#ai-thumbnail-credentials). The `chatgpt-web` provider currently does not
work in headless Chromium and must not be enabled on Fly.

The following command is retained for staging a ChatGPT web session cookie after the headless
provider limitation has been fixed. Do not deploy this configuration while it remains unsupported.

```sh
(
  read -rs -p 'ChatGPT session cookie: ' thumbnail_cookie || exit 1
  printf '\n' >&2
  printf 'AI_THUMBNAIL_PROVIDER=chatgpt-web\nCHATGPT_SESSION_COOKIE=%s\n' "$thumbnail_cookie" \
    | FLY_CONFIG_DIR="$HOME/.fly-account3" fly secrets import --stage --app 10mcj-bot
)
```

Codex is off by default, including on workers that already have credentials. To enable cover
generation and review, tag suggestions and emoji suggestions together, stage `CODEX_ENABLED=true`
and a ChatGPT login cache from a trusted Codex installation. Remove the obsolete
`MEDITATIONS_TAGS_VERIFIED` setting when upgrading.

```sh
FLY_CONFIG_DIR="$HOME/.fly-account3" fly secrets set --stage --app 10mcj-bot CODEX_ENABLED=true
jq -cr '"CODEX_AUTH_JSON=" + tojson' "${CODEX_HOME:-$HOME/.codex}/auth.json" \
  | FLY_CONFIG_DIR="$HOME/.fly-account3" fly secrets import --stage --app 10mcj-bot
```

If the app already has a `CODEX_API_KEY` secret, stage its removal before switching to the ChatGPT
login cache. The next deployment applies the staged changes.

```sh
FLY_CONFIG_DIR="$HOME/.fly-account3" fly secrets unset --stage --app 10mcj-bot CODEX_API_KEY
```

Rotate the ChatGPT login secret before replacing the Machine if the current cache has refreshed.
[AI thumbnail credentials](docker.md#ai-thumbnail-credentials)

If the worker previously used `chatgpt-web`, also stage `AI_THUMBNAIL_PROVIDER=codex` with
`FLY_CONFIG_DIR="$HOME/.fly-account3" fly secrets set --stage --app 10mcj-bot AI_THUMBNAIL_PROVIDER=codex`.
Confirm the Codex login secret is current before deploying.

Atlas must permit the Fly worker's outbound IP address. Local Proton VPN connectivity
does not test the Fly Machine's connection; verify the database readiness check after deployment.

## Deploy and verify

Stop local polling processes using this bot token before starting the Fly worker.
The immediate deployment strategy replaces the single worker without a parallel canary.
It skips waiting for health checks, so verify readiness and startup logs after each deploy.

GitHub Actions deploys pushes to `main` after typechecking and offline tests pass. The
workflow builds on the GitHub runner and serializes deployments to avoid overlapping
pollers. It waits for exactly one running worker and a passing readiness check. The
repository secret `FLY_API_TOKEN` must contain a deploy token scoped to `10mcj-bot`;
rotate the token before its expiry. Fly billing must be enabled for the worker to keep
running beyond the trial's five-minute limit.

```sh
bun run typecheck
bun run test
FLY_CONFIG_DIR="$HOME/.fly-account3" fly deploy --app 10mcj-bot --remote-only --depot=false --wg=true --https-failover=false --ha=false --dns-checks=false --yes
FLY_CONFIG_DIR="$HOME/.fly-account3" fly status --app 10mcj-bot
FLY_CONFIG_DIR="$HOME/.fly-account3" fly checks list --app 10mcj-bot
FLY_CONFIG_DIR="$HOME/.fly-account3" fly logs --app 10mcj-bot --no-tail
```

The remote builder uses Fly's encrypted WireGuard transport. Confirm one running `bot` Machine,
a passing readiness check, and successful database and Telegram startup messages.

See Fly's [app configuration](https://fly.io/docs/reference/configuration/) and
[health check documentation](https://fly.io/docs/reference/health-checks/).

## Migrate existing access lists

1. Review the legacy `white-lists` and `black-lists` MongoDB collections. Collect the IDs from
   approved editors and resolve any legacy blocks that should remain in force before cutover.
   Keep both legacy collections for reference.
2. In `mongosh`, select the database used by the bot. Fill in the two arrays with confirmed
   decimal IDs as strings, then run the snippet. It creates the unique indexes and can be rerun.

   ```javascript
   const editorIds = [];
   const blockedIds = [];
   const lists = [
     ["telegram-whitelist", editorIds],
     ["telegram-blacklist", blockedIds],
   ].map(([name, ids]) => [name, ids.map(value => {
     const id = Number(value);
     if (!/^[0-9]+$/.test(value) || !Number.isSafeInteger(id) || id < 1 || id > 2 ** 52 - 1) {
       throw new Error(`Invalid Telegram user ID: ${value}`);
     }
     return id;
   })]);

   for (const [name, ids] of lists) {
     const collection = db.getCollection(name);
     collection.createIndex({ userId: 1 }, { unique: true });
     for (const userId of ids) {
       collection.updateOne({ userId }, { $setOnInsert: { userId } }, { upsert: true });
     }
   }
   ```

3. Stop the old Telegram poller. In the same database, drop the old username index before
   starting the new release. This preserves the existing user records and the unique `id` and
   `domainId` indexes.

   ```javascript
   const users = db.getCollection("simple users");
   if (db.getCollectionNames().includes("simple users") &&
       users.getIndexes().some(index => index.name === "username_1")) {
     users.dropIndex("username_1");
   }
   ```

4. Start the new release. It uses `telegram-whitelist` and `telegram-blacklist`. Use designated
   test accounts to verify an ordinary user can format text and preview a meditation, an editor
   can create an AI cover when generation is enabled, and a blocked user gets denied before activity is recorded.
