/**
 * Ledger saldo (append-only). Setiap perubahan saldo:
 *  - terjadi di dalam transaksi DB yang sama dengan entri ledger,
 *  - memakai conditional UPDATE (atomic, tidak bisa negatif / double spend),
 *  - dilindungi unique(wallet, entryType, referenceType, referenceId) agar idempotent.
 * Koreksi = entri baru (REFUND/ADJUSTMENT), tidak pernah mengedit/menghapus entri lama.
 *
 * Uang bonus referral vs uang riil: wallet.bonusBalance = bagian saldo dari bonus; setiap entri mencatat bonusPart.
 * Kredit REFERRAL_BONUS = bonus penuh; debit memakai bonus lebih dulu; pemanggil bisa meneruskan porsi bonus
 * (transfer pendapatan → deposit, refund order). Laporan keuangan memisahkan keduanya dari kolom ini.
 */
import type { Tx, Db } from "../db.js";
import type { WalletType, LedgerEntryType, Wallet } from "../generated/prisma/client.js";
import { DomainError } from "../lib/errors.js";

export interface LedgerRef {
  entryType: LedgerEntryType;
  referenceType: string;
  referenceId: string | number;
  note?: string;
}

export async function ensureWallet(db: Db, userId: number, type: WalletType): Promise<Wallet> {
  return db.wallet.upsert({
    where: { userId_type: { userId, type } },
    create: { userId, type },
    update: {},
  });
}

export async function getWallet(db: Db, userId: number, type: WalletType): Promise<Wallet | null> {
  return db.wallet.findUnique({ where: { userId_type: { userId, type } } });
}

export const available = (w: Pick<Wallet, "balance" | "reservedAmount">) => w.balance - w.reservedAmount;

async function alreadyApplied(t: Tx, walletId: number, ref: LedgerRef): Promise<boolean> {
  const found = await t.ledgerEntry.findUnique({
    where: {
      walletId_entryType_referenceType_referenceId: {
        walletId,
        entryType: ref.entryType,
        referenceType: ref.referenceType,
        referenceId: String(ref.referenceId),
      },
    },
    select: { id: true },
  });
  return found !== null;
}

function assertAmount(amount: number) {
  if (!Number.isSafeInteger(amount) || amount <= 0) throw new DomainError("INVALID_AMOUNT", "Nominal tidak valid.");
}

async function writeEntry(t: Tx, walletId: number, direction: "CREDIT" | "DEBIT", amount: number, ref: LedgerRef, bonusPart: number) {
  const w = await t.wallet.findUniqueOrThrow({ where: { id: walletId } });
  await t.ledgerEntry.create({
    data: {
      walletId,
      direction,
      amount,
      balanceAfter: w.balance,
      bonusPart,
      entryType: ref.entryType,
      referenceType: ref.referenceType,
      referenceId: String(ref.referenceId),
      note: ref.note?.slice(0, 255),
    },
  });
  return w;
}

/**
 * Tambah saldo. Idempotent per referensi: panggilan kedua mengembalikan applied=false.
 * `bonus` = porsi uang bonus referral (default: seluruhnya untuk REFERRAL_BONUS, selain itu 0).
 */
export async function credit(t: Tx, walletId: number, amount: number, ref: LedgerRef, opts: { bonus?: number } = {}) {
  assertAmount(amount);
  if (await alreadyApplied(t, walletId, ref)) return { applied: false as const };
  const bonus = Math.min(amount, Math.max(0, Math.trunc(opts.bonus ?? (ref.entryType === "REFERRAL_BONUS" ? amount : 0))));
  await t.wallet.update({ where: { id: walletId }, data: { balance: { increment: amount }, bonusBalance: { increment: bonus } } });
  const wallet = await writeEntry(t, walletId, "CREDIT", amount, ref, bonus);
  return { applied: true as const, wallet, bonusPart: bonus };
}

/**
 * Kurangi saldo dari bagian yang tersedia (balance - reserved), sekaligus melepas
 * `releaseReserved` dari reservasi (dipakai saat capture order deposit).
 * Gagal dengan INSUFFICIENT_BALANCE bila tidak cukup — saldo tidak pernah negatif.
 */
export async function debit(t: Tx, walletId: number, amount: number, ref: LedgerRef, releaseReserved = 0) {
  assertAmount(amount);
  if (releaseReserved < 0) throw new DomainError("INVALID_AMOUNT", "Reservasi tidak valid.");
  if (await alreadyApplied(t, walletId, ref)) return { applied: false as const };
  // Kunci baris dulu: porsi bonus (dipakai lebih dulu) dihitung dari nilai yang tidak bisa berubah sampai commit.
  const [row] = await t.$queryRaw<{ bonusBalance: number }[]>`SELECT bonusBalance FROM wallets WHERE id = ${walletId} FOR UPDATE`;
  const bonusPart = Math.min(amount, Number(row?.bonusBalance ?? 0));
  const n = await t.$executeRaw`
    UPDATE wallets
       SET balance = balance - ${amount},
           reservedAmount = reservedAmount - ${releaseReserved},
           bonusBalance = bonusBalance - ${bonusPart},
           updatedAt = NOW(3)
     WHERE id = ${walletId}
       AND reservedAmount >= ${releaseReserved}
       AND bonusBalance >= ${bonusPart}
       AND balance - (reservedAmount - ${releaseReserved}) >= ${amount}`;
  if (n !== 1) throw new DomainError("INSUFFICIENT_BALANCE", "Saldo tidak mencukupi.");
  const wallet = await writeEntry(t, walletId, "DEBIT", amount, ref, bonusPart);
  return { applied: true as const, wallet, bonusPart };
}

/** Tahan sebagian saldo (hold) agar tidak terpakai order lain. */
export async function reserve(t: Tx, walletId: number, amount: number): Promise<void> {
  assertAmount(amount);
  const n = await t.$executeRaw`
    UPDATE wallets SET reservedAmount = reservedAmount + ${amount}, updatedAt = NOW(3)
     WHERE id = ${walletId} AND balance - reservedAmount >= ${amount}`;
  if (n !== 1) throw new DomainError("INSUFFICIENT_BALANCE", "Saldo tidak mencukupi.");
}

export async function release(t: Tx, walletId: number, amount: number): Promise<void> {
  if (amount <= 0) return;
  const n = await t.$executeRaw`
    UPDATE wallets SET reservedAmount = reservedAmount - ${amount}, updatedAt = NOW(3)
     WHERE id = ${walletId} AND reservedAmount >= ${amount}`;
  if (n !== 1) throw new DomainError("RESERVATION_MISMATCH", "Reservasi saldo tidak konsisten.");
}

/** Rekonsiliasi: saldo materialized harus sama dengan agregasi ledger. */
export async function reconcile(db: Db) {
  return db.$queryRaw<{ walletId: number; balance: number; ledger: number; bonusBalance: number; bonusLedger: number }[]>`
    SELECT w.id AS walletId, w.balance AS balance,
           CAST(COALESCE(SUM(CASE WHEN l.direction = 'CREDIT' THEN l.amount ELSE -l.amount END), 0) AS SIGNED) AS ledger,
           w.bonusBalance AS bonusBalance,
           CAST(COALESCE(SUM(CASE WHEN l.direction = 'CREDIT' THEN l.bonusPart ELSE -l.bonusPart END), 0) AS SIGNED) AS bonusLedger
      FROM wallets w LEFT JOIN wallet_ledger l ON l.walletId = w.id
     GROUP BY w.id, w.balance, w.bonusBalance
    HAVING w.balance <> ledger OR w.bonusBalance <> bonusLedger OR w.bonusBalance < 0 OR w.bonusBalance > w.balance`;
}
