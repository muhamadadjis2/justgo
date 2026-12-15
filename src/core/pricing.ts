/**
 * Perhitungan ongkir per order (murni, mudah diuji). Aturannya (PricingRules) diatur admin di dashboard → Tarif
 * dan dimuat lewat getPricing() (src/core/tariff.ts).
 *
 *   ongkos driver = tarif tier jarak (warung → titik antar) + tambahan nilai belanja (tier tertinggi yang terlewati)
 *   ongkir        = ongkos driver + biaya platform   ← yang dilihat customer; rinciannya hanya di dashboard admin
 *   belanja > cashMaxEstimate → wajib bayar pakai saldo deposit (CASH tidak ditawarkan)
 */
import { z } from "zod";
import { haversineM } from "../lib/geo.js";
import { DomainError } from "../lib/errors.js";

export interface DistanceTier {
  /** Batas atas jarak tempuh (km, inklusif). null = lebih jauh dari tier sebelumnya. */
  maxKm: number | null;
  fee: number;
}
export interface GoodsSurcharge {
  /** Berlaku bila estimasi belanja > above. */
  above: number;
  surcharge: number;
}
export interface PricingRules {
  distanceTiers: DistanceTier[];
  platformFee: number;
  goodsSurcharges: GoodsSurcharge[];
  cashMaxEstimate: number;
  defaultKm: number;
  roadFactor: number;
}

/** Tarif awal (dipakai sampai admin menyimpan tarif sendiri). */
export const DEFAULT_PRICING: PricingRules = {
  distanceTiers: [
    { maxKm: 1.5, fee: 7_500 },
    { maxKm: 3, fee: 9_000 },
    { maxKm: null, fee: 10_500 },
  ],
  platformFee: 1_500,
  goodsSurcharges: [
    { above: 50_000, surcharge: 1_000 },
    { above: 100_000, surcharge: 2_000 },
  ],
  cashMaxEstimate: 50_000,
  defaultKm: 1.5,
  roadFactor: 1.3,
};

export interface FeeInput {
  storeLat?: number | null;
  storeLng?: number | null;
  dropoffLat: number;
  dropoffLng: number;
  estimatedGoodsAmount: number;
}

export interface FeeQuote {
  runnerFee: number;
  platformFee: number;
  /** Yang dilihat customer: runnerFee + platformFee. */
  ongkir: number;
  /** Bagian runnerFee dari nilai belanja (0 bila tidak ada). */
  surcharge: number;
  /** Perkiraan jarak tempuh (km, sudah dikali faktor jalan). */
  distanceKm: number;
  /** true bila warung tanpa titik lokasi (jarak memakai defaultKm). */
  distanceAssumed: boolean;
}

/** Tier jarak yang berlaku; di luar tier terakhir → tier terakhir. */
export function tierFor(distanceKm: number, tiers: readonly DistanceTier[]): DistanceTier {
  const km = Math.max(0, distanceKm);
  return tiers.find((t) => t.maxKm == null || km <= t.maxKm) ?? tiers[tiers.length - 1]!;
}

export const surchargeFor = (goods: number, s: readonly GoodsSurcharge[]) =>
  s.reduce((best, x) => (goods > x.above && x.surcharge > best ? x.surcharge : best), 0);

export const cashAllowed = (goods: number, r: Pick<PricingRules, "cashMaxEstimate">) => goods <= r.cashMaxEstimate;

/** Ongkos dari jarak tempuh (km, sudah termasuk faktor jalan) & nilai belanja. Dipakai juga oleh model proyeksi. */
export function feesFromDistance(distanceKm: number, goods: number, r: PricingRules) {
  const surcharge = surchargeFor(goods, r.goodsSurcharges);
  return { runnerFee: tierFor(distanceKm, r.distanceTiers).fee + surcharge, platformFee: r.platformFee, surcharge };
}

export function quoteFees(i: FeeInput, r: PricingRules): FeeQuote {
  const hasStore = i.storeLat != null && i.storeLng != null;
  const distanceKm = hasStore
    ? (haversineM({ lat: i.storeLat!, lng: i.storeLng! }, { lat: i.dropoffLat, lng: i.dropoffLng }) / 1000) * r.roadFactor
    : r.defaultKm;
  const { runnerFee, platformFee, surcharge } = feesFromDistance(distanceKm, i.estimatedGoodsAmount, r);
  return { runnerFee, platformFee, ongkir: runnerFee + platformFee, surcharge, distanceKm: Math.round(distanceKm * 10) / 10, distanceAssumed: !hasStore };
}

// ---------------------------------------------------------------- validasi (form admin & data tersimpan)
const rp = z.number().int().min(0).max(1_000_000);
const rulesSchema = z.object({
  distanceTiers: z.array(z.object({ maxKm: z.number().positive().max(100).nullable(), fee: rp })).min(1).max(10),
  platformFee: rp,
  goodsSurcharges: z.array(z.object({ above: z.number().int().min(0).max(100_000_000), surcharge: rp })).max(10),
  cashMaxEstimate: z.number().int().min(0).max(100_000_000),
  defaultKm: z.number().min(0).max(100),
  roadFactor: z.number().min(1).max(3),
});

/** Validasi & normalisasi (urutkan tier). Melempar DomainError dengan pesan yang bisa ditampilkan ke admin. */
export function validatePricing(raw: unknown): PricingRules {
  const p = rulesSchema.safeParse(raw);
  if (!p.success) throw new DomainError("INVALID_PRICING", `Tarif tidak valid: ${p.error.issues[0]?.path.join(".") || "isian"} — ${p.error.issues[0]?.message}`);
  const r = p.data;
  const open = r.distanceTiers.filter((t) => t.maxKm == null);
  if (open.length > 1) throw new DomainError("INVALID_PRICING", "Hanya satu baris jarak yang boleh dikosongkan km-nya (= lebih jauh dari baris sebelumnya).");
  const capped = r.distanceTiers.filter((t) => t.maxKm != null).sort((a, b) => a.maxKm! - b.maxKm!);
  if (new Set(capped.map((t) => t.maxKm)).size !== capped.length) throw new DomainError("INVALID_PRICING", "Batas km tiap baris jarak harus berbeda.");
  const goods = [...r.goodsSurcharges].sort((a, b) => a.above - b.above);
  if (new Set(goods.map((g) => g.above)).size !== goods.length) throw new DomainError("INVALID_PRICING", "Batas nilai belanja tiap baris tambahan harus berbeda.");
  return { ...r, distanceTiers: [...capped, ...open], goodsSurcharges: goods };
}
