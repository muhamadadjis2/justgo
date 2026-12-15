/**
 * Pengaturan operasional tersimpan di DB (tabel operational_settings, satu baris id = 1), diatur admin di
 * dashboard → Operasional. Saat ini: aturan penarikan pendapatan driver.
 * Cache singkat per proses (api & worker terpisah) → perubahan berlaku ≤ 15 detik di semua proses.
 * Penarikan yang sudah diminta tidak berubah: biaya & jadwalnya tersimpan di baris penarikan.
 */
import { z } from "zod";
import { prisma } from "../db.js";
import { DomainError } from "../lib/errors.js";
import { audit } from "./audit.js";

export interface OpsSettings {
  /** Jam cutoff penarikan (WIB, 1–23). */
  payoutCutoffHour: number;
  /** Bank rekening JustGO: penarikan ke bank ini gratis. */
  payoutFreeBank: string;
  /** Biaya transfer ke bank lain / e-wallet. */
  payoutTransferFee: number;
  payoutMin: number;
}

export const DEFAULT_OPS: OpsSettings = { payoutCutoffHour: 15, payoutFreeBank: "BCA", payoutTransferFee: 2_500, payoutMin: 10_000 };

const schema = z.object({
  payoutCutoffHour: z.number().int().min(1).max(23),
  payoutFreeBank: z.string().trim().min(2).max(40),
  payoutTransferFee: z.number().int().min(0).max(100_000),
  payoutMin: z.number().int().min(1_000).max(10_000_000),
});

const LABEL: Record<string, string> = {
  payoutCutoffHour: "Jam cutoff (1–23)",
  payoutFreeBank: "Bank gratis transfer (2–40 karakter)",
  payoutTransferFee: "Biaya transfer (Rp0–100.000)",
  payoutMin: "Minimal penarikan (Rp1.000–10.000.000)",
};

/** Validasi; melempar DomainError dengan pesan yang bisa ditampilkan ke admin. */
export function validateOps(raw: unknown): OpsSettings {
  const p = schema.safeParse(raw);
  if (!p.success) {
    const key = String(p.error.issues[0]?.path[0] ?? "");
    throw new DomainError("INVALID_SETTINGS", `Isian tidak valid: ${LABEL[key] ?? key}.`);
  }
  if (p.data.payoutMin <= p.data.payoutTransferFee)
    throw new DomainError("INVALID_SETTINGS", "Minimal penarikan harus lebih besar dari biaya transfer.");
  return p.data;
}

const TTL_MS = 15_000;
let cache: { at: number; s: OpsSettings } | null = null;

export function invalidateOps() {
  cache = null;
}

export async function getOps(): Promise<OpsSettings> {
  if (cache && Date.now() - cache.at < TTL_MS) return cache.s;
  const row = await prisma.operationalSetting.findUnique({ where: { id: 1 } });
  let s = DEFAULT_OPS;
  if (row) {
    try {
      s = validateOps(row);
    } catch (e) {
      console.error("[operasional] data pengaturan di DB tidak valid, memakai default:", e);
    }
  }
  cache = { at: Date.now(), s };
  return s;
}

export const opsMeta = () => prisma.operationalSetting.findUnique({ where: { id: 1 }, select: { updatedAt: true, updatedBy: true } });

export async function saveOps(raw: unknown, adminId: number | null): Promise<OpsSettings> {
  const s = validateOps(raw);
  const before = await getOps();
  const data = { ...s, updatedBy: adminId };
  await prisma.$transaction(async (t) => {
    await t.operationalSetting.upsert({ where: { id: 1 }, create: { id: 1, ...data }, update: data });
    await audit(t, { actorType: adminId ? "ADMIN" : "SYSTEM", actorId: adminId, action: "settings.update", entity: "settings", entityId: 1, before, after: s });
  });
  invalidateOps();
  return s;
}

// ---------------------------------------------------------------- referral (dashboard → Referral)

export interface ReferralSettings {
  customerEnabled: boolean;
  /** Bonus saldo deposit untuk customer pengajak (tidak bisa ditarik, hanya untuk order). */
  customerReferrerBonus: number;
  /** Bonus saldo deposit untuk customer yang diajak. */
  customerRefereeBonus: number;
  customerMinGoods: number;
  /** Maks bonus pengajak per 30 hari & seumur akun — referral tidak bisa jadi sumber penghasilan. */
  customerMonthlyCap: number;
  customerLifetimeCap: number;
  driverEnabled: boolean;
  /** Bonus saldo pendapatan untuk driver pengajak. */
  driverBonus: number;
  driverRequiredOrders: number;
  driverMonthlyCap: number;
  driverLifetimeCap: number;
}

export const DEFAULT_REFERRAL: ReferralSettings = {
  customerEnabled: true,
  customerReferrerBonus: 5_000,
  customerRefereeBonus: 5_000,
  customerMinGoods: 15_000,
  customerMonthlyCap: 5,
  customerLifetimeCap: 20,
  driverEnabled: true,
  driverBonus: 20_000,
  driverRequiredOrders: 5,
  driverMonthlyCap: 3,
  driverLifetimeCap: 10,
};

const bonus = z.number().int().min(0).max(100_000);
const cap = z.number().int().min(0).max(1_000);
const referralSchema = z.object({
  customerEnabled: z.boolean(),
  customerReferrerBonus: bonus,
  customerRefereeBonus: bonus,
  customerMinGoods: z.number().int().min(0).max(10_000_000),
  customerMonthlyCap: cap,
  customerLifetimeCap: cap,
  driverEnabled: z.boolean(),
  driverBonus: z.number().int().min(0).max(500_000),
  driverRequiredOrders: z.number().int().min(1).max(500),
  driverMonthlyCap: cap,
  driverLifetimeCap: cap,
});

const REF_LABEL: Record<string, string> = {
  customerReferrerBonus: "Bonus customer pengajak (Rp0–100.000)",
  customerRefereeBonus: "Bonus customer yang diajak (Rp0–100.000)",
  customerMinGoods: "Minimal belanja order pertama",
  customerMonthlyCap: "Batas bonus customer per 30 hari (0–1.000)",
  customerLifetimeCap: "Batas bonus customer seumur akun (0–1.000)",
  driverBonus: "Bonus driver pengajak (Rp0–500.000)",
  driverRequiredOrders: "Order selesai driver baru (1–500)",
  driverMonthlyCap: "Batas bonus driver per 30 hari (0–1.000)",
  driverLifetimeCap: "Batas bonus driver seumur akun (0–1.000)",
};

export function validateReferral(raw: unknown): ReferralSettings {
  const p = referralSchema.safeParse(raw);
  if (!p.success) {
    const key = String(p.error.issues[0]?.path[0] ?? "");
    throw new DomainError("INVALID_SETTINGS", `Isian tidak valid: ${REF_LABEL[key] ?? key}.`);
  }
  const s = p.data;
  if (s.customerMonthlyCap > s.customerLifetimeCap || s.driverMonthlyCap > s.driverLifetimeCap)
    throw new DomainError("INVALID_SETTINGS", "Batas per 30 hari tidak boleh lebih besar dari batas seumur akun.");
  return s;
}

let refCache: { at: number; s: ReferralSettings } | null = null;

export function invalidateReferral() {
  refCache = null;
}

export async function getReferralSettings(): Promise<ReferralSettings> {
  if (refCache && Date.now() - refCache.at < TTL_MS) return refCache.s;
  const row = await prisma.referralSetting.findUnique({ where: { id: 1 } });
  let s = DEFAULT_REFERRAL;
  if (row) {
    try {
      s = validateReferral(row);
    } catch (e) {
      console.error("[referral] data pengaturan di DB tidak valid, memakai default:", e);
    }
  }
  refCache = { at: Date.now(), s };
  return s;
}

export const referralMeta = () => prisma.referralSetting.findUnique({ where: { id: 1 }, select: { updatedAt: true, updatedBy: true } });

export async function saveReferralSettings(raw: unknown, adminId: number | null): Promise<ReferralSettings> {
  const s = validateReferral(raw);
  const before = await getReferralSettings();
  const data = { ...s, updatedBy: adminId };
  await prisma.$transaction(async (t) => {
    await t.referralSetting.upsert({ where: { id: 1 }, create: { id: 1, ...data }, update: data });
    await audit(t, { actorType: adminId ? "ADMIN" : "SYSTEM", actorId: adminId, action: "referral.settings_update", entity: "settings", entityId: 2, before, after: s });
  });
  invalidateReferral();
  return s;
}
