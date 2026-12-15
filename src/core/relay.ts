/**
 * Chat anonim customer ⇄ runner lewat bot.
 * Pesan disusun ulang oleh bot (bukan forward), nomor/username/link disamarkan,
 * hanya selama order aktif, dicatat untuk dispute, dengan rate limit per pengirim.
 */
import { prisma } from "../db.js";
import type { Order, Role } from "../generated/prisma/client.js";
import { config } from "../config.js";
import { esc, truncate } from "../lib/format.js";
import { notifier, safeNotify } from "./notifier.js";
import { RUNNER_ACTIVE_STATUSES } from "./views.js";

const HIDDEN = "[disembunyikan]";

const PATTERNS: { reason: string; re: RegExp }[] = [
  { reason: "link", re: /\b(?:https?:\/\/|www\.)\S+/gi },
  { reason: "link", re: /\b(?:t|wa|telegram)\.me\/\S*/gi },
  { reason: "link", re: /\b[a-z0-9-]+(?:\.[a-z0-9-]+)*\.(?:com|id|net|org|me|io|ly|xyz|link|site|info|app|co)\b(?:\/\S*)?/gi },
  { reason: "username", re: /(?<![\w.])@[a-z0-9_]{3,}/gi },
  // ≥ 9 digit berurutan (boleh dipisah spasi/titik/strip) → nomor telepon / rekening
  { reason: "nomor", re: /(?:\+\s*)?\d(?:[\s.\-()]*\d){8,}/g },
];

export interface FilterResult {
  text: string;
  hidden: string[];
}

export function filterMessage(input: string): FilterResult {
  let text = input;
  const hidden = new Set<string>();
  for (const { reason, re } of PATTERNS) {
    text = text.replace(re, () => {
      hidden.add(reason);
      return HIDDEN;
    });
  }
  return { text, hidden: [...hidden] };
}

const buckets = new Map<string, number[]>();
export function allowRelay(key: string, now = Date.now()): boolean {
  const windowStart = now - 60_000;
  const hits = (buckets.get(key) ?? []).filter((t) => t > windowStart);
  if (hits.length >= config.RELAY_RATE_PER_MINUTE) {
    buckets.set(key, hits);
    return false;
  }
  hits.push(now);
  buckets.set(key, hits);
  return true;
}

/** Order aktif yang chat-nya terbuka untuk user ini (sudah ada runner). */
export async function activeChatOrder(userId: number, role: Role): Promise<Order | null> {
  return prisma.order.findFirst({
    where: {
      status: { in: [...RUNNER_ACTIVE_STATUSES] },
      runnerId: { not: null },
      ...(role === "CUSTOMER" ? { customerId: userId } : { runnerId: userId }),
    },
    orderBy: { createdAt: "desc" },
  });
}

const label = (role: Role) => (role === "RUNNER" ? "🛵 <b>Runner:</b>" : "👤 <b>Customer:</b>");

export async function relayText(order: Order, from: Role, raw: string): Promise<string | null> {
  const fromId = from === "CUSTOMER" ? order.customerId : order.runnerId!;
  const toId = from === "CUSTOMER" ? order.runnerId! : order.customerId;
  if (!allowRelay(`u:${fromId}`)) return "⏳ Terlalu banyak pesan. Tunggu sebentar ya.";

  const { text, hidden } = filterMessage(truncate(raw.trim(), 1000));
  await prisma.relayMessage.create({
    data: { orderId: order.id, senderRole: from, bodyFiltered: text, blockedReason: hidden.length ? hidden.join(",") : null },
  });
  await safeNotify(() => notifier().send(toId, { text: `${label(from)} ${esc(text)}` }));
  return hidden.length
    ? `ℹ️ Sebagian pesanmu disembunyikan (${hidden.join(", ")}). Demi keamanan, nomor HP, username, dan link tidak diteruskan.`
    : null;
}

export async function relayPhoto(order: Order, from: Role, fileRef: string, caption?: string): Promise<string | null> {
  const fromId = from === "CUSTOMER" ? order.customerId : order.runnerId!;
  const toId = from === "CUSTOMER" ? order.runnerId! : order.customerId;
  if (!allowRelay(`u:${fromId}`)) return "⏳ Terlalu banyak pesan. Tunggu sebentar ya.";
  const filtered = caption ? filterMessage(truncate(caption, 500)) : { text: "", hidden: [] };
  await prisma.relayMessage.create({
    data: { orderId: order.id, senderRole: from, bodyFiltered: filtered.text || null, mediaRef: fileRef, blockedReason: filtered.hidden.join(",") || null },
  });
  await safeNotify(() => notifier().sendPhoto(toId, fileRef, `${label(from)} ${esc(filtered.text || "📷 Foto")}`));
  return null;
}
