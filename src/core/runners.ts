/** Saldo runner: deposit jaminan (untuk order CASH) terpisah dari pendapatan (order deposit). */
import { randomUUID } from "node:crypto";
import { prisma, tx } from "../db.js";
import { DomainError } from "../lib/errors.js";
import { config } from "../config.js";
import { dayLabel, esc, rupiah, wibParts } from "../lib/format.js";
import { credit, debit, ensureWallet, release, reserve, available } from "./wallet.js";
import { audit } from "./audit.js";
import { DEFAULT_OPS, getOps, type OpsSettings } from "./settings.js";
import { notifier, safeNotify } from "./notifier.js";

export async function runnerBalances(userId: number) {
  const [dep, earn] = await Promise.all([
    ensureWallet(prisma, userId, "RUNNER_DEPOSIT"),
    ensureWallet(prisma, userId, "RUNNER_EARNINGS"),
  ]);
  return { deposit: dep.balance, depositAvailable: available(dep), earnings: earn.balance, earningsAvailable: available(earn) };
}

/** Pindahkan pendapatan ke deposit runner (instan, dua entri ledger dalam satu transaksi). */
export async function transferEarningsToDeposit(userId: number, amount: number) {
  const ref = randomUUID();
  await tx(async (t) => {
    const earn = await ensureWallet(t, userId, "RUNNER_EARNINGS");
    const dep = await ensureWallet(t, userId, "RUNNER_DEPOSIT");
    const out = await debit(t, earn.id, amount, { entryType: "TRANSFER_OUT", referenceType: "XFER", referenceId: ref, note: "Ke deposit runner" });
    // Porsi bonus referral ikut pindah supaya laporan tetap bisa memisahkan bonus & uang riil.
    await credit(t, dep.id, amount, { entryType: "TRANSFER_IN", referenceType: "XFER", referenceId: ref, note: "Dari pendapatan" }, { bonus: out.applied ? out.bonusPart : 0 });
    await audit(t, { actorType: "USER", actorId: userId, action: "runner.transfer_to_deposit", entity: "wallet", entityId: dep.id, after: { amount } });
  });
  return runnerBalances(userId);
}

// ---------------------------------------------------------------- penarikan pendapatan

const bankKey = (s: string) => s.toUpperCase().replace(/[^A-Z0-9]/g, "");
export const isFreeBank = (bankName: string, s: Pick<OpsSettings, "payoutFreeBank">) => bankKey(bankName) === bankKey(s.payoutFreeBank);
export const payoutFee = (bankName: string, s: OpsSettings) => (isFreeBank(bankName, s) ? 0 : s.payoutTransferFee);
export const hourText = (h: number) => `${String(h).padStart(2, "0")}.00`;

/** Tanggal proses (WIB): sebelum jam cutoff → hari ini, setelahnya → besok. Disimpan sebagai DATE (UTC 00:00). */
export function payoutSchedule(now = new Date(), cutoffHour = DEFAULT_OPS.payoutCutoffHour) {
  const p = wibParts(now);
  const nextDay = p.h >= cutoffHour;
  const date = new Date(Date.UTC(p.y, p.m, p.d + (nextDay ? 1 : 0)));
  return { date, nextDay, label: dayLabel(date) };
}

export const cutoffText = (s: OpsSettings) =>
  `Penarikan sebelum pukul ${hourText(s.payoutCutoffHour)} WIB diproses hari yang sama; setelah itu diproses keesokan harinya.`;

/** Teks HTML (nama bank di-escape). */
export const feeText = (s: OpsSettings) =>
  `Transfer ke ${esc(s.payoutFreeBank)} gratis. Bank lain / e-wallet dikenai biaya transfer ${rupiah(s.payoutTransferFee)} (dipotong dari nominal penarikan).`;

/** Rekening penarikan terakhir runner (untuk tombol "pakai rekening terakhir"). */
export async function lastPayoutAccount(userId: number) {
  const p = await prisma.runnerPayout.findFirst({
    where: { runnerUserId: userId, status: { not: "REJECTED" }, bankName: { not: null } },
    orderBy: { createdAt: "desc" },
    select: { bankName: true, bankInfo: true },
  });
  return p?.bankName ? { bankName: p.bankName, bankInfo: p.bankInfo } : null;
}

export function payoutQuote(amount: number, bankName: string, s: OpsSettings, now = new Date()) {
  const fee = payoutFee(bankName, s);
  return { amount, fee, net: amount - fee, schedule: payoutSchedule(now, s.payoutCutoffHour) };
}

export async function requestPayout(userId: number, amount: number, account: { bankName: string; bankInfo: string }, now = new Date()) {
  const bankName = account.bankName.trim().slice(0, 40);
  const bankInfo = account.bankInfo.trim();
  if (bankName.length < 2) throw new DomainError("INVALID_BANK", "Nama bank / e-wallet wajib diisi.");
  if (bankInfo.length < 5 || bankInfo.length > 255) throw new DomainError("INVALID_BANK", "Info rekening tidak valid.");
  const s = await getOps();
  if (!Number.isSafeInteger(amount) || amount < s.payoutMin) throw new DomainError("PAYOUT_MIN", `Minimal penarikan ${rupiah(s.payoutMin)}.`);
  const q = payoutQuote(amount, bankName, s, now);
  if (q.net <= 0) throw new DomainError("PAYOUT_MIN", "Nominal penarikan lebih kecil dari biaya transfer.");
  const payout = await tx(async (t) => {
    // Kunci baris wallet supaya dua permintaan paralel tidak sama-sama lolos cek "masih ada penarikan".
    const earn = await ensureWallet(t, userId, "RUNNER_EARNINGS");
    await t.$queryRaw`SELECT id FROM wallets WHERE id = ${earn.id} FOR UPDATE`;
    const open = await t.runnerPayout.count({ where: { runnerUserId: userId, status: "REQUESTED" } });
    if (open > 0) throw new DomainError("PAYOUT_OPEN", "Masih ada penarikan yang diproses.");
    await reserve(t, earn.id, amount);
    const p = await t.runnerPayout.create({
      data: { runnerUserId: userId, amount, fee: q.fee, bankName, bankInfo, scheduledFor: q.schedule.date, createdAt: now },
    });
    await audit(t, { actorType: "USER", actorId: userId, action: "payout.request", entity: "payout", entityId: p.id, after: { amount, fee: q.fee, bankName } });
    return p;
  });
  const runner = await prisma.user.findUnique({ where: { id: userId }, select: { name: true } });
  await safeNotify(() =>
    notifier().admins(
      [
        `💸 <b>Permintaan penarikan</b> WD-${String(payout.id).padStart(3, "0")}`,
        `Runner: ${esc(runner?.name ?? "")} (#${userId})`,
        `Nominal ${rupiah(amount)}${q.fee ? ` − biaya ${rupiah(q.fee)}` : ""} → transfer <b>${rupiah(q.net)}</b>`,
        `Tujuan: ${esc(bankName)} · ${esc(bankInfo)}`,
        `Jadwal proses: <b>${q.schedule.label}</b>`,
        `${config.PUBLIC_BASE_URL}/admin/payouts`,
      ].join("\n"),
    ),
  );
  return Object.assign(payout, { net: q.net, scheduleLabel: q.schedule.label, nextDay: q.schedule.nextDay });
}

export async function markPayoutPaid(payoutId: number, adminId: number, transferRef: string) {
  const p = await tx(async (t) => {
    const n = await t.runnerPayout.updateMany({
      where: { id: payoutId, status: "REQUESTED" },
      data: { status: "PAID", transferRef: transferRef.slice(0, 64), processedBy: adminId, processedAt: new Date() },
    });
    if (n.count !== 1) throw new DomainError("PAYOUT_STATE", "Penarikan sudah diproses.");
    const payout = await t.runnerPayout.findUniqueOrThrow({ where: { id: payoutId } });
    const earn = await ensureWallet(t, payout.runnerUserId, "RUNNER_EARNINGS");
    const net = payout.amount - payout.fee;
    await debit(t, earn.id, net, { entryType: "PAYOUT", referenceType: "PAYOUT", referenceId: payout.id, note: transferRef }, net);
    if (payout.fee > 0)
      await debit(t, earn.id, payout.fee, { entryType: "PAYOUT_FEE", referenceType: "PAYOUT", referenceId: payout.id, note: `Biaya transfer ${payout.bankName ?? ""}` }, payout.fee);
    await audit(t, { actorType: "ADMIN", actorId: adminId, action: "payout.paid", entity: "payout", entityId: payoutId, after: { amount: payout.amount, fee: payout.fee, transferRef } });
    return payout;
  });
  const net = p.amount - p.fee;
  await safeNotify(() =>
    notifier().send(p.runnerUserId, {
      text: `✅ Penarikan ${rupiah(p.amount)} sudah ditransfer: <b>${rupiah(net)}</b>${p.fee ? ` (biaya transfer ${rupiah(p.fee)})` : ""}. Ref: ${esc(transferRef)}`,
    }),
  );
  return p;
}

export async function rejectPayout(payoutId: number, adminId: number, reason: string) {
  const p = await tx(async (t) => {
    const n = await t.runnerPayout.updateMany({
      where: { id: payoutId, status: "REQUESTED" },
      data: { status: "REJECTED", processedBy: adminId, processedAt: new Date() },
    });
    if (n.count !== 1) throw new DomainError("PAYOUT_STATE", "Penarikan sudah diproses.");
    const payout = await t.runnerPayout.findUniqueOrThrow({ where: { id: payoutId } });
    const earn = await ensureWallet(t, payout.runnerUserId, "RUNNER_EARNINGS");
    await release(t, earn.id, payout.amount);
    await audit(t, { actorType: "ADMIN", actorId: adminId, action: "payout.reject", entity: "payout", entityId: payoutId, after: { reason } });
    return payout;
  });
  await safeNotify(() => notifier().send(p.runnerUserId, { text: `❌ Penarikan ${rupiah(p.amount)} ditolak. ${esc(reason)}` }));
  return p;
}

/** Admin: koreksi saldo (entri ADJUSTMENT baru, tidak mengubah ledger lama). */
export async function adminAdjust(walletId: number, adminId: number, delta: number, note: string) {
  if (!Number.isSafeInteger(delta) || delta === 0) throw new DomainError("INVALID_AMOUNT", "Nominal tidak valid.");
  if (note.trim().length < 5) throw new DomainError("NOTE_REQUIRED", "Alasan koreksi wajib diisi.");
  const ref = randomUUID();
  await tx(async (t) => {
    const r = { entryType: "ADJUSTMENT" as const, referenceType: "ADMIN_ADJ", referenceId: ref, note };
    if (delta > 0) await credit(t, walletId, delta, r);
    else await debit(t, walletId, -delta, r);
    await audit(t, { actorType: "ADMIN", actorId: adminId, action: "wallet.adjust", entity: "wallet", entityId: walletId, after: { delta, note } });
  });
}
