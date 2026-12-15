/**
 * Ulasan customer setelah order selesai: bintang driver, bintang JustGO, dan masukan (wajib).
 * Customer tidak bisa membuat order baru sebelum mengulas order selesai terakhirnya (RATING_REQUIRED_DAYS).
 */
import { prisma, isUniqueViolation, type Db } from "../db.js";
import { config } from "../config.js";
import { DomainError } from "../lib/errors.js";
import { esc } from "../lib/format.js";
import { audit } from "./audit.js";
import { notifier, safeNotify, type Button } from "./notifier.js";

/** Pilihan masukan cepat (indeks dipakai di callback data). Teks bebas juga diterima. */
export const FEEDBACK_CHIPS = [
  "👍 Sudah oke, mantap",
  "💸 Ongkos kemahalan",
  "⏱ Pengantaran lama",
  "🧾 Harga barang tidak sesuai",
  "🙅 Driver kurang ramah",
  "📦 Barang kurang/salah",
] as const;

const STAR = (n: number) => "⭐".repeat(n);

/** Tombol 1–5 bintang untuk driver. */
export const ratingButtons = (orderId: number): Button[][] => [
  [1, 2, 3, 4, 5].map((n) => ({ text: n === 5 ? "5⭐" : String(n), data: `rt:d:${orderId}:${n}` })),
];

/** Tombol 1–5 bintang untuk aplikasi JustGO (membawa nilai driver yang sudah dipilih). */
export const appRatingButtons = (orderId: number, driver: number): Button[][] => [
  [1, 2, 3, 4, 5].map((n) => ({ text: n === 5 ? "5⭐" : String(n), data: `rt:a:${orderId}:${driver}:${n}` })),
];

export const feedbackButtons = (orderId: number, driver: number, app: number): Button[][] =>
  FEEDBACK_CHIPS.map((label, i) => [{ text: label, data: `rt:f:${orderId}:${driver}:${app}:${i}` }]);

/** Order selesai terbaru milik customer yang belum diulas (dalam jendela wajib ulasan). */
export async function pendingRatingOrder(customerId: number, now = new Date(), db: Db = prisma) {
  if (config.RATING_REQUIRED_DAYS <= 0) return null;
  return db.order.findFirst({
    where: {
      customerId,
      status: "COMPLETED",
      runnerId: { not: null },
      rating: { is: null },
      completedAt: { gte: new Date(now.getTime() - config.RATING_REQUIRED_DAYS * 86_400_000) },
    },
    orderBy: { completedAt: "desc" },
    select: { id: true, code: true },
  });
}

const validStars = (n: number) => Number.isInteger(n) && n >= 1 && n <= 5;

export async function submitRating(input: { orderId: number; customerId: number; driverStars: number; appStars: number; feedback: string }) {
  const feedback = input.feedback.trim().replace(/\s+/g, " ").slice(0, 500);
  if (!validStars(input.driverStars) || !validStars(input.appStars)) throw new DomainError("INVALID_RATING", "Nilai harus 1–5 bintang.");
  if (feedback.length < 2) throw new DomainError("FEEDBACK_REQUIRED", "Tulis masukan singkat ya (atau pilih salah satu tombol).");
  const o = await prisma.order.findUnique({ where: { id: input.orderId } });
  if (!o || o.customerId !== input.customerId) throw new DomainError("NOT_YOUR_ORDER", "Order tidak ditemukan.");
  if (o.status !== "COMPLETED") throw new DomainError("BAD_STATE", "Ulasan hanya untuk order yang sudah selesai.");
  try {
    const r = await prisma.orderRating.create({
      data: { orderId: o.id, customerId: o.customerId, runnerId: o.runnerId, driverStars: input.driverStars, appStars: input.appStars, feedback },
    });
    await audit(prisma, { actorType: "USER", actorId: input.customerId, action: "order.rate", entity: "order", entityId: o.id, after: { driver: r.driverStars, app: r.appStars } });
    if (r.driverStars <= 2 || r.appStars <= 2)
      await safeNotify(() =>
        notifier().admins(
          `⚠️ <b>Ulasan rendah</b> order #${esc(o.code)}\nDriver ${STAR(r.driverStars)} · JustGO ${STAR(r.appStars)}\n“${esc(feedback)}”\n${config.PUBLIC_BASE_URL}/admin/orders/${o.id}`,
        ),
      );
    return r;
  } catch (e) {
    if (isUniqueViolation(e)) throw new DomainError("ALREADY_RATED", "Order ini sudah kamu ulas. Terima kasih! 🙏");
    throw e;
  }
}

/** Rata-rata bintang driver per runner (untuk dashboard). */
export async function runnerRatingMap(runnerIds: number[]) {
  if (!runnerIds.length) return new Map<number, { avg: number; n: number }>();
  const rows = await prisma.orderRating.groupBy({
    by: ["runnerId"],
    where: { runnerId: { in: runnerIds } },
    _avg: { driverStars: true },
    _count: { _all: true },
  });
  return new Map(rows.filter((r) => r.runnerId != null).map((r) => [r.runnerId!, { avg: r._avg.driverStars ?? 0, n: r._count._all }]));
}
