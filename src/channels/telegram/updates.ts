import { createHash, timingSafeEqual } from "node:crypto";
import { prisma, isUniqueViolation } from "../../db.js";
import { config } from "../../config.js";
import { telegram } from "./client.js";
import { handleUpdate } from "./bot.js";
import type { TgUpdate } from "./types.js";

export const ALLOWED_UPDATES = ["message", "edited_message", "callback_query"];

/** Bandingkan header X-Telegram-Bot-Api-Secret-Token (shared secret, bukan HMAC) secara constant-time. */
export function verifySecret(header: string | undefined): boolean {
  const expected = Buffer.from(config.TELEGRAM_WEBHOOK_SECRET);
  const got = Buffer.from(header ?? "");
  return expected.length >= 32 && got.length === expected.length && timingSafeEqual(got, expected);
}

/** Simpan update_id (unique) — duplikat tidak boleh mengulang side effect. */
export async function recordUpdate(u: TgUpdate): Promise<boolean> {
  try {
    await prisma.webhookEvent.create({
      data: {
        platform: "TELEGRAM",
        updateId: String(u.update_id),
        payloadHash: createHash("sha256").update(JSON.stringify(u)).digest("hex"),
      },
    });
    return true;
  } catch (e) {
    if (isUniqueViolation(e)) return false;
    throw e;
  }
}

const senderOf = (u: TgUpdate) => u.callback_query?.from.id ?? u.message?.from?.id ?? u.edited_message?.from?.id ?? 0;

/** Antrean per pengguna: update dari user yang sama diproses berurutan, antar-user paralel. */
const chains = new Map<number, Promise<void>>();
export function enqueue(u: TgUpdate): Promise<void> {
  const key = senderOf(u);
  const prev = chains.get(key) ?? Promise.resolve();
  const next = prev
    .then(() => handleUpdate(u))
    .catch((e) => console.error("[telegram] update gagal diproses:", (e as Error).message))
    .finally(() => {
      if (chains.get(key) === next) chains.delete(key);
    });
  chains.set(key, next);
  return next;
}

export async function ingest(u: TgUpdate): Promise<void> {
  if (typeof u?.update_id !== "number") return;
  if (!(await recordUpdate(u))) return;
  void enqueue(u);
}

/** Long polling untuk development. Jangan aktif bersamaan dengan webhook. */
export async function startPolling(signal: AbortSignal) {
  await telegram.call("deleteWebhook", { drop_pending_updates: false });
  let offset = 0;
  console.info("[telegram] long polling aktif");
  while (!signal.aborted) {
    try {
      const updates = await telegram.call<TgUpdate[]>(
        "getUpdates",
        { offset, timeout: 25, allowed_updates: ALLOWED_UPDATES },
        35_000,
      );
      for (const u of updates) {
        offset = Math.max(offset, u.update_id + 1);
        await ingest(u);
      }
    } catch (e) {
      if (signal.aborted) break;
      console.error("[telegram] polling error:", (e as Error).message);
      await new Promise((r) => setTimeout(r, 3_000));
    }
  }
}

export async function registerWebhook() {
  await telegram.call("setWebhook", {
    url: `${config.PUBLIC_BASE_URL}/webhooks/telegram`,
    secret_token: config.TELEGRAM_WEBHOOK_SECRET,
    allowed_updates: ALLOWED_UPDATES,
    max_connections: 20,
  });
  console.info("[telegram] webhook terdaftar");
}

export async function registerCommands() {
  await telegram.call("setMyCommands", {
    commands: [
      { command: "start", description: "Mulai / menu utama" },
      { command: "help", description: "Panduan" },
      { command: "batal", description: "Batalkan langkah yang sedang berjalan" },
    ],
  });
}
