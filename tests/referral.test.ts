/** Referral customer & driver: bonus cair setelah order selesai, dengan batas & pengaman anti-curang. */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { prisma } from "../src/db.js";
import { config } from "../src/config.js";
import { reconcile } from "../src/core/wallet.js";
import { balanceSnapshot } from "../src/core/finance.js";
import { transferEarningsToDeposit } from "../src/core/runners.js";
import { acceptOffer, offerNext } from "../src/core/dispatch.js";
import { adminCancel, createOrder, startDelivery, submitDeliveryProof, uploadReceipt } from "../src/core/orders.js";
import { handleRunnerLocation } from "../src/core/tracking.js";
import { attachCustomerReferral, attachDriverReferral, processReferrals, referralCodeFor, resolveDriverReferrer } from "../src/core/referrals.js";
import { DEFAULT_REFERRAL, saveReferralSettings, validateReferral } from "../src/core/settings.js";
import { handleUpdate } from "../src/channels/telegram/bot.js";
import { telegram } from "../src/channels/telegram/client.js";
import { draft, makeCustomer, makeRunner, near, resetDb, useFakeNotifier } from "./helpers.js";

const live = (runnerId: number, p: { lat: number; lng: number }, isEdit = false) =>
  handleRunnerLocation(runnerId, { ...p, accuracyM: 10, livePeriod: isEdit ? null : 3600, isEdit, at: new Date() });

async function completeOne(customerId: number, runnerId: number, goods = 30_000) {
  const o = await createOrder(customerId, draft("CUSTOMER_DEPOSIT", goods), `k-${Math.random()}`);
  await offerNext(o.id);
  const att = await prisma.dispatchAttempt.findFirstOrThrow({ where: { orderId: o.id, status: "OFFERED" } });
  expect((await acceptOffer(att.id, runnerId)).ok).toBe(true);
  await live(runnerId, near(100, -100));
  await uploadReceipt(o.id, runnerId, "photo", goods);
  await startDelivery(o.id, runnerId);
  await live(runnerId, near(-300, 100), true);
  expect((await submitDeliveryProof(o.id, runnerId, "proof")).completed).toBe(true);
  return o;
}
const bonusOf = async (userId: number, type: "CUSTOMER_DEPOSIT" | "RUNNER_EARNINGS") =>
  (await prisma.ledgerEntry.aggregate({ where: { entryType: "REFERRAL_BONUS", wallet: { userId, type } }, _sum: { amount: true } }))._sum.amount ?? 0;

const ratingDays = config.RATING_REQUIRED_DAYS;
beforeAll(() => ((config as { RATING_REQUIRED_DAYS: number }).RATING_REQUIRED_DAYS = 0));
afterAll(() => ((config as { RATING_REQUIRED_DAYS: number }).RATING_REQUIRED_DAYS = ratingDays));
beforeEach(async () => {
  await resetDb();
  useFakeNotifier();
});

/** Customer pengajak yang sudah pernah menyelesaikan order. */
async function realReferrer(runnerId: number) {
  const a = await makeCustomer(200_000);
  await completeOne(a.id, runnerId);
  return a;
}

describe("referral customer", () => {
  it("dua arah: cair setelah order pertama ≥ minimal selesai; hanya sekali; ledger cocok", async () => {
    const runner = await makeRunner();
    const a = await realReferrer(runner.id);
    const b = await makeCustomer(200_000);
    expect(await attachCustomerReferral(b.id, await referralCodeFor(a.id))).toMatchObject({ referrerName: a.name });

    await completeOne(b.id, runner.id, 10_000); // di bawah minimal 15.000 → belum cair
    expect((await prisma.referral.findUniqueOrThrow({ where: { refereeId: b.id } })).status).toBe("PENDING");

    const o = await completeOne(b.id, runner.id, 20_000);
    const ref = await prisma.referral.findUniqueOrThrow({ where: { refereeId: b.id } });
    expect(ref).toMatchObject({ status: "REWARDED", referrerBonus: 5_000, refereeBonus: 5_000, orderId: o.id });
    expect(await bonusOf(a.id, "CUSTOMER_DEPOSIT")).toBe(5_000);
    expect(await bonusOf(b.id, "CUSTOMER_DEPOSIT")).toBe(5_000);

    await processReferrals(o); // dipanggil ulang → tidak dobel
    expect(await bonusOf(b.id, "CUSTOMER_DEPOSIT")).toBe(5_000);
    expect(await reconcile(prisma)).toEqual([]);
  });

  it("kode tidak berlaku untuk diri sendiri / akun yang sudah diajak / driver / program nonaktif", async () => {
    const a = await makeCustomer();
    const code = await referralCodeFor(a.id);
    expect(await referralCodeFor(a.id)).toBe(code); // stabil
    expect(await attachCustomerReferral(a.id, code)).toBeNull();
    const b = await makeCustomer();
    expect(await attachCustomerReferral(b.id, code)).not.toBeNull();
    const c = await makeCustomer();
    expect(await attachCustomerReferral(b.id, await referralCodeFor(c.id))).toBeNull(); // sudah diajak a
    const driver = await makeRunner();
    expect(await attachCustomerReferral(c.id, await referralCodeFor(driver.id))).toBeNull();
    await saveReferralSettings({ ...DEFAULT_REFERRAL, customerEnabled: false }, 1);
    expect(await attachCustomerReferral(c.id, code)).toBeNull();
  });

  it("pengaman: tanpa nomor HP menunggu; pengajak belum pernah order tidak dapat; batas bulanan; nomor sama ditolak", async () => {
    await saveReferralSettings({ ...DEFAULT_REFERRAL, customerMonthlyCap: 1, customerLifetimeCap: 5 }, 1);
    const runner = await makeRunner();

    // pengajak belum pernah order → yang diajak tetap dapat, pengajak 0
    const fresh = await makeCustomer();
    const b0 = await makeCustomer(200_000);
    await attachCustomerReferral(b0.id, await referralCodeFor(fresh.id));
    await completeOne(b0.id, runner.id);
    expect(await prisma.referral.findUniqueOrThrow({ where: { refereeId: b0.id } })).toMatchObject({ status: "REWARDED", referrerBonus: 0, refereeBonus: 5_000 });

    const a = await realReferrer(runner.id);
    const code = await referralCodeFor(a.id);
    // tanpa nomor HP → tetap menunggu sampai nomor diverifikasi
    const noPhone = await makeCustomer(200_000, { phone: false });
    await attachCustomerReferral(noPhone.id, code);
    await completeOne(noPhone.id, runner.id);
    expect((await prisma.referral.findUniqueOrThrow({ where: { refereeId: noPhone.id } })).status).toBe("PENDING");
    await prisma.user.update({ where: { id: noPhone.id }, data: { phone: "6281299990001" } });
    await completeOne(noPhone.id, runner.id);
    expect(await prisma.referral.findUniqueOrThrow({ where: { refereeId: noPhone.id } })).toMatchObject({ status: "REWARDED", referrerBonus: 5_000 });

    // batas 1 per 30 hari: referral berikutnya → pengajak 0, yang diajak tetap dapat
    const b2 = await makeCustomer(200_000);
    await attachCustomerReferral(b2.id, code);
    await completeOne(b2.id, runner.id);
    expect(await prisma.referral.findUniqueOrThrow({ where: { refereeId: b2.id } })).toMatchObject({ referrerBonus: 0, refereeBonus: 5_000, note: expect.stringMatching(/30 hari/) });

    // nomor HP yang sudah pernah menghasilkan bonus (akun baru, nomor sama) → ditolak
    const dup = await makeCustomer(200_000);
    await prisma.user.update({ where: { id: dup.id }, data: { phone: "6281299990001" } });
    await attachCustomerReferral(dup.id, code);
    await completeOne(dup.id, runner.id);
    expect(await prisma.referral.findUniqueOrThrow({ where: { refereeId: dup.id } })).toMatchObject({ status: "REJECTED", refereeBonus: 0 });
    expect(await reconcile(prisma)).toEqual([]);
  });

  it("validasi pengaturan", () => {
    expect(() => validateReferral({ ...DEFAULT_REFERRAL, customerMonthlyCap: 30, customerLifetimeCap: 10 })).toThrow(/tidak boleh lebih besar/);
    expect(() => validateReferral({ ...DEFAULT_REFERRAL, customerReferrerBonus: -1 })).toThrow(/Bonus customer pengajak/);
  });
});

describe("referral driver", () => {
  it("bonus pendapatan ke driver pengajak setelah driver baru menyelesaikan N order", async () => {
    await saveReferralSettings({ ...DEFAULT_REFERRAL, driverRequiredOrders: 2, driverBonus: 15_000 }, 1);
    const senior = await makeRunner();
    await prisma.runner.update({ where: { userId: senior.id }, data: { dutyStatus: "OFF_DUTY" } });
    await expect(resolveDriverReferrer("ZZZZZZ")).rejects.toThrow(/tidak ditemukan/);
    const r = await resolveDriverReferrer(await referralCodeFor(senior.id));
    const junior = await makeRunner();
    await expect(attachDriverReferral(junior.id, r.id, 1)).rejects.toThrow(/Nomor driver pengajak sama/); // helper: nomor sama
    await prisma.user.update({ where: { id: junior.id }, data: { phone: "6281288880002" } });
    await attachDriverReferral(junior.id, r.id, 1);

    const c = await makeCustomer(500_000);
    await completeOne(c.id, junior.id);
    expect(await bonusOf(senior.id, "RUNNER_EARNINGS")).toBe(0);
    await completeOne(c.id, junior.id);
    expect(await bonusOf(senior.id, "RUNNER_EARNINGS")).toBe(15_000);
    expect(await prisma.referral.findUniqueOrThrow({ where: { refereeId: junior.id } })).toMatchObject({ kind: "DRIVER", status: "REWARDED", referrerBonus: 15_000 });
    expect(await reconcile(prisma)).toEqual([]);
  });
});

describe("bonus referral vs uang riil", () => {
  const wal = (userId: number, type: "CUSTOMER_DEPOSIT" | "RUNNER_EARNINGS" | "RUNNER_DEPOSIT") =>
    prisma.wallet.findUniqueOrThrow({ where: { userId_type: { userId, type } } });

  it("bonus customer terpakai lebih dulu, refund mengembalikan porsi bonus, laporan memisahkan riil & bonus", async () => {
    const runner = await makeRunner();
    const a = await realReferrer(runner.id);
    const b = await makeCustomer(200_000);
    await attachCustomerReferral(b.id, await referralCodeFor(a.id));
    await completeOne(b.id, runner.id, 20_000);
    expect((await wal(b.id, "CUSTOMER_DEPOSIT")).bonusBalance).toBe(5_000);
    expect((await wal(a.id, "CUSTOMER_DEPOSIT")).bonusBalance).toBe(5_000);

    let snap = await balanceSnapshot();
    expect(snap.customerBonus).toBe(10_000);
    expect(snap.heldReal).toBe(snap.held - 10_000);
    expect(snap.bonusIssuedAll).toBe(10_000);

    // Order berikutnya: bonus 5.000 dipakai lebih dulu, sisanya uang riil.
    await completeOne(b.id, runner.id, 20_000);
    const pay = await prisma.ledgerEntry.findFirstOrThrow({
      where: { entryType: "ORDER_PAYMENT", direction: "DEBIT", wallet: { userId: b.id } },
      orderBy: { id: "desc" },
    });
    expect(pay.bonusPart).toBe(5_000);
    expect((await wal(b.id, "CUSTOMER_DEPOSIT")).bonusBalance).toBe(0);

    // A order lalu dibatalkan admin dengan refund → bonus kembali sebagai bonus (bukan uang riil).
    const o = await createOrder(a.id, draft("CUSTOMER_DEPOSIT", 20_000), "k-refund");
    await offerNext(o.id);
    const att = await prisma.dispatchAttempt.findFirstOrThrow({ where: { orderId: o.id, status: "OFFERED" } });
    expect((await acceptOffer(att.id, runner.id)).ok).toBe(true);
    await live(runner.id, near(100, -100));
    await uploadReceipt(o.id, runner.id, "photo", 20_000);
    expect((await wal(a.id, "CUSTOMER_DEPOSIT")).bonusBalance).toBe(0);
    await adminCancel(o.id, 1, "uji refund", true);
    expect((await wal(a.id, "CUSTOMER_DEPOSIT")).bonusBalance).toBe(5_000);

    snap = await balanceSnapshot();
    expect(snap.customerBonus).toBe(5_000);
    expect(snap.bonusSpentAll).toBe(10_000); // 5.000 (B) + 5.000 (A, lalu dikembalikan lewat refund)
    expect(await reconcile(prisma)).toEqual([]);
  });

  it("bonus driver ikut pindah saat pendapatan dipindah ke deposit", async () => {
    await saveReferralSettings({ ...DEFAULT_REFERRAL, driverRequiredOrders: 1, driverBonus: 15_000 }, 1);
    const senior = await makeRunner();
    const junior = await makeRunner();
    await prisma.user.update({ where: { id: junior.id }, data: { phone: "6281288880003" } });
    await attachDriverReferral(junior.id, senior.id, 1);
    await prisma.runner.update({ where: { userId: senior.id }, data: { dutyStatus: "OFF_DUTY" } });
    await completeOne((await makeCustomer(200_000)).id, junior.id);
    expect((await wal(senior.id, "RUNNER_EARNINGS")).bonusBalance).toBe(15_000);

    await transferEarningsToDeposit(senior.id, 10_000);
    expect((await wal(senior.id, "RUNNER_EARNINGS")).bonusBalance).toBe(5_000);
    expect((await wal(senior.id, "RUNNER_DEPOSIT")).bonusBalance).toBe(10_000);
    const snap = await balanceSnapshot();
    expect(snap.runnerEarningsBonus + snap.runnerDepositBonus).toBe(15_000);
    expect(await reconcile(prisma)).toEqual([]);
  });
});

describe("referral lewat bot", () => {
  it("/start <kode> → daftar customer → referral tercatat; menu 🎁 menampilkan kode", async () => {
    const sent: { method: string; params: Record<string, unknown> }[] = [];
    vi.spyOn(telegram, "call").mockImplementation(async (method: string, params: Record<string, unknown> = {}) => {
      sent.push({ method, params });
      return (method === "getMe" ? { username: "justgo_bot" } : { message_id: sent.length }) as never;
    });
    try {
      const a = await makeCustomer();
      const code = await referralCodeFor(a.id);
      const id = 9100;
      const from = { id, is_bot: false, first_name: "Teman" };
      let u = 0;
      const up = (message: Record<string, unknown>) => handleUpdate({ update_id: ++u, message: { message_id: u, from, chat: { id, type: "private" }, date: 0, ...message } } as never);
      await up({ text: `/start ${code.toLowerCase()}` });
      await handleUpdate({ update_id: ++u, callback_query: { id: "q", from, data: "reg:c", message: { message_id: 1, chat: { id, type: "private" }, date: 0 } } } as never);
      await up({ contact: { phone_number: "+6281277770001", first_name: "Teman", user_id: id } });
      const last = () => [...sent].reverse().find((s) => s.method === "sendMessage")?.params.text as string;
      expect(last()).toMatch(/diundang oleh/);
      const b = await prisma.user.findFirstOrThrow({ where: { channels: { some: { platformUserId: String(id) } } } });
      expect(await prisma.referral.findUniqueOrThrow({ where: { refereeId: b.id } })).toMatchObject({ referrerId: a.id, status: "PENDING" });

      await up({ text: "🎁 Ajak Teman" });
      expect(last()).toMatch(/t\.me\/justgo_bot\?start=/);
    } finally {
      vi.restoreAllMocks();
    }
  });
});

