import { beforeEach, describe, expect, it } from "vitest";
import { prisma } from "../src/db.js";
import { reconcile } from "../src/core/wallet.js";
import { acceptOffer, expireOffers, offerNext, rejectOffer } from "../src/core/dispatch.js";
import { cancelByCustomer, createOrder, decidePrice, requestComplete, startDelivery, submitDeliveryProof, uploadReceipt } from "../src/core/orders.js";
import { checkTracking, handleRunnerLocation } from "../src/core/tracking.js";
import { activeChatOrder, relayText } from "../src/core/relay.js";
import { recordUpdate } from "../src/channels/telegram/updates.js";
import { draft, makeCustomer, runnerInput, makeRunner, near, resetDb, useFakeNotifier, wallet, type FakeNotifier } from "./helpers.js";

let fake: FakeNotifier;
const key = () => `k-${Math.random()}`;

async function placeAndOffer(customerId: number, pay: "CASH" | "CUSTOMER_DEPOSIT", est = 30_000, now = new Date()) {
  const o = await createOrder(customerId, draft(pay, est), key(), now);
  await offerNext(o.id, now);
  return o;
}
const openAttempt = (orderId: number) => prisma.dispatchAttempt.findFirstOrThrow({ where: { orderId, status: "OFFERED" } });
const live = (runnerId: number, p: { lat: number; lng: number }, at = new Date(), isEdit = false) =>
  handleRunnerLocation(runnerId, { ...p, accuracyM: 10, livePeriod: isEdit ? null : 3600, isEdit, at });

beforeEach(async () => {
  await resetDb();
  fake = useFakeNotifier();
});

describe("alur CASH end-to-end", () => {
  it("order → offer → accept → live → struk → antar → selesai; platform fee dipotong dari deposit runner", async () => {
    const customer = await makeCustomer();
    const runner = await makeRunner({ deposit: 30_000 });
    const o = await placeAndOffer(customer.id, "CASH");
    const a = await openAttempt(o.id);
    expect(a.runnerId).toBe(runner.id);

    const acc = await acceptOffer(a.id, runner.id);
    expect(acc.ok).toBe(true);
    // platform fee ditahan dari deposit runner sejak ACCEPT
    expect(await wallet(runner.id, "RUNNER_DEPOSIT")).toMatchObject({ balance: 30_000, reservedAmount: 2_000 });
    expect((await prisma.order.findUniqueOrThrow({ where: { id: o.id } })).status).toBe("RUNNER_TO_STORE");

    // Pin statis ditolak saat ada order aktif; live location diterima & di-relay ke customer.
    expect(await handleRunnerLocation(runner.id, { ...near(100, -100), isEdit: false, at: new Date() })).toMatch(/lokasi sekali kirim/);
    expect(await live(runner.id, near(100, -100))).toMatch(/Live location aktif/);
    expect(fake.to(customer.id).some((s) => s.kind === "live")).toBe(true);

    await expect(startDelivery(o.id, runner.id)).rejects.toThrow(/Upload struk/);
    const r = await uploadReceipt(o.id, runner.id, "photo-1", 32_000);
    expect(r.order.status).toBe("SHOPPING_DONE");
    expect(r.order.priceApproval).toBe("NOT_REQUIRED");

    await startDelivery(o.id, runner.id);
    await live(runner.id, near(-300, 100), new Date(), true); // tiba di titik antar
    // Selesai wajib foto serah terima; foto diteruskan ke customer.
    await expect(requestComplete(o.id, runner.id)).rejects.toThrow(/foto serah terima/);
    const done = await submitDeliveryProof(o.id, runner.id, "proof-1");
    expect(done.completed).toBe(true);
    expect(await prisma.order.findUniqueOrThrow({ where: { id: o.id } })).toMatchObject({ deliveryProofRef: "proof-1" });
    expect(fake.to(customer.id).some((s) => s.kind === "photo" && /diserahkan/.test(s.text ?? ""))).toBe(true);
    // Telegram tidak menyebut biaya platform ke customer.
    expect(fake.to(customer.id).map((s) => s.text ?? "").join("\n")).not.toMatch(/platform/i);

    expect(await wallet(runner.id, "RUNNER_DEPOSIT")).toMatchObject({ balance: 28_000, reservedAmount: 0 });
    const runnerRow = await prisma.runner.findUniqueOrThrow({ where: { userId: runner.id } });
    expect(runnerRow.activeOrderCount).toBe(0);
    const session = await prisma.orderTrackingSession.findUniqueOrThrow({ where: { orderId: o.id } });
    expect(session.status).toBe("CLOSED");
    expect(fake.to(customer.id).some((s) => s.kind === "liveStop")).toBe(true);
    expect(await reconcile(prisma)).toEqual([]);
  });

  it("deposit runner < biaya platform tidak ditawari order CASH, tapi tetap dapat order deposit (tanpa deposit sama sekali)", async () => {
    const poor = await makeRunner({ deposit: 1_999 });
    const c1 = await makeCustomer();
    const cash = await placeAndOffer(c1.id, "CASH");
    expect((await prisma.order.findUniqueOrThrow({ where: { id: cash.id } })).status).toBe("NO_RUNNER_AVAILABLE");

    const c2 = await makeCustomer(100_000);
    const dep = await placeAndOffer(c2.id, "CUSTOMER_DEPOSIT");
    expect((await openAttempt(dep.id)).runnerId).toBe(poor.id);
  });

  it("deposit runner cukup untuk biaya platform (Rp2.000) → boleh ambil order CASH", async () => {
    const runner = await makeRunner({ deposit: 2_000 });
    const c = await makeCustomer();
    const cash = await placeAndOffer(c.id, "CASH");
    expect((await acceptOffer((await openAttempt(cash.id)).id, runner.id)).ok).toBe(true);
    expect(await wallet(runner.id, "RUNNER_DEPOSIT")).toMatchObject({ balance: 2_000, reservedAmount: 2_000 });
  });
});

describe("alur Customer Deposit", () => {
  it("reservasi estimasi → capture sesuai struk → pendapatan runner", async () => {
    const customer = await makeCustomer(100_000);
    const runner = await makeRunner();
    const o = await placeAndOffer(customer.id, "CUSTOMER_DEPOSIT", 30_000);
    // hold = estimasi total yang dilihat customer: 30rb belanja + 10rb ongkir (tanpa cadangan)
    expect(await wallet(customer.id, "CUSTOMER_DEPOSIT")).toMatchObject({ balance: 100_000, reservedAmount: 40_000 });

    await acceptOffer((await openAttempt(o.id)).id, runner.id);
    await live(runner.id, near(100, -100));
    await uploadReceipt(o.id, runner.id, "photo", 32_000);
    expect(await wallet(customer.id, "CUSTOMER_DEPOSIT")).toMatchObject({ balance: 58_000, reservedAmount: 0 });

    await startDelivery(o.id, runner.id);
    await live(runner.id, near(-300, 100), new Date(), true);
    await submitDeliveryProof(o.id, runner.id, "proof");
    expect((await wallet(runner.id, "RUNNER_EARNINGS")).balance).toBe(40_000); // 32rb belanja + 8rb jasa
    expect(await reconcile(prisma)).toEqual([]);
  });

  it("saldo < Rp25.000 atau kurang dari estimasi ditolak", async () => {
    const c = await makeCustomer(20_000);
    await expect(createOrder(c.id, draft("CUSTOMER_DEPOSIT", 5_000), key())).rejects.toThrow(/minimal/);
    const c2 = await makeCustomer(30_000);
    await expect(createOrder(c2.id, draft("CUSTOMER_DEPOSIT", 25_000), key())).rejects.toThrow(/belum cukup/);
  });

  it("harga struk jauh di atas estimasi butuh persetujuan; tolak → DISPUTED", async () => {
    const customer = await makeCustomer(100_000);
    const runner = await makeRunner();
    const o = await placeAndOffer(customer.id, "CUSTOMER_DEPOSIT", 30_000);
    await acceptOffer((await openAttempt(o.id)).id, runner.id);
    await live(runner.id, near(100, -100));
    const r = await uploadReceipt(o.id, runner.id, "photo", 45_000);
    expect(r.order.priceApproval).toBe("PENDING");
    expect((await wallet(customer.id, "CUSTOMER_DEPOSIT")).balance).toBe(100_000); // belum dipotong
    await expect(startDelivery(o.id, runner.id)).rejects.toThrow(/persetujuan harga/);
    await decidePrice(o.id, customer.id, false);
    const after = await prisma.order.findUniqueOrThrow({ where: { id: o.id } });
    expect(after.status).toBe("DISPUTED");
    expect(await prisma.ticket.count({ where: { orderId: o.id, kind: "PRICE_REJECTED" } })).toBe(1);
  });

  it("batal sebelum diambil runner melepas reservasi", async () => {
    const customer = await makeCustomer(100_000);
    const o = await placeAndOffer(customer.id, "CUSTOMER_DEPOSIT");
    await cancelByCustomer(o.id, customer.id);
    expect(await wallet(customer.id, "CUSTOMER_DEPOSIT")).toMatchObject({ balance: 100_000, reservedAmount: 0 });
  });

  it("idempotency key mencegah order ganda", async () => {
    const customer = await makeCustomer(100_000);
    const k = key();
    const [a, b] = await Promise.all([createOrder(customer.id, draft("CUSTOMER_DEPOSIT"), k), createOrder(customer.id, draft("CUSTOMER_DEPOSIT"), k)].map((p) => p.catch((e: Error) => e)));
    const ok = [a, b].filter((x) => !(x instanceof Error)) as { id: number }[];
    expect(new Set(ok.map((x) => x.id)).size).toBe(1);
    expect(await prisma.order.count()).toBe(1);
    expect((await wallet(customer.id, "CUSTOMER_DEPOSIT")).reservedAmount).toBe(40_000);
  });
});

describe("dispatch round-robin", () => {
  it("reject & timeout 60 detik berpindah ke runner berikutnya, lalu NO_RUNNER_AVAILABLE", async () => {
    const t0 = new Date();
    const r1 = await makeRunner({ deposit: 30_000, now: t0 });
    const r2 = await makeRunner({ deposit: 30_000, now: t0 });
    const c = await makeCustomer();
    const o = await placeAndOffer(c.id, "CASH", 30_000, t0);
    const first = await openAttempt(o.id);
    await rejectOffer(first.id, first.runnerId, t0);
    const second = await openAttempt(o.id);
    expect(second.runnerId).not.toBe(first.runnerId);
    expect([r1.id, r2.id]).toContain(second.runnerId);

    await expireOffers(new Date(t0.getTime() + 61_000));
    expect((await prisma.dispatchAttempt.findUniqueOrThrow({ where: { id: second.id } })).status).toBe("EXPIRED");
    expect((await prisma.order.findUniqueOrThrow({ where: { id: o.id } })).status).toBe("NO_RUNNER_AVAILABLE");
    // ACCEPT terlambat ditolak
    expect((await acceptOffer(second.id, second.runnerId, new Date(t0.getTime() + 62_000))).ok).toBe(false);
  });

  it("giliran adil: order berikutnya ke runner yang paling lama tidak ditawari", async () => {
    const r1 = await makeRunner();
    const r2 = await makeRunner();
    const c1 = await makeCustomer(100_000);
    const c2 = await makeCustomer(100_000);
    const o1 = await placeAndOffer(c1.id, "CUSTOMER_DEPOSIT");
    const o2 = await placeAndOffer(c2.id, "CUSTOMER_DEPOSIT");
    const a1 = await openAttempt(o1.id);
    const a2 = await openAttempt(o2.id);
    expect(new Set([a1.runnerId, a2.runnerId])).toEqual(new Set([r1.id, r2.id])); // satu runner = satu penawaran
  });

  it("ACCEPT ganda paralel: hanya satu yang berhasil, runner maksimal 1 order aktif", async () => {
    const runner = await makeRunner();
    const c = await makeCustomer(100_000);
    const o = await placeAndOffer(c.id, "CUSTOMER_DEPOSIT");
    const a = await openAttempt(o.id);
    const results = await Promise.all([acceptOffer(a.id, runner.id), acceptOffer(a.id, runner.id), acceptOffer(a.id, runner.id)]);
    expect(results.filter((r) => r.ok)).toHaveLength(1);
    expect((await prisma.runner.findUniqueOrThrow({ where: { userId: runner.id } })).activeOrderCount).toBe(1);
    expect(await prisma.orderTrackingSession.count({ where: { orderId: o.id } })).toBe(1);
  });

  it("runner lain tidak bisa ACCEPT penawaran milik runner lain", async () => {
    await makeRunner();
    const intruder = await makeRunner({ at: near(5000) }); // di luar zona, tidak pernah ditawari
    const c = await makeCustomer(100_000);
    const o = await placeAndOffer(c.id, "CUSTOMER_DEPOSIT");
    const a = await openAttempt(o.id);
    expect((await acceptOffer(a.id, intruder.id)).ok).toBe(false);
  });
});

describe("live tracking & chat relay", () => {
  it("pengingat runner bila live location tidak dibagikan, lalu alert admin", async () => {
    const t0 = new Date();
    const runner = await makeRunner({ now: t0 });
    const c = await makeCustomer(100_000);
    const o = await placeAndOffer(c.id, "CUSTOMER_DEPOSIT", 30_000, t0);
    await acceptOffer((await openAttempt(o.id)).id, runner.id, t0);
    await checkTracking(new Date(t0.getTime() + 181_000));
    expect(fake.to(runner.id).some((s) => /bagikan Live Location/.test(s.text ?? ""))).toBe(true);
    await checkTracking(new Date(t0.getTime() + 361_000));
    expect(fake.sent.some((s) => s.kind === "admin" && /belum share live location/.test(s.text ?? ""))).toBe(true);
  });

  it("live berhenti → STALE, Mulai Antar ditolak sampai live aktif lagi", async () => {
    const t0 = new Date(Date.now() - 10 * 60_000);
    const runner = await makeRunner({ now: t0 });
    const c = await makeCustomer(100_000);
    const o = await placeAndOffer(c.id, "CUSTOMER_DEPOSIT", 30_000, t0);
    await acceptOffer((await openAttempt(o.id)).id, runner.id, t0);
    await live(runner.id, near(100, -100), t0);
    await uploadReceipt(o.id, runner.id, "photo", 30_000, t0);
    await checkTracking(new Date());
    expect((await prisma.orderTrackingSession.findUniqueOrThrow({ where: { orderId: o.id } })).status).toBe("STALE");
    await expect(startDelivery(o.id, runner.id)).rejects.toThrow(/Live Location/);
    await live(runner.id, near(50, -50), new Date(), true);
    await expect(startDelivery(o.id, runner.id)).resolves.toMatchObject({ status: "ON_DELIVERY" });
  });

  it("chat hanya selama order aktif dan nomor HP disaring", async () => {
    const runner = await makeRunner();
    const c = await makeCustomer(100_000);
    expect(await activeChatOrder(c.id, "CUSTOMER")).toBeNull();
    const o = await placeAndOffer(c.id, "CUSTOMER_DEPOSIT");
    await acceptOffer((await openAttempt(o.id)).id, runner.id);
    const order = (await activeChatOrder(c.id, "CUSTOMER"))!;
    const note = await relayText(order, "CUSTOMER", "WA aku aja 081234567890");
    expect(note).toMatch(/disembunyikan/);
    const delivered = fake.to(runner.id).at(-1)!;
    expect(delivered.text).not.toContain("081234567890");
    expect(await prisma.relayMessage.count({ where: { orderId: o.id, blockedReason: { not: null } } })).toBe(1);
  });
});

describe("webhook", () => {
  it("update_id duplikat tidak diproses dua kali", async () => {
    const u = { update_id: 777, message: { message_id: 1, chat: { id: 1, type: "private" }, date: 0 } };
    expect(await recordUpdate(u)).toBe(true);
    expect(await recordUpdate(u)).toBe(false);
  });
});

describe("area layanan (DB)", () => {
  const P = (dLatM: number, dLngM = 0) => ({ lat: -6.930357 + dLatM / 111_320, lng: 107.609802 + dLngM / 110_500 });
  const pungkurDraft = () => {
    const d = draft("CUSTOMER_DEPOSIT");
    return { ...d, storeLat: P(100).lat, storeLng: P(100).lng, dropoffLat: P(-300, 100).lat, dropoffLng: P(-300, 100).lng };
  };

  it("area default UPI dibuat otomatis; order di luar semua area ditolak", async () => {
    const c = await makeCustomer(100_000);
    await expect(createOrder(c.id, pungkurDraft(), key())).rejects.toThrow(/luar area layanan/);
    expect(await prisma.serviceZone.count()).toBe(1);
  });

  it("area baru + allowlist: order Pungkur hanya ke runner yang ditugaskan di Pungkur", async () => {
    const { createZone, setRunnerZones } = await import("../src/core/zones.js");
    const pk = await createZone({ name: "Pungkur", centerLat: -6.930357, centerLng: 107.609802, radiusKm: 3 }, 1);
    const upiOnly = await makeRunner({ at: P(0) });
    const pkRunner = await makeRunner({ at: P(50) });
    await setRunnerZones(upiOnly.id, [1], 1);
    await setRunnerZones(pkRunner.id, [pk.id], 1);

    const c = await makeCustomer(100_000);
    const o = await createOrder(c.id, pungkurDraft(), key());
    expect(o.zoneId).toBe(pk.id);
    await offerNext(o.id);
    expect((await openAttempt(o.id)).runnerId).toBe(pkRunner.id);

    // toko di UPI, antar ke Pungkur → beda area, ditolak
    await expect(createOrder(c.id, { ...pungkurDraft(), storeLat: near(0).lat, storeLng: near(0).lng }, key())).rejects.toThrow(/area layanan yang sama|order aktif/);
  });

  it("balasan lokasi runner menyebut area kerjanya", async () => {
    const { createZone } = await import("../src/core/zones.js");
    await createZone({ name: "Pungkur", centerLat: -6.930357, centerLng: 107.609802, radiusKm: 3 }, 1);
    const r = await makeRunner({ at: P(0) });
    expect(await live(r.id, P(10))).toMatch(/area <b>Pungkur<\/b>/);
    expect(await live(r.id, { lat: -6.99, lng: 107.7 })).toMatch(/luar area kerja/);
  });
});

describe("kasus order DEP-ECQ25 (Deposit, Selesai ditekan jauh, customer konfirmasi)", () => {
  it("platform fee dari saldo customer, deposit runner utuh, review dibersihkan, audit atas nama customer", async () => {
    const { customerConfirmReceived } = await import("../src/core/orders.js");
    const customer = await makeCustomer(100_119);
    const runner = await makeRunner({ deposit: 25_287 });
    const o = await placeAndOffer(customer.id, "CUSTOMER_DEPOSIT", 35_000);
    await acceptOffer((await openAttempt(o.id)).id, runner.id);
    await live(runner.id, near(100, -100));
    await uploadReceipt(o.id, runner.id, "photo", 32_000);
    await startDelivery(o.id, runner.id);
    await live(runner.id, near(900, 900), new Date(), true); // jauh dari titik antar
    expect((await submitDeliveryProof(o.id, runner.id, "proof")).completed).toBe(false);

    await customerConfirmReceived(o.id, customer.id);
    const done = await prisma.order.findUniqueOrThrow({ where: { id: o.id } });
    expect(done).toMatchObject({ status: "COMPLETED", needsReview: false, capturedAmount: 42_000 });
    expect((await wallet(customer.id, "CUSTOMER_DEPOSIT")).balance).toBe(58_119);
    expect((await wallet(runner.id, "RUNNER_DEPOSIT")).balance).toBe(25_287);
    expect((await wallet(runner.id, "RUNNER_EARNINGS")).balance).toBe(40_000);
    expect(await prisma.auditLog.findFirst({ where: { action: "order.complete" } })).toMatchObject({ actorType: "USER", actorId: customer.id });
    const msg = fake.to(runner.id).map((s) => s.text ?? "").join("\n");
    expect(msg).toMatch(/40\.000 masuk saldo pendapatan/);
    expect(msg).not.toMatch(/platform/i);
    expect(await reconcile(prisma)).toEqual([]);
  });
});

describe("admin hapus user", () => {
  it("dev (hard): customer & runner beserta riwayat terhapus; order runner tetap ada untuk customer lain; ledger tetap rekonsiliasi", async () => {
    const { adminDeleteUser, findUserByChannel } = await import("../src/core/users.js");
    const customer = await makeCustomer(100_000);
    const runner = await makeRunner({ deposit: 30_000 });
    const o = await placeAndOffer(customer.id, "CUSTOMER_DEPOSIT");
    await expect(adminDeleteUser(customer.id, 1, { hard: true })).rejects.toThrow(/order aktif/);
    await expect(adminDeleteUser(runner.id, 1, { hard: true })).rejects.toThrow(/penawaran|order aktif/);
    await cancelByCustomer(o.id, customer.id);

    // order lain yang selesai, lalu runner dihapus → order tetap ada, runner-nya kosong
    const c2 = await makeCustomer(100_000);
    const o2 = await placeAndOffer(c2.id, "CUSTOMER_DEPOSIT");
    await acceptOffer((await openAttempt(o2.id)).id, runner.id);
    await live(runner.id, near(100, -100));
    await uploadReceipt(o2.id, runner.id, "p", 30_000);
    await startDelivery(o2.id, runner.id);
    await live(runner.id, near(-300, 100), new Date(), true);
    await submitDeliveryProof(o2.id, runner.id, "proof");

    await adminDeleteUser(runner.id, 1, { hard: true });
    await adminDeleteUser(customer.id, 1, { hard: true });
    expect(await prisma.user.findUnique({ where: { id: runner.id } })).toBeNull();
    expect(await prisma.order.findUnique({ where: { id: o.id } })).toBeNull();
    expect(await prisma.order.findUniqueOrThrow({ where: { id: o2.id } })).toMatchObject({ status: "COMPLETED", runnerId: null });
    expect(await prisma.wallet.count({ where: { userId: { in: [runner.id, customer.id] } } })).toBe(0);
    expect(await findUserByChannel("TELEGRAM", String(customer.id))).toBeNull();
    expect(await prisma.auditLog.count({ where: { action: "user.delete" } })).toBe(2);
    expect(await reconcile(prisma)).toEqual([]);
  });

  it("production (tidak hard): akun dengan riwayat ditolak, akun bersih boleh dihapus", async () => {
    const { adminDeleteUser, adminCreateRunner } = await import("../src/core/users.js");
    const withMoney = await makeCustomer(10_000);
    await expect(adminDeleteUser(withMoney.id, 1, { hard: false })).rejects.toThrow(/riwayat transaksi/);
    const typo = await adminCreateRunner(await runnerInput({ name: "Salah Ketik", phone: "081299990000", verified: false }), 1);
    await adminDeleteUser(typo.id, 1, { hard: false });
    expect(await prisma.user.findUnique({ where: { id: typo.id } })).toBeNull();
  });
});
