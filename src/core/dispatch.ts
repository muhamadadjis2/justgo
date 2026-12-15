/**
 * Dispatch round-robin + geofence.
 *  - Satu order hanya punya satu penawaran aktif (orders.currentAttemptId).
 *  - Satu runner hanya memegang satu penawaran (runners.openOfferAttemptId) dan maksimal 1 order aktif.
 *  - Semua penguncian memakai conditional UPDATE di dalam transaksi → aman dari race condition,
 *    termasuk saat dua runner menekan ACCEPT bersamaan atau worker & webhook berjalan paralel.
 *  - Giliran adil: kandidat diurutkan dari lastOfferedAt paling lama (NULL dulu).
 */
import { DEFAULT_PRICING } from "./pricing.js";
import { prisma, tx, type Tx } from "../db.js";
import type { Order, Runner } from "../generated/prisma/client.js";
import { config } from "../config.js";
import { DomainError } from "../lib/errors.js";
import { formatDistance, haversineKm, type LatLng } from "../lib/geo.js";
import { activeZones, configZone, insideZone, resolveOrderZone, type Zone } from "./zones.js";
import { esc, rupiah } from "../lib/format.js";
import { notifier, safeNotify } from "./notifier.js";
import { ensureWallet, reserve } from "./wallet.js";
import { orderSummary, payLabel, runnerPanelButtons, customerPanelButtons, storeLines } from "./views.js";

export interface Candidate {
  runner: Pick<
    Runner,
    "userId" | "verification" | "dutyStatus" | "activeOrderCount" | "openOfferAttemptId" | "lastLat" | "lastLng" | "locationUpdatedAt"
  >;
  userActive: boolean;
  /** Deposit runner yang TERSEDIA (saldo − hold platform fee order CASH yang sedang berjalan). */
  depositBalance: number;
  /** Allowlist area kerja runner; kosong = semua area aktif. */
  allowedZoneIds?: readonly number[];
}

export const pickupPoint = (o: Pick<Order, "storeLat" | "storeLng" | "dropoffLat" | "dropoffLng">): LatLng =>
  o.storeLat != null && o.storeLng != null ? { lat: o.storeLat, lng: o.storeLng } : { lat: o.dropoffLat, lng: o.dropoffLng };

/**
 * Deposit runner minimal untuk order CASH = platform fee order itu (yang ditahan saat ACCEPT & dipotong saat selesai).
 * Order Deposit tidak menyentuh deposit runner, jadi tidak ada syarat deposit.
 */
export const cashDepositNeeded = (o: { platformFee?: number | null }) => o.platformFee ?? DEFAULT_PRICING.platformFee;

/** Aturan kelayakan runner (murni, mudah diuji). Mengembalikan alasan penolakan atau null bila layak. */
export function ineligibleReason(
  c: Candidate,
  order: Pick<Order, "paymentMethod" | "storeLat" | "storeLng" | "dropoffLat" | "dropoffLng"> & { zoneId?: number | null; platformFee?: number | null },
  now: Date,
  opts: { allowOpenOfferId?: number; zones?: Zone[] } = {},
): string | null {
  const r = c.runner;
  if (!c.userActive) return "Akun tidak aktif.";
  if (r.verification !== "VERIFIED") return "Akun runner belum terverifikasi.";
  if (r.dutyStatus !== "ON_DUTY") return "Kamu sedang OFF DUTY.";
  if (r.activeOrderCount !== 0) return "Kamu masih punya order aktif.";
  if (r.openOfferAttemptId != null && r.openOfferAttemptId !== opts.allowOpenOfferId) return "Masih ada penawaran lain.";
  if (order.paymentMethod === "CASH" && c.depositBalance < cashDepositNeeded(order))
    return `Deposit kurang dari ${rupiah(cashDepositNeeded(order))} untuk potongan aplikasi order CASH. Top-up deposit dulu.`;
  if (r.lastLat == null || r.lastLng == null || !r.locationUpdatedAt) return "Lokasi kamu belum dikirim.";
  if (now.getTime() - r.locationUpdatedAt.getTime() > config.RUNNER_LOCATION_FRESH_MINUTES * 60_000)
    return "Lokasi kamu sudah kedaluwarsa. Kirim ulang lokasi.";
  const loc = { lat: r.lastLat, lng: r.lastLng };
  const zones = opts.zones ?? [configZone()];
  const zone =
    order.zoneId != null
      ? zones.find((z) => z.id === order.zoneId)
      : resolveOrderZone(zones, { lat: order.dropoffLat, lng: order.dropoffLng });
  if (!zone) return "Area order ini sedang tidak aktif.";
  if (c.allowedZoneIds?.length && !c.allowedZoneIds.includes(zone.id)) return `Kamu tidak ditugaskan di area ${esc(zone.name)}.`;
  if (!insideZone(zone, loc)) return `Kamu berada di luar area layanan ${esc(zone.name)}.`;
  if (haversineKm(loc, pickupPoint(order)) > config.MAX_PICKUP_RADIUS_KM) return "Terlalu jauh dari titik pickup.";
  return null;
}

async function loadCandidates(excludeIds: number[]): Promise<Candidate[]> {
  const runners = await prisma.runner.findMany({
    where: {
      verification: "VERIFIED",
      dutyStatus: "ON_DUTY",
      activeOrderCount: 0,
      openOfferAttemptId: null,
      user: { status: "ACTIVE" },
      ...(excludeIds.length ? { userId: { notIn: excludeIds } } : {}),
    },
    include: { user: { include: { wallets: { where: { type: "RUNNER_DEPOSIT" } } } }, zones: { select: { zoneId: true } } },
    orderBy: [{ lastOfferedAt: "asc" }, { userId: "asc" }],
    take: 50,
  });
  return runners.map((r) => ({
    runner: r,
    userActive: r.user.status === "ACTIVE",
    depositBalance: depositAvailable(r.user.wallets[0]),
    allowedZoneIds: r.zones.map((z) => z.zoneId),
  }));
}

const depositAvailable = (w?: { balance: number; reservedAmount: number }) => (w ? w.balance - w.reservedAmount : 0);

function offerText(o: Order, runnerLoc: LatLng | null): string {
  const pickup = pickupPoint(o);
  const dist = runnerLoc ? formatDistance(haversineKm(runnerLoc, pickup)) : "?";
  const lines = [
    `🛵 <b>Order baru #${esc(o.code)}</b> · ${payLabel(o.paymentMethod)}`,
    `📦 ${esc(o.itemDescription)}`,
    ...storeLines(o),
    `📏 Warung ±${dist} dari kamu · antar ${formatDistance(haversineKm(pickup, { lat: o.dropoffLat, lng: o.dropoffLng }))}`,
    `💰 Belanja ±${rupiah(o.estimatedGoodsAmount)} · ongkos kamu <b>${rupiah(o.runnerFee)}</b>`,
    o.paymentMethod === "CASH"
      ? `💵 Talangi belanja, terima tunai dari customer. Potongan aplikasi ${rupiah(o.platformFee)} dari deposit.`
      : "💳 Dibayar via saldo customer; belanja + ongkos masuk pendapatanmu.",
    `⏱ Balas dalam ${config.OFFER_TTL_SECONDS} detik`,
  ];
  return lines.join("\n");
}

/** Tawarkan order ke runner eligible berikutnya. Aman dipanggil berulang/paralel. */
export async function offerNext(orderId: number, now = new Date()): Promise<"offered" | "busy" | "no_runner" | "skip"> {
  const order = await prisma.order.findUnique({ where: { id: orderId } });
  if (!order || order.status !== "DISPATCHING") return "skip";
  if (order.currentAttemptId != null) return "busy";

  const previous = await prisma.dispatchAttempt.findMany({
    where: { orderId, OR: [{ round: order.dispatchRound }, { status: "REJECTED" }] },
    select: { runnerId: true },
  });
  const zones = await activeZones();
  const candidates = (await loadCandidates(previous.map((p) => p.runnerId))).filter(
    (c) => ineligibleReason(c, order, now, { zones }) === null,
  );

  for (const c of candidates) {
    const attempt = await tx(async (t) => {
      const a = await t.dispatchAttempt.create({
        data: {
          orderId,
          runnerId: c.runner.userId,
          round: order.dispatchRound,
          offeredAt: now,
          expiresAt: new Date(now.getTime() + config.OFFER_TTL_SECONDS * 1000),
        },
      });
      const lockOrder = await t.order.updateMany({
        where: { id: orderId, status: "DISPATCHING", currentAttemptId: null },
        data: { currentAttemptId: a.id },
      });
      if (lockOrder.count !== 1) throw new DomainError("ORDER_BUSY", "busy");
      const lockRunner = await t.runner.updateMany({
        where: { userId: c.runner.userId, openOfferAttemptId: null, activeOrderCount: 0, dutyStatus: "ON_DUTY" },
        data: { openOfferAttemptId: a.id, lastOfferedAt: now },
      });
      if (lockRunner.count !== 1) throw new DomainError("RUNNER_BUSY", "runner busy");
      return a;
    }).catch((e: unknown) => {
      if (e instanceof DomainError && e.code === "RUNNER_BUSY") return null; // coba kandidat berikutnya
      if (e instanceof DomainError && e.code === "ORDER_BUSY") return "busy" as const;
      throw e;
    });
    if (attempt === "busy") return "busy";
    if (!attempt) continue;

    const loc = c.runner.lastLat != null && c.runner.lastLng != null ? { lat: c.runner.lastLat, lng: c.runner.lastLng } : null;
    const ref = await safeNotify(() =>
      notifier().send(c.runner.userId, {
        text: offerText(order, loc),
        buttons: [[
          { text: "✅ ACCEPT", data: `of:a:${attempt.id}` },
          { text: "❌ REJECT", data: `of:r:${attempt.id}` },
        ]],
      }),
    );
    if (ref) await prisma.dispatchAttempt.update({ where: { id: attempt.id }, data: { messageRef: ref } });
    return "offered";
  }

  // Tidak ada kandidat → NO_RUNNER_AVAILABLE (hanya bila order masih bebas penawaran).
  const firstTime = order.noRunnerSince == null;
  const n = await prisma.order.updateMany({
    where: { id: orderId, status: "DISPATCHING", currentAttemptId: null },
    data: { status: "NO_RUNNER_AVAILABLE", noRunnerSince: order.noRunnerSince ?? now },
  });
  if (n.count === 1 && firstTime) {
    await safeNotify(() =>
      notifier().send(order.customerId, {
        text: `😕 Belum ada driver untuk <b>#${esc(order.code)}</b>. Kami cari terus ${config.NO_RUNNER_AUTO_CANCEL_MINUTES} menit.`,
        buttons: [[{ text: "❌ Batalkan Order", data: `o:cx:${order.id}` }]],
      }),
    );
    await safeNotify(() => notifier().admins(`⚠️ NO_RUNNER_AVAILABLE untuk order #${esc(order.code)}.`));
  }
  return "no_runner";
}

async function releaseOfferLocks(t: Tx, attemptId: number, orderId: number, runnerId: number) {
  await t.order.updateMany({ where: { id: orderId, currentAttemptId: attemptId }, data: { currentAttemptId: null } });
  await t.runner.updateMany({ where: { userId: runnerId, openOfferAttemptId: attemptId }, data: { openOfferAttemptId: null } });
}

async function closeAttempt(attemptId: number, status: "REJECTED" | "EXPIRED" | "CANCELLED", now: Date, runnerId?: number) {
  return tx(async (t) => {
    const a = await t.dispatchAttempt.findUnique({ where: { id: attemptId } });
    if (!a || (runnerId != null && a.runnerId !== runnerId)) return null;
    const n = await t.dispatchAttempt.updateMany({ where: { id: attemptId, status: "OFFERED" }, data: { status, respondedAt: now } });
    if (n.count !== 1) return null;
    await releaseOfferLocks(t, a.id, a.orderId, a.runnerId);
    return a;
  });
}

const OFFER_CLOSED_TEXT: Record<string, string> = {
  REJECTED: "❌ Kamu menolak penawaran ini.",
  EXPIRED: "⌛ Penawaran kedaluwarsa.",
  CANCELLED: "🚫 Order dibatalkan customer.",
};

async function editOfferMessage(a: { runnerId: number; messageRef: string | null; orderId: number }, status: string) {
  if (!a.messageRef) return;
  const o = await prisma.order.findUnique({ where: { id: a.orderId }, select: { code: true } });
  await safeNotify(() =>
    notifier().edit(a.runnerId, a.messageRef!, { text: `Order #${esc(o?.code ?? "")}: ${OFFER_CLOSED_TEXT[status] ?? status}` }),
  );
}

export async function rejectOffer(attemptId: number, runnerUserId: number, now = new Date()) {
  const a = await closeAttempt(attemptId, "REJECTED", now, runnerUserId);
  if (!a) return { ok: false as const, message: "Penawaran sudah tidak berlaku." };
  await editOfferMessage(a, "REJECTED");
  await offerNext(a.orderId, now);
  return { ok: true as const };
}

export async function cancelOpenAttempt(orderId: number, now = new Date()) {
  const open = await prisma.dispatchAttempt.findFirst({ where: { orderId, status: "OFFERED" } });
  if (!open) return;
  const a = await closeAttempt(open.id, "CANCELLED", now);
  if (a) await editOfferMessage(a, "CANCELLED");
}

/** ACCEPT: re-check eligibility lalu atomic claim. */
export async function acceptOffer(attemptId: number, runnerUserId: number, now = new Date()) {
  const zones = await activeZones();
  const result = await tx(async (t) => {
    const a = await t.dispatchAttempt.findUnique({ where: { id: attemptId } });
    if (!a || a.runnerId !== runnerUserId || a.status !== "OFFERED") return { ok: false as const, message: "Penawaran sudah tidak berlaku." };
    if (a.expiresAt.getTime() <= now.getTime()) return { ok: false as const, message: "⌛ Penawaran sudah kedaluwarsa." };

    const order = await t.order.findUniqueOrThrow({ where: { id: a.orderId } });
    const runner = await t.runner.findUniqueOrThrow({
      where: { userId: runnerUserId },
      include: { user: { include: { wallets: { where: { type: "RUNNER_DEPOSIT" } } } }, zones: { select: { zoneId: true } } },
    });
    const reason = ineligibleReason(
      {
        runner,
        userActive: runner.user.status === "ACTIVE",
        depositBalance: depositAvailable(runner.user.wallets[0]),
        allowedZoneIds: runner.zones.map((z) => z.zoneId),
      },
      order,
      now,
      { allowOpenOfferId: a.id, zones },
    );
    if (reason) return { ok: false as const, message: `Tidak bisa mengambil order: ${reason}`, releaseAttempt: a.id };

    const claim = await t.order.updateMany({
      where: { id: order.id, status: "DISPATCHING", runnerId: null, currentAttemptId: a.id },
      data: { runnerId: runnerUserId, status: "RUNNER_TO_STORE", currentAttemptId: null, acceptedAt: now, noRunnerSince: null },
    });
    if (claim.count !== 1) throw new DomainError("CLAIM_FAILED", "Order sudah diambil runner lain.");
    const busy = await t.runner.updateMany({
      where: { userId: runnerUserId, activeOrderCount: 0, openOfferAttemptId: a.id },
      data: { activeOrderCount: 1, openOfferAttemptId: null },
    });
    if (busy.count !== 1) throw new DomainError("CLAIM_FAILED", "Kamu masih punya order aktif.");
    if (order.paymentMethod === "CASH" && order.platformFee > 0) {
      // Hold platform fee dari deposit runner sejak ACCEPT: deposit yang sama tidak bisa dipakai menjamin order lain,
      // dan fee pasti tertagih saat order selesai.
      const dep = await ensureWallet(t, runnerUserId, "RUNNER_DEPOSIT");
      await reserve(t, dep.id, order.platformFee).catch(() => {
        throw new DomainError("CLAIM_FAILED", `Deposit kurang untuk potongan aplikasi ${rupiah(order.platformFee)}. Top-up deposit dulu.`);
      });
      await t.order.update({ where: { id: order.id }, data: { runnerHold: order.platformFee } });
    }
    await t.dispatchAttempt.update({ where: { id: a.id }, data: { status: "ACCEPTED", respondedAt: now } });
    await t.orderTrackingSession.create({
      data: { orderId: order.id, runnerUserId, customerUserId: order.customerId, status: "WAITING_LIVE", createdAt: now },
    });
    return { ok: true as const, attempt: a, order: await t.order.findUniqueOrThrow({ where: { id: order.id } }), runnerName: runner.user.name };
  }).catch((e: unknown) => {
    if (e instanceof DomainError && e.code === "CLAIM_FAILED") return { ok: false as const, message: e.message };
    throw e;
  });

  if (!result.ok) {
    if ("releaseAttempt" in result && result.releaseAttempt) {
      const a = await closeAttempt(result.releaseAttempt, "REJECTED", now, runnerUserId);
      if (a) await offerNext(a.orderId, now);
    }
    return result;
  }

  const { order, attempt } = result;
  if (attempt.messageRef)
    await safeNotify(() => notifier().edit(runnerUserId, attempt.messageRef!, { text: `✅ Kamu mengambil order #${esc(order.code)}.` }));
  await safeNotify(() =>
    notifier().send(runnerUserId, {
      text:
        `${orderSummary(order, "RUNNER")}\n\n` +
        `📍 <b>Wajib bagikan Live Location</b>: 📎 → Lokasi → Bagikan Lokasi Terkini (1 jam).\n` +
        `💬 Ketik pesan untuk chat customer.`,
      buttons: runnerPanelButtons(order),
    }),
  );
  const firstName = result.runnerName.split(" ")[0] ?? "Runner";
  await safeNotify(() =>
    notifier().send(order.customerId, {
      text: `✅ Driver <b>${esc(firstName)}</b> mengambil <b>#${esc(order.code)}</b>, menuju toko.\n💬 Ketik pesan untuk chat driver.`,
      buttons: customerPanelButtons(order),
    }),
  );
  return result;
}

/** Worker: kedaluwarsakan penawaran yang lewat TTL lalu lanjut ke runner berikutnya. */
export async function expireOffers(now = new Date()): Promise<number> {
  const due = await prisma.dispatchAttempt.findMany({
    where: { status: "OFFERED", expiresAt: { lte: now } },
    take: 50,
    orderBy: { expiresAt: "asc" },
  });
  let n = 0;
  for (const d of due) {
    const a = await closeAttempt(d.id, "EXPIRED", now);
    if (!a) continue;
    n++;
    await editOfferMessage(a, "EXPIRED");
    await offerNext(a.orderId, now);
  }
  return n;
}

/** Coba lagi order NO_RUNNER_AVAILABLE (dipanggil worker berkala, atau saat ada runner baru tersedia). */
export async function retryWaitingOrders(now = new Date(), force = false): Promise<void> {
  const cutoff = new Date(now.getTime() - config.NO_RUNNER_RETRY_SECONDS * 1000);
  const waiting = await prisma.order.findMany({
    where: { status: "NO_RUNNER_AVAILABLE", ...(force ? {} : { updatedAt: { lte: cutoff } }) },
    orderBy: { createdAt: "asc" },
    take: 20,
  });
  for (const o of waiting) {
    const n = await prisma.order.updateMany({
      where: { id: o.id, status: "NO_RUNNER_AVAILABLE" },
      data: { status: "DISPATCHING", dispatchRound: { increment: 1 } },
    });
    if (n.count === 1) await offerNext(o.id, now);
  }
}

// ---------------------------------------------------------------- Ketersediaan driver (untuk customer)

export interface ZoneAvailability {
  zoneId: number;
  name: string;
  ready: number;
  busy: number;
}

/**
 * Jumlah driver per area aktif — hanya angka, tanpa lokasi/identitas driver.
 *  ready = terverifikasi, ON DUTY, lokasi segar di dalam area (dan diizinkan di area itu), tanpa order aktif.
 *  busy  = ON DUTY tapi sedang mengerjakan order.
 */
export async function driverAvailability(now = new Date()): Promise<ZoneAvailability[]> {
  const zones = await activeZones();
  const freshAfter = new Date(now.getTime() - config.RUNNER_LOCATION_FRESH_MINUTES * 60_000);
  const runners = await prisma.runner.findMany({
    where: { verification: "VERIFIED", dutyStatus: "ON_DUTY", user: { status: "ACTIVE" } },
    select: { activeOrderCount: true, lastLat: true, lastLng: true, locationUpdatedAt: true, zones: { select: { zoneId: true } } },
  });
  return zones.map((z) => {
    let ready = 0;
    let busy = 0;
    for (const r of runners) {
      const allowed = r.zones.length === 0 || r.zones.some((x) => x.zoneId === z.id);
      if (!allowed) continue;
      if (r.activeOrderCount > 0) {
        busy++;
        continue;
      }
      if (r.lastLat == null || r.lastLng == null || !r.locationUpdatedAt || r.locationUpdatedAt < freshAfter) continue;
      if (insideZone(z, { lat: r.lastLat, lng: r.lastLng })) ready++;
    }
    return { zoneId: z.id, name: z.name, ready, busy };
  });
}

// ---------------------------------------------------------------- Runner duty & lokasi

export async function setDuty(runnerUserId: number, on: boolean, now = new Date()) {
  const runner = await prisma.runner.findUniqueOrThrow({ where: { userId: runnerUserId }, include: { user: true } });
  if (on) {
    if (runner.user.status !== "ACTIVE") throw new DomainError("SUSPENDED", "Akun kamu sedang dinonaktifkan.");
    if (runner.verification !== "VERIFIED") throw new DomainError("NOT_VERIFIED", "Akun runner kamu belum diverifikasi admin.");
  } else {
    if (runner.activeOrderCount > 0) throw new DomainError("HAS_ACTIVE_ORDER", "Selesaikan order aktif dulu sebelum OFF DUTY.");
    if (runner.openOfferAttemptId) await rejectOffer(runner.openOfferAttemptId, runnerUserId, now);
  }
  await prisma.runner.update({ where: { userId: runnerUserId }, data: { dutyStatus: on ? "ON_DUTY" : "OFF_DUTY" } });
}

export async function updateRunnerPosition(
  runnerUserId: number,
  loc: { lat: number; lng: number; accuracyM?: number | null },
  at: Date,
) {
  await prisma.runner.update({
    where: { userId: runnerUserId },
    data: { lastLat: loc.lat, lastLng: loc.lng, lastAccuracyM: loc.accuracyM ?? null, locationUpdatedAt: at },
  });
}
