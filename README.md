# 10 McJ bot

A Telegram bot for sharing Portuguese [10 Minutes with Jesus](https://10minuteswithjesus.org/) meditations.
It prepares captioned audio for Telegram, formats text for Signal, and creates cover images and meditation videos.

## Using the Telegram bot

Tap **Abrir** in the bot’s private chat to open the Mini App. Enter the YouTube link, title
and optional subtitle, or paste the existing meditation text. Preview both versions, share
the Telegram version to a chat you choose, or copy the Signal version. Add an MP3 to
prepare an audio preview with its caption.

Editors can use the forms to create a cover or video, manage meditations on the website,
and publish a reviewed audio preview to the configured Telegram channel. Available tools
depend on the bot’s configuration. Upload files directly in the app and open **Resultados**
to check progress, play or download completed media, and see whether the private-chat copy
arrived. In-app files are available for one hour after completion while the worker is running.

Use `/pt` to see the general and meditation commands available to you,
`/pt_menu` to open the Portuguese interactive menu, and `/pt_info` for the walkthrough.

### Preview a meditation

Use `/pt_testar` and send the audio and text in two separate messages. The bot replies with the
captioned audio for Telegram and a version of the text you can forward on Signal.

### Create a cover

1. The admin and approved editors can use `/pt_img_ai <title>` or **Criar capa com IA** when
   [AI thumbnail credentials](docs/docker.md#ai-thumbnail-credentials) are configured.
   If you omit the title or start from the menu, the bot asks for it.
2. Review the title, date, and background. You can edit the title, tap **Alterar data** and enter
   a date as `DD/MM/YYYY`, or tap **Alterar imagem** and send a new photo.
3. Press **CRIAR IMAGEM** to generate the cover.

<details>
<summary>Backgrounds and AI cover styles</summary>

With `/pt_img_ai`, the same review message shows each edit, including a replacement background
photo. The review also lets you choose a horizontal or vertical layout and a regular
or special template. **Cor da linha** offers yellow and blue presets and accepts a typed color
such as `verde` or `#33AA77`. Your next AI draft uses the layout, template, and line color from
your last successfully delivered AI cover. Your first AI draft uses a regular vertical layout and a blue line.

The bot shows the suggested background in the review. It uses the background from your last
successfully delivered cover, a previously saved gallery choice if available, or the bundled
`rapaz.jpg`.

</details>

### Create a meditation video

In a private chat, the admin and approved editors can choose **Criar vídeo** from the main menu
or use `/pt_video`. Send the meditation as a Telegram audio file, then send a photo. The bot returns
a playable MP4 in the same chat. Use audio longer than the 10.53-second intro. Each input can be up
to 20 MB, and the finished video can be up to 50 MB. If another video is rendering, use `/pt_video`
to retry with the saved inputs. Use `/cancel` to stop before upload begins.

### Daily generation limits

Each user, including the admin, can receive up to three AI covers and three videos per day.
The allowances reset at midnight in Lisbon. A job uses the allowance for the day it started.
Running jobs hold a slot until delivery. A confirmed failure or cancellation before delivery
releases the slot. If Telegram's response is lost during upload, the slot stays held until the
daily reset because the upload may have succeeded.

### Editor and admin permissions

In production, anyone can preview a meditation unless the admin has blocked them.
The admin and approved editors can publish meditations with `/pt_enviar` when a Telegram channel
is configured (`CHANNEL`). In development, only the admin and approved editors have access.
A block takes precedence over a grant.
Editors can get their own Telegram user ID from [@userinfobot](https://t.me/userinfobot) and send it
to the admin. Usernames can change without affecting permissions.

<details>
<summary>Admin commands and access lists</summary>

Only the admin can manage lists or run `/report`.

| Command                    | Action                 |
|----------------------------|------------------------|
| `/whitelist_add <user_id>` | Grant editor access    |
| `/whitelist_rm <user_id>`  | Remove editor access   |
| `/whitelist_all`           | Show approved user IDs |
| `/blacklist_add <user_id>` | Block a user           |
| `/blacklist_rm <user_id>`  | Remove a block         |
| `/blacklist_all`           | Show blocked user IDs  |

Add and remove commands accept one positive decimal ID up to `4503599627370495`, the
52-bit limit for [Telegram user IDs](https://core.telegram.org/bots/api#user). Repeating an add
command leaves a single entry.

[Migrating legacy access lists](docs/deployment.md#migrate-existing-access-lists)

</details>

## Project guides

- [Local setup with Docker](docs/docker.md)
- [Architecture, builds, and tests](docs/architecture.md)
- [Deploying to Fly.io](docs/deployment.md)

[MIT License](LICENSE.txt)
