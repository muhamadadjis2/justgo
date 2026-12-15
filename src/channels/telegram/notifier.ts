import { prisma } from "../../db.js";
import { config } from "../../config.js";
import type { LiveLoc, Notifier, OutMessage } from "../../core/notifier.js";
import { isNotModified, type TelegramClient } from "./client.js";

const chatCache = new Map<number, string>();

async function chatIdOf(userId: number): Promise<string | null> {
  const cached = chatCache.get(userId);
  if (cached) return cached;
  const ch = await prisma.userChannel.findFirst({ where: { userId, platform: "TELEGRAM" } });
  if (!ch) return null;
  chatCache.set(userId, ch.platformChatId);
  return ch.platformChatId;
}

const parseRef = (ref: string) => {
  const [chatId, messageId] = ref.split(":");
  return { chat_id: chatId, message_id: Number(messageId) };
};

export const inlineKeyboard = (msg: OutMessage) =>
  msg.buttons?.length
    ? { inline_keyboard: msg.buttons.map((row) => row.map((b) => ({ text: b.text, callback_data: b.data }))) }
    : undefined;

const locParams = (l: LiveLoc) => ({
  latitude: l.lat,
  longitude: l.lng,
  ...(l.accuracyM != null ? { horizontal_accuracy: Math.min(1500, Math.max(0, l.accuracyM)) } : {}),
  ...(l.heading != null && l.heading >= 1 && l.heading <= 360 ? { heading: Math.round(l.heading) } : {}),
});

export class TelegramNotifier implements Notifier {
  constructor(private readonly tg: TelegramClient) {}

  async send(userId: number, msg: OutMessage): Promise<string | null> {
    const chatId = await chatIdOf(userId);
    if (!chatId) return null;
    const m = await this.tg.call<{ message_id: number }>("sendMessage", {
      chat_id: chatId,
      text: msg.text,
      parse_mode: "HTML",
      link_preview_options: { is_disabled: true },
      reply_markup: inlineKeyboard(msg),
    });
    return `${chatId}:${m.message_id}`;
  }

  async edit(_userId: number, ref: string, msg: OutMessage): Promise<void> {
    try {
      await this.tg.call("editMessageText", {
        ...parseRef(ref),
        text: msg.text,
        parse_mode: "HTML",
        link_preview_options: { is_disabled: true },
        reply_markup: inlineKeyboard(msg) ?? { inline_keyboard: [] },
      });
    } catch (e) {
      if (!isNotModified(e)) throw e;
    }
  }

  async sendPhoto(userId: number, fileRef: string, caption: string): Promise<void> {
    const chatId = await chatIdOf(userId);
    if (!chatId) return;
    await this.tg.call("sendPhoto", { chat_id: chatId, photo: fileRef, caption, parse_mode: "HTML" });
  }

  async sendLiveLocation(userId: number, loc: LiveLoc, livePeriodSeconds: number): Promise<string | null> {
    const chatId = await chatIdOf(userId);
    if (!chatId) return null;
    const m = await this.tg.call<{ message_id: number }>("sendLocation", {
      chat_id: chatId,
      ...locParams(loc),
      live_period: Math.min(86_400, Math.max(60, livePeriodSeconds)),
    });
    return `${chatId}:${m.message_id}`;
  }

  async updateLiveLocation(_userId: number, ref: string, loc: LiveLoc): Promise<void> {
    try {
      await this.tg.call("editMessageLiveLocation", { ...parseRef(ref), ...locParams(loc) });
    } catch (e) {
      if (!isNotModified(e)) throw e;
    }
  }

  async stopLiveLocation(_userId: number, ref: string): Promise<void> {
    try {
      await this.tg.call("stopMessageLiveLocation", parseRef(ref));
    } catch {
      // sudah berhenti / kedaluwarsa — abaikan
    }
  }

  async admins(text: string): Promise<void> {
    await Promise.allSettled(
      config.ADMIN_TELEGRAM_CHAT_IDS.map((chat_id) =>
        this.tg.call("sendMessage", { chat_id, text, parse_mode: "HTML", link_preview_options: { is_disabled: true } }),
      ),
    );
  }
}
