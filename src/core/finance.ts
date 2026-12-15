/**
 * Laporan keuangan dari data nyata (orders + ledger). Semua angka rupiah integer.
 *
 * Istilah:
 *  - GMV          = nilai transaksi order selesai (belanja sesuai struk + ongkos driver + biaya platform).
 *  - Pendapatan   = biaya platform order selesai (milik JustGO). Order Deposit: dipotong dari saldo customer;
 *                   order CASH: dipotong dari deposit driver (bisa gagal → piutang).
 *  - Dana titipan = total saldo semua dompet pengguna (milik customer/driver, bukan pendapatan).
 *  - Kas (perkiraan) = semua top-up masuk − semua penarikan yang ditransfer (sejak awal).
 */
import { Prisma } from "../generated/prisma/client.js";
import { prisma } from "../db.js";

export interface Period {
  from: Date;
  to: Date;
  zoneId?: number | null;
}

const zoneSql = (zoneId?: number | null, alias = "o") =>
  zoneId ? Prisma.sql`AND ${Prisma.raw(alias)}.zoneId = ${zoneId}` : Prisma.empty;

const n = (v: unknown) => Number(v ?? 0);

export interface MethodRow {
  method: "CASH" | "CUSTOMER_DEPOSIT";
  orders: number;
  goods: number;
  runnerFee: number;
  platformFee: number;
}

/** Order selesai dalam periode (berdasarkan waktu selesai), dikelompokkan per metode bayar. */
async function completedByMethod(p: Period): Promise<MethodRow[]> {
  const rows = await prisma.$queryRaw<{ method: string; orders: bigint; goods: unknown; runnerFee: unknown; platformFee: unknown }[]>`
    SELECT o.paymentMethod AS method, COUNT(*) AS orders,
           SUM(COALESCE(o.actualGoodsAmount, o.estimatedGoodsAmount)) AS goods,
           SUM(o.runnerFee) AS runnerFee, SUM(o.platformFee) AS platformFee
      FROM orders o
     WHERE o.status = 'COMPLETED' AND o.completedAt >= ${p.from} AND o.completedAt < ${p.to} ${zoneSql(p.zoneId)}
     GROUP BY o.paymentMethod`;
  return (["CUSTOMER_DEPOSIT", "CASH"] as const).map((m) => {
    const r = rows.find((x) => x.method === m);
    return { method: m, orders: n(r?.orders), goods: n(r?.goods), runnerFee: n(r?.runnerFee), platformFee: n(r?.platformFee) };
  });
}

/** Biaya platform order CASH yang gagal dipotong dari deposit driver (belum ada entri PLATFORM_FEE). */
async function uncollectedCashFees(p: Period) {
  const [r] = await prisma.$queryRaw<{ orders: bigint; amount: unknown }[]>`
    SELECT COUNT(*) AS orders, COALESCE(SUM(o.platformFee), 0) AS amount
      FROM orders o
     WHERE o.status = 'COMPLETED' AND o.paymentMethod = 'CASH' AND o.platformFee > 0
       AND o.completedAt >= ${p.from} AND o.completedAt < ${p.to} ${zoneSql(p.zoneId)}
       AND NOT EXISTS (SELECT 1 FROM wallet_ledger l
                        WHERE l.entryType = 'PLATFORM_FEE' AND l.referenceType = 'ORDER' AND l.referenceId = CAST(o.id AS CHAR))`;
  return { orders: n(r?.orders), amount: n(r?.amount) };
}

/** Order dibuat dalam periode per status (untuk rasio batal). */
async function createdByStatus(p: Period) {
  const rows = await prisma.$queryRaw<{ status: string; c: bigint }[]>`
    SELECT o.status, COUNT(*) AS c FROM orders o
     WHERE o.createdAt >= ${p.from} AND o.createdAt < ${p.to} ${zoneSql(p.zoneId)}
     GROUP BY o.status`;
  const by = Object.fromEntries(rows.map((r) => [r.status, n(r.c)]));
  const total = rows.reduce((s, r) => s + n(r.c), 0);
  return { total, completed: by.COMPLETED ?? 0, cancelled: (by.CANCELLED ?? 0) + (by.REFUNDED ?? 0) };
}

/** Pergerakan ledger dalam periode per jenis entri & jenis dompet (tidak bisa difilter per area). */
async function ledgerFlows(p: Pick<Period, "from" | "to">) {
  const rows = await prisma.$queryRaw<{ entryType: string; walletType: string; direction: string; amount: unknown; bonus: unknown; c: bigint }[]>`
    SELECT l.entryType, w.type AS walletType, l.direction, SUM(l.amount) AS amount, SUM(l.bonusPart) AS bonus, COUNT(*) AS c
      FROM wallet_ledger l JOIN wallets w ON w.id = l.walletId
     WHERE l.createdAt >= ${p.from} AND l.createdAt < ${p.to}
     GROUP BY l.entryType, w.type, l.direction`;
  const get = (entryType: string, walletType?: string, direction?: string) =>
    rows
      .filter((r) => r.entryType === entryType && (!walletType || r.walletType === walletType) && (!direction || r.direction === direction))
      .reduce((s, r) => s + n(r.amount), 0);
  /** Porsi bonus referral (bonusPart) dari entri yang cocok. */
  const bonus = (entryType: string, walletType?: string, direction?: string) =>
    rows
      .filter((r) => r.entryType === entryType && (!walletType || r.walletType === walletType) && (!direction || r.direction === direction))
      .reduce((s, r) => s + n(r.bonus), 0);
  const count = (entryType: string, walletType?: string) =>
    rows.filter((r) => r.entryType === entryType && (!walletType || r.walletType === walletType)).reduce((s, r) => s + n(r.c), 0);
  return {
    topupCustomer: get("TOPUP", "CUSTOMER_DEPOSIT"),
    topupCustomerCount: count("TOPUP", "CUSTOMER_DEPOSIT"),
    topupRunner: get("TOPUP", "RUNNER_DEPOSIT"),
    topupRunnerCount: count("TOPUP", "RUNNER_DEPOSIT"),
    payoutNet: get("PAYOUT"),
    payoutCount: count("PAYOUT"),
    payoutFee: get("PAYOUT_FEE"),
    refund: get("REFUND"),
    adjustmentIn: get("ADJUSTMENT", undefined, "CREDIT"),
    adjustmentOut: get("ADJUSTMENT", undefined, "DEBIT"),
    referralBonus: get("REFERRAL_BONUS"),
    referralBonusCount: count("REFERRAL_BONUS"),
    referralBonusCustomer: get("REFERRAL_BONUS", "CUSTOMER_DEPOSIT"),
    referralBonusDriver: get("REFERRAL_BONUS", "RUNNER_EARNINGS"),
    /** Bagian pembayaran order customer yang dibayar dengan saldo bonus (bukan uang riil). */
    bonusSpentOnOrders: bonus("ORDER_PAYMENT", "CUSTOMER_DEPOSIT", "DEBIT"),
    /** Bagian penarikan driver (+biaya transfer) yang berasal dari bonus referral driver. */
    bonusPaidOut: bonus("PAYOUT") + bonus("PAYOUT_FEE"),
  };
}

/** Posisi saat ini (tidak tergantung periode). */
export async function balanceSnapshot() {
  const [wallets, payoutsPending, topupsPending, cash] = await Promise.all([
    prisma.wallet.groupBy({ by: ["type"], _sum: { balance: true, reservedAmount: true, bonusBalance: true } }),
    prisma.runnerPayout.aggregate({ where: { status: "REQUESTED" }, _sum: { amount: true }, _count: true }),
    prisma.paymentTopup.aggregate({ where: { status: "PENDING_VERIFICATION" }, _sum: { amount: true }, _count: true }),
    prisma.$queryRaw<{ topup: unknown; payout: unknown; bonusIssued: unknown; bonusSpent: unknown; bonusPaidOut: unknown }[]>`
      SELECT COALESCE(SUM(CASE WHEN l.entryType = 'TOPUP' THEN l.amount END), 0) AS topup,
             COALESCE(SUM(CASE WHEN l.entryType = 'PAYOUT' THEN l.amount END), 0) AS payout,
             COALESCE(SUM(CASE WHEN l.entryType = 'REFERRAL_BONUS' THEN l.amount END), 0) AS bonusIssued,
             COALESCE(SUM(CASE WHEN l.entryType = 'ORDER_PAYMENT' AND l.direction = 'DEBIT' AND w.type = 'CUSTOMER_DEPOSIT' THEN l.bonusPart END), 0) AS bonusSpent,
             COALESCE(SUM(CASE WHEN l.entryType IN ('PAYOUT', 'PAYOUT_FEE') THEN l.bonusPart END), 0) AS bonusPaidOut
        FROM wallet_ledger l JOIN wallets w ON w.id = l.walletId`,
  ]);
  const w = (t: string) => wallets.find((x) => x.type === t)?._sum;
  const customer = w("CUSTOMER_DEPOSIT")?.balance ?? 0;
  const runnerDeposit = w("RUNNER_DEPOSIT")?.balance ?? 0;
  const runnerEarnings = w("RUNNER_EARNINGS")?.balance ?? 0;
  const held = customer + runnerDeposit + runnerEarnings;
  const customerBonus = w("CUSTOMER_DEPOSIT")?.bonusBalance ?? 0;
  const runnerDepositBonus = w("RUNNER_DEPOSIT")?.bonusBalance ?? 0;
  const runnerEarningsBonus = w("RUNNER_EARNINGS")?.bonusBalance ?? 0;
  const heldBonus = customerBonus + runnerDepositBonus + runnerEarningsBonus;
  const cashEstimate = n(cash[0]?.topup) - n(cash[0]?.payout);
  return {
    customer,
    customerReserved: w("CUSTOMER_DEPOSIT")?.reservedAmount ?? 0,
    runnerDeposit,
    runnerEarnings,
    held,
    /** Bagian saldo dari bonus referral (diberi JustGO, tidak pernah masuk sebagai uang). */
    customerBonus,
    runnerDepositBonus,
    runnerEarningsBonus,
    heldBonus,
    /** Saldo yang benar-benar uang riil (hasil top-up/pendapatan), = held − heldBonus. */
    heldReal: held - heldBonus,
    /** Sejak awal: total bonus referral diberikan, terpakai untuk order, ikut ditarik driver. */
    bonusIssuedAll: n(cash[0]?.bonusIssued),
    bonusSpentAll: n(cash[0]?.bonusSpent),
    bonusPaidOutAll: n(cash[0]?.bonusPaidOut),
    payoutsPending: payoutsPending._sum.amount ?? 0,
    payoutsPendingCount: payoutsPending._count,
    topupsPending: topupsPending._sum.amount ?? 0,
    topupsPendingCount: topupsPending._count,
    cashEstimate,
    /** Kas − dana titipan = uang milik JustGO (biaya platform terkumpul + biaya transfer − refund, termasuk order berjalan). */
    justgoEquity: cashEstimate - held,
  };
}

export type Granularity = "day" | "month";

export interface SeriesPoint {
  key: string; // YYYY-MM-DD atau YYYY-MM (WIB)
  orders: number;
  gmv: number;
  platformFee: number;
}

/** Deret waktu order selesai (WIB). Bucket kosong diisi 0 supaya sumbu waktu tidak melompat. */
export async function financeSeries(p: Period, g: Granularity): Promise<SeriesPoint[]> {
  const fmt = g === "day" ? "%Y-%m-%d" : "%Y-%m";
  const rows = await prisma.$queryRaw<{ k: string; orders: bigint; gmv: unknown; platformFee: unknown }[]>`
    SELECT DATE_FORMAT(CONVERT_TZ(o.completedAt, '+00:00', '+07:00'), ${fmt}) AS k, COUNT(*) AS orders,
           SUM(COALESCE(o.actualGoodsAmount, o.estimatedGoodsAmount) + o.runnerFee + o.platformFee) AS gmv,
           SUM(o.platformFee) AS platformFee
      FROM orders o
     WHERE o.status = 'COMPLETED' AND o.completedAt >= ${p.from} AND o.completedAt < ${p.to} ${zoneSql(p.zoneId)}
     GROUP BY k ORDER BY k`;
  const by = new Map(rows.map((r) => [r.k, r]));
  return bucketKeys(p.from, p.to, g).map((k) => {
    const r = by.get(k);
    return { key: k, orders: n(r?.orders), gmv: n(r?.gmv), platformFee: n(r?.platformFee) };
  });
}

const wibDay = (d: Date) => d.toLocaleDateString("en-CA", { timeZone: "Asia/Jakarta" });

export function bucketKeys(from: Date, to: Date, g: Granularity): string[] {
  const keys: string[] = [];
  const last = wibDay(new Date(to.getTime() - 1));
  let cur = wibDay(from);
  for (let guard = 0; guard < 800 && cur <= last; guard++) {
    const k = g === "day" ? cur : cur.slice(0, 7);
    if (keys[keys.length - 1] !== k) keys.push(k);
    cur = wibDay(new Date(new Date(cur + "T12:00:00+07:00").getTime() + 86_400_000));
  }
  return keys;
}

/** Per area (order selesai). */
async function byZone(p: Period) {
  const rows = await prisma.$queryRaw<{ zoneId: number | null; name: string | null; orders: bigint; gmv: unknown; platformFee: unknown }[]>`
    SELECT o.zoneId, z.name, COUNT(*) AS orders,
           SUM(COALESCE(o.actualGoodsAmount, o.estimatedGoodsAmount) + o.runnerFee + o.platformFee) AS gmv,
           SUM(o.platformFee) AS platformFee
      FROM orders o LEFT JOIN service_zones z ON z.id = o.zoneId
     WHERE o.status = 'COMPLETED' AND o.completedAt >= ${p.from} AND o.completedAt < ${p.to}
     GROUP BY o.zoneId, z.name ORDER BY platformFee DESC`;
  return rows.map((r) => ({ zoneId: r.zoneId, name: r.name ?? "Tanpa area", orders: n(r.orders), gmv: n(r.gmv), platformFee: n(r.platformFee) }));
}

/** Driver dengan ongkos terbanyak dalam periode. */
async function topRunners(p: Period, limit = 5) {
  const rows = await prisma.$queryRaw<{ id: number; name: string; orders: bigint; runnerFee: unknown }[]>`
    SELECT u.id, u.name, COUNT(*) AS orders, SUM(o.runnerFee) AS runnerFee
      FROM orders o JOIN users u ON u.id = o.runnerId
     WHERE o.status = 'COMPLETED' AND o.completedAt >= ${p.from} AND o.completedAt < ${p.to} ${zoneSql(p.zoneId)}
     GROUP BY u.id, u.name ORDER BY runnerFee DESC LIMIT ${limit}`;
  return rows.map((r) => ({ id: r.id, name: r.name, orders: n(r.orders), runnerFee: n(r.runnerFee) }));
}

async function customerStats(p: Period) {
  const [active] = await prisma.$queryRaw<{ c: bigint }[]>`
    SELECT COUNT(DISTINCT o.customerId) AS c FROM orders o
     WHERE o.status = 'COMPLETED' AND o.completedAt >= ${p.from} AND o.completedAt < ${p.to} ${zoneSql(p.zoneId)}`;
  const newCustomers = await prisma.user.count({ where: { role: "CUSTOMER", createdAt: { gte: p.from, lt: p.to } } });
  return { active: n(active?.c), newCustomers };
}

export async function financeReport(p: Period) {
  const [methods, uncollected, created, flows, zones, runners, customers] = await Promise.all([
    completedByMethod(p),
    uncollectedCashFees(p),
    createdByStatus(p),
    ledgerFlows(p),
    byZone(p),
    topRunners(p),
    customerStats(p),
  ]);
  const t = methods.reduce(
    (s, m) => ({ orders: s.orders + m.orders, goods: s.goods + m.goods, runnerFee: s.runnerFee + m.runnerFee, platformFee: s.platformFee + m.platformFee }),
    { orders: 0, goods: 0, runnerFee: 0, platformFee: 0 },
  );
  const gmv = t.goods + t.runnerFee + t.platformFee;
  return {
    methods,
    totals: {
      ...t,
      gmv,
      /** Pendapatan yang benar-benar terkumpul (biaya platform − piutang CASH). */
      collected: t.platformFee - uncollected.amount,
      avgBasket: t.orders ? Math.round(t.goods / t.orders) : 0,
      avgOngkir: t.orders ? Math.round((t.runnerFee + t.platformFee) / t.orders) : 0,
      takeRatePct: gmv ? (t.platformFee / gmv) * 100 : 0,
    },
    uncollected,
    created,
    flows,
    zones,
    runners,
    customers,
  };
}

export type FinanceReport = Awaited<ReturnType<typeof financeReport>>;

/** Rata-rata order selesai per hari, N hari terakhir (kalibrasi proyeksi). */
export async function recentOrdersPerDay(days = 30, now = new Date()) {
  const from = new Date(now.getTime() - days * 86_400_000);
  const c = await prisma.order.count({ where: { status: "COMPLETED", completedAt: { gte: from, lt: now } } });
  return Math.round((c / days) * 10) / 10;
}

/** Jumlah order hasil seed data dummy (untuk peringatan di halaman laporan). */
export async function dummyOrderCount() {
  return prisma.order.count({ where: { code: { startsWith: "DMY" } } });
}
