/**
 * Top-up via transfer/QRIS statis + verifikasi manual admin.
 * Saldo TIDAK bertambah saat bukti diunggah — hanya saat admin approve (dan ledger tercatat).
 * Kode unik (1–299) ditambahkan ke nominal agar admin mudah mencocokkan mutasi QRIS/rekening.
 */
import { randomInt } from "node:crypto";
import { prisma, tx, isUniqueViolation } from "../db.js";
import type { WalletType } from "../generated/prisma/client.js";
import { config } from "../config.js";
import { DomainError } from "../lib/errors.js";
import { esc, rupiah } from "../lib/format.js";
import { credit, ensureWallet } from "./wallet.js";
import { audit } from "./audit.js";
import { notifier, safeNotify } from "./notifier.js";

const REF_ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
const makeRef = () => "TP" + Array.from({ length: 6 }, () => REF_ALPHABET[randomInt(REF_ALPHABET.length)]).join("");

export async function createTopup(userId: number, walletType: WalletType, nominal: number) {
  if (walletType === "RUNNER_EARNINGS") throw new DomainError("INVALID_WALLET", "Wallet tidak valid untuk top-up.");
  if (!Number.isSafeInteger(nominal) || nominal < config.TOPUP_MIN || nominal > config.TOPUP_MAX)
    throw new DomainError("INVALID_AMOUNT", `Nominal top-up ${rupiah(config.TOPUP_MIN)}–${rupiah(config.TOPUP_MAX)}.`);

  const open = await prisma.paymentTopup.count({
    where: { userId, status: { in: ["AWAITING_PROOF", "PENDING_VERIFICATION"] } },
  });
  if (open >= 3) throw new DomainError("TOO_MANY_TOPUPS", "Masih ada 3 top-up yang menunggu. Selesaikan dulu ya.");

  // Hindari bentrok jumlah transfer dengan top-up lain yang masih terbuka.
  const taken = new Set(
    (
      await prisma.paymentTopup.findMany({
        where: { status: { in: ["AWAITING_PROOF", "PENDING_VERIFICATION"] }, nominal },
        select: { uniqueCode: true },
      })
    ).map((t) => t.uniqueCode),
  );
  let uniqueCode = randomInt(1, 300);
  for (let i = 0; i < 20 && taken.has(uniqueCode); i++) uniqueCode = randomInt(1, 300);

  for (let attempt = 0; attempt < 5; attempt++) {
    try {
      return await prisma.paymentTopup.create({
        data: { userId, walletType, nominal, uniqueCode, amount: nominal + uniqueCode, reference: makeRef() },
      });
    } catch (e) {
      // reference bentrok (sangat jarang) → coba lagi dengan reference baru
      if (!isUniqueViolation(e) || attempt === 4) throw e;
    }
  }
  throw new Error("unreachable");
}

export async function attachTopupProof(topupId: number, userId: number, fileRef: string) {
  const n = await prisma.paymentTopup.updateMany({
    where: { id: topupId, userId, status: "AWAITING_PROOF" },
    data: { status: "PENDING_VERIFICATION", proofFileRef: fileRef, proofAt: new Date() },
  });
  if (n.count !== 1) throw new DomainError("TOPUP_STATE", "Top-up ini tidak sedang menunggu bukti.");
  const t = await prisma.paymentTopup.findUniqueOrThrow({ where: { id: topupId }, include: { user: true } });
  await safeNotify(() =>
    notifier().admins(
      `💰 Top-up menunggu verifikasi: <b>${esc(t.reference)}</b> · ${rupiah(t.amount)} · ${esc(t.user.name)} (${t.walletType}). Cocokkan dengan mutasi sebelum approve.\n${config.PUBLIC_BASE_URL}/admin/topups`,
    ),
  );
  return t;
}

export async function approveTopup(topupId: number, adminId: number) {
  const result = await tx(async (t) => {
    const n = await t.paymentTopup.updateMany({
      where: { id: topupId, status: { in: ["AWAITING_PROOF", "PENDING_VERIFICATION"] } },
      data: { status: "APPROVED", verifiedBy: adminId, verifiedAt: new Date() },
    });
    if (n.count !== 1) throw new DomainError("TOPUP_STATE", "Top-up sudah diproses.");
    const topup = await t.paymentTopup.findUniqueOrThrow({ where: { id: topupId } });
    const wallet = await ensureWallet(t, topup.userId, topup.walletType);
    await credit(t, wallet.id, topup.amount, {
      entryType: "TOPUP",
      referenceType: "TOPUP",
      referenceId: topup.id,
      note: topup.reference,
    });
    await audit(t, { actorType: "ADMIN", actorId: adminId, action: "topup.approve", entity: "topup", entityId: topup.id, after: { amount: topup.amount } });
    return topup;
  });
  // Saldo dibaca ulang dari database setelah commit.
  const w = await prisma.wallet.findUniqueOrThrow({ where: { userId_type: { userId: result.userId, type: result.walletType } } });
  await safeNotify(() =>
    notifier().send(result.userId, {
      text: `✅ Top-up <b>${esc(result.reference)}</b> sebesar ${rupiah(result.amount)} disetujui.\nSaldo ${result.walletType === "RUNNER_DEPOSIT" ? "deposit runner" : "deposit"} sekarang: <b>${rupiah(w.balance)}</b>`,
    }),
  );
  return result;
}

export async function rejectTopup(topupId: number, adminId: number, reason: string) {
  const topup = await tx(async (t) => {
    const n = await t.paymentTopup.updateMany({
      where: { id: topupId, status: { in: ["AWAITING_PROOF", "PENDING_VERIFICATION"] } },
      data: { status: "REJECTED", verifiedBy: adminId, verifiedAt: new Date(), rejectReason: reason.slice(0, 255) },
    });
    if (n.count !== 1) throw new DomainError("TOPUP_STATE", "Top-up sudah diproses.");
    await audit(t, { actorType: "ADMIN", actorId: adminId, action: "topup.reject", entity: "topup", entityId: topupId, after: { reason } });
    return t.paymentTopup.findUniqueOrThrow({ where: { id: topupId } });
  });
  await safeNotify(() =>
    notifier().send(topup.userId, {
      text: `❌ Top-up <b>${esc(topup.reference)}</b> ditolak.${reason ? `\nAlasan: ${esc(reason)}` : ""}\nHubungi admin bila dana sudah terpotong.`,
    }),
  );
  return topup;
}

/**
 * Admin: top-up manual (mis. dana diterima tunai / untuk uji coba).
 * Tetap lewat ledger + tercatat sebagai payment_topups APPROVED + audit log.
 * Wallet ditentukan dari role: customer → deposit customer, runner → deposit runner.
 */
export async function adminManualTopup(userId: number, amount: number, adminId: number, note: string) {
  if (!Number.isSafeInteger(amount) || amount < 1_000 || amount > config.TOPUP_MAX)
    throw new DomainError("INVALID_AMOUNT", `Nominal ${rupiah(1_000)}–${rupiah(config.TOPUP_MAX)}.`);
  const cleanNote = note.trim().slice(0, 200);
  if (cleanNote.length < 3) throw new DomainError("NOTE_REQUIRED", "Catatan top-up wajib diisi (mis. 'tunai' / 'uji coba').");

  const result = await tx(async (t) => {
    const user = await t.user.findUnique({ where: { id: userId } });
    if (!user) throw new DomainError("NOT_FOUND", "User tidak ditemukan.");
    const walletType: WalletType = user.role === "RUNNER" ? "RUNNER_DEPOSIT" : "CUSTOMER_DEPOSIT";
    let topup = null;
    for (let i = 0; i < 5 && !topup; i++) {
      try {
        topup = await t.paymentTopup.create({
          data: {
            userId,
            walletType,
            nominal: amount,
            uniqueCode: 0,
            amount,
            reference: makeRef(),
            status: "APPROVED",
            verifiedBy: adminId,
            verifiedAt: new Date(),
            rejectReason: `MANUAL: ${cleanNote}`,
          },
        });
      } catch (e) {
        if (!isUniqueViolation(e) || i === 4) throw e;
      }
    }
    const wallet = await ensureWallet(t, userId, walletType);
    await credit(t, wallet.id, amount, { entryType: "TOPUP", referenceType: "TOPUP", referenceId: topup!.id, note: `Manual admin: ${cleanNote}` });
    await audit(t, { actorType: "ADMIN", actorId: adminId, action: "topup.manual", entity: "topup", entityId: topup!.id, after: { userId, walletType, amount, note: cleanNote } });
    return topup!;
  });
  const w = await prisma.wallet.findUniqueOrThrow({ where: { userId_type: { userId, type: result.walletType } } });
  await safeNotify(() =>
    notifier().send(userId, {
      text: `✅ Saldo ${result.walletType === "RUNNER_DEPOSIT" ? "deposit runner" : "deposit"} kamu ditambah admin <b>${rupiah(result.amount)}</b>.\nSaldo sekarang: <b>${rupiah(w.balance)}</b>`,
    }),
  );
  return { topup: result, balance: w.balance };
}

/**
 * Teks rekening tujuan top-up untuk bot (HTML Telegram, sudah di-escape). Diambil dari .env:
 * TOPUP_BANK_NAME, TOPUP_ACCOUNT_NUMBER, TOPUP_ACCOUNT_NAME (+ PAYMENT_INSTRUCTIONS opsional).
 */
export function paymentDestinationText(c: Pick<typeof config, "TOPUP_BANK_NAME" | "TOPUP_ACCOUNT_NUMBER" | "TOPUP_ACCOUNT_NAME" | "PAYMENT_INSTRUCTIONS"> = config): string {
  const note = c.PAYMENT_INSTRUCTIONS ? `\n${esc(c.PAYMENT_INSTRUCTIONS)}` : "";
  if (!c.TOPUP_ACCOUNT_NUMBER) return note.trim() || "Rekening top-up belum diatur. Hubungi admin.";
  return (
    `🏦 Transfer ke:\n<b>${esc(c.TOPUP_BANK_NAME || "Bank")}</b> · <code>${esc(c.TOPUP_ACCOUNT_NUMBER)}</code>` +
    (c.TOPUP_ACCOUNT_NAME ? `\na.n. <b>${esc(c.TOPUP_ACCOUNT_NAME)}</b>` : "") +
    note
  );
}
