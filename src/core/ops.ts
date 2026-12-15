/**
 * Ringkasan operasional: dipakai badge dashboard admin dan akun Telegram admin
 * (perintah /admin + ringkasan harian + pengingat cutoff penarikan).
 */
import { prisma } from "../db.js";
import { config } from "../config.js";
import { rupiah, wibParts } from "../lib/format.js";
import { hourText, payoutSchedule } from "./runners.js";
import { getOps } from "./settings.js";
import { notifier, safeNotify } from "./notifier.js";

const FINAL = ["COMPLETED", "CANCELLED", "REFUNDED"] as const;

/** Hitungan "perlu tindakan" (badge sidebar, kartu dashboard, ringkasan Telegram). */
export async function actionCounts() {
  const [topups, runnersPending, noRunner, review, tickets, payouts, onDuty, newUsers, lowRatings] = await Promise.all([
    prisma.paymentTopup.count({ where: { status: "PENDING_VERIFICATION" } }),
    prisma.runner.count({ where: { verification: "PENDING" } }),
    prisma.order.count({ where: { status: "NO_RUNNER_AVAILABLE" } }),
    prisma.order.count({ where: { OR: [{ needsReview: true, status: { notIn: [...FINAL] } }, { status: "DISPUTED" }] } }),
    prisma.ticket.count({ where: { status: "OPEN" } }),
    prisma.runnerPayout.count({ where: { status: "REQUESTED" } }),
    prisma.runner.count({ where: { dutyStatus: "ON_DUTY" } }),
    prisma.user.count({ where: { createdAt: { gte: new Date(Date.now() - 24 * 3600_000) } } }),
    prisma.orderRating.count({ where: { createdAt: { gte: new Date(Date.now() - 7 * 86_400_000) }, OR: [{ driverStars: { lte: 2 } }, { appStars: { lte: 2 } }] } }),
  ]);
  return { topups, runnersPending, noRunner, review, tickets, payouts, onDuty, newUsers, lowRatings };
}
export type ActionCounts = Awaited<ReturnType<typeof actionCounts>>;

/** Penarikan yang jatuh tempo diproses hari ini (atau sudah lewat). */
export async function payoutsDue(now = new Date()) {
  const p = wibParts(now);
  const today = new Date(Date.UTC(p.y, p.m, p.d));
  const due = await prisma.runnerPayout.findMany({
    where: { status: "REQUESTED", OR: [{ scheduledFor: { lte: today } }, { scheduledFor: null }] },
    select: { amount: true, fee: true },
  });
  return { count: due.length, total: due.reduce((s, x) => s + x.amount - x.fee, 0) };
}

/** Teks ringkasan untuk admin Telegram (HTML). */
export async function adminSummaryText(now = new Date()) {
  const [c, due, s] = await Promise.all([actionCounts(), payoutsDue(now), getOps()]);
  const line = (n: number, label: string, path: string) => (n > 0 ? `• <b>${n}</b> ${label} → ${config.PUBLIC_BASE_URL}${path}` : null);
  const todo = [
    line(c.topups, "top-up menunggu verifikasi", "/admin/topups"),
    line(c.runnersPending, "driver menunggu verifikasi", "/admin/runners"),
    line(c.payouts, `penarikan diminta (${due.count} jatuh tempo hari ini, transfer ${rupiah(due.total)})`, "/admin/payouts"),
    line(c.review, "order perlu ditinjau / sengketa", "/admin/orders?status=review"),
    line(c.noRunner, "order belum dapat runner", "/admin/orders?status=NO_RUNNER_AVAILABLE"),
    line(c.tickets, "tiket terbuka", "/admin/tickets"),
  ].filter(Boolean);
  const cutoff = payoutSchedule(now, s.payoutCutoffHour);
  return [
    "📊 <b>Ringkasan JustGO</b>",
    todo.length ? todo.join("\n") : "✅ Tidak ada yang perlu ditindak.",
    "",
    `🛵 Runner ON DUTY: ${c.onDuty} · 👥 Pendaftar baru 24 jam: ${c.newUsers}`,
    `💸 Cutoff penarikan ${hourText(s.payoutCutoffHour)} WIB — permintaan baru sekarang diproses ${cutoff.nextDay ? "besok" : "hari ini"} (${cutoff.label}).`,
  ].join("\n");
}

const isAdminChat = (chatId: string | number) => config.ADMIN_TELEGRAM_CHAT_IDS.includes(String(chatId));
export { isAdminChat };

let lastDigestDay = "";
let lastCutoffDay = "";

/**
 * Dipanggil worker tiap tick: kirim ringkasan harian (ADMIN_DIGEST_HOUR) dan pengingat
 * 1 jam sebelum cutoff bila ada penarikan jatuh tempo. Sekali per hari per proses worker.
 */
export async function adminSchedules(now = new Date()) {
  if (!config.ADMIN_TELEGRAM_CHAT_IDS.length) return;
  const p = wibParts(now);
  const day = `${p.y}-${p.m}-${p.d}`;
  if (config.ADMIN_DIGEST_HOUR >= 0 && p.h === config.ADMIN_DIGEST_HOUR && lastDigestDay !== day) {
    lastDigestDay = day;
    const text = await adminSummaryText(now);
    await safeNotify(() => notifier().admins(text));
  }
  const { payoutCutoffHour } = await getOps();
  const remindHour = (payoutCutoffHour + 23) % 24;
  if (p.h === remindHour && lastCutoffDay !== day) {
    lastCutoffDay = day;
    const due = await payoutsDue(now);
    if (due.count > 0)
      await safeNotify(() =>
        notifier().admins(
          `⏰ ${due.count} penarikan jatuh tempo hari ini (total transfer ${rupiah(due.total)}). Cutoff pukul ${hourText(payoutCutoffHour)} WIB.\n${config.PUBLIC_BASE_URL}/admin/payouts`,
        ),
      );
  }
}
