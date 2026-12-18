import { beforeEach, describe, expect, it } from "vitest";
import sharp from "sharp";
import { sniffImage } from "../src/lib/image.js";
import { prisma } from "../src/db.js";
import { reconcile } from "../src/core/wallet.js";
import { acceptOffer, driverAvailability, offerNext } from "../src/core/dispatch.js";
import { adminCancel, createOrder, depositHold, retryCapture, startDelivery, submitDeliveryProof, uploadReceipt } from "../src/core/orders.js";
import { handleRunnerLocation } from "../src/core/tracking.js";
import { pendingRatingOrder, submitRating } from "../src/core/ratings.js";
import { adminCreateRunner, adminReplaceRunnerDocument, linkRunnerAccount, readRunnerDocument, setRunnerVerification } from "../src/core/users.js";
import { markPayoutPaid, payoutSchedule, requestPayout } from "../src/core/runners.js";
import { activeZones, createZone, parseLatLng, updateZone } from "../src/core/zones.js";
import { paymentDestinationText } from "../src/core/topups.js";
import { adminSummaryText } from "../src/core/ops.js";
import { draft, fakePhoto, fund, pngImage, makeCustomer, makeRunner, near, resetDb, runnerInput, useFakeNotifier, wallet, type FakeNotifier } from "./helpers.js";

let fake: FakeNotifier;
const key = () => `k-${Math.random()}`;
const live = (runnerId: number, p: { lat: number; lng: number }, isEdit = false) =>
  handleRunnerLocation(runnerId, { ...p, accuracyM: 10, livePeriod: isEdit ? null : 3600, isEdit, at: new Date() });
const openAttempt = (orderId: number) => prisma.dispatchAttempt.findFirstOrThrow({ where: { orderId, status: "OFFERED" } });

/** Order sampai COMPLETED (runner tiba di titik antar). */
async function completeOne(customerId: number, runnerId: number, pay: "CASH" | "CUSTOMER_DEPOSIT", est = 30_000, actual = 30_000) {
  const o = await createOrder(customerId, draft(pay, est), key());
  await offerNext(o.id);
  expect((await acceptOffer((await openAttempt(o.id)).id, runnerId)).ok).toBe(true);
  await live(runnerId, near(100, -100));
  await uploadReceipt(o.id, runnerId, "photo", actual);
  await startDelivery(o.id, runnerId);
  await live(runnerId, near(-300, 100), true);
  expect((await submitDeliveryProof(o.id, runnerId, "proof")).completed).toBe(true);
  return o;
}

beforeEach(async () => {
  await resetDb();
  fake = useFakeNotifier();
});

describe("payment hold (celah kerugian)", () => {
  it("CASH: platform fee di-hold dari deposit runner saat ACCEPT; deposit yang di-hold tidak bisa menjamin order CASH lain; batal admin melepas hold", async () => {
    const runner = await makeRunner({ deposit: 26_000 });
    const c = await makeCustomer();
    const o = await createOrder(c.id, draft("CASH"), key());
    await offerNext(o.id);
    await acceptOffer((await openAttempt(o.id)).id, runner.id);
    expect(await wallet(runner.id, "RUNNER_DEPOSIT")).toMatchObject({ balance: 26_000, reservedAmount: 2_000 });
    expect((await prisma.order.findUniqueOrThrow({ where: { id: o.id } })).runnerHold).toBe(2_000);

    await adminCancel(o.id, 1, "uji batal", false);
    expect(await wallet(runner.id, "RUNNER_DEPOSIT")).toMatchObject({ balance: 26_000, reservedAmount: 0 });
    expect((await prisma.order.findUniqueOrThrow({ where: { id: o.id } })).runnerHold).toBe(0);
    expect(await reconcile(prisma)).toEqual([]);
  });

  it("CASH: wajib nomor HP terverifikasi & dibatasi CASH_MAX_ESTIMATE", async () => {
    const noPhone = await makeCustomer(0, { phone: false });
    await expect(createOrder(noPhone.id, draft("CASH"), key())).rejects.toThrow(/nomor HP/);
    const c = await makeCustomer();
    await expect(createOrder(c.id, draft("CASH", 200_000), key())).rejects.toThrow(/CASH maksimal/);
  });

  it("DEPOSIT: hold = estimasi total (tanpa cadangan); struk lebih mahal → kekurangan dipotong dari sisa saldo", async () => {
    const hold = depositHold(30_000, { runnerFee: 8_000, platformFee: 2_000 });
    expect(hold).toBe(40_000);
    const c = await makeCustomer(50_000);
    const runner = await makeRunner();
    await completeOne(c.id, runner.id, "CUSTOMER_DEPOSIT", 30_000, 36_000); // +6rb, masih dalam toleransi (tanpa persetujuan)
    expect(await wallet(c.id, "CUSTOMER_DEPOSIT")).toMatchObject({ balance: 4_000, reservedAmount: 0 });
    expect((await wallet(runner.id, "RUNNER_EARNINGS")).balance).toBe(44_000);
    expect(await reconcile(prisma)).toEqual([]);
  });

  it("DEPOSIT: saldo pas-pasan & struk lebih mahal → runner tertahan sampai customer top-up, lalu Coba lagi", async () => {
    const c = await makeCustomer(40_000);
    const runner = await makeRunner();
    const o = await createOrder(c.id, draft("CUSTOMER_DEPOSIT", 30_000), key());
    expect(await wallet(c.id, "CUSTOMER_DEPOSIT")).toMatchObject({ balance: 40_000, reservedAmount: 40_000 });
    await offerNext(o.id);
    await acceptOffer((await openAttempt(o.id)).id, runner.id);
    await live(runner.id, near(100, -100));
    const r = await uploadReceipt(o.id, runner.id, "photo", 36_000);
    expect(r.message).toMatch(/Saldo customer kurang/);
    await expect(startDelivery(o.id, runner.id)).rejects.toThrow(/belum terpotong/);
    expect((await retryCapture(o.id, c.id)).ok).toBe(false);

    await fund(c.id, "CUSTOMER_DEPOSIT", 6_000);
    expect((await retryCapture(o.id, c.id)).ok).toBe(true);
    expect(await wallet(c.id, "CUSTOMER_DEPOSIT")).toMatchObject({ balance: 0, reservedAmount: 0 });
    await startDelivery(o.id, runner.id);
    expect(await reconcile(prisma)).toEqual([]);
  });
});

describe("area bisa diedit & rekening top-up dari env", () => {
  it("nama, titik pusat & radius area bisa diubah; nama kembar & koordinat salah ditolak; tercatat audit", async () => {
    const z = await createZone({ name: "Dago", centerLat: -6.885, centerLng: 107.613, radiusKm: 2 }, 1);
    await createZone({ name: "Pungkur", centerLat: -6.93, centerLng: 107.61, radiusKm: 2 }, 1);
    await updateZone(z.id, { name: "Dago Atas", centerLat: -6.87, centerLng: 107.62, radiusKm: 3.25 }, 1);
    expect((await activeZones()).find((x) => x.id === z.id)).toMatchObject({ name: "Dago Atas", centerLat: -6.87, centerLng: 107.62, radiusKm: 3.25 });
    await expect(updateZone(z.id, { name: "pungkur" }, 1)).rejects.toThrow(/sudah dipakai/); // kolasi MySQL tidak membedakan huruf besar/kecil
    await expect(updateZone(z.id, { name: "DAGO ATAS" }, 1)).resolves.toMatchObject({ name: "DAGO ATAS" }); // ganti kapitalisasi nama sendiri boleh
    await expect(updateZone(z.id, { centerLat: 200 }, 1)).rejects.toThrow(/Koordinat pusat tidak valid/);
    expect(await prisma.auditLog.count({ where: { action: "zone.update", entityId: String(z.id) } })).toBeGreaterThanOrEqual(1);
  });

  it("teks rekening top-up memakai TOPUP_* (di-escape), fallback bila belum diatur", () => {
    const t = paymentDestinationText({ TOPUP_BANK_NAME: "BCA", TOPUP_ACCOUNT_NUMBER: "1234567890", TOPUP_ACCOUNT_NAME: "JustGO <Indonesia>", PAYMENT_INSTRUCTIONS: "atau QRIS" });
    expect(t).toContain("<b>BCA</b> · <code>1234567890</code>");
    expect(t).toContain("a.n. <b>JustGO &lt;Indonesia&gt;</b>");
    expect(t).toContain("atau QRIS");
    expect(paymentDestinationText({ TOPUP_BANK_NAME: "", TOPUP_ACCOUNT_NUMBER: "", TOPUP_ACCOUNT_NAME: "", PAYMENT_INSTRUCTIONS: "" })).toMatch(/belum diatur/);
  });
});

describe("alamat warung wajib", () => {
  it("tanpa lokasi warung → wajib nama tempat + patokan / link", async () => {
    const c = await makeCustomer(100_000);
    const noLoc = { ...draft("CUSTOMER_DEPOSIT"), storeLat: null, storeLng: null };
    await expect(createOrder(c.id, noLoc, key())).rejects.toThrow(/Alamat warung wajib/);
    const o = await createOrder(c.id, { ...noLoc, storeAddress: "depan Masjid Al-Furqon" }, key());
    expect(o.storeAddress).toBe("depan Masjid Al-Furqon");
  });

  it("koordinat dari link Google Maps / OSM", () => {
    expect(parseLatLng("https://www.google.com/maps/place/Warung/@-6.86,107.59,17z/data=!3d-6.8612!4d107.5941")).toEqual({ lat: -6.8612, lng: 107.5941 });
    expect(parseLatLng("https://maps.google.com/?q=-6.93,107.6")).toEqual({ lat: -6.93, lng: 107.6 });
    expect(parseLatLng("https://www.openstreetmap.org/?mlat=-6.9&mlon=107.61#map=18")).toEqual({ lat: -6.9, lng: 107.61 });
    expect(parseLatLng("https://maps.app.goo.gl/AbCdEf")).toBeNull();
  });
});

describe("ulasan wajib setelah order selesai", () => {
  it("order baru diblokir sampai order selesai diulas; ulasan rendah dikirim ke admin; ulasan ganda ditolak", async () => {
    const c = await makeCustomer(200_000);
    const runner = await makeRunner();
    const o = await completeOne(c.id, runner.id, "CUSTOMER_DEPOSIT");
    expect(fake.to(c.id).some((s) => s.msg?.buttons?.some((row) => row.some((b) => b.data === `rt:d:${o.id}:5`)))).toBe(true);

    expect((await pendingRatingOrder(c.id))?.id).toBe(o.id);
    await expect(createOrder(c.id, draft("CUSTOMER_DEPOSIT"), key())).rejects.toThrow(/ulasan/);
    await expect(submitRating({ orderId: o.id, customerId: c.id, driverStars: 5, appStars: 2, feedback: " " })).rejects.toThrow(/masukan/);

    await submitRating({ orderId: o.id, customerId: c.id, driverStars: 5, appStars: 2, feedback: "💸 Ongkos kemahalan" });
    expect(fake.sent.some((s) => s.kind === "admin" && /Ulasan rendah/.test(s.text ?? ""))).toBe(true);
    await expect(submitRating({ orderId: o.id, customerId: c.id, driverStars: 4, appStars: 4, feedback: "lagi" })).rejects.toThrow(/sudah kamu ulas/);
    expect(await pendingRatingOrder(c.id)).toBeNull();
    await expect(createOrder(c.id, draft("CUSTOMER_DEPOSIT"), key())).resolves.toMatchObject({ status: "DISPATCHING" });
  });

  it("customer lain tidak bisa mengulas order orang lain", async () => {
    const c = await makeCustomer(100_000);
    const other = await makeCustomer();
    const runner = await makeRunner();
    const o = await completeOne(c.id, runner.id, "CUSTOMER_DEPOSIT");
    await expect(submitRating({ orderId: o.id, customerId: other.id, driverStars: 5, appStars: 5, feedback: "mantap" })).rejects.toThrow(/tidak ditemukan/);
  });
});

describe("cek ketersediaan driver", () => {
  it("menghitung driver siap & sedang mengantar per area (tanpa lokasi)", async () => {
    await makeRunner(); // siap
    const busy = await makeRunner();
    await makeRunner({ at: near(9_000) }); // di luar area → tidak dihitung siap
    await prisma.runner.update({ where: { userId: busy.id }, data: { activeOrderCount: 1 } });
    const [z] = await driverAvailability();
    expect(z).toMatchObject({ ready: 1, busy: 1 });
    expect(Object.keys(z!)).not.toContain("lat");
  });
});

describe("pendaftaran driver hanya oleh admin", () => {
  it("data lengkap tersimpan, foto terenkripsi di DB (bisa dibuka admin + tercatat audit), status menunggu verifikasi", async () => {
    const ktp = fakePhoto("ktp-asli");
    const input = await runnerInput({ name: "Budi  Santoso", telegramPhone: "+62 812-1111-2222", phone: "081233334444", ktp, selfie: fakePhoto() });
    const u = await adminCreateRunner(input, 1);
    const r = await prisma.runner.findUniqueOrThrow({ where: { userId: u.id }, include: { zones: true, user: true, documents: true } });
    expect(r).toMatchObject({ verification: "PENDING", vehicle: "MOTOR", telegramPhone: "6281211112222" });
    expect(r.user).toMatchObject({ name: "Budi Santoso", phone: "6281233334444" });
    expect(r.zones.map((z) => z.zoneId)).toEqual([input.zoneId]);
    expect(r.documents.map((d) => d.kind).sort()).toEqual(["KTP", "SELFIE"]);
    const stored = r.documents.find((d) => d.kind === "KTP")!;
    expect(Buffer.from(stored.data).includes(ktp.subarray(8, 40))).toBe(false); // bukan plaintext
    expect(stored).toMatchObject({ mime: "image/webp", uploadedBy: 1 }); // dikompres ke WebP
    expect(fake.sent.some((s) => s.kind === "admin" && /Driver baru didaftarkan/.test(s.text ?? ""))).toBe(true);

    const doc = await readRunnerDocument(u.id, "KTP", 1);
    expect(doc && sniffImage(doc.data)).toBe("image/webp");
    expect(doc?.data.length).toBe(stored.size);
    expect(await prisma.auditLog.count({ where: { action: "runner.view_ktp", entityId: String(u.id) } })).toBe(1);

    // ciphertext terikat ke pemiliknya: blob yang dipindah ke runner lain gagal didekripsi
    const other = await adminCreateRunner(await runnerInput({ phone: "081255556666" }), 1);
    await prisma.runnerDocument.update({ where: { runnerUserId_kind: { runnerUserId: other.id, kind: "KTP" } }, data: { data: stored.data, mime: stored.mime } });
    await expect(readRunnerDocument(other.id, "KTP", 1)).rejects.toThrow();

    await setRunnerVerification(u.id, false, 1, "Foto KTP buram");
    expect((await prisma.runner.findUniqueOrThrow({ where: { userId: u.id } })).rejectReason).toBe("Foto KTP buram");
  });

  it("data wajib divalidasi (nama, nomor, foto asli, kendaraan, area) dan nomor ganda ditolak", async () => {
    const ok = await runnerInput({ phone: "081233334444" });
    await expect(adminCreateRunner({ ...ok, name: "x" }, 1)).rejects.toThrow(/Nama lengkap/);
    await expect(adminCreateRunner({ ...ok, telegramPhone: "123" }, 1)).rejects.toThrow(/Nomor Telegram/);
    await expect(adminCreateRunner({ ...ok, phone: "123" }, 1)).rejects.toThrow(/Nomor HP/);
    await expect(adminCreateRunner({ ...ok, ktp: null }, 1)).rejects.toThrow(/Foto KTP wajib/);
    await expect(adminCreateRunner({ ...ok, selfie: Buffer.from("<svg onload=alert(1)>") }, 1)).rejects.toThrow(/JPG, PNG, atau WebP/);
    await expect(adminCreateRunner({ ...ok, selfie: Buffer.alloc(11 * 1024 * 1024, 0xff) }, 1)).rejects.toThrow(/maksimal 10 MB/);
    await expect(adminCreateRunner({ ...ok, vehicle: "OTHER" }, 1)).rejects.toThrow(/kendaraan/);
    await expect(adminCreateRunner({ ...ok, zoneId: 999 }, 1)).rejects.toThrow(/area/);
    expect(await prisma.user.count()).toBe(0);

    await adminCreateRunner({ ...ok, vehicle: "OTHER", vehicleNote: "Sepeda listrik" }, 1);
    // nomor HP baru tapi nomor Telegram-nya sudah dipakai runner lain
    await expect(adminCreateRunner(await runnerInput({ phone: "081299998888", telegramPhone: "081233334444" }), 1)).rejects.toThrow(/sudah terdaftar/);
  });

  it("KTP identik dengan runner lain → diperingatkan; verifikasi butuh dua foto", async () => {
    const ktp = fakePhoto("ktp-sama");
    const a = await adminCreateRunner(await runnerInput({ phone: "081200000001", ktp }), 1);
    const b = await adminCreateRunner(await runnerInput({ phone: "081200000002", ktp }), 1);
    expect(b.sameKtp).toEqual([a.id]);
    expect(fake.sent.some((s) => s.kind === "admin" && /KTP identik/.test(s.text ?? ""))).toBe(true);

    await prisma.runnerDocument.deleteMany({ where: { runnerUserId: a.id, kind: "SELFIE" } });
    await expect(setRunnerVerification(a.id, true, 1)).rejects.toThrow(/foto KTP dan foto diri/);
    await adminReplaceRunnerDocument(a.id, "SELFIE", fakePhoto(), 1);
    await expect(setRunnerVerification(a.id, true, 1)).resolves.toMatchObject({ verification: "VERIFIED" });
  });

  it("foto dokumen dikompres: sisi terpanjang ≤ 1280 px, WebP, jauh lebih kecil; file rusak ditolak", async () => {
    const big = pngImage("foto-hp", 3000, 2000);
    const u = await adminCreateRunner(await runnerInput({ phone: "081200000077", ktp: big }), 1);
    const doc = (await readRunnerDocument(u.id, "KTP", 1))!;
    const meta = await sharp(doc.data).metadata();
    expect([meta.format, meta.width, meta.height]).toEqual(["webp", 1280, 853]);
    expect(doc.data.length).toBeLessThan((1280 * 853 * 3) / 5); // jauh di bawah bitmap mentah 1280 px (gambar uji berpola tajam; foto asli jauh lebih kecil)
    expect(meta.exif).toBeUndefined();
    const broken = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.from("bukan-gambar")]);
    await expect(adminReplaceRunnerDocument(u.id, "SELFIE", broken, 1)).rejects.toThrow(/rusak atau tidak bisa dibaca/);
  });

  it("driver menautkan akun lewat Nomor Telegram yang diisi admin", async () => {
    const r = await adminCreateRunner(await runnerInput({ phone: "081233334444", telegramPhone: "081277778888" }), 1);
    const linked = await linkRunnerAccount({ platform: "TELEGRAM", platformUserId: "4242", platformChatId: "4242", phone: "+6281277778888" });
    expect(linked.id).toBe(r.id);
  });
});

describe("penarikan: cutoff & biaya transfer", () => {
  it("diatur dari dashboard → Operasional: cutoff, bank gratis, biaya & minimal ikut berubah", async () => {
    const { saveOps, validateOps } = await import("../src/core/settings.js");
    expect(() => validateOps({ payoutCutoffHour: 0, payoutFreeBank: "BCA", payoutTransferFee: 0, payoutMin: 10_000 })).toThrow(/Jam cutoff/);
    expect(() => validateOps({ payoutCutoffHour: 15, payoutFreeBank: "BCA", payoutTransferFee: 5_000, payoutMin: 5_000 })).toThrow(/lebih besar dari biaya/);
    await saveOps({ payoutCutoffHour: 17, payoutFreeBank: "Mandiri", payoutTransferFee: 3_000, payoutMin: 20_000 }, 1);
    expect(payoutSchedule(new Date("2026-12-06T09:30:00Z"), 17)).toMatchObject({ nextDay: false }); // 16.30 WIB < 17.00

    const runner = await makeRunner();
    await prisma.$transaction(async (t) => {
      const w = await t.wallet.findUniqueOrThrow({ where: { userId_type: { userId: runner.id, type: "RUNNER_EARNINGS" } } });
      await t.wallet.update({ where: { id: w.id }, data: { balance: 50_000 } });
      await t.ledgerEntry.create({ data: { walletId: w.id, direction: "CREDIT", amount: 50_000, balanceAfter: 50_000, entryType: "RUNNER_EARNING", referenceType: "TEST", referenceId: "ops1" } });
    });
    await expect(requestPayout(runner.id, 15_000, { bankName: "BRI", bankInfo: "1234567890 a.n. Runner" })).rejects.toThrow(/Minimal penarikan Rp\s?20\.000/);
    const p = await requestPayout(runner.id, 30_000, { bankName: "BCA", bankInfo: "1234567890 a.n. Runner" }, new Date("2026-12-06T09:30:00Z"));
    expect(p).toMatchObject({ fee: 3_000, scheduledFor: new Date("2026-12-06T00:00:00Z") }); // BCA bukan lagi bank gratis
    expect(await prisma.auditLog.count({ where: { action: "settings.update" } })).toBe(1);
  });

  it("jadwal: sebelum cutoff 15.00 WIB → hari ini, sesudahnya → besok", () => {
    expect(payoutSchedule(new Date("2026-12-06T07:59:00Z"))).toMatchObject({ nextDay: false, date: new Date("2026-12-06T00:00:00Z") }); // 14.59 WIB
    expect(payoutSchedule(new Date("2026-12-06T08:00:00Z"))).toMatchObject({ nextDay: true, date: new Date("2026-12-07T00:00:00Z") }); // 15.00 WIB
    expect(payoutSchedule(new Date("2026-12-31T20:00:00Z")).date).toEqual(new Date("2027-01-01T00:00:00Z")); // 03.00 WIB 1 Jan
  });

  it("bank lain dikenai biaya; ledger PAYOUT + PAYOUT_FEE; bank JustGO gratis; penarikan ganda ditolak", async () => {
    const runner = await makeRunner();
    await prisma.$transaction(async (t) => {
      const w = await t.wallet.findUniqueOrThrow({ where: { userId_type: { userId: runner.id, type: "RUNNER_EARNINGS" } } });
      await t.wallet.update({ where: { id: w.id }, data: { balance: 50_000 } });
      await t.ledgerEntry.create({ data: { walletId: w.id, direction: "CREDIT", amount: 50_000, balanceAfter: 50_000, entryType: "RUNNER_EARNING", referenceType: "TEST", referenceId: "e1" } });
    });
    const p = await requestPayout(runner.id, 50_000, { bankName: "BRI", bankInfo: "1234567890 a.n. Runner" });
    expect(p).toMatchObject({ amount: 50_000, fee: 2_500, net: 47_500, bankName: "BRI" });
    expect(fake.sent.some((s) => s.kind === "admin" && /transfer <b>Rp\s?47\.500/.test(s.text ?? ""))).toBe(true);
    await expect(requestPayout(runner.id, 10_000, { bankName: "BCA", bankInfo: "1234567890 a.n. Runner" })).rejects.toThrow(/Masih ada penarikan/);

    await markPayoutPaid(p.id, 1, "TRX-1");
    const entries = await prisma.ledgerEntry.findMany({ where: { referenceType: "PAYOUT", referenceId: String(p.id) }, orderBy: { id: "asc" } });
    expect(entries.map((e) => [e.entryType, e.amount])).toEqual([["PAYOUT", 47_500], ["PAYOUT_FEE", 2_500]]);
    expect(await wallet(runner.id, "RUNNER_EARNINGS")).toMatchObject({ balance: 0, reservedAmount: 0 });
    expect(await reconcile(prisma)).toEqual([]);

    await fund(runner.id, "RUNNER_DEPOSIT", 1); // tidak memengaruhi pendapatan
    const w = await wallet(runner.id, "RUNNER_EARNINGS");
    await prisma.wallet.update({ where: { id: w.id }, data: { balance: 20_000 } });
    await prisma.ledgerEntry.create({ data: { walletId: w.id, direction: "CREDIT", amount: 20_000, balanceAfter: 20_000, entryType: "RUNNER_EARNING", referenceType: "TEST", referenceId: "e2" } });
    expect(await requestPayout(runner.id, 20_000, { bankName: "bca", bankInfo: "9876543210 a.n. Runner" })).toMatchObject({ fee: 0, net: 20_000 });
  });

  it("ringkasan admin menyebut antrean & jam cutoff", async () => {
    const text = await adminSummaryText(new Date("2026-12-06T09:00:00Z"));
    expect(text).toMatch(/Ringkasan JustGO/);
    expect(text).toMatch(/Cutoff penarikan 15\.00 WIB/);
    expect(text).toMatch(/besok/);
  });
});

describe("tinjau order (needsReview)", () => {
  it("admin menandai sudah ditinjau → hilang dari antrean; order sengketa tidak bisa ditandai", async () => {
    const { markOrderReviewed } = await import("../src/core/orders.js");
    const c = await makeCustomer(100_000);
    const o = await createOrder(c.id, draft("CUSTOMER_DEPOSIT"), key());
    await expect(markOrderReviewed(o.id, 1, "")).rejects.toThrow(/tidak sedang ditandai/);
    await prisma.order.update({ where: { id: o.id }, data: { needsReview: true, reviewNote: "Tidak ada live location saat upload struk" } });
    await markOrderReviewed(o.id, 1, "sudah cek chat, aman");
    expect(await prisma.order.findUniqueOrThrow({ where: { id: o.id } })).toMatchObject({ needsReview: false, reviewNote: "Ditinjau: sudah cek chat, aman" });
    expect(await prisma.auditLog.count({ where: { action: "order.reviewed", entityId: String(o.id) } })).toBe(1);
    await prisma.order.update({ where: { id: o.id }, data: { needsReview: true, status: "DISPUTED" } });
    await expect(markOrderReviewed(o.id, 1, "")).rejects.toThrow(/sengketa/);
  });
});
