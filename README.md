# 10 McJ bot

A Telegram bot for sharing Portuguese [10 Minutes with Jesus](https://10minuteswithjesus.org/) meditations.
It prepares captioned audio for Telegram, formats text for Signal, and creates cover images and meditation videos.

## Using the Telegram bot

Open the Mini App from the bot’s profile or tap **Abrir** in the private chat if the
[menu button is configured](docs/deployment.md#telegram-mini-app). Choose **Preparar mensagens**.
Enter the YouTube link, title and optional subtitle, or paste the existing meditation text.
Tap **Pré-visualizar** to review both versions. Share just the Telegram text to a chat you
choose, copy its Markdown, or switch to **Signal** to copy the plain text.

To include audio, choose **Adicionar áudio** under **Telegram**, select an MP3 and tap **Enviar áudio com legenda**. The
bot sends the recording with the caption to your private
Telegram chat. Follow the send, listen to the MP3, download it or replace it on the same screen.
Editors can choose **Publicar no canal** beside the finished audio and confirm the channel.
If you switch tools, return to **Preparar mensagens** to continue. Choose **Nova mensagem**
to start again.

Editors can also create covers and videos and manage website meditations, depending on the bot’s
configuration. **Histórico** shows recent jobs from all tools. Use it to check progress and
delivery or reopen a file. In-app files are available for one hour after completion while the
worker is running. Each person can have up to three jobs in **Histórico** in progress,
including pending Telegram deliveries. Up to two can be videos, AI covers or tag suggestions
from audio. For example, you can prepare an audio preview while a video and a cover are
being generated. The position shown beside a waiting task counts only the tasks in its
current queue. Each cancellable task has its own cancel button. In chat, finish or cancel the current
conversation before starting another. Chat commands like `/cancel` only affect the chat.

Use `/pt` to see the general and meditation commands available to you,
`/pt_menu` to open the Portuguese interactive menu, and `/pt_info` for the walkthrough.

Uploads in the Mini App can be up to **30 MB per file (31,457,280 bytes)**. Cover backgrounds
and meditation images can be JPEG or PNG files up to **64 megapixels**. The app automatically
resizes them to fit within 2,000 × 2,000 pixels while preserving their proportions. The bot can
download Telegram attachments up to **20 MB per file (20,971,520 bytes)**. For larger files
within the Mini App limit, open the relevant tool in the app and upload the file there.

### Publish a new meditation

To publish to the website in chat, use `/pt_med_publish` or choose **Publicar meditação**
in `/pt_meditacoes`. Follow the prompts and confirm the details before publishing.

Open **Meditações → Publicar meditação** in the Mini App. Confirm the date, title, and
audio, then choose the author, tags, and image for the site. Upload MP3, OGG, MP4, Opus,
or M4A. Tap **Enviar MP3 para mim** below the player or **Enviar imagem para mim**
below the selected image to receive a copy in your private Telegram chat without
publishing it. Generate the transcript once to use it for tag and emoji suggestions.
The draft is saved as you work.

To create an image from the draft's date and title, tap **Gerar imagem com IA**. Review
the layout and background, then choose a blue or yellow line, pick a custom color, or enter
a hex code. Leave **Etiqueta especial** blank for the regular template or enter a tag for
the special template. Tap **Gerar imagem** to start.

Publish the same draft to the configured podcast and Telegram channel, generate a
video for delivery in your private chat, or copy the WhatsApp message. Each destination
has its own action. Use **Editar título e áudio** to change the title or replace the
recording. Replacing audio clears the transcript and generated suggestions. The date
is fixed once you confirm it. Use **Começar de novo** to start a separate meditation.

Independent draft actions can run together. For example, start a transcription, generate
a cover and send yourself the MP3 while editing the subtitle. You can also confirm each
publication destination independently. If a shared tool is busy, retry that action later.
Starting over cancels unfinished preparation. During delivery, wait for the send to
finish before starting over.

Keep the Mini App open while **Mantém a aplicação aberta** is visible. Closing it
can interrupt an upload. Once the server accepts the task, you can close the app
and reopen the draft later to check progress.

### Edit an existing meditation

Open **Meditações → Próximas meditações** or **Procurar por data** and tap **Editar meditação**. The publisher loads the
site's details and available files.
Use **Enviar MP3 para mim** or **Enviar imagem para mim** to receive the current
recording or image in your private chat, including any replacements in the draft.
Reopening the same post resumes your draft. Opening another post asks before
discarding the current draft. Editing the draft alone leaves the site unchanged.

Tap **Atualizar no site** to compare the draft with the site. **Publicar no site**
also opens this comparison if a post already exists on the new draft's date.
Uncheck any changes you want to keep only in the draft and tap **Aplicar alterações**.
You can review and apply the remaining changes later. Podcast publishing is available
only after the app confirms that the date is free, even if the episode's title differs.
If the iVoox session expires, an administrator must update
the [session cookie](docs/deployment.md#configuration-and-secrets)
before editors can check or publish episodes again.

To get emoji suggestions in the bot’s private chat, editors can use `/pt_med_emojis` or **Sugerir emojis com IA** in the
**Meditações** menu. Send the meditation title, then its MP3.
The bot sends five combinations separately when transcription and AI text generation are configured.
In the Mini App, tap one of the five suggestions to fill the emoji field and copy that combination.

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
a playable MP4 in the same chat. In either client, use audio longer than the 10.53-second intro
and shorter than 20 minutes. The finished video can be up to 50 MB. If another video is rendering, use `/pt_video`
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
