import { prisma } from "../src/db.js";
import { setNotifier, type LiveLoc, type Notifier, type OutMessage } from "../src/core/notifier.js";
import { registerUser, type AdminRunnerInput } from "../src/core/users.js";
import { credit, ensureWallet } from "../src/core/wallet.js";
import { tx } from "../src/db.js";
import { zoneCenter } from "../src/lib/geo.js";
import { activeZones, invalidateZones } from "../src/core/zones.js";
import { invalidatePricing } from "../src/core/tariff.js";
import { invalidateOps, invalidateReferral } from "../src/core/settings.js";
import type { PricingRules } from "../src/core/pricing.js";

export interface Sent {
  userId: number;
  kind: "send" | "edit" | "photo" | "live" | "liveUpdate" | "liveStop" | "admin";
  text?: string;
  msg?: OutMessage;
}

export class FakeNotifier implements Notifier {
  sent: Sent[] = [];
  private n = 0;
  async send(userId: number, msg: OutMessage) {
    this.sent.push({ userId, kind: "send", text: msg.text, msg });
    return `c${userId}:${++this.n}`;
  }
  async edit(userId: number, _ref: string, msg: OutMessage) {
    this.sent.push({ userId, kind: "edit", text: msg.text, msg });
  }
  async sendPhoto(userId: number, _f: string, caption: string) {
    this.sent.push({ userId, kind: "photo", text: caption });
  }
  async sendLiveLocation(userId: number, _l: LiveLoc) {
    this.sent.push({ userId, kind: "live" });
    return `c${userId}:${++this.n}`;
  }
  async updateLiveLocation(userId: number) {
    this.sent.push({ userId, kind: "liveUpdate" });
  }
  async stopLiveLocation(userId: number) {
    this.sent.push({ userId, kind: "liveStop" });
  }
  async admins(text: string) {
    this.sent.push({ userId: 0, kind: "admin", text });
  }
  to(userId: number) {
    return this.sent.filter((s) => s.userId === userId);
  }
}

export function useFakeNotifier() {
  const f = new FakeNotifier();
  setNotifier(f);
  return f;
}

const TABLES = [
  "location_pings", "order_tracking_sessions", "relay_messages", "order_receipts", "dispatch_attempts", "orders",
  "wallet_ledger", "wallets", "payment_topups", "runner_payouts", "tickets", "runners", "user_channels",
  "conversation_states", "users", "webhook_events", "admin_sessions", "admin_users", "audit_logs",
  "runner_zones", "service_zones", "order_ratings", "runner_documents", "pricing_settings", "operational_settings", "referrals", "referral_settings",
];

/** Tarif test alur: flat (jasa 8.000 + platform 2.000) supaya angka saldo mudah diperiksa; tier diuji di unit test. */
export const TEST_PRICING: PricingRules = {
  distanceTiers: [{ maxKm: null, fee: 8_000 }],
  platformFee: 2_000,
  goodsSurcharges: [],
  cashMaxEstimate: 150_000,
  defaultKm: 1.5,
  roadFactor: 1.3,
};

export async function resetDb() {
  // FOREIGN_KEY_CHECKS berlaku per koneksi → jalankan di satu koneksi (interactive transaction).
  await prisma.$transaction(async (t) => {
    await t.$executeRawUnsafe("SET FOREIGN_KEY_CHECKS = 0");
    for (const name of TABLES) await t.$executeRawUnsafe(`TRUNCATE TABLE \`${name}\``);
    await t.$executeRawUnsafe("SET FOREIGN_KEY_CHECKS = 1");
  }, { timeout: 30_000 });
  await prisma.pricingSetting.create({ data: { id: 1, ...TEST_PRICING, distanceTiers: TEST_PRICING.distanceTiers as object[], goodsSurcharges: [] } });
  invalidateZones();
  invalidatePricing();
  invalidateOps();
  invalidateReferral();
}

let seq = 1000;
export const C = zoneCenter();
/** Titik di dalam zona, digeser beberapa ratus meter dari pusat. */
export const near = (dLatM: number, dLngM = 0) => ({ lat: C.lat + dLatM / 111_320, lng: C.lng + dLngM / 110_500 });

export async function makeCustomer(balance = 0, opts: { phone?: boolean } = {}) {
  const id = ++seq;
  const phone = opts.phone === false ? null : `62812${String(id).padStart(7, "0")}`;
  const u = await registerUser({ platform: "TELEGRAM", platformUserId: String(id), platformChatId: String(id), role: "CUSTOMER", name: `Customer ${id}`, phone, phoneVerified: phone != null });
  if (balance > 0) await fund(u.id, "CUSTOMER_DEPOSIT", balance);
  return u;
}

export async function makeRunner(opts: { deposit?: number; at?: { lat: number; lng: number }; now?: Date } = {}) {
  const id = ++seq;
  const u = await registerUser({ platform: "TELEGRAM", platformUserId: String(id), platformChatId: String(id), role: "RUNNER", name: `Runner ${id}`, phone: "0812" });
  const at = opts.at ?? near(200);
  await prisma.runner.update({
    where: { userId: u.id },
    data: { verification: "VERIFIED", dutyStatus: "ON_DUTY", lastLat: at.lat, lastLng: at.lng, locationUpdatedAt: opts.now ?? new Date() },
  });
  if (opts.deposit) await fund(u.id, "RUNNER_DEPOSIT", opts.deposit);
  return u;
}

export async function fund(userId: number, type: "CUSTOMER_DEPOSIT" | "RUNNER_DEPOSIT", amount: number) {
  await tx(async (t) => {
    const w = await ensureWallet(t, userId, type);
    await credit(t, w.id, amount, { entryType: "TOPUP", referenceType: "TEST", referenceId: `${userId}-${type}-${++seq}` });
  });
}

export const wallet = (userId: number, type: "CUSTOMER_DEPOSIT" | "RUNNER_DEPOSIT" | "RUNNER_EARNINGS") =>
  prisma.wallet.findUniqueOrThrow({ where: { userId_type: { userId, type } } });

export function draft(pay: "CASH" | "CUSTOMER_DEPOSIT", est = 30_000) {
  const drop = near(-300, 100);
  const store = near(100, -100);
  return {
    itemDescription: "Nasi ayam geprek 2 porsi",
    storeName: "Warung Bu Siti",
    storeLat: store.lat,
    storeLng: store.lng,
    estimatedGoodsAmount: est,
    dropoffLat: drop.lat,
    dropoffLng: drop.lng,
    dropoffNote: "Gedung FPMIPA",
    paymentMethod: pay,
  };
}

/** Gambar palsu yang lolos cek magic bytes (isi unik per panggilan supaya tidak terdeteksi KTP ganda). */
export const fakeJpeg = (tag = String(++seq)) => Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.from(`jpeg-${tag}`)]);
export const fakePng = (tag = String(++seq)) =>
  Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.from(`png-${tag}`)]);

/** Input lengkap pendaftaran driver oleh admin (nomor Telegram = nomor HP kecuali di-override). */
export async function runnerInput(o: Partial<AdminRunnerInput> & { phone: string }): Promise<AdminRunnerInput> {
  const zone = (await activeZones())[0]!;
  return {
    name: "Driver Uji",
    telegramPhone: o.phone,
    zoneId: zone.id,
    vehicle: "MOTOR",
    verified: false,
    ktp: fakeJpeg(),
    selfie: fakePng(),
    ...o,
  };
}
