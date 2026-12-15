/**
 * Model proyeksi 6 bulan (fungsi murni). Dipakai halaman Keuangan → Proyeksi dan oleh seed data dummy,
 * supaya angka simulasi & proyeksi berasal dari asumsi yang sama.
 *
 * Penyederhanaan yang disengaja: semua order dianggap bernilai rata-rata (estimasi belanja & jarak rata-rata),
 * pendapatan JustGO = biaya platform per order selesai. Biaya transfer penarikan tidak dihitung sebagai pendapatan
 * (menutup biaya bank).
 */
import { z } from "zod";
import { DEFAULT_PRICING, feesFromDistance, type PricingRules } from "./pricing.js";

export const SCENARIOS = {
  pesimis: { label: "Pesimis", startOrdersPerDay: 10, monthlyGrowthPct: 15 },
  moderat: { label: "Moderat", startOrdersPerDay: 20, monthlyGrowthPct: 30 },
  optimis: { label: "Optimis", startOrdersPerDay: 30, monthlyGrowthPct: 45 },
} as const;
export type ScenarioKey = keyof typeof SCENARIOS;

const num = (def: number, min: number, max: number) => z.coerce.number().min(min).max(max).catch(def).default(def);

/** Asumsi proyeksi; nilai di luar batas kembali ke default (input berasal dari query string). */
export const projectionInputSchema = z.object({
  startOrdersPerDay: num(SCENARIOS.moderat.startOrdersPerDay, 1, 5_000),
  monthlyGrowthPct: num(SCENARIOS.moderat.monthlyGrowthPct, -50, 200),
  avgBasket: num(30_000, 1_000, 1_000_000),
  avgDistanceKm: num(1.3, 0.1, 30),
  cashSharePct: num(40, 0, 100),
  completionPct: num(90, 10, 100),
  ordersPerDriverPerDay: num(12, 1, 60),
  activeDays: num(30, 1, 31),
  ordersPerCustomerPerMonth: num(4, 0.5, 60),
  opexPerMonth: num(500_000, 0, 1_000_000_000),
  marketingPerMonth: num(1_000_000, 0, 1_000_000_000),
  /** Biaya platform per order untuk simulasi; kosong = tarif yang berlaku (halaman Tarif). */
  platformFee: z.coerce.number().int().min(0).max(1_000_000).optional().catch(undefined),
  months: num(6, 1, 24),
});
export type ProjectionInput = z.infer<typeof projectionInputSchema>;
export const defaultProjectionInput = (): ProjectionInput => projectionInputSchema.parse({});

export interface ProjectionMonth {
  index: number;
  label: string;
  ordersPerDay: number;
  orders: number;
  completed: number;
  goods: number;
  runnerFees: number;
  platformRevenue: number;
  platformFromCash: number;
  gmv: number;
  driversNeeded: number;
  driverIncomeAvg: number;
  customersActive: number;
  costs: number;
  net: number;
  cumulativeNet: number;
}

export interface Projection {
  input: ProjectionInput & { platformFee: number };
  perOrder: { runnerFee: number; platformFee: number; ongkir: number };
  months: ProjectionMonth[];
  totals: { orders: number; completed: number; gmv: number; platformRevenue: number; runnerFees: number; costs: number; net: number };
  /** Bulan pertama dengan laba kumulatif ≥ 0 (1-based), null bila belum tercapai. */
  breakEvenMonth: number | null;
}

const MONTHS_ID = ["Jan", "Feb", "Mar", "Apr", "Mei", "Jun", "Jul", "Agu", "Sep", "Okt", "Nov", "Des"];

/** Label bulan ke-i (1-based) dihitung dari bulan setelah `from` (WIB). */
export function monthLabel(i: number, from = new Date()) {
  const [y, m] = from.toLocaleDateString("en-CA", { timeZone: "Asia/Jakarta" }).split("-").map(Number) as [number, number];
  const idx = m - 1 + i; // bulan berikutnya = i=1
  return `${MONTHS_ID[idx % 12]} ${y + Math.floor(idx / 12)}`;
}

export function project(raw: Partial<ProjectionInput> = {}, from = new Date(), rules: PricingRules = DEFAULT_PRICING): Projection {
  const parsed = projectionInputSchema.parse(raw);
  const input = { ...parsed, platformFee: parsed.platformFee ?? rules.platformFee };
  const f = feesFromDistance(input.avgDistanceKm, input.avgBasket, { ...rules, platformFee: input.platformFee });
  const months: ProjectionMonth[] = [];
  let cumulative = 0;
  let breakEvenMonth: number | null = null;
  for (let i = 1; i <= input.months; i++) {
    const ordersPerDay = input.startOrdersPerDay * Math.pow(1 + input.monthlyGrowthPct / 100, i - 1);
    const orders = Math.round(ordersPerDay * input.activeDays);
    const completed = Math.round((orders * input.completionPct) / 100);
    const goods = completed * input.avgBasket;
    const runnerFees = completed * f.runnerFee;
    const platformRevenue = completed * f.platformFee;
    const platformFromCash = Math.round((platformRevenue * input.cashSharePct) / 100);
    const driversNeeded = Math.max(1, Math.ceil((ordersPerDay * input.completionPct) / 100 / input.ordersPerDriverPerDay));
    const costs = input.opexPerMonth + input.marketingPerMonth;
    const net = platformRevenue - costs;
    cumulative += net;
    if (breakEvenMonth == null && cumulative >= 0) breakEvenMonth = i;
    months.push({
      index: i,
      label: monthLabel(i, from),
      ordersPerDay: Math.round(ordersPerDay * 10) / 10,
      orders,
      completed,
      goods,
      runnerFees,
      platformRevenue,
      platformFromCash,
      gmv: goods + runnerFees + platformRevenue,
      driversNeeded,
      driverIncomeAvg: Math.round(runnerFees / driversNeeded),
      customersActive: Math.ceil(completed / input.ordersPerCustomerPerMonth),
      costs,
      net,
      cumulativeNet: cumulative,
    });
  }
  const sum = (k: keyof ProjectionMonth) => months.reduce((s, m) => s + (m[k] as number), 0);
  return {
    input,
    perOrder: { runnerFee: f.runnerFee, platformFee: f.platformFee, ongkir: f.runnerFee + f.platformFee },
    months,
    totals: {
      orders: sum("orders"),
      completed: sum("completed"),
      gmv: sum("gmv"),
      platformRevenue: sum("platformRevenue"),
      runnerFees: sum("runnerFees"),
      costs: sum("costs"),
      net: sum("net"),
    },
    breakEvenMonth,
  };
}
