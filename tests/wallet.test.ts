import { beforeEach, describe, expect, it } from "vitest";
import { prisma, tx } from "../src/db.js";
import { credit, debit, ensureWallet, reconcile, release, reserve } from "../src/core/wallet.js";
import { adminManualTopup, approveTopup, attachTopupProof, createTopup } from "../src/core/topups.js";
import { makeCustomer, makeRunner, resetDb, useFakeNotifier, wallet } from "./helpers.js";

describe("ledger saldo", () => {
  beforeEach(async () => {
    await resetDb();
    useFakeNotifier();
  });

  it("kredit idempotent per referensi", async () => {
    const u = await makeCustomer();
    const w = await ensureWallet(prisma, u.id, "CUSTOMER_DEPOSIT");
    const ref = { entryType: "TOPUP" as const, referenceType: "TOPUP", referenceId: 1 };
    await tx((t) => credit(t, w.id, 50_000, ref));
    const again = await tx((t) => credit(t, w.id, 50_000, ref));
    expect(again.applied).toBe(false);
    expect((await wallet(u.id, "CUSTOMER_DEPOSIT")).balance).toBe(50_000);
  });

  it("debit tidak pernah membuat saldo negatif & rollback bersama transaksi", async () => {
    const u = await makeCustomer(20_000);
    const w = await wallet(u.id, "CUSTOMER_DEPOSIT");
    await expect(tx((t) => debit(t, w.id, 20_001, { entryType: "ORDER_PAYMENT", referenceType: "ORDER", referenceId: 1 }))).rejects.toThrow(/tidak mencukupi/);
    expect((await wallet(u.id, "CUSTOMER_DEPOSIT")).balance).toBe(20_000);
    expect(await prisma.ledgerEntry.count({ where: { entryType: "ORDER_PAYMENT" } })).toBe(0);
  });

  it("reservasi menahan saldo dari debit lain; capture melepas reservasi", async () => {
    const u = await makeCustomer(100_000);
    const w = await wallet(u.id, "CUSTOMER_DEPOSIT");
    await tx((t) => reserve(t, w.id, 70_000));
    await expect(tx((t) => debit(t, w.id, 40_000, { entryType: "ORDER_PAYMENT", referenceType: "ORDER", referenceId: 9 }))).rejects.toThrow();
    await tx((t) => debit(t, w.id, 72_000, { entryType: "ORDER_PAYMENT", referenceType: "ORDER", referenceId: 10 }, 70_000));
    const after = await wallet(u.id, "CUSTOMER_DEPOSIT");
    expect(after).toMatchObject({ balance: 28_000, reservedAmount: 0 });
    await expect(tx((t) => release(t, w.id, 1))).rejects.toThrow();
  });

  it("double spend paralel: hanya satu debit yang lolos", async () => {
    const u = await makeCustomer(50_000);
    const w = await wallet(u.id, "CUSTOMER_DEPOSIT");
    const results = await Promise.allSettled(
      [1, 2, 3, 4].map((i) => tx((t) => debit(t, w.id, 30_000, { entryType: "ORDER_PAYMENT", referenceType: "ORDER", referenceId: i }))),
    );
    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    expect((await wallet(u.id, "CUSTOMER_DEPOSIT")).balance).toBe(20_000);
    expect(await reconcile(prisma)).toEqual([]);
  });

  it("top-up: saldo hanya bertambah saat admin approve, approve ganda ditolak", async () => {
    const u = await makeCustomer();
    const t = await createTopup(u.id, "CUSTOMER_DEPOSIT", 50_000);
    expect(t.amount).toBe(50_000 + t.uniqueCode);
    await attachTopupProof(t.id, u.id, "file-id");
    expect((await wallet(u.id, "CUSTOMER_DEPOSIT")).balance).toBe(0);
    await approveTopup(t.id, 1);
    await expect(approveTopup(t.id, 1)).rejects.toThrow(/sudah diproses/);
    expect((await wallet(u.id, "CUSTOMER_DEPOSIT")).balance).toBe(t.amount);
    expect(await reconcile(prisma)).toEqual([]);
  });

  it("top-up manual admin masuk ke wallet sesuai role, tercatat ledger & audit", async () => {
    const c = await makeCustomer();
    const r = await makeRunner();
    await adminManualTopup(c.id, 50_000, 1, "uji coba");
    await adminManualTopup(r.id, 25_000, 1, "tunai");
    expect((await wallet(c.id, "CUSTOMER_DEPOSIT")).balance).toBe(50_000);
    expect((await wallet(r.id, "RUNNER_DEPOSIT")).balance).toBe(25_000);
    await expect(adminManualTopup(c.id, 500, 1, "kecil")).rejects.toThrow(/Nominal/);
    await expect(adminManualTopup(c.id, 10_000, 1, "")).rejects.toThrow(/Catatan/);
    expect(await prisma.auditLog.count({ where: { action: "topup.manual" } })).toBe(2);
    expect(await reconcile(prisma)).toEqual([]);
  });
});
