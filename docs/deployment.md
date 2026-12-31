# Fly.io deployment

Both Fly apps run in Paris (`cdg`) under the project's `.fly-account3` account.

| App               | Resources                             | Lifetime                                                                                                |
|-------------------|---------------------------------------|---------------------------------------------------------------------------------------------------------|
| `10mcj-bot`       | 1 shared CPU, 512 MB RAM, 512 MB swap | Always on for Telegram polling, the Mini App, delivery, podcast sessions, and Codex covers and text.    |
| `10mcj-bot-media` | 2 performance vCPUs, 4 GB RAM         | Flycast starts it for transcription and video rendering. Fly Proxy stops it after several idle minutes. |

Keep exactly one active poller per bot token, including local development processes.
The media app never polls Telegram, publishes content or connects to MongoDB.
The bot handles authorization, quotas, job history and delivery. It sends transcription
and video rendering requests over the private network with authentication and keeps
each request open through processing. The worker deletes its temporary files and returns
the result to the bot.
Performance vCPUs give Whisper and FFmpeg sustained CPU time. Whisper transcribes
on one thread and FFmpeg uses two threads for its video encoder.

## Concurrent media jobs

The bot runs three independent first-in, first-out queues. Each runs one task and
allows up to five to wait. A video, a cover and an emoji request can run together.

| Queue | Operations |
|---|---|
| Media | Video rendering and transcription for the Mini App and publisher |
| Image | AI covers for the Mini App and publisher |
| Text | Codex tag and emoji generation across the Mini App, publisher and Telegram chat |

Tag suggestions from audio leave the media queue as soon as transcription finishes.
Editors can see their position change when they join the text queue and cancel while
waiting. A full queue asks the editor to retry later. The bot separately caps history
jobs at three per editor and eight overall, including pending deliveries. Videos,
covers and tag suggestions from audio can use two per editor and six overall.
Draft conflicts and temporary storage limits still apply.

The bot stages waiting uploads in private temporary files and reads draft media from
GridFS when processing starts. Waiting for the media or image queue does not consume
generation time or reserve an image or video quota slot. The private worker independently
runs one transcription or video render at a time and admits up to six requests.
Chat commands still share the bot's cover, video and transcription busy checks.

Queue positions are held in memory. Deploy between jobs because a restart can interrupt
waiting and active work. The bot never automatically replays an interrupted request.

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

The bot starts with `bun build/app.js` and the media service with `bun build/media-worker.js`.
The TypeScript compilation preserves the
existing module layout and erases interface imports in decorated services.
`files/temp/` and generated media are disposable; MongoDB stores durable data.

The image server is public at `https://10mcj-bot.fly.dev`. Fly routes HTTP and HTTPS
to port `15000` and redirects HTTP to HTTPS. The `/health` endpoint returns 200 when
MongoDB is connected and 503 otherwise. Traffic-based autostopping is disabled, and
the restart policy keeps the bot running after an exit. The private worker's `/health`
checks process availability. Avoid external uptime probes on the worker since each request wakes it.

The bot still contains legacy image-gallery links to the previous host and localhost.
The gallery is publicly accessible at `https://10mcj-bot.fly.dev/images`.

## Telegram Mini App

The bot serves the Mini App at `https://10mcj-bot.fly.dev/mini-app`. The bot leaves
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

## Private worker setup

For a fresh installation, create the media app in the bot's organization and allocate
only a private Flycast IPv6 address. Public addresses expose all configured services.
Use `--no-public-ips` on every worker deployment and check the address list first.

```sh
FLY_CONFIG_DIR="$HOME/.fly-account3" fly apps create 10mcj-bot-media --org personal
FLY_CONFIG_DIR="$HOME/.fly-account3" fly ips allocate-v6 --private --app 10mcj-bot-media
FLY_CONFIG_DIR="$HOME/.fly-account3" fly ips list --app 10mcj-bot-media
```

Stage a matching random token in the two Fly secret stores. Run this only for first
setup or a coordinated rotation. Deploy both apps together after rotation.

```sh
(
  set -e
  token=$(openssl rand -hex 32)
  for app in 10mcj-bot-media 10mcj-bot; do
    printf 'MEDIA_WORKER_TOKEN=%s\n' "$token" | FLY_CONFIG_DIR="$HOME/.fly-account3" fly secrets import --stage --app "$app"
  done
)
```

Only the bot sets `MEDIA_WORKER_URL=http://10mcj-bot-media.flycast` in `fly.toml`.
Without that URL, local Docker and standalone deployments continue to process media locally.
The bot sends a `/health` request over Flycast every 30 seconds while it awaits a
media job. The original request stays active and carries the result. The worker
sends progress bytes every four minutes to keep it within Fly's 900-second HTTP
idle timeout, up to the 20-minute video or 25-minute transcription deadline.
Fly bills the stopped worker's root filesystem and the time it runs, including its idle
grace period. See [Fly pricing](https://docs.fly.io/about/pricing).

## Configuration and secrets

`fly.toml` sets `NODE_ENV=production`, `RUNNING_ENV=production`, `DB_TYPE=mongodb`, and
`PORT=15000`. Store `BOT_TOKEN`, `ADMIN_CHAT_ID`, and `MONGODB_URL` on `10mcj-bot` only.
Keep podcast and website credentials on that app too.

Set the podcast configuration as Fly secrets or in the ignored local `.env`.
`PODCAST_CREATOR_URL` is the HTTPS origin of the creator portal and
`PODCAST_API_URL` is the HTTPS API origin. Set `PODCAST_PROGRAM_ID` to the numeric
program ID.

To use an existing iVoox Podcasters session, copy the `nxzp_tkn_local` cookie
from your signed-in creator browser and set `PODCAST_COOKIE="<value>"`. The bot also
accepts `nxzp_tkn_local=<value>` or the full `Cookie` header value.
Keep the cookie private. Rebuild and recreate the local Compose bot container to pick
up the new configuration. If iVoox expires or revokes the session, update the secret
with a cookie from a new sign-in and recreate the container again.

The session cookie is the only iVoox credential the bot uses. Before upgrading
an existing Fly deployment, set `PODCAST_COOKIE` on the bot app. Once the new deployment
is healthy and episode checks work, remove the legacy email and password secrets.
`PODCAST_LABEL` controls the name shown to meditation editors and defaults to **Podcast**.

New iVoox episodes use the standard **10 Minutos com Jesus** description.
The bot reads the program's genre, language, and category from iVoox. It uses the configured creator and API
origins to derive the sibling files host. Set `PODCAST_UPLOAD_URL` to the full HTTPS
audio registration endpoint if that host differs. Scheduled episodes require a
publishing plan that supports scheduling.

The YouTube lookup reads the public Videos tab and stores its catalog in MongoDB.

For AI thumbnails, use the default Codex provider as described in the
[Docker guide](docker.md#ai-thumbnail-credentials). The `chatgpt-web` provider currently does not
work in headless Chromium and must not be enabled on Fly.

Codex is off by default. To enable cover generation and review, tag suggestions and
emoji suggestions, stage the feature flag, provider and ChatGPT login on `10mcj-bot`.

```sh
FLY_CONFIG_DIR="$HOME/.fly-account3" fly secrets set --stage --app 10mcj-bot CODEX_ENABLED=true AI_THUMBNAIL_PROVIDER=codex
jq -cr '"CODEX_AUTH_JSON=" + tojson' "${CODEX_HOME:-$HOME/.codex}/auth.json" \
  | FLY_CONFIG_DIR="$HOME/.fly-account3" fly secrets import --stage --app 10mcj-bot
```

If the bot already has a `CODEX_API_KEY` secret, stage its removal before switching to the ChatGPT
login cache. The next deployment applies the staged changes.

```sh
FLY_CONFIG_DIR="$HOME/.fly-account3" fly secrets unset --stage --app 10mcj-bot CODEX_API_KEY
```

If the media worker currently runs Codex, stage a fresh ChatGPT login on the bot before deploying.
After verifying covers and suggestions on the bot, remove the old `CODEX_*` and
`AI_THUMBNAIL_PROVIDER` secrets from `10mcj-bot-media`.

The bot's `persist_rootfs = "restart"` keeps its refreshed login across restarts. On an update,
the CLI seeds its login from the Fly secret. Rotate that secret before a deployment if the
login has refreshed. See [Fly root filesystem persistence](https://docs.fly.io/reference/configuration/#persist_rootfs)
and [AI thumbnail credentials](docker.md#ai-thumbnail-credentials).

Atlas must permit the bot's outbound IP address. Local Proton VPN connectivity
does not test the Fly Machine's connection; verify the database readiness check after deployment.

## Deploy and verify

Stop local polling processes using this bot token before starting the Fly bot.
Deploy between jobs. Replacing either Machine can interrupt work in progress. Deploy
the media app first and check it before updating the bot. The bot uses immediate
replacement to avoid starting a second poller.

GitHub Actions deploys pushes to `main` after typechecking and offline tests pass. The
workflow builds on the GitHub runner and serializes deployments to avoid overlapping
pollers. It checks for a private-only media app and waits for exactly one running bot
and a passing readiness check. Store separate app-scoped deploy tokens in the Actions
secrets `FLY_API_TOKEN` (bot) and `FLY_MEDIA_API_TOKEN` (media). Rotate them before expiry.

```sh
bun run typecheck
bun run test
FLY_CONFIG_DIR="$HOME/.fly-account3" fly deploy --config fly.media.toml --app 10mcj-bot-media --no-public-ips --local-only --depot=false --ha=false --dns-checks=false --yes
FLY_CONFIG_DIR="$HOME/.fly-account3" fly status --app 10mcj-bot-media
FLY_CONFIG_DIR="$HOME/.fly-account3" fly deploy --app 10mcj-bot --remote-only --depot=false --wg=true --https-failover=false --ha=false --dns-checks=false --yes
FLY_CONFIG_DIR="$HOME/.fly-account3" fly status --app 10mcj-bot
FLY_CONFIG_DIR="$HOME/.fly-account3" fly checks list --app 10mcj-bot
FLY_CONFIG_DIR="$HOME/.fly-account3" fly logs --app 10mcj-bot --no-tail
```

Confirm one running `bot` Machine, a passing readiness check, and successful database
and Telegram startup messages. From a stopped worker, request a transcription in the
Mini App. Verify that the worker starts, the result arrives and the worker returns
to `stopped` after several minutes of inactivity. A stopped media Machine is healthy
between jobs. Check its logs with `FLY_CONFIG_DIR="$HOME/.fly-account3" fly logs --app 10mcj-bot-media --no-tail`.
With Codex enabled, generate a cover and request tags and emojis from an existing
transcript. Verify that the results arrive while the media worker stays stopped.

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
