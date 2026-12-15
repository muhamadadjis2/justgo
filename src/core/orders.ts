/**
 * Siklus hidup order + settlement dua mode pembayaran.
 *  ORDER_PLACED → DISPATCHING → RUNNER_TO_STORE → SHOPPING_DONE → ON_DELIVERY → COMPLETED
 *  Exception: NO_RUNNER_AVAILABLE · CANCELLED · DISPUTED · REFUND_PENDING · REFUNDED
 * Status hanya berubah lewat fungsi di file ini (conditional update = state machine).
 */
import { randomInt } from "node:crypto";
import { prisma, tx, isUniqueViolation, type Tx } from "../db.js";
import type { Order, PaymentMethod } from "../generated/prisma/client.js";
import { config } from "../config.js";
import { DomainError } from "../lib/errors.js";
import { haversineM, isValidCoord } from "../lib/geo.js";
import { activeZones, resolveOrderZone, zoneNames, zonesForPoint, type Zone } from "./zones.js";
import { esc, rupiah } from "../lib/format.js";
import { available, credit, debit, ensureWallet, release, reserve } from "./wallet.js";
import { audit } from "./audit.js";
import { notifier, safeNotify } from "./notifier.js";
import { cancelOpenAttempt, offerNext, retryWaitingOrders } from "./dispatch.js";
import { assertLiveFresh, closeSession } from "./tracking.js";
import { pendingRatingOrder, ratingButtons } from "./ratings.js";
import { cashAllowed, quoteFees, type PricingRules } from "./pricing.js";
import { getPricing } from "./tariff.js";
import { processReferrals } from "./referrals.js";
import { ACTIVE_ORDER_STATUSES, actualTotal, customerMoneyLine, customerPanelButtons, estimatedTotal, orderSummary, runnerPanelButtons, runnerSettlementLine } from "./views.js";

export interface OrderDraft {
  itemDescription: string;
  storeName: string;
  /** Alamat / patokan / link Maps warung. Wajib bila lokasi warung tidak dibagikan. */
  storeAddress?: string | null;
  storeLat?: number | null;
  storeLng?: number | null;
  estimatedGoodsAmount: number;
  dropoffLat: number;
  dropoffLng: number;
  dropoffNote?: string | null;
  paymentMethod: PaymentMethod;
}

const CODE_ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
const makeCode = (m: PaymentMethod) =>
  (m === "CASH" ? "CSH-" : "DEP-") + Array.from({ length: 5 }, () => CODE_ALPHABET[randomInt(CODE_ALPHABET.length)]).join("");

export function validateDraft(d: OrderDraft): void {
  if (!d.itemDescription.trim() || d.itemDescription.length > 500) throw new DomainError("INVALID_ITEM", "Deskripsi barang wajib diisi (maks 500 karakter).");
  if (!d.storeName.trim() || d.storeName.length > 120) throw new DomainError("INVALID_STORE", "Nama toko wajib diisi.");
  const hasStoreLoc = d.storeLat != null && d.storeLng != null;
  const addr = d.storeAddress?.trim() ?? "";
  if (addr.length > 255) throw new DomainError("INVALID_STORE", "Alamat warung maksimal 255 karakter.");
  if (!hasStoreLoc && addr.length < 5)
    throw new DomainError("STORE_ADDRESS_REQUIRED", "Alamat warung wajib: bagikan lokasi dari Maps, atau tulis nama tempat + patokan.");
  if (!Number.isSafeInteger(d.estimatedGoodsAmount) || d.estimatedGoodsAmount < 1_000 || d.estimatedGoodsAmount > config.MAX_ESTIMATE)
    throw new DomainError("INVALID_ESTIMATE", `Estimasi harga barang ${rupiah(1_000)}–${rupiah(config.MAX_ESTIMATE)}.`);
}

/** Belanja di atas batas tarif wajib bayar pakai saldo deposit (runner tidak menalangi belanja besar). */
export function assertPaymentAllowed(d: Pick<OrderDraft, "paymentMethod" | "estimatedGoodsAmount">, rules: PricingRules): void {
  if (d.paymentMethod === "CASH" && !cashAllowed(d.estimatedGoodsAmount, rules))
    throw new DomainError("CASH_LIMIT", `Belanja di atas ${rupiah(rules.cashMaxEstimate)} wajib bayar pakai saldo deposit (CASH maksimal ${rupiah(rules.cashMaxEstimate)}).`);
}

/** Toleransi selisih harga struk tanpa persetujuan customer. */
export const priceTolerance = (estimate: number) => Math.max(config.PRICE_DIFF_MIN, Math.ceil((estimate * config.PRICE_DIFF_PCT) / 100));

/**
 * Hold saldo order deposit = estimasi total yang dilihat customer (estimasi belanja + ongkir), tanpa cadangan.
 * Bila struk ternyata lebih mahal, kekurangannya dipotong dari sisa saldo saat struk masuk;
 * saldo kurang → customer diminta top-up dan runner tidak bisa Mulai Antar sampai lunas.
 */
export const depositHold = (estimate: number, fees: { runnerFee: number; platformFee: number }) => estimate + fees.runnerFee + fees.platformFee;

/** Ongkos order dari draft (jarak warung → titik antar & estimasi belanja). */
export const feesFor = (d: Pick<OrderDraft, "storeLat" | "storeLng" | "dropoffLat" | "dropoffLng" | "estimatedGoodsAmount">, rules: PricingRules) => quoteFees(d, rules);

/** Area order: titik antar (dan toko, bila ada) wajib berada di satu area aktif yang sama. */
export function orderZoneFor(d: OrderDraft, zones: Zone[]): Zone {
  const drop = { lat: d.dropoffLat, lng: d.dropoffLng };
  const store = d.storeLat != null && d.storeLng != null ? { lat: d.storeLat, lng: d.storeLng } : null;
  if (!isValidCoord(drop) || zonesForPoint(zones, drop).length === 0)
    throw new DomainError("OUTSIDE_ZONE", `Titik antar di luar area layanan (${esc(zoneNames(zones))}).`);
  if (store && zonesForPoint(zones, store).length === 0)
    throw new DomainError("OUTSIDE_ZONE", `Lokasi toko di luar area layanan (${esc(zoneNames(zones))}).`);
  const zone = resolveOrderZone(zones, drop, store);
  if (!zone) throw new DomainError("OUTSIDE_ZONE", "Toko dan titik antar harus berada di area layanan yang sama.");
  return zone;
}

/** Buat order (idempotent per idempotencyKey). Dispatch dimulai pemanggil via offerNext(). */
export async function createOrder(customerId: number, draft: OrderDraft, idempotencyKey: string, now = new Date()): Promise<Order> {
  validateDraft(draft);
  const existing = await prisma.order.findUnique({ where: { idempotencyKey } });
  if (existing) return existing;
  const zone = orderZoneFor(draft, await activeZones());

  const rules = await getPricing();
  assertPaymentAllowed(draft, rules);
  const q = feesFor(draft, rules);
  const fees = { runnerFee: q.runnerFee, platformFee: q.platformFee };
  const hold = depositHold(draft.estimatedGoodsAmount, fees);

  let order: Order | null = null;
  for (let attempt = 0; attempt < 5 && !order; attempt++) {
    try {
      order = await tx(async (t) => {
        const customer = await t.user.findUniqueOrThrow({ where: { id: customerId } });
        if (customer.status !== "ACTIVE") throw new DomainError("SUSPENDED", "Akun kamu sedang dinonaktifkan.");
        const active = await t.order.count({ where: { customerId, status: { in: [...ACTIVE_ORDER_STATUSES] } } });
        if (active > 0) throw new DomainError("HAS_ACTIVE_ORDER", "Kamu masih punya order aktif. Selesaikan dulu ya.");
        if (await pendingRatingOrder(customerId, now, t))
          throw new DomainError("RATING_REQUIRED", "Beri ulasan untuk order sebelumnya dulu ya ⭐ (cek pesan selesai order, atau tekan 🛒 Buat Pesanan lagi).");
        if (draft.paymentMethod === "CASH" && config.CASH_REQUIRE_PHONE && !customer.phone)
          throw new DomainError("PHONE_REQUIRED", "Order CASH butuh nomor HP terverifikasi. Bagikan nomor lewat tombol 📱, atau pilih bayar pakai saldo deposit.");

        let reservedAmount = 0;
        if (draft.paymentMethod === "CUSTOMER_DEPOSIT") {
          const w = await ensureWallet(t, customerId, "CUSTOMER_DEPOSIT");
          if (w.balance < config.MIN_BALANCE)
            throw new DomainError("MIN_BALANCE", `Saldo deposit minimal ${rupiah(config.MIN_BALANCE)}. Saldo kamu ${rupiah(w.balance)}.`);
          if (available(w) < hold)
            throw new DomainError(
              "INSUFFICIENT_BALANCE",
              `Saldo tersedia ${rupiah(available(w))} belum cukup untuk estimasi total ${rupiah(hold)}. Top-up dulu ya.`,
            );
          await reserve(t, w.id, hold);
          reservedAmount = hold;
        }
        const o = await t.order.create({
          data: {
            code: makeCode(draft.paymentMethod),
            idempotencyKey,
            customerId,
            zoneId: zone.id,
            paymentMethod: draft.paymentMethod,
            itemDescription: draft.itemDescription.trim(),
            storeName: draft.storeName.trim(),
            storeAddress: draft.storeAddress?.trim() || null,
            storeLat: draft.storeLat ?? null,
            storeLng: draft.storeLng ?? null,
            dropoffLat: draft.dropoffLat,
            dropoffLng: draft.dropoffLng,
            dropoffNote: draft.dropoffNote?.trim() || null,
            estimatedGoodsAmount: draft.estimatedGoodsAmount,
            ...fees,
            reservedAmount,
            status: "DISPATCHING", // ORDER_PLACED tervalidasi & dana ter-reservasi dalam transaksi yang sama
            createdAt: now,
          },
        });
        await audit(t, { actorType: "USER", actorId: customerId, action: "order.create", entity: "order", entityId: o.id, after: { code: o.code, reservedAmount } });
        return o;
      });
    } catch (e) {
      if (!isUniqueViolation(e)) throw e;
      const dup = await prisma.order.findUnique({ where: { idempotencyKey } });
      if (dup) return dup; // permintaan ganda dengan key yang sama
      // kode order bentrok → coba lagi
    }
  }
  if (!order) throw new Error("Gagal membuat kode order unik.");
  // Pemanggil menjalankan offerNext() setelah membalas customer;
  // worker (kickStuckDispatches) menjadi jaring pengaman bila langkah itu terlewat.
  return order;
}

/** Worker: order DISPATCHING tanpa penawaran aktif (mis. proses crash setelah create) → tawarkan lagi. */
export async function kickStuckDispatches(now = new Date()) {
  const stuck = await prisma.order.findMany({
    where: { status: "DISPATCHING", currentAttemptId: null, updatedAt: { lte: new Date(now.getTime() - 15_000) } },
    take: 20,
  });
  for (const o of stuck) await offerNext(o.id, now);
}

async function releaseCustomerReservation(t: Tx, o: Order) {
  if (o.paymentMethod !== "CUSTOMER_DEPOSIT" || o.reservedAmount <= 0) return;
  const w = await ensureWallet(t, o.customerId, "CUSTOMER_DEPOSIT");
  await release(t, w.id, o.reservedAmount);
  await t.order.update({ where: { id: o.id }, data: { reservedAmount: 0 } });
}

/** Customer membatalkan sebelum ada runner yang mengambil. */
export async function cancelByCustomer(orderId: number, customerId: number, now = new Date(), reason = "Dibatalkan customer") {
  await cancelOpenAttempt(orderId, now);
  const o = await tx(async (t) => {
    const n = await t.order.updateMany({
      where: { id: orderId, customerId, status: { in: ["ORDER_PLACED", "DISPATCHING", "NO_RUNNER_AVAILABLE"] }, runnerId: null },
      data: { status: "CANCELLED", cancelledAt: now, cancelReason: reason, currentAttemptId: null },
    });
    if (n.count !== 1) throw new DomainError("CANNOT_CANCEL", "Order tidak bisa dibatalkan (sudah diambil runner). Gunakan 🚩 Laporkan bila ada masalah.");
    const order = await t.order.findUniqueOrThrow({ where: { id: orderId } });
    await releaseCustomerReservation(t, order);
    await audit(t, { actorType: "USER", actorId: customerId, action: "order.cancel", entity: "order", entityId: orderId, after: { reason } });
    return order;
  });
  // Bila penawaran sempat terbuka di antara dua langkah di atas, tutup juga.
  await cancelOpenAttempt(orderId, now);
  return o;
}

/** Worker: batalkan otomatis order yang terlalu lama tanpa runner. */
export async function autoCancelStale(now = new Date()) {
  const cutoff = new Date(now.getTime() - config.NO_RUNNER_AUTO_CANCEL_MINUTES * 60_000);
  const stale = await prisma.order.findMany({ where: { status: "NO_RUNNER_AVAILABLE", noRunnerSince: { lte: cutoff } }, take: 20 });
  for (const o of stale) {
    try {
      await cancelByCustomer(o.id, o.customerId, now, "Auto-cancel: tidak ada runner");
      await safeNotify(() =>
        notifier().send(o.customerId, {
          text: `🙏 Maaf, order <b>#${esc(o.code)}</b> dibatalkan otomatis karena belum ada runner tersedia.${o.paymentMethod === "CUSTOMER_DEPOSIT" ? " Saldo yang ditahan sudah dikembalikan." : ""}`,
        }),
      );
    } catch (e) {
      if (!(e instanceof DomainError)) throw e;
    }
  }
}

async function loadRunnerOrder(orderId: number, runnerUserId: number) {
  const o = await prisma.order.findUnique({ where: { id: orderId } });
  if (!o || o.runnerId !== runnerUserId) throw new DomainError("NOT_YOUR_ORDER", "Order ini bukan milikmu.");
  return o;
}

export function needsPriceApproval(estimate: number, actual: number): boolean {
  return actual > estimate + priceTolerance(estimate);
}

/** Runner mengunggah foto struk + harga aktual. */
export async function uploadReceipt(orderId: number, runnerUserId: number, fileRef: string, amount: number, now = new Date()) {
  const o = await loadRunnerOrder(orderId, runnerUserId);
  if (o.status !== "RUNNER_TO_STORE") throw new DomainError("BAD_STATE", "Struk hanya bisa diunggah saat menuju/di toko.");
  if (!Number.isSafeInteger(amount) || amount < 500 || amount > config.MAX_ESTIMATE * 2)
    throw new DomainError("INVALID_AMOUNT", "Nominal struk tidak valid.");

  const session = await prisma.orderTrackingSession.findUnique({ where: { orderId } });
  let flagReason: string | null = null;
  if (!session?.lastPingAt) flagReason = "Tidak ada live location saat upload struk";
  else if (o.storeLat != null && o.storeLng != null && session.lastLat != null && session.lastLng != null) {
    const d = haversineM({ lat: session.lastLat, lng: session.lastLng }, { lat: o.storeLat, lng: o.storeLng });
    if (d > config.ARRIVAL_RADIUS_M) flagReason = `Posisi runner ${Math.round(d)} m dari toko saat upload struk`;
  }
  const approval = needsPriceApproval(o.estimatedGoodsAmount, amount) ? "PENDING" : "NOT_REQUIRED";

  const updated = await tx(async (t) => {
    const n = await t.order.updateMany({
      where: { id: orderId, runnerId: runnerUserId, status: "RUNNER_TO_STORE" },
      data: {
        status: "SHOPPING_DONE",
        actualGoodsAmount: amount,
        shoppingDoneAt: now,
        priceApproval: approval,
        ...(flagReason ? { needsReview: true, reviewNote: flagReason } : {}),
      },
    });
    if (n.count !== 1) throw new DomainError("BAD_STATE", "Status order sudah berubah.");
    await t.orderReceipt.create({
      data: { orderId, fileRef, amount, uploadedBy: runnerUserId, lat: session?.lastLat ?? null, lng: session?.lastLng ?? null, flagged: !!flagReason, flagReason },
    });
    return t.order.findUniqueOrThrow({ where: { id: orderId } });
  });

  await safeNotify(() =>
    notifier().sendPhoto(updated.customerId, fileRef, `🧾 Struk order #${updated.code} · ${rupiah(amount)}`),
  );
  if (approval === "PENDING") {
    await safeNotify(() =>
      notifier().send(updated.customerId, {
        text: `⚠️ Harga struk ${rupiah(amount)} lebih tinggi dari estimasi ${rupiah(o.estimatedGoodsAmount)}.\nTotal baru: <b>${rupiah(actualTotal(updated))}</b>. Setuju?`,
        buttons: [[
          { text: "✅ Setuju", data: `o:pa:${orderId}:y` },
          { text: "❌ Tolak", data: `o:pa:${orderId}:n` },
        ]],
      }),
    );
    return { order: updated, message: "🧾 Struk diterima. Menunggu customer menyetujui harga." };
  }
  return settleAfterReceipt(updated);
}

async function settleAfterReceipt(o: Order) {
  if (o.paymentMethod === "CUSTOMER_DEPOSIT") {
    const cap = await captureDeposit(o.id);
    if (!cap.ok) return { order: o, message: "🧾 Struk diterima. Saldo customer kurang, tunggu top-up." };
  } else {
    await safeNotify(() =>
      notifier().send(o.customerId, {
        text: `🧾 Sudah dibelanjakan. Siapkan tunai: ${customerMoneyLine(o)}`,
      }),
    );
  }
  const fresh = await prisma.order.findUniqueOrThrow({ where: { id: o.id } });
  return { order: fresh, message: "✅ Struk tercatat. Tekan 🛵 <b>Mulai Antar</b> saat berangkat." };
}

/** Capture deposit customer sesuai struk: debit total aktual sambil melepas reservasi estimasi. */
export async function captureDeposit(orderId: number): Promise<{ ok: boolean }> {
  try {
    const o = await tx(async (t) => {
      const order = await t.order.findUniqueOrThrow({ where: { id: orderId } });
      if (order.paymentMethod !== "CUSTOMER_DEPOSIT" || order.status !== "SHOPPING_DONE" || order.capturedAmount > 0) return null;
      if (order.priceApproval === "PENDING" || order.priceApproval === "REJECTED") return null;
      const total = actualTotal(order);
      const w = await ensureWallet(t, order.customerId, "CUSTOMER_DEPOSIT");
      await debit(t, w.id, total, { entryType: "ORDER_PAYMENT", referenceType: "ORDER", referenceId: order.id, note: order.code }, order.reservedAmount);
      return t.order.update({ where: { id: orderId }, data: { capturedAmount: total, reservedAmount: 0 } });
    });
    if (o) {
      const w = await prisma.wallet.findUniqueOrThrow({ where: { userId_type: { userId: o.customerId, type: "CUSTOMER_DEPOSIT" } } });
      await safeNotify(() =>
        notifier().send(o.customerId, {
          text: `💳 #${esc(o.code)}: ${customerMoneyLine(o)} terpotong dari saldo. Sisa ${rupiah(w.balance)}.`,
        }),
      );
    }
    return { ok: true };
  } catch (e) {
    if (!(e instanceof DomainError) || e.code !== "INSUFFICIENT_BALANCE") throw e;
    const o = await prisma.order.findUniqueOrThrow({ where: { id: orderId } });
    await safeNotify(() =>
      notifier().send(o.customerId, {
        text: `⚠️ Struk #${esc(o.code)} lebih mahal dari estimasi, saldo kurang untuk total <b>${rupiah(actualTotal(o))}</b>. Top-up (💳 Saldo) lalu tekan Coba lagi.`,
        buttons: [[{ text: "🔄 Coba lagi", data: `o:cap:${o.id}` }]],
      }),
    );
    if (o.runnerId) await safeNotify(() => notifier().send(o.runnerId!, { text: `⏳ Order #${esc(o.code)}: saldo customer kurang, menunggu top-up. Jangan antar dulu.` }));
    return { ok: false };
  }
}

export async function retryCapture(orderId: number, customerId: number) {
  const o = await prisma.order.findUnique({ where: { id: orderId } });
  if (!o || o.customerId !== customerId) throw new DomainError("NOT_YOUR_ORDER", "Order tidak ditemukan.");
  const r = await captureDeposit(orderId);
  if (r.ok && o.runnerId) await safeNotify(() => notifier().send(o.runnerId!, { text: `✅ Pembayaran order #${esc(o.code)} beres. Silakan Mulai Antar.` }));
  return r;
}

/** Customer menyetujui / menolak selisih harga struk. */
export async function decidePrice(orderId: number, customerId: number, approve: boolean, now = new Date()) {
  const n = await prisma.order.updateMany({
    where: { id: orderId, customerId, status: "SHOPPING_DONE", priceApproval: "PENDING" },
    data: approve ? { priceApproval: "APPROVED" } : { priceApproval: "REJECTED", status: "DISPUTED", needsReview: true },
  });
  if (n.count !== 1) throw new DomainError("BAD_STATE", "Persetujuan ini sudah tidak berlaku.");
  const o = await prisma.order.findUniqueOrThrow({ where: { id: orderId } });
  await audit(prisma, { actorType: "USER", actorId: customerId, action: approve ? "order.price_approve" : "order.price_reject", entity: "order", entityId: orderId, after: { actual: o.actualGoodsAmount } });
  if (approve) {
    if (o.runnerId) await safeNotify(() => notifier().send(o.runnerId!, { text: `✅ Customer menyetujui harga struk order #${esc(o.code)}.` }));
    return settleAfterReceipt(o);
  }
  await prisma.ticket.create({ data: { kind: "PRICE_REJECTED", orderId, userId: customerId, message: `Customer menolak harga struk ${rupiah(o.actualGoodsAmount ?? 0)} (estimasi ${rupiah(o.estimatedGoodsAmount)}).` } });
  await safeNotify(() => notifier().admins(`⚖️ Order #${esc(o.code)}: customer menolak harga struk. Perlu ditinjau.`));
  if (o.runnerId) await safeNotify(() => notifier().send(o.runnerId!, { text: `⚖️ Customer menolak harga struk order #${esc(o.code)}. Admin akan meninjau — tunggu arahan ya.` }));
  return { order: o, message: "Admin akan meninjau order ini dan menghubungimu lewat bot." };
}

export async function startDelivery(orderId: number, runnerUserId: number, now = new Date()) {
  const o = await loadRunnerOrder(orderId, runnerUserId);
  if (o.status !== "SHOPPING_DONE") throw new DomainError("BAD_STATE", "Upload struk dulu sebelum mulai antar.");
  if (o.priceApproval === "PENDING") throw new DomainError("PRICE_PENDING", "Menunggu persetujuan harga dari customer.");
  if (o.paymentMethod === "CUSTOMER_DEPOSIT" && o.capturedAmount <= 0)
    throw new DomainError("NOT_PAID", "Pembayaran deposit customer belum terpotong. Tunggu customer top-up.");
  const session = await prisma.orderTrackingSession.findUnique({ where: { orderId } });
  assertLiveFresh(session, config.DELIVERY_PING_MAX_AGE_SECONDS, now);

  const n = await prisma.order.updateMany({
    where: { id: orderId, runnerId: runnerUserId, status: "SHOPPING_DONE" },
    data: { status: "ON_DELIVERY", deliveryStartedAt: now },
  });
  if (n.count !== 1) throw new DomainError("BAD_STATE", "Status order sudah berubah.");
  const fresh = await prisma.order.findUniqueOrThrow({ where: { id: orderId } });
  await safeNotify(() =>
    notifier().send(fresh.customerId, {
      text:
        `🛵 Driver menuju lokasimu (#${esc(fresh.code)}).` +
        (fresh.paymentMethod === "CASH" ? `\n💵 Siapkan tunai <b>${rupiah(actualTotal(fresh))}</b>.` : ""),
      buttons: customerPanelButtons(fresh),
    }),
  );
  return fresh;
}

/** Runner menekan Selesai. Selesai langsung bila dekat titik antar; jika tidak, minta konfirmasi customer. */
const FAR_COMPLETION_NOTE = "Selesai ditekan jauh dari titik antar / lokasi tidak segar";

/**
 * Runner mengirim foto serah terima (wajib), lalu order diselesaikan seperti requestComplete.
 * Foto diteruskan ke customer sebagai bukti barang sudah diserahkan.
 */
export async function submitDeliveryProof(orderId: number, runnerUserId: number, fileRef: string, now = new Date()) {
  const o = await loadRunnerOrder(orderId, runnerUserId);
  if (o.status !== "ON_DELIVERY") throw new DomainError("BAD_STATE", "Order belum dalam pengantaran.");
  if (!fileRef || fileRef.length > 255) throw new DomainError("PROOF_REQUIRED", "Kirim foto serah terima barang.");
  const n = await prisma.order.updateMany({
    where: { id: orderId, runnerId: runnerUserId, status: "ON_DELIVERY" },
    data: { deliveryProofRef: fileRef, deliveryProofAt: now },
  });
  if (n.count !== 1) throw new DomainError("BAD_STATE", "Status order sudah berubah.");
  await safeNotify(() => notifier().sendPhoto(o.customerId, fileRef, `📸 Barang order #${o.code} sudah diserahkan.`));
  return requestComplete(orderId, runnerUserId, now);
}

export async function requestComplete(orderId: number, runnerUserId: number, now = new Date()) {
  const o = await loadRunnerOrder(orderId, runnerUserId);
  if (o.status !== "ON_DELIVERY") throw new DomainError("BAD_STATE", "Order belum dalam pengantaran.");
  if (!o.deliveryProofRef) throw new DomainError("PROOF_REQUIRED", "Kirim foto serah terima barang dulu.");
  const s = await prisma.orderTrackingSession.findUnique({ where: { orderId } });
  const near =
    s?.lastLat != null &&
    s.lastLng != null &&
    s.lastPingAt != null &&
    now.getTime() - s.lastPingAt.getTime() <= 5 * 60_000 &&
    haversineM({ lat: s.lastLat, lng: s.lastLng }, { lat: o.dropoffLat, lng: o.dropoffLng }) <= config.ARRIVAL_RADIUS_M;
  if (near) return { completed: true as const, order: await completeOrder(orderId, now) };

  await prisma.order.update({
    where: { id: orderId },
    data: { completionRequestedAt: now, needsReview: true, reviewNote: FAR_COMPLETION_NOTE },
  });
  await safeNotify(() =>
    notifier().send(o.customerId, {
      text: `📦 Barang #${esc(o.code)} sudah kamu terima?` + (o.paymentMethod === "CASH" ? ` Bayar tunai <b>${rupiah(actualTotal(o))}</b>.` : ""),
      buttons: [[
        { text: "✅ Sudah diterima", data: `o:ok:${o.id}` },
        { text: "🚩 Belum / ada masalah", data: `o:rp:${o.id}` },
      ]],
    }),
  );
  return { completed: false as const, order: o };
}

export async function customerConfirmReceived(orderId: number, customerId: number, now = new Date()) {
  const o = await prisma.order.findUnique({ where: { id: orderId } });
  if (!o || o.customerId !== customerId) throw new DomainError("NOT_YOUR_ORDER", "Order tidak ditemukan.");
  if (o.status !== "ON_DELIVERY") throw new DomainError("BAD_STATE", "Order tidak sedang diantar.");
  // Customer sendiri mengonfirmasi barang diterima → flag "selesai ditekan jauh dari titik antar" tidak perlu ditinjau lagi.
  if (o.needsReview && o.reviewNote === FAR_COMPLETION_NOTE)
    await prisma.order.updateMany({ where: { id: orderId, reviewNote: FAR_COMPLETION_NOTE }, data: { needsReview: false, reviewNote: "Diterima, dikonfirmasi customer" } });
  return completeOrder(orderId, now, { type: "USER", id: customerId });
}

/** Penyelesaian + settlement: CASH → potong platform fee dari deposit runner; DEPOSIT → kredit pendapatan runner. */
export async function completeOrder(orderId: number, now = new Date(), actor: { type: "USER" | "ADMIN" | "SYSTEM"; id?: number } = { type: "SYSTEM" }) {
  const o = await tx(async (t) => {
    const n = await t.order.updateMany({
      where: { id: orderId, status: { in: ["ON_DELIVERY", "DISPUTED"] }, runnerId: { not: null } },
      data: { status: "COMPLETED", completedAt: now },
    });
    if (n.count !== 1) throw new DomainError("BAD_STATE", "Order tidak bisa diselesaikan pada status ini.");
    const order = await t.order.findUniqueOrThrow({ where: { id: orderId } });
    const runnerId = order.runnerId!;
    await t.runner.updateMany({ where: { userId: runnerId, activeOrderCount: { gt: 0 } }, data: { activeOrderCount: { decrement: 1 } } });

    if (order.paymentMethod === "CASH") {
      const w = await ensureWallet(t, runnerId, "RUNNER_DEPOSIT");
      try {
        // Platform fee sudah di-hold dari deposit runner sejak ACCEPT → debit sambil melepas hold-nya.
        await debit(t, w.id, order.platformFee, { entryType: "PLATFORM_FEE", referenceType: "ORDER", referenceId: order.id, note: order.code }, order.runnerHold);
        if (order.runnerHold) await t.order.update({ where: { id: orderId }, data: { runnerHold: 0 } });
      } catch (e) {
        if (!(e instanceof DomainError) || e.code !== "INSUFFICIENT_BALANCE") throw e;
        // Tidak memblokir penyelesaian; ditagih manual oleh admin.
        await t.order.update({ where: { id: orderId }, data: { needsReview: true, reviewNote: "Platform fee gagal dipotong: deposit runner kurang" } });
        await t.ticket.create({ data: { kind: "OPS_ALERT", orderId, userId: runnerId, message: `Platform fee ${order.platformFee} gagal dipotong dari deposit runner.` } });
      }
    } else {
      if (order.capturedAmount <= 0) throw new DomainError("NOT_PAID", "Pembayaran deposit belum terpotong.");
      const w = await ensureWallet(t, runnerId, "RUNNER_EARNINGS");
      await credit(t, w.id, order.capturedAmount - order.platformFee, {
        entryType: "RUNNER_EARNING",
        referenceType: "ORDER",
        referenceId: order.id,
        note: `${order.code} (belanja + jasa)`,
      });
    }
    await audit(t, { actorType: actor.type, actorId: actor.id ?? null, action: "order.complete", entity: "order", entityId: orderId });
    return order;
  });

  await closeSession(orderId, now);
  const runnerId = o.runnerId!;
  const dep = await prisma.wallet.findUnique({ where: { userId_type: { userId: runnerId, type: "RUNNER_DEPOSIT" } } });
  await safeNotify(() =>
    notifier().send(o.customerId, {
      text: `🎉 <b>#${esc(o.code)}</b> selesai · ${customerMoneyLine(o)}\n⭐ Beri nilai driver (wajib sebelum order berikutnya):`,
      buttons: [...ratingButtons(o.id), [{ text: "🚩 Laporkan masalah", data: `o:rp:${o.id}` }]],
    }),
  );
  const earn = o.paymentMethod === "CASH" ? null : await prisma.wallet.findUnique({ where: { userId_type: { userId: runnerId, type: "RUNNER_EARNINGS" } } });
  const runnerLines = [`🎉 #${esc(o.code)} selesai.`, runnerSettlementLine(o)];
  if (earn) runnerLines.push(`Saldo pendapatan: <b>${rupiah(earn.balance)}</b>`);
  if (dep && dep.balance - dep.reservedAmount < (await getPricing()).platformFee)
    runnerLines.push(`⚠️ Deposit tinggal ${rupiah(dep.balance - dep.reservedAmount)} — top-up agar dapat order CASH.`);
  await safeNotify(() => notifier().send(runnerId, { text: runnerLines.join("\n") }));
  await processReferrals(o, now);
  await retryWaitingOrders(now, true);
  return o;
}

export async function reportProblem(orderId: number, userId: number, kind: "REPORT" | "CALL_ME", message?: string) {
  const o = await prisma.order.findUnique({ where: { id: orderId } });
  if (!o || (o.customerId !== userId && o.runnerId !== userId)) throw new DomainError("NOT_YOUR_ORDER", "Order tidak ditemukan.");
  const recent = await prisma.ticket.count({ where: { orderId, userId, kind, status: "OPEN" } });
  if (recent === 0) {
    await prisma.ticket.create({
      data: { kind, orderId, userId, message: message?.slice(0, 1000) ?? (kind === "CALL_ME" ? "Minta admin menghubungi." : "Laporan masalah.") },
    });
    await safeNotify(() =>
      notifier().admins(`${kind === "CALL_ME" ? "📞" : "🚩"} Tiket ${kind} untuk order #${esc(o.code)} dari user #${userId}.\n${config.PUBLIC_BASE_URL}/admin/tickets`),
    );
  }
  return kind === "CALL_ME"
    ? "📞 Admin akan menghubungimu secepatnya."
    : "🚩 Laporan diterima. Admin akan meninjau struk, jejak lokasi, dan chat order ini.";
}

/**
 * Admin: batalkan order yang sudah berjalan (mis. setelah dispute).
 * Reservasi dilepas, dana yang sudah terpotong dikembalikan via entri REFUND (ledger lama tidak diubah).
 */
export async function adminCancel(orderId: number, adminId: number, reason: string, refund: boolean, now = new Date()) {
  await cancelOpenAttempt(orderId, now);
  const o = await tx(async (t) => {
    const before = await t.order.findUniqueOrThrow({ where: { id: orderId } });
    const n = await t.order.updateMany({
      where: { id: orderId, status: { notIn: ["COMPLETED", "CANCELLED", "REFUNDED"] } },
      data: { status: refund && before.capturedAmount > 0 ? "REFUNDED" : "CANCELLED", cancelledAt: now, cancelReason: reason.slice(0, 255), currentAttemptId: null },
    });
    if (n.count !== 1) throw new DomainError("BAD_STATE", "Order sudah final.");
    await releaseCustomerReservation(t, before);
    if (before.runnerHold > 0 && before.runnerId) {
      const dep = await ensureWallet(t, before.runnerId, "RUNNER_DEPOSIT");
      await release(t, dep.id, before.runnerHold);
      await t.order.update({ where: { id: orderId }, data: { runnerHold: 0 } });
    }
    if (refund && before.capturedAmount > 0) {
      const w = await ensureWallet(t, before.customerId, "CUSTOMER_DEPOSIT");
      // Kembalikan porsi bonus referral yang dulu terpakai untuk order ini sebagai bonus lagi (bukan uang riil).
      const paidBonus = await t.ledgerEntry.aggregate({
        where: { walletId: w.id, direction: "DEBIT", referenceType: "ORDER", referenceId: String(before.id) },
        _sum: { bonusPart: true },
      });
      await credit(t, w.id, before.capturedAmount, { entryType: "REFUND", referenceType: "ORDER", referenceId: before.id, note: reason }, { bonus: paidBonus._sum.bonusPart ?? 0 });
    }
    if (before.runnerId && ["RUNNER_TO_STORE", "SHOPPING_DONE", "ON_DELIVERY", "DISPUTED"].includes(before.status))
      await t.runner.updateMany({ where: { userId: before.runnerId, activeOrderCount: { gt: 0 } }, data: { activeOrderCount: { decrement: 1 } } });
    await audit(t, { actorType: "ADMIN", actorId: adminId, action: "order.admin_cancel", entity: "order", entityId: orderId, before: { status: before.status }, after: { reason, refund } });
    return before;
  });
  await closeSession(orderId, now);
  const msg = `🚫 Order <b>#${esc(o.code)}</b> dibatalkan admin.${reason ? ` Alasan: ${esc(reason)}` : ""}`;
  await safeNotify(() => notifier().send(o.customerId, { text: msg + (refund && o.capturedAmount > 0 ? `\n💳 ${rupiah(o.capturedAmount)} dikembalikan ke saldo.` : "") }));
  if (o.runnerId) await safeNotify(() => notifier().send(o.runnerId!, { text: msg }));
  return o;
}

export async function orderPanelFor(userId: number, role: "CUSTOMER" | "RUNNER") {
  const o = await prisma.order.findFirst({
    where: role === "CUSTOMER" ? { customerId: userId, status: { in: [...ACTIVE_ORDER_STATUSES] } } : { runnerId: userId, status: { in: ["RUNNER_TO_STORE", "SHOPPING_DONE", "ON_DELIVERY", "DISPUTED"] } },
    orderBy: { createdAt: "desc" },
  });
  if (!o) return null;
  return { order: o, text: orderSummary(o, role), buttons: role === "CUSTOMER" ? customerPanelButtons(o) : runnerPanelButtons(o) };
}

export { estimatedTotal };

/** Admin: setujui harga struk yang ditolak customer (setelah tinjauan) lalu lanjutkan settlement. */
export async function adminApprovePrice(orderId: number, adminId: number) {
  const n = await prisma.order.updateMany({
    where: { id: orderId, status: "DISPUTED", priceApproval: "REJECTED", actualGoodsAmount: { not: null } },
    data: { status: "SHOPPING_DONE", priceApproval: "APPROVED" },
  });
  if (n.count !== 1) throw new DomainError("BAD_STATE", "Order tidak dalam status sengketa harga.");
  await audit(prisma, { actorType: "ADMIN", actorId: adminId, action: "order.admin_price_approve", entity: "order", entityId: orderId });
  const o = await prisma.order.findUniqueOrThrow({ where: { id: orderId } });
  const r = await settleAfterReceipt(o);
  if (o.runnerId) await safeNotify(() => notifier().send(o.runnerId!, { text: `✅ Admin menyetujui harga struk order #${esc(o.code)}. Lanjutkan pengantaran.` }));
  return r;
}

/**
 * Admin: tandai order sudah ditinjau → hilang dari antrean "Perlu ditinjau".
 * Sengketa harga (DISPUTED) tidak bisa ditutup di sini: selesaikan lewat "Setujui harga" atau "Batalkan".
 * Catatan tanda lama disimpan di audit log.
 */
export async function markOrderReviewed(orderId: number, adminId: number, note: string) {
  const o = await prisma.order.findUnique({ where: { id: orderId } });
  if (!o) throw new DomainError("NOT_FOUND", "Order tidak ditemukan.");
  if (o.status === "DISPUTED") throw new DomainError("DISPUTED", "Order sengketa: selesaikan dengan Setujui harga atau Batalkan order.");
  if (!o.needsReview) throw new DomainError("NOT_FLAGGED", "Order ini tidak sedang ditandai untuk ditinjau.");
  const clean = note.trim().slice(0, 200);
  await tx(async (t) => {
    const n = await t.order.updateMany({ where: { id: orderId, needsReview: true }, data: { needsReview: false, reviewNote: clean ? `Ditinjau: ${clean}` : "Sudah ditinjau admin" } });
    if (n.count !== 1) throw new DomainError("NOT_FLAGGED", "Order ini sudah ditinjau.");
    await audit(t, { actorType: "ADMIN", actorId: adminId, action: "order.reviewed", entity: "order", entityId: orderId, before: { reviewNote: o.reviewNote }, after: { note: clean || null } });
  });
}
