import { beforeEach, describe, expect, it } from "vitest";
import { prisma } from "../src/db.js";
import { login } from "../src/admin/auth.js";
import { encrypt, hashPassword, newTotpSecret, totpAt } from "../src/lib/security.js";
import { resetDb } from "./helpers.js";

describe("login admin", () => {
  let secret = "";
  beforeEach(async () => {
    await resetDb();
    secret = newTotpSecret();
    await prisma.adminUser.create({ data: { username: "admin", passwordHash: await hashPassword("password-uji-panjang"), totpSecret: encrypt(secret) } });
  });
  const code = () => totpAt(secret, Math.floor(Date.now() / 30_000));

  it("password + TOTP benar → sesi dibuat; password salah → gagal", async () => {
    expect(await login("admin", "salah-password-123", code(), "127.0.0.1")).toBeNull();
    expect(await login("admin", "password-uji-panjang", code(), "127.0.0.1")).toMatch(/^[0-9a-f]{64}$/);
  });

  it("kode TOTP yang sama tidak bisa dipakai dua kali (anti replay), termasuk paralel", async () => {
    const c = code();
    const both = await Promise.all([login("admin", "password-uji-panjang", c, "1.1.1.1"), login("admin", "password-uji-panjang", c, "2.2.2.2")]);
    expect(both.filter(Boolean)).toHaveLength(1);
    expect(await login("admin", "password-uji-panjang", c, "3.3.3.3")).toBeNull();
    expect(await prisma.adminSession.count()).toBe(1);
  });
});
