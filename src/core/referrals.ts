/**
 * Referral (aturan & nominal diatur admin di dashboard → Referral).
 *
 *  Customer ajak customer: customer baru daftar lewat link t.me/<bot>?start=<KODE>. Setelah order pertamanya selesai
 *  (nilai belanja ≥ minimal) kedua pihak dapat saldo DEPOSIT — hanya bisa dipakai order, tidak bisa ditarik.
 *  Driver ajak driver: admin mengisi kode driver pengajak saat mendaftarkan driver baru. Setelah driver baru
 *  menyelesaikan N order, driver pengajak dapat bonus ke saldo PENDAPATAN.
 *
 * Anti-curang (supaya referral tidak bisa jadi sumber penghasilan):
 *  - bonus cair hanya setelah order nyata selesai, bukan saat daftar; kode hanya berlaku untuk akun BARU;
 *  - yang diajak wajib nomor HP terverifikasi (tombol kontak Telegram); satu nomor hanya menghasilkan bonus sekali;
 *    nomor yang sama dengan pengajak ditolak;
 *  - pengajak customer harus sudah pernah menyelesaikan order sendiri;
 *  - bonus pengajak dibatasi per 30 hari & seumur akun (lewat batas → pengajak tidak dapat, yang diajak tetap dapat);
 *  - bonus customer berupa saldo deposit (tidak bisa ditarik); semua tercatat di ledger (REFERRAL_BONUS) & audit.
 */
import { randomInt } from "node:crypto";
import { prisma, isUniqueViolation, tx } from "../db.js";
import type { Order, ReferralKind } from "../generated/prisma/client.js";
import { DomainError } from "../lib/errors.js";
import { esc, rupiah } from "../lib/format.js";
import { audit } from "./audit.js";
import { notifier, safeNotify } from "./notifier.js";
import { getReferralSettings, type ReferralSettings } from "./settings.js";
import { credit, ensureWallet } from "./wallet.js";

const ALPHABET = "ABCDEFGHJKMNPQRSTUVWXYZ23456789"; // tanpa 0/O/1/I/L agar tidak salah ketik
const DAY_MS = 86_400_000;

export const normalizeCode = (s: string) => s.trim().toUpperCase().replace(/[^A-Z0-9]/g, "").slice(0, 16);

/** Kode referral user (dibuat sekali, unik). */
export async function referralCodeFor(userId: number): Promise<string> {
  const u = await prisma.user.findUniqueOrThrow({ where: { id: userId }, select: { referralCode: true } });
  if (u.referralCode) return u.referralCode;
  for (let i = 0; i < 8; i++) {
    const code = Array.from({ length: 6 }, () => ALPHABET[randomInt(ALPHABET.length)]).join("");
    try {
      const n = await prisma.user.updateMany({ where: { id: userId, referralCode: null }, data: { referralCode: code } });
      if (n.count === 1) return code;
      return (await prisma.user.findUniqueOrThrow({ where: { id: userId }, select: { referralCode: true } })).referralCode!; // proses lain lebih dulu
    } catch (e) {
      if (!isUniqueViolation(e)) throw e;
    }
  }
  throw new Error("Gagal membuat kode referral unik");
}

async function findReferrer(code: string, role: "CUSTOMER" | "RUNNER") {
  const c = normalizeCode(code);
  if (c.length < 4) return null;
  const u = await prisma.user.findUnique({ where: { referralCode: c }, select: { id: true, name: true, role: true, status: true, phone: true } });
  return u && u.role === role && u.status === "ACTIVE" ? u : null;
}

/**
 * Customer baru yang daftar lewat link referral. Kode tidak valid / program nonaktif → diabaikan (null).
 * Dipanggil tepat setelah akun dibuat; akun lama tidak bisa memasang kode.
 */
export async function attachCustomerReferral(refereeId: number, code: string | null | undefined) {
  if (!code) return null;
  const s = await getReferralSettings();
  if (!s.customerEnabled) return null;
  const [referrer, referee] = await Promise.all([findReferrer(code, "CUSTOMER"), prisma.user.findUnique({ where: { id: refereeId } })]);
  if (!referrer || !referee || referrer.id === refereeId || referee.role !== "CUSTOMER") return null;
  if (referee.phone && referee.phone === referrer.phone) return null;
  try {
    await prisma.referral.create({ data: { kind: "CUSTOMER", referrerId: referrer.id, refereeId } });
  } catch (e) {
    if (isUniqueViolation(e)) return null; // sudah pernah diajak
    throw e;
  }
  return { referrerName: referrer.name, settings: s };
}

/** Kode driver pengajak saat admin mendaftarkan driver baru: validasi sebelum akun dibuat. */
export async function resolveDriverReferrer(code: string) {
  const s = await getReferralSettings();
  if (!s.driverEnabled) throw new DomainError("REFERRAL_OFF", "Program referral driver sedang nonaktif (dashboard → Referral).");
  const r = await findReferrer(code, "RUNNER");
  if (!r) throw new DomainError("REFERRAL_CODE", "Kode referral driver tidak ditemukan / driver pengajak tidak aktif.");
  return r;
}

export async function attachDriverReferral(refereeId: number, referrerId: number, adminId: number) {
  const [a, b] = await Promise.all([prisma.user.findUnique({ where: { id: referrerId } }), prisma.user.findUnique({ where: { id: refereeId } })]);
  if (!a || !b || a.id === b.id) return;
  if (a.phone && a.phone === b.phone) throw new DomainError("REFERRAL_SELF", "Nomor driver pengajak sama dengan driver baru.");
  await prisma.referral.create({ data: { kind: "DRIVER", referrerId, refereeId } });
  await audit(prisma, { actorType: "ADMIN", actorId: adminId, action: "referral.driver_attach", entity: "user", entityId: refereeId, after: { referrerId } });
}

/** Jumlah bonus pengajak yang sudah cair (30 hari terakhir & seumur akun). */
async function referrerUsage(referrerId: number, kind: ReferralKind, now: Date) {
  const where = { referrerId, kind, status: "REWARDED" as const, referrerBonus: { gt: 0 } };
  const [month, lifetime] = await Promise.all([
    prisma.referral.count({ where: { ...where, rewardedAt: { gte: new Date(now.getTime() - 30 * DAY_MS) } } }),
    prisma.referral.count({ where }),
  ]);
  return { month, lifetime };
}

async function reject(id: number, note: string) {
  await prisma.referral.updateMany({ where: { id, status: "PENDING" }, data: { status: "REJECTED", note } });
}

/** Dipanggil setelah order selesai. Tidak pernah melempar error ke pemanggil (penyelesaian order tetap sukses). */
export async function processReferrals(order: Pick<Order, "id" | "customerId" | "runnerId" | "estimatedGoodsAmount" | "actualGoodsAmount">, now = new Date()) {
  try {
    const s = await getReferralSettings();
    if (s.customerEnabled) await rewardCustomer(order, s, now);
    if (s.driverEnabled && order.runnerId) await rewardDriver(order.runnerId, order.id, s, now);
  } catch (e) {
    console.error("[referral] gagal memproses bonus order", order.id, e);
  }
}

async function rewardCustomer(order: Pick<Order, "id" | "customerId" | "estimatedGoodsAmount" | "actualGoodsAmount">, s: ReferralSettings, now: Date) {
  const ref = await prisma.referral.findFirst({ where: { refereeId: order.customerId, kind: "CUSTOMER", status: "PENDING" } });
  if (!ref) return;
  const goods = order.actualGoodsAmount ?? order.estimatedGoodsAmount;
  if (goods < s.customerMinGoods) return; // tunggu order berikutnya yang memenuhi minimal
  const [referee, referrer] = await Promise.all([prisma.user.findUniqueOrThrow({ where: { id: ref.refereeId } }), prisma.user.findUniqueOrThrow({ where: { id: ref.referrerId } })]);
  if (!referee.phone) {
    await safeNotify(() =>
      notifier().send(referee.id, { text: "🎁 Bonus referral kamu menunggu! Ketik /nomor lalu bagikan nomor HP kamu — bonus cair setelah order berikutnya selesai." }),
    );
    return;
  }
  if (referee.phone === referrer.phone) return reject(ref.id, "Nomor HP sama dengan pengajak");
  if (await prisma.referral.count({ where: { refereePhone: referee.phone, status: "REWARDED", id: { not: ref.id } } }))
    return reject(ref.id, "Nomor HP sudah pernah menghasilkan bonus referral");

  let referrerBonus = s.customerReferrerBonus;
  let note: string | null = null;
  if (referrer.status !== "ACTIVE") [referrerBonus, note] = [0, "Pengajak nonaktif"];
  else if ((await prisma.order.count({ where: { customerId: referrer.id, status: "COMPLETED" } })) === 0)
    [referrerBonus, note] = [0, "Pengajak belum pernah menyelesaikan order"];
  else {
    const u = await referrerUsage(referrer.id, "CUSTOMER", now);
    if (u.month >= s.customerMonthlyCap) [referrerBonus, note] = [0, "Batas bonus pengajak per 30 hari tercapai"];
    else if (u.lifetime >= s.customerLifetimeCap) [referrerBonus, note] = [0, "Batas bonus pengajak seumur akun tercapai"];
  }
  const refereeBonus = s.customerRefereeBonus;

  const paid = await tx(async (t) => {
    const n = await t.referral.updateMany({
      where: { id: ref.id, status: "PENDING" },
      data: { status: "REWARDED", referrerBonus, refereeBonus, refereePhone: referee.phone, orderId: order.id, note, rewardedAt: now },
    });
    if (n.count !== 1) return false; // sudah diproses proses lain
    const entry = (who: string) => ({ entryType: "REFERRAL_BONUS" as const, referenceType: "REFERRAL", referenceId: `${ref.id}:${who}`, note: "Bonus referral" });
    if (refereeBonus > 0) await credit(t, (await ensureWallet(t, referee.id, "CUSTOMER_DEPOSIT")).id, refereeBonus, entry("referee"));
    if (referrerBonus > 0) await credit(t, (await ensureWallet(t, referrer.id, "CUSTOMER_DEPOSIT")).id, referrerBonus, entry("referrer"));
    await audit(t, { actorType: "SYSTEM", action: "referral.reward", entity: "referral", entityId: ref.id, after: { referrerBonus, refereeBonus, orderId: order.id, note } });
    return true;
  });
  if (!paid) return;
  if (refereeBonus > 0)
    await safeNotify(() => notifier().send(referee.id, { text: `🎁 Bonus referral <b>${rupiah(refereeBonus)}</b> masuk ke saldo deposit kamu. Bisa dipakai untuk order berikutnya!` }));
  if (referrerBonus > 0)
    await safeNotify(() =>
      notifier().send(referrer.id, { text: `🎁 Temanmu <b>${esc(referee.name)}</b> menyelesaikan order pertamanya. Bonus <b>${rupiah(referrerBonus)}</b> masuk ke saldo deposit kamu!` }),
    );
}

async function rewardDriver(runnerId: number, orderId: number, s: ReferralSettings, now: Date) {
  const ref = await prisma.referral.findFirst({ where: { refereeId: runnerId, kind: "DRIVER", status: "PENDING" } });
  if (!ref) return;
  const done = await prisma.order.count({ where: { runnerId, status: "COMPLETED" } });
  if (done < s.driverRequiredOrders) return;
  const [referee, referrer] = await Promise.all([
    prisma.user.findUniqueOrThrow({ where: { id: runnerId } }),
    prisma.user.findUniqueOrThrow({ where: { id: ref.referrerId }, include: { runner: true } }),
  ]);
  let bonus = s.driverBonus;
  let note: string | null = null;
  if (referrer.status !== "ACTIVE" || referrer.runner?.verification !== "VERIFIED") [bonus, note] = [0, "Driver pengajak nonaktif / belum terverifikasi"];
  else if (referee.phone && referee.phone === referrer.phone) return reject(ref.id, "Nomor HP sama dengan pengajak");
  else {
    const u = await referrerUsage(referrer.id, "DRIVER", now);
    if (u.month >= s.driverMonthlyCap) [bonus, note] = [0, "Batas bonus pengajak per 30 hari tercapai"];
    else if (u.lifetime >= s.driverLifetimeCap) [bonus, note] = [0, "Batas bonus pengajak seumur akun tercapai"];
  }
  const paid = await tx(async (t) => {
    const n = await t.referral.updateMany({
      where: { id: ref.id, status: "PENDING" },
      data: { status: "REWARDED", referrerBonus: bonus, refereePhone: referee.phone, orderId, note, rewardedAt: now },
    });
    if (n.count !== 1) return false;
    if (bonus > 0)
      await credit(t, (await ensureWallet(t, referrer.id, "RUNNER_EARNINGS")).id, bonus, {
        entryType: "REFERRAL_BONUS",
        referenceType: "REFERRAL",
        referenceId: `${ref.id}:referrer`,
        note: "Bonus referral driver",
      });
    await audit(t, { actorType: "SYSTEM", action: "referral.reward", entity: "referral", entityId: ref.id, after: { referrerBonus: bonus, orderId, note } });
    return true;
  });
  if (paid && bonus > 0)
    await safeNotify(() =>
      notifier().send(referrer.id, {
        text: `🎁 Driver yang kamu ajak, <b>${esc(referee.name)}</b>, sudah menyelesaikan ${s.driverRequiredOrders} order. Bonus <b>${rupiah(bonus)}</b> masuk ke saldo pendapatan kamu!`,
      }),
    );
}

/** Ringkasan referral milik user (untuk menu bot). */
export async function referralStats(userId: number) {
  const rows = await prisma.referral.groupBy({ by: ["status"], where: { referrerId: userId }, _count: true, _sum: { referrerBonus: true } });
  const get = (st: string) => rows.find((r) => r.status === st);
  return {
    invited: rows.reduce((n, r) => n + r._count, 0),
    pending: get("PENDING")?._count ?? 0,
    rewarded: get("REWARDED")?._count ?? 0,
    earned: get("REWARDED")?._sum.referrerBonus ?? 0,
  };
}
