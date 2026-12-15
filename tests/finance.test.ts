import { beforeEach, describe, expect, it } from "vitest";
import { prisma } from "../src/db.js";
import { reconcile } from "../src/core/wallet.js";
import { acceptOffer, offerNext } from "../src/core/dispatch.js";
import { createOrder, startDelivery, submitDeliveryProof, uploadReceipt } from "../src/core/orders.js";
import { handleRunnerLocation } from "../src/core/tracking.js";
import { balanceSnapshot, bucketKeys, financeReport, financeSeries } from "../src/core/finance.js";
import { project, SCENARIOS } from "../src/core/projection.js";
import { cleanDummy, seedDummy } from "../src/core/dummy.js";
import { parsePeriod, projectionHtml, financeReportHtml } from "../src/admin/finance.js";
import { draft, makeCustomer, makeRunner, near, resetDb, useFakeNotifier } from "./helpers.js";

const live = (runnerId: number, p: { lat: number; lng: number }, isEdit = false) =>
  handleRunnerLocation(runnerId, { ...p, accuracyM: 10, livePeriod: isEdit ? null : 3600, isEdit, at: new Date() });

async function completeOne(customerId: number, runnerId: number, pay: "CASH" | "CUSTOMER_DEPOSIT", actual = 30_000) {
  const o = await createOrder(customerId, draft(pay, 30_000), `k-${Math.random()}`);
  await offerNext(o.id);
  const att = await prisma.dispatchAttempt.findFirstOrThrow({ where: { orderId: o.id, status: "OFFERED" } });
  expect((await acceptOffer(att.id, runnerId)).ok).toBe(true);
  await live(runnerId, near(100, -100));
  await uploadReceipt(o.id, runnerId, "photo", actual);
  await startDelivery(o.id, runnerId);
  await live(runnerId, near(-300, 100), true);
  expect((await submitDeliveryProof(o.id, runnerId, "proof")).completed).toBe(true);
  return o;
}

const period = () => ({ from: new Date(Date.now() - 86_400_000), to: new Date(Date.now() + 86_400_000) });

describe("proyeksi (murni)", () => {
  it("skenario tumbuh sesuai asumsi & total konsisten", () => {
    const from = new Date("2026-12-06T05:00:00Z");
    const p = project({ ...SCENARIOS.moderat }, from);
    expect(p.months).toHaveLength(6);
    expect(p.months[0]!.label).toMatch(/Jan/);
    expect(p.months[0]!.ordersPerDay).toBeCloseTo(SCENARIOS.moderat.startOrdersPerDay, 0);
    expect(p.months[5]!.ordersPerDay).toBeGreaterThan(p.months[0]!.ordersPerDay * 3);
    expect(p.totals.platformRevenue).toBe(p.months.reduce((s, m) => s + m.platformRevenue, 0));
    expect(p.months[5]!.cumulativeNet).toBe(p.totals.net);
    // pertumbuhan lebih tinggi → pendapatan lebih besar
    expect(project({ ...SCENARIOS.optimis }, from).totals.platformRevenue).toBeGreaterThan(p.totals.platformRevenue);
    expect(project({ ...SCENARIOS.pesimis }, from).totals.platformRevenue).toBeLessThan(p.totals.platformRevenue);
  });

  it("input aneh dibersihkan ke default/batas", () => {
    const p = project({ startOrdersPerDay: -5 as never, monthlyGrowthPct: "abc" as never });
    expect(p.input.startOrdersPerDay).toBeGreaterThan(0);
    expect(p.input.months).toBe(6);
  });

  it("periode laporan: preset & custom", () => {
    const now = new Date("2026-12-06T05:00:00Z");
    const p30 = parsePeriod({}, now);
    expect(p30.days).toBe(30);
    expect(p30.granularity).toBe("day");
    const m6 = parsePeriod({ p: "6m" }, now);
    expect(m6.granularity).toBe("month");
    expect(m6.from.toISOString()).toBe("2026-06-30T17:00:00.000Z"); // 1 Jul 00:00 WIB
    const c = parsePeriod({ p: "custom", from: "2026-11-01", to: "2026-11-30" }, now);
    expect(c.days).toBe(30);
    expect(parsePeriod({ p: "custom", from: "x", to: "2026-11-30" }, now).preset).toBe("30d");
    expect(bucketKeys(c.from, c.to, "day")).toHaveLength(30);
  });
});

describe("laporan keuangan (DB)", () => {
  beforeEach(async () => {
    await resetDb();
    useFakeNotifier();
  });

  it("menghitung GMV, pendapatan JustGO per metode & posisi saldo", async () => {
    const runner = await makeRunner({ deposit: 50_000 });
    const c1 = await makeCustomer(100_000);
    const c2 = await makeCustomer(0);
    await completeOne(c1.id, runner.id, "CUSTOMER_DEPOSIT", 32_000);
    await completeOne(c2.id, runner.id, "CASH", 30_000);

    const rep = await financeReport(period());
    expect(rep.totals.orders).toBe(2);
    expect(rep.totals.goods).toBe(62_000);
    expect(rep.totals.runnerFee).toBe(16_000);
    expect(rep.totals.platformFee).toBe(4_000);
    expect(rep.totals.gmv).toBe(82_000);
    expect(rep.uncollected.orders).toBe(0);
    expect(rep.totals.collected).toBe(4_000);
    expect(rep.methods.find((m) => m.method === "CASH")?.platformFee).toBe(2_000);
    expect(rep.customers.active).toBe(2);

    const series = await financeSeries(period(), "day");
    expect(series.reduce((s, x) => s + x.platformFee, 0)).toBe(4_000);

    const snap = await balanceSnapshot();
    expect(snap.customer).toBe(100_000 - 42_000);
    // dana pengguna = saldo customer + deposit runner + pendapatan runner
    expect(snap.held).toBe(snap.customer + snap.runnerDeposit + snap.runnerEarnings);

    const html = await financeReportHtml({ p: "7d" });
    expect(html).toContain("Pendapatan JustGO");
    expect(html).not.toContain("Data simulasi aktif");
    expect(await projectionHtml({ startOrdersPerDay: "", monthlyGrowthPct: "30" })).toContain("Ini proyeksi");
  });

  it("data dummy: konsisten dengan ledger & bisa dihapus bersih", async () => {
    const r = await seedDummy({ months: 1, scale: 0.2, seed: 7 });
    expect(r.orders).toBeGreaterThan(10);
    expect(r.completed).toBeLessThanOrEqual(r.orders);
    expect(await reconcile(prisma)).toEqual([]);
    const rep = await financeReport({ from: r.from, to: new Date(r.to.getTime() + 60_000) });
    expect(rep.totals.orders).toBe(r.completed);
    expect(await financeReportHtml({ p: "6m" })).toContain("Data simulasi aktif");

    const del = await cleanDummy();
    expect(del.orders).toBe(r.orders);
    expect(await prisma.order.count()).toBe(0);
    expect(await prisma.ledgerEntry.count()).toBe(0);
    expect(await prisma.user.count({ where: { name: { startsWith: "Dummy " } } })).toBe(0);
  });
});
