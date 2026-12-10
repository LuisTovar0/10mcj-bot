import { randomUUID } from "node:crypto";
import type IBotUtilsService from "../telegram-bot/interfaces/i-bot-utils.service";
import type { MiniAppFormattedText } from "./contracts";
import { MiniAppError } from "./mini-app-error";

export async function prepareShare(api: Pick<IBotUtilsService, "apiResult">, userId: number, formatted: MiniAppFormattedText): Promise<string> {
  const form = new FormData();
  form.set('user_id', String(userId));
  form.set('allow_user_chats', 'true');
  form.set('allow_group_chats', 'true');
  form.set('allow_channel_chats', 'true');
  form.set('result', JSON.stringify({
    type: 'article', id: randomUUID(), title: 'Meditação · ' + formatted.preview.date,
    input_message_content: {
      message_text: formatted.telegram, parse_mode: 'Markdown', link_preview_options: { is_disabled: true },
    },
  }));
  const result = await api.apiResult('savePreparedInlineMessage', form, AbortSignal.timeout(10_000))
      .catch(() => undefined);
  if (!result || typeof result !== 'object' || !('id' in result) || typeof result.id !== 'string' || !result.id.trim())
    throw new MiniAppError(502, 'O Telegram não conseguiu preparar a partilha. Podes copiar o texto ou tentar novamente.');
  return result.id;
}
