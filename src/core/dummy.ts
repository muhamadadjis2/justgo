/**
 * Data dummy SIMULASI untuk melihat dashboard & laporan keuangan "seolah JustGO sudah berjalan N bulan".
 * Tanggal dibuat MUNDUR dari sekarang (N bulan terakhir) mengikuti kurva pertumbuhan skenario proyeksi,
 * supaya grafik & laporan bisa menampilkannya. Hanya untuk development/demo — ditolak di production.
 *
 * Penanda data dummy (dipakai untuk menghapusnya lagi):
 *  - user: nama diawali "Dummy " DAN nomor HP diawali DUMMY_PHONE_PREFIX (rentang nomor fiktif)
 *  - order: kode diawali "DMY"; top-up: referensi diawali "DMYT-"
 * Ledger dibuat konsisten (saldo dompet = jumlah ledger), sehingga rekonsiliasi tetap bersih.
 */
import { config } from "../config.js";
import { prisma } from "../db.js";
import { DomainError } from "../lib/errors.js";
import { haversineKm } from "../lib/geo.js";
import type { LedgerDirection, LedgerEntryType, PaymentMethod, WalletType } from "../generated/prisma/client.js";
import { priceTolerance } from "./orders.js";
import { cashAllowed, quoteFees } from "./pricing.js";
import { getPricing } from "./tariff.js";
import { getOps } from "./settings.js";
import { SCENARIOS, type ScenarioKey } from "./projection.js";
import { activeZones, type Zone } from "./zones.js";
import { reconcile } from "./wallet.js";

export const DUMMY_PHONE_PREFIX = "628000099";
export const DUMMY_NAME_PREFIX = "Dummy ";

export interface DummyOptions {
  months?: number;
  scenario?: ScenarioKey;
  /** Pengali volume (mis. 0.1 untuk uji cepat). */
  scale?: number;
  seed?: number;
  now?: Date;
}

// ---------------------------------------------------------------- util acak (deterministik)
function rng(seed: number) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const MIN = 60_000;
const DAY = 86_400_000;
const r500 = (n: number) => Math.max(500, Math.round(n / 500) * 500);

const FIRST = ["Andi", "Budi", "Citra", "Dewi", "Eka", "Fajar", "Gita", "Hana", "Indra", "Joko", "Kiki", "Lina", "Maya", "Nanda", "Oki", "Putri", "Rizky", "Sari", "Tono", "Umi", "Vina", "Wahyu", "Yuni", "Zaki", "Rina", "Dimas", "Ayu", "Bayu", "Nisa", "Reza"];
const LAST = ["Pratama", "Lestari", "Saputra", "Wijaya", "Nugraha", "Permata", "Hidayat", "Rahma", "Kusuma", "Setiawan", "Maulana", "Anggraini"];
const STORES: { name: string; items: [string, number][] }[] = [
  { name: "Geprek Bensu", items: [["Ayam geprek level 3", 18_000], ["Ayam geprek keju", 22_000]] },
  { name: "Warung Nasi Bu Imas", items: [["Nasi + ayam goreng + sayur", 17_000], ["Nasi rames", 14_000]] },
  { name: "Kopi Kenangan", items: [["Es kopi susu", 18_000], ["Kopi kenangan mantan", 22_000]] },
  { name: "Indomaret Gegerkalong", items: [["Air mineral 1,5L + roti", 15_000], ["Mie instan 5 bungkus + telur", 28_000], ["Sabun & sampo", 45_000]] },
  { name: "Martabak Bangka Asli", items: [["Martabak manis cokelat keju", 45_000], ["Martabak telor spesial", 40_000]] },
  { name: "Seblak Jeletot", items: [["Seblak komplit level 2", 20_000]] },
  { name: "Bakso Malang Pak Kumis", items: [["Bakso urat + mie", 22_000]] },
  { name: "Toko Roti Enak", items: [["Roti sobek + susu", 25_000]] },
  { name: "Apotek K-24", items: [["Obat flu + vitamin C", 38_000], ["Masker + hand sanitizer", 30_000]] },
  { name: "Fotokopi Barokah", items: [["Print 30 lembar + jilid", 15_000]] },
  { name: "Mixue", items: [["Es krim + boba", 16_000]] },
  { name: "Sate Padang Ajo", items: [["Sate padang 2 porsi", 36_000]] },
];
const FEEDBACK: Record<number, string[]> = {
  5: ["Cepat banget, mantap!", "Drivernya ramah 👍", "Barang aman, makasih", "Langganan terus deh", "Ongkirnya murah"],
  4: ["Oke, agak lama di antrean", "Bagus, cuma telat dikit", "Mantap, lain kali lebih cepat ya"],
  3: ["Lumayan", "Agak lama", "Pesanan sempat salah tapi diganti"],
  2: ["Lama sekali", "Driver susah dihubungi"],
  1: ["Barang tumpah", "Sangat lambat"],
};
/** Jam order (WIB) berbobot: puncak makan siang & malam. */
const HOUR_W: [number, number][] = [[7, 2], [8, 3], [9, 3], [10, 4], [11, 9], [12, 11], [13, 8], [14, 4], [15, 4], [16, 5], [17, 7], [18, 9], [19, 10], [20, 8], [21, 5], [22, 2]];

type Ev = { walletKey: string; dir: LedgerDirection; type: LedgerEntryType; amount: number; at: Date; ref: { kind: "ORDER" | "TOPUP" | "PAYOUT"; local: number }; note?: string };

export interface DummyResult {
  customers: number;
  runners: number;
  orders: number;
  completed: number;
  topups: number;
  payouts: number;
  ledger: number;
  from: Date;
  to: Date;
}

function assertDev() {
  if (config.NODE_ENV === "production") throw new DomainError("FORBIDDEN", "Data dummy tidak boleh dibuat/dihapus di production.");
}

export async function seedDummy(opts: DummyOptions = {}): Promise<DummyResult> {
  assertDev();
  await cleanDummy();
  const months = Math.min(Math.max(opts.months ?? 6, 1), 12);
  const sc = SCENARIOS[opts.scenario ?? "moderat"];
  const scale = opts.scale ?? 1;
  const R = rng(opts.seed ?? 20270101);
  const now = opts.now ?? new Date();
  const span = 30.4 * DAY;
  const simStart = new Date(now.getTime() - months * span);
  const zones = await activeZones();
  const rules = await getPricing();
  const ops = await getOps();
  if (!zones.length) throw new DomainError("NO_ZONE", "Belum ada area aktif. Buat area dulu di dashboard.");

  const pick = <T>(a: readonly T[]) => a[Math.floor(R() * a.length)]!;
  const between = (lo: number, hi: number) => lo + R() * (hi - lo);
  const pointIn = (z: Zone, maxFrac = 0.85) => {
    const rad = Math.sqrt(R()) * z.radiusKm * maxFrac;
    const ang = R() * 2 * Math.PI;
    return { lat: z.centerLat + (rad * Math.cos(ang)) / 111.32, lng: z.centerLng + (rad * Math.sin(ang)) / (111.32 * Math.cos((z.centerLat * Math.PI) / 180)) };
  };
  const ordersPerDayAt = (t: number) => sc.startOrdersPerDay * Math.pow(1 + sc.monthlyGrowthPct / 100, (t - simStart.getTime()) / span) * scale;
  const zoneW = zones.map((_, i) => (i === 0 ? 3 : 1));
  const pickZone = () => {
    let x = R() * zoneW.reduce((s, w) => s + w, 0);
    for (let i = 0; i < zones.length; i++) if ((x -= zoneW[i]!) <= 0) return zones[i]!;
    return zones[0]!;
  };
  const hourTotal = HOUR_W.reduce((s, h) => s + h[1], 0);
  const pickHour = () => {
    let x = R() * hourTotal;
    for (const [h, w] of HOUR_W) if ((x -= w) <= 0) return h;
    return 12;
  };

  // ---------------------------------------------------------------- pengguna
  let seq = 0;
  const people: { local: number; role: "CUSTOMER" | "RUNNER"; name: string; phone: string; zoneId: number; createdAt: Date }[] = [];
  const newPerson = (role: "CUSTOMER" | "RUNNER", zoneId: number, createdAt: Date) => {
    const local = ++seq;
    const p = { local, role, name: `${DUMMY_NAME_PREFIX}${pick(FIRST)} ${pick(LAST)}`, phone: `${DUMMY_PHONE_PREFIX}${String(local).padStart(5, "0")}`, zoneId, createdAt };
    people.push(p);
    return p;
  };
  const customersByZone = new Map<number, number[]>();
  const runnersByZone = new Map<number, number[]>();

  // ---------------------------------------------------------------- order (garis waktu)
  type O = {
    local: number; code: string; customer: number; runner: number | null; zoneId: number; pay: PaymentMethod; item: string; store: string;
    storeLat: number; storeLng: number; dropLat: number; dropLng: number; est: number; actual: number | null; runnerFee: number; platformFee: number;
    completed: boolean; createdAt: Date; acceptedAt: Date | null; shoppingDoneAt: Date | null; deliveryStartedAt: Date | null; completedAt: Date | null; cancelledAt: Date | null; cancelReason: string | null;
  };
  const orders: O[] = [];
  const dayStart = (t: number) => new Date(new Date(t).toLocaleDateString("en-CA", { timeZone: "Asia/Jakarta" }) + "T00:00:00+07:00").getTime();
  for (let d = dayStart(simStart.getTime()); d <= now.getTime(); d += DAY) {
    const dow = new Date(d + 12 * 3600_000).getUTCDay();
    const expected = ordersPerDayAt(d + DAY / 2) * (dow === 0 || dow === 6 ? 0.85 : 1.05) * between(0.8, 1.2);
    const count = Math.max(0, Math.round(expected));
    for (let k = 0; k < count; k++) {
      const createdAt = new Date(d + (pickHour() - 0) * 3600_000 + Math.floor(R() * 60) * MIN);
      if (createdAt < simStart || createdAt.getTime() > now.getTime() - 60 * MIN) continue;
      const zone = pickZone();
      // pelanggan: baru (≈9%) atau pelanggan lama di area yang sama
      const pool = customersByZone.get(zone.id) ?? [];
      let customer: number;
      if (!pool.length || R() < 0.09) {
        customer = newPerson("CUSTOMER", zone.id, new Date(Math.max(simStart.getTime() - DAY, createdAt.getTime() - between(0.1, 3) * DAY))).local;
        customersByZone.set(zone.id, [...pool, customer]);
      } else customer = pick(pool);
      // driver: tambah driver bila volume naik (±12 order/driver/hari, cadangan 40%)
      const rPool = runnersByZone.get(zone.id) ?? [];
      const need = Math.max(1, Math.ceil((ordersPerDayAt(createdAt.getTime()) * zoneW[zones.indexOf(zone)]!) / zoneW.reduce((s, w) => s + w, 0) / 12 * 1.4));
      while (rPool.length < need) rPool.push(newPerson("RUNNER", zone.id, new Date(createdAt.getTime() - between(1, 4) * DAY)).local);
      runnersByZone.set(zone.id, rPool);

      const st = pick(STORES);
      const [itemName, base] = pick(st.items);
      const qty = R() < 0.3 ? 2 : 1;
      const est = r500(base * qty * between(0.95, 1.2));
      const store = pointIn(zone);
      let drop = pointIn(zone);
      for (let g = 0; g < 4 && haversineKm(store, drop) > 1.6; g++) drop = pointIn(zone);
      const fees = quoteFees({ storeLat: store.lat, storeLng: store.lng, dropoffLat: drop.lat, dropoffLng: drop.lng, estimatedGoodsAmount: est }, rules);
      const pay: PaymentMethod = cashAllowed(est, rules) && R() < 0.4 ? "CASH" : "CUSTOMER_DEPOSIT";
      const local = orders.length + 1;
      const completed = R() < 0.9;
      const o: O = {
        local, code: `DMY${pay === "CASH" ? "C" : "D"}-${local.toString(36).toUpperCase().padStart(6, "0")}`, customer, runner: null, zoneId: zone.id, pay,
        item: `${itemName}${qty > 1 ? ` ×${qty}` : ""}`, store: st.name, storeLat: store.lat, storeLng: store.lng, dropLat: drop.lat, dropLng: drop.lng,
        est, actual: null, runnerFee: fees.runnerFee, platformFee: fees.platformFee, completed,
        createdAt, acceptedAt: null, shoppingDoneAt: null, deliveryStartedAt: null, completedAt: null, cancelledAt: null, cancelReason: null,
      };
      if (completed) {
        const acceptedAt = new Date(createdAt.getTime() + between(0.5, 4) * MIN);
        const shoppingDoneAt = new Date(acceptedAt.getTime() + between(7, 22) * MIN);
        const deliveryStartedAt = new Date(shoppingDoneAt.getTime() + between(1, 3) * MIN);
        const completedAt = new Date(deliveryStartedAt.getTime() + between(4, 15) * MIN);
        if (completedAt.getTime() > now.getTime() - 5 * MIN) continue;
        Object.assign(o, {
          runner: pick(rPool), acceptedAt, shoppingDoneAt, deliveryStartedAt, completedAt,
          actual: Math.min(est + priceTolerance(est), r500(est * between(0.9, 1.12))),
        });
      } else {
        o.cancelledAt = new Date(createdAt.getTime() + between(3, 30) * MIN);
        o.cancelReason = R() < 0.6 ? "Dibatalkan customer" : "Auto-cancel: tidak ada runner";
        if (o.cancelledAt > now) continue;
      }
      orders.push(o);
    }
  }
  orders.sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime());

  // ---------------------------------------------------------------- simulasi uang (urut waktu)
  const bal = new Map<string, number>();
  const lastAt = new Map<string, number>();
  const events: Ev[] = [];
  const wk = (local: number, t: WalletType) => `${local}:${t}`;
  const topups: { local: number; person: number; walletType: WalletType; nominal: number; uniqueCode: number; createdAt: Date; verifiedAt: Date }[] = [];
  const payouts: { local: number; person: number; amount: number; fee: number; bankName: string; createdAt: Date; processedAt: Date }[] = [];
  const post = (key: string, dir: LedgerDirection, type: LedgerEntryType, amount: number, at: Date, ref: Ev["ref"], note?: string) => {
    const b = (bal.get(key) ?? 0) + (dir === "CREDIT" ? amount : -amount);
    if (b < 0) throw new Error(`dummy: saldo minus ${key}`);
    bal.set(key, b);
    lastAt.set(key, Math.max(lastAt.get(key) ?? 0, at.getTime()));
    events.push({ walletKey: key, dir, type, amount, at, ref, note });
  };
  const topup = (person: number, walletType: WalletType, need: number, before: Date) => {
    const key = wk(person, walletType);
    const steps = walletType === "CUSTOMER_DEPOSIT" ? [50_000, 100_000, 150_000, 200_000, 300_000, 500_000] : [25_000, 50_000];
    const nominal = steps.find((s) => s >= need) ?? Math.ceil(need / 100_000) * 100_000;
    const earliest = Math.max(lastAt.get(key) ?? 0, simStart.getTime() - DAY) + MIN;
    // Kredit selalu sebelum debit yang membutuhkannya (urutan ledger per dompet tidak pernah minus).
    const verifiedAt = new Date(Math.min(Math.max(earliest + 5 * MIN, before.getTime() - between(10, 120) * MIN), before.getTime() - 30_000));
    const createdAt = new Date(verifiedAt.getTime() - between(5, 40) * MIN);
    const t = { local: topups.length + 1, person, walletType, nominal, uniqueCode: 1 + Math.floor(R() * 299), createdAt, verifiedAt };
    topups.push(t);
    post(key, "CREDIT", "TOPUP", t.nominal + t.uniqueCode, verifiedAt, { kind: "TOPUP", local: t.local });
  };

  // penarikan mingguan (Senin 14.00 WIB) untuk driver dengan pendapatan ≥ Rp50.000
  const mondays: number[] = [];
  for (let d = dayStart(simStart.getTime()); d <= now.getTime(); d += DAY) if (new Date(d + 12 * 3600_000).getUTCDay() === 1) mondays.push(d + 14 * 3600_000);
  type Step = { at: number; run: () => void };
  const steps: Step[] = [];
  /** Pastikan saldo dompet cukup (top-up dulu bila kurang) sebelum didebit. */
  const ensure = (person: number, type: WalletType, need: number, before: Date) => {
    const have = bal.get(wk(person, type)) ?? 0;
    if (have < need) topup(person, type, need - have, before);
  };
  for (const o of orders) {
    if (!o.completed) continue;
    const total = (o.actual ?? o.est) + o.runnerFee + o.platformFee;
    steps.push({
      at: o.createdAt.getTime(),
      run: () =>
        o.pay === "CUSTOMER_DEPOSIT"
          ? ensure(o.customer, "CUSTOMER_DEPOSIT", Math.max(total, config.MIN_BALANCE), o.createdAt)
          : ensure(o.runner!, "RUNNER_DEPOSIT", o.platformFee, o.createdAt),
    });
    if (o.pay === "CUSTOMER_DEPOSIT")
      steps.push({
        at: o.shoppingDoneAt!.getTime(),
        run: () => {
          ensure(o.customer, "CUSTOMER_DEPOSIT", total, o.shoppingDoneAt!);
          post(wk(o.customer, "CUSTOMER_DEPOSIT"), "DEBIT", "ORDER_PAYMENT", total, o.shoppingDoneAt!, { kind: "ORDER", local: o.local }, o.code);
        },
      });
    steps.push({
      at: o.completedAt!.getTime(),
      run: () => {
        if (o.pay === "CASH") {
          ensure(o.runner!, "RUNNER_DEPOSIT", o.platformFee, o.completedAt!);
          post(wk(o.runner!, "RUNNER_DEPOSIT"), "DEBIT", "PLATFORM_FEE", o.platformFee, o.completedAt!, { kind: "ORDER", local: o.local }, o.code);
        } else post(wk(o.runner!, "RUNNER_EARNINGS"), "CREDIT", "RUNNER_EARNING", total - o.platformFee, o.completedAt!, { kind: "ORDER", local: o.local }, `${o.code} (belanja + jasa)`);
      },
    });
  }
  for (const m of mondays)
    steps.push({
      at: m,
      run: () => {
        for (const p of people) {
          if (p.role !== "RUNNER") continue;
          const key = wk(p.local, "RUNNER_EARNINGS");
          const amount = bal.get(key) ?? 0;
          if (amount < 50_000) continue;
          const bankName = R() < 0.55 ? ops.payoutFreeBank : pick(["BRI", "Mandiri", "DANA", "GoPay", "BNI"]);
          const fee = bankName === ops.payoutFreeBank ? 0 : ops.payoutTransferFee;
          const processedAt = new Date(m + between(0, 50) * MIN);
          if (processedAt > now) continue;
          const po = { local: payouts.length + 1, person: p.local, amount, fee, bankName, createdAt: new Date(m - between(60, 240) * MIN), processedAt };
          payouts.push(po);
          post(key, "DEBIT", "PAYOUT", amount - fee, processedAt, { kind: "PAYOUT", local: po.local }, `TRF-DMY-${po.local}`);
          if (fee) post(key, "DEBIT", "PAYOUT_FEE", fee, processedAt, { kind: "PAYOUT", local: po.local }, `Biaya transfer ${bankName}`);
        }
      },
    });
  steps.sort((a, b) => a.at - b.at);
  for (const s of steps) s.run();
  // driver yang ikut sejak awal tetap punya deposit awal (setoran jaminan)
  for (const p of people) if (p.role === "RUNNER" && !bal.has(wk(p.local, "RUNNER_DEPOSIT"))) topup(p.local, "RUNNER_DEPOSIT", 25_000, new Date(p.createdAt.getTime() + DAY));

  // ---------------------------------------------------------------- tulis ke database
  const BATCH = 1000;
  const chunks = <T>(a: T[]) => Array.from({ length: Math.ceil(a.length / BATCH) }, (_, i) => a.slice(i * BATCH, (i + 1) * BATCH));
  try {
    for (const c of chunks(people)) await prisma.user.createMany({ data: c.map((p) => ({ role: p.role, name: p.name, phone: p.phone, createdAt: p.createdAt })) });
    const dbUsers = await prisma.user.findMany({ where: { phone: { startsWith: DUMMY_PHONE_PREFIX }, name: { startsWith: DUMMY_NAME_PREFIX } }, select: { id: true, phone: true } });
    const uid = new Map(dbUsers.map((u) => [u.phone!, u.id]));
    const idOf = (local: number) => uid.get(people[local - 1]!.phone)!;
    const runners = people.filter((p) => p.role === "RUNNER");
    await prisma.runner.createMany({
      data: runners.map((p) => ({ userId: idOf(p.local), verification: "VERIFIED", dutyStatus: "OFF_DUTY", vehicle: "MOTOR", termsAcceptedAt: p.createdAt, verifiedAt: p.createdAt, createdAt: p.createdAt })),
    });
    await prisma.runnerZone.createMany({ data: runners.map((p) => ({ runnerUserId: idOf(p.local), zoneId: p.zoneId })) });

    const walletKeys = [...bal.keys()];
    for (const c of chunks(walletKeys))
      await prisma.wallet.createMany({
        data: c.map((k) => {
          const [local, type] = k.split(":") as [string, WalletType];
          return { userId: idOf(Number(local)), type, balance: bal.get(k)! };
        }),
      });
    const dbWallets = await prisma.wallet.findMany({ where: { userId: { in: [...uid.values()] } }, select: { id: true, userId: true, type: true } });
    const wid = new Map(dbWallets.map((w) => [`${w.userId}:${w.type}`, w.id]));
    const walletIdOf = (key: string) => {
      const [local, type] = key.split(":");
      return wid.get(`${idOf(Number(local))}:${type}`)!;
    };

    for (const c of chunks(orders))
      await prisma.order.createMany({
        data: c.map((o) => ({
          code: o.code, idempotencyKey: `dummy:${o.code}`, customerId: idOf(o.customer), runnerId: o.runner ? idOf(o.runner) : null, paymentMethod: o.pay,
          itemDescription: o.item, storeName: o.store, storeAddress: "Data simulasi", storeLat: o.storeLat, storeLng: o.storeLng, dropoffLat: o.dropLat, dropoffLng: o.dropLng,
          estimatedGoodsAmount: o.est, actualGoodsAmount: o.actual, runnerFee: o.runnerFee, platformFee: o.platformFee,
          capturedAmount: o.completed && o.pay === "CUSTOMER_DEPOSIT" ? (o.actual ?? o.est) + o.runnerFee + o.platformFee : 0,
          status: o.completed ? "COMPLETED" : "CANCELLED", zoneId: o.zoneId, createdAt: o.createdAt, acceptedAt: o.acceptedAt, shoppingDoneAt: o.shoppingDoneAt,
          deliveryStartedAt: o.deliveryStartedAt, completedAt: o.completedAt, cancelledAt: o.cancelledAt, cancelReason: o.cancelReason,
        })),
      });
    const dbOrders = await prisma.order.findMany({ where: { code: { startsWith: "DMY" } }, select: { id: true, code: true } });
    const oid = new Map(dbOrders.map((o) => [o.code, o.id]));

    for (const c of chunks(topups))
      await prisma.paymentTopup.createMany({
        data: c.map((t) => ({
          userId: idOf(t.person), walletType: t.walletType, nominal: t.nominal, uniqueCode: t.uniqueCode, amount: t.nominal + t.uniqueCode,
          reference: `DMYT-${String(t.local).padStart(6, "0")}`, status: "APPROVED", createdAt: t.createdAt, proofAt: t.createdAt, verifiedAt: t.verifiedAt,
        })),
      });
    const dbTopups = await prisma.paymentTopup.findMany({ where: { reference: { startsWith: "DMYT-" } }, select: { id: true, reference: true } });
    const tid = new Map(dbTopups.map((t) => [Number(t.reference.slice(5)), t.id]));

    const pid = new Map<number, number>();
    for (const p of payouts) {
      const row = await prisma.runnerPayout.create({
        data: {
          runnerUserId: idOf(p.person), amount: p.amount, fee: p.fee, bankName: p.bankName, bankInfo: "Rekening simulasi a.n. Dummy",
          scheduledFor: new Date(p.processedAt.toLocaleDateString("en-CA", { timeZone: "Asia/Jakarta" }) + "T00:00:00Z"),
          status: "PAID", transferRef: `TRF-DMY-${p.local}`, processedAt: p.processedAt, createdAt: p.createdAt,
        },
      });
      pid.set(p.local, row.id);
    }

    // balanceAfter dihitung ulang per dompet sesuai urutan waktu
    events.sort((a, b) => a.at.getTime() - b.at.getTime());
    const running = new Map<string, number>();
    const orderCodeByLocal = new Map(orders.map((o) => [o.local, o.code]));
    const refId = (r: Ev["ref"]) =>
      String(r.kind === "ORDER" ? oid.get(orderCodeByLocal.get(r.local)!) : r.kind === "TOPUP" ? tid.get(r.local) : pid.get(r.local));
    const ledgerRows = events.map((e) => {
      const b = (running.get(e.walletKey) ?? 0) + (e.dir === "CREDIT" ? e.amount : -e.amount);
      running.set(e.walletKey, b);
      const referenceId = refId(e.ref);
      return { walletId: walletIdOf(e.walletKey), direction: e.dir, amount: e.amount, balanceAfter: b, entryType: e.type, referenceType: e.ref.kind, referenceId, note: e.note ?? null, createdAt: e.at };
    });
    for (const c of chunks(ledgerRows)) await prisma.ledgerEntry.createMany({ data: c });

    // ulasan ±75% order selesai; ulasan rendah hanya yang lebih tua dari 8 hari (tidak mengganggu antrean admin)
    const starOf = () => {
      const x = R();
      return x < 0.6 ? 5 : x < 0.88 ? 4 : x < 0.96 ? 3 : x < 0.99 ? 2 : 1;
    };
    const ratings = orders
      .filter((o) => o.completed && R() < 0.75)
      .map((o) => {
        const old = o.completedAt!.getTime() < now.getTime() - 8 * DAY;
        const d = old ? starOf() : Math.max(3, starOf());
        const a = old ? starOf() : Math.max(3, starOf());
        const at = new Date(Math.min(now.getTime() - MIN, o.completedAt!.getTime() + between(3, 90) * MIN));
        return { orderId: oid.get(o.code)!, customerId: idOf(o.customer), runnerId: idOf(o.runner!), driverStars: d, appStars: a, feedback: pick(FEEDBACK[Math.min(d, a)]!), createdAt: at };
      });
    for (const c of chunks(ratings)) await prisma.orderRating.createMany({ data: c });

    const bad = await reconcile(prisma);
    if (bad.length) throw new Error(`dummy: rekonsiliasi gagal untuk ${bad.length} dompet`);
  } catch (e) {
    await cleanDummy();
    throw e;
  }
  return {
    customers: people.filter((p) => p.role === "CUSTOMER").length,
    runners: people.filter((p) => p.role === "RUNNER").length,
    orders: orders.length,
    completed: orders.filter((o) => o.completed).length,
    topups: topups.length,
    payouts: payouts.length,
    ledger: events.length,
    from: simStart,
    to: now,
  };
}

/** Hapus SEMUA data dummy (user bertanda dummy beserta order, ledger, top-up, penarikan, ulasan). */
export async function cleanDummy(): Promise<{ users: number; orders: number }> {
  assertDev();
  const users = await prisma.user.findMany({ where: { phone: { startsWith: DUMMY_PHONE_PREFIX }, name: { startsWith: DUMMY_NAME_PREFIX } }, select: { id: true } });
  const ids = users.map((u) => u.id);
  if (!ids.length) return { users: 0, orders: 0 };
  const orders = await prisma.order.findMany({ where: { OR: [{ customerId: { in: ids } }, { runnerId: { in: ids } }] }, select: { id: true } });
  const oids = orders.map((o) => o.id);
  const wallets = await prisma.wallet.findMany({ where: { userId: { in: ids } }, select: { id: true } });
  const sessions = (await prisma.orderTrackingSession.findMany({ where: { orderId: { in: oids } }, select: { id: true } })).map((s) => s.id);
  await prisma.$transaction([
    prisma.locationPing.deleteMany({ where: { sessionId: { in: sessions } } }),
    prisma.orderTrackingSession.deleteMany({ where: { orderId: { in: oids } } }),
    prisma.orderRating.deleteMany({ where: { orderId: { in: oids } } }),
    prisma.orderReceipt.deleteMany({ where: { orderId: { in: oids } } }),
    prisma.relayMessage.deleteMany({ where: { orderId: { in: oids } } }),
    prisma.dispatchAttempt.deleteMany({ where: { OR: [{ orderId: { in: oids } }, { runnerId: { in: ids } }] } }),
    prisma.ticket.deleteMany({ where: { OR: [{ orderId: { in: oids } }, { userId: { in: ids } }] } }),
    prisma.referral.deleteMany({ where: { OR: [{ referrerId: { in: ids } }, { refereeId: { in: ids } }] } }),
    prisma.order.deleteMany({ where: { id: { in: oids } } }),
    prisma.ledgerEntry.deleteMany({ where: { walletId: { in: wallets.map((w) => w.id) } } }),
    prisma.wallet.deleteMany({ where: { userId: { in: ids } } }),
    prisma.paymentTopup.deleteMany({ where: { userId: { in: ids } } }),
    prisma.runnerPayout.deleteMany({ where: { runnerUserId: { in: ids } } }),
    prisma.runnerZone.deleteMany({ where: { runnerUserId: { in: ids } } }),
    prisma.runnerDocument.deleteMany({ where: { runnerUserId: { in: ids } } }),
    prisma.runner.deleteMany({ where: { userId: { in: ids } } }),
    prisma.userChannel.deleteMany({ where: { userId: { in: ids } } }),
    prisma.user.deleteMany({ where: { id: { in: ids } } }),
  ]);
  return { users: ids.length, orders: oids.length };
}
