import { createHmac, timingSafeEqual } from "node:crypto";
import { isTelegramUserId } from "../telegram-bot/telegram-user-id";

const sessionLifetimeSeconds = 60 * 60;

export function verifyMiniAppUser(authorization: string | null, botToken: string): { id: number; username?: string } | undefined {
  if (!botToken || !authorization?.startsWith("tma ") || authorization.length > 16 * 1024) return;
  const fields = new URLSearchParams(authorization.slice(4));
  const hash = fields.get("hash");
  if (!hash || !/^[0-9a-f]{64}$/.test(hash)) return;

  const seen = new Set<string>();
  for (const [ key, value ] of fields) {
    if (seen.has(key) || !/^\w+$/.test(key) || /[\r\n]/.test(value)) return;
    seen.add(key);
  }
  fields.delete("hash");
  fields.sort();
  const data = Array.from(fields, ([ key, value ]) => `${ key }=${ value }`).join("\n");
  const secret = createHmac("sha256", "WebAppData").update(botToken).digest();
  const expected = createHmac("sha256", secret).update(data).digest();
  if (!timingSafeEqual(expected, Buffer.from(hash, "hex"))) return;

  const authDate = fields.get("auth_date");
  if (!authDate || !/^\d+$/.test(authDate)) return;
  const age = Math.floor(Date.now() / 1000) - Number(authDate);
  if (age < -30 || age > sessionLifetimeSeconds) return;
  try {
    const user = JSON.parse(fields.get("user") ?? "null");
    if (!user || !isTelegramUserId(user.id)) return;
    return typeof user.username === "string" ? { id: user.id, username: user.username } : { id: user.id };
  } catch {
    return;
  }
}
