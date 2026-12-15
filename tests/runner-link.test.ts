import { beforeEach, describe, expect, it } from "vitest";
import { prisma } from "../src/db.js";
import { adminCreateRunner, findUserByChannel, linkRunnerAccount, normalizePhone, pendingRunnerFor, registerUser, switchCustomerToRunner } from "../src/core/users.js";
import { fund, resetDb, runnerInput, useFakeNotifier, type FakeNotifier } from "./helpers.js";

let fake: FakeNotifier;
beforeEach(async () => {
  await resetDb();
  fake = useFakeNotifier();
});

describe("runner didaftarkan admin & ditautkan via nomor HP", () => {
  it.each([
    ["081234567890", "6281234567890"],
    ["+62 812-3456-7890", "6281234567890"],
    ["6281234567890", "6281234567890"],
    ["81234567890", "6281234567890"],
    ["12345", null],
  ])("normalizePhone(%s) = %s", (raw, want) => expect(normalizePhone(raw)).toBe(want));

  it("nomor cocok → akun Telegram tertaut sebagai runner (sekali saja)", async () => {
    const r = await adminCreateRunner(await runnerInput({ name: "Budi Runner", phone: "0812-3456-7890", verified: true }), 1);
    expect(r.phone).toBe("6281234567890");
    const linked = await linkRunnerAccount({ platform: "TELEGRAM", platformUserId: "555", platformChatId: "555", phone: "+6281234567890" });
    expect(linked.id).toBe(r.id);
    expect(linked.runner?.verification).toBe("VERIFIED");
    expect((await findUserByChannel("TELEGRAM", "555"))?.role).toBe("RUNNER");

    // akun Telegram lain dengan nomor sama ditolak
    await expect(linkRunnerAccount({ platform: "TELEGRAM", platformUserId: "666", platformChatId: "666", phone: "081234567890" })).rejects.toThrow(/sudah tertaut/);
  });

  it("nomor tidak terdaftar ditolak, tidak membuat user", async () => {
    await expect(linkRunnerAccount({ platform: "TELEGRAM", platformUserId: "777", platformChatId: "777", phone: "089999999999" })).rejects.toThrow(/belum terdaftar/);
    expect(await prisma.user.count()).toBe(0);
  });

  it("admin tidak bisa mendaftarkan nomor runner ganda", async () => {
    await adminCreateRunner(await runnerInput({ name: "Andi", phone: "081111111111", verified: false }), 1);
    await expect(adminCreateRunner(await runnerInput({ name: "Bayu", phone: "+62 811-1111-1111", verified: false }), 1)).rejects.toThrow(/sudah terdaftar/);
  });

  it("penautan paralel dua akun ke nomor yang sama: hanya satu berhasil", async () => {
    await adminCreateRunner(await runnerInput({ name: "Citra", phone: "082222222222", verified: true }), 1);
    const res = await Promise.allSettled(
      ["1", "2", "3"].map((id) => linkRunnerAccount({ platform: "TELEGRAM", platformUserId: id, platformChatId: id, phone: "082222222222" })),
    );
    expect(res.filter((x) => x.status === "fulfilled")).toHaveLength(1);
    expect(await prisma.userChannel.count()).toBe(1);
  });
});

describe("sudah terlanjur daftar customer, lalu admin mendaftarkan nomornya sebagai runner", () => {
  const customerWithPhone = (pid: string, phone: string, verified = true) =>
    registerUser({ platform: "TELEGRAM", platformUserId: pid, platformChatId: pid, role: "CUSTOMER", name: "A", phone, phoneVerified: verified });

  it("customer dikabari, lalu bisa memindahkan akun Telegram ke akun runner", async () => {
    const c = await customerWithPhone("8648", "6285721100022");
    const r = await adminCreateRunner(await runnerInput({ name: "Turbo Driver", phone: "085721100022", verified: true }), 1);
    expect(r.existingCustomerId).toBe(c.id);
    expect(fake.to(c.id).some((m) => m.msg?.buttons?.[0]?.[0]?.data === "reg:switch")).toBe(true);
    expect((await pendingRunnerFor("TELEGRAM", "8648"))?.id).toBe(r.id);

    const runner = await switchCustomerToRunner({ platform: "TELEGRAM", platformUserId: "8648" });
    expect(runner.id).toBe(r.id);
    const now = await findUserByChannel("TELEGRAM", "8648");
    expect(now).toMatchObject({ id: r.id, role: "RUNNER" });
    expect(now?.runner?.termsAcceptedAt).not.toBeNull();
    expect(await pendingRunnerFor("TELEGRAM", "8648")).toBeNull();
    await expect(switchCustomerToRunner({ platform: "TELEGRAM", platformUserId: "8648" })).rejects.toThrow(/bukan akun customer/);
  });

  it("nomor customer tidak terverifikasi (bukan dari tombol kontak) tidak bisa beralih", async () => {
    await customerWithPhone("9001", "6281234500001", false);
    await adminCreateRunner(await runnerInput({ name: "Dodi", phone: "081234500001", verified: true }), 1);
    expect(await pendingRunnerFor("TELEGRAM", "9001")).toBeNull();
    await expect(switchCustomerToRunner({ platform: "TELEGRAM", platformUserId: "9001" })).rejects.toThrow(/Tidak ada akun runner/);
  });

  it("customer yang masih punya saldo ditolak supaya uang tidak tertinggal", async () => {
    const c = await customerWithPhone("9002", "6281234500002");
    await fund(c.id, "CUSTOMER_DEPOSIT", 15_000);
    await adminCreateRunner(await runnerInput({ name: "Eka", phone: "081234500002", verified: true }), 1);
    await expect(switchCustomerToRunner({ platform: "TELEGRAM", platformUserId: "9002" })).rejects.toThrow(/Saldo customer/);
    expect((await findUserByChannel("TELEGRAM", "9002"))?.role).toBe("CUSTOMER");
  });
});
