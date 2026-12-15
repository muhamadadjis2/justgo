/**
 * Tarif ongkir tersimpan di DB (tabel pricing_settings, satu baris id = 1), diatur admin di dashboard → Tarif.
 * Cache singkat per proses (api & worker terpisah) → perubahan berlaku ≤ 15 detik di semua proses.
 * Order yang sudah dibuat tidak berubah: ongkosnya tersimpan di baris order.
 */
import { prisma } from "../db.js";
import { audit } from "./audit.js";
import { DEFAULT_PRICING, validatePricing, type PricingRules } from "./pricing.js";

const TTL_MS = 15_000;
let cache: { at: number; rules: PricingRules } | null = null;

export function invalidatePricing() {
  cache = null;
}

export async function getPricing(): Promise<PricingRules> {
  if (cache && Date.now() - cache.at < TTL_MS) return cache.rules;
  const row = await prisma.pricingSetting.findUnique({ where: { id: 1 } });
  let rules = DEFAULT_PRICING;
  if (row) {
    try {
      rules = validatePricing(row);
    } catch (e) {
      console.error("[tarif] data tarif di DB tidak valid, memakai tarif default:", e);
    }
  }
  cache = { at: Date.now(), rules };
  return rules;
}

/** Info tarif tersimpan untuk halaman admin (null = belum pernah disimpan, memakai default). */
export const pricingMeta = () => prisma.pricingSetting.findUnique({ where: { id: 1 }, select: { updatedAt: true, updatedBy: true } });

export async function savePricing(raw: unknown, adminId: number | null): Promise<PricingRules> {
  const rules = validatePricing(raw);
  const before = await getPricing();
  const data = { ...rules, distanceTiers: rules.distanceTiers as object[], goodsSurcharges: rules.goodsSurcharges as object[], updatedBy: adminId };
  await prisma.$transaction(async (t) => {
    await t.pricingSetting.upsert({ where: { id: 1 }, create: { id: 1, ...data }, update: data });
    await audit(t, { actorType: adminId ? "ADMIN" : "SYSTEM", actorId: adminId, action: "pricing.update", entity: "pricing", entityId: 1, before, after: rules });
  });
  invalidatePricing();
  return rules;
}
