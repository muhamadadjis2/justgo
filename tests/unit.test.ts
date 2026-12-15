import { describe, expect, it } from "vitest";
import { filterMessage } from "../src/core/relay.js";
import { parseRupiah } from "../src/lib/format.js";
import { haversineKm, isInsideServiceZone } from "../src/lib/geo.js";
import { ineligibleReason, type Candidate } from "../src/core/dispatch.js";
import { configZone, parseLatLng, resolveOrderZone, type Zone } from "../src/core/zones.js";
import { needsPriceApproval } from "../src/core/orders.js";
import { base32Decode, base32Encode, decrypt, encrypt, hashPassword, totpAt, verifyPassword, verifyTotp } from "../src/lib/security.js";
import { verifySecret } from "../src/channels/telegram/updates.js";
import { C, near } from "./helpers.js";

describe("chat relay filter", () => {
  it.each([
    ["wa aku 0812-3456-7890 ya", "nomor"],
    ["+62 812 3456 7890", "nomor"],
    ["follow @runner_kece", "username"],
    ["cek https://evil.example/login", "link"],
    ["t.me/joinchat/abc", "link"],
    ["buka bit.ly/xyz", "link"],
    ["wa.me/628123456789", "link"],
  ])("menyamarkan %s", (input, reason) => {
    const r = filterMessage(input);
    expect(r.hidden).toContain(reason);
    expect(r.text).toContain("[disembunyikan]");
  });

  it("tidak mengubah pesan biasa & nominal harga", () => {
    const r = filterMessage("Harganya Rp 25.000, sudah di lobi gedung FT. Jam 12.30 ya");
    expect(r.hidden).toEqual([]);
    expect(r.text).toBe("Harganya Rp 25.000, sudah di lobi gedung FT. Jam 12.30 ya");
  });
});

describe("format & geo", () => {
  it.each([
    ["25000", 25_000],
    ["25.000", 25_000],
    ["25rb", 25_000],
    ["Rp 30.500", 30_500],
    ["50k", 50_000],
    ["abc", null],
    ["-5", null],
  ])("parseRupiah(%s) = %s", (s, n) => expect(parseRupiah(s)).toBe(n));

  it("haversine & geofence", () => {
    expect(haversineKm(C, near(1000))).toBeCloseTo(1.0, 1);
    expect(isInsideServiceZone(near(1400))).toBe(true);
    expect(isInsideServiceZone(near(1600))).toBe(false);
  });

  it("ambang persetujuan selisih harga", () => {
    expect(needsPriceApproval(30_000, 35_000)).toBe(false); // +5rb = toleransi minimum
    expect(needsPriceApproval(30_000, 36_001)).toBe(true); // > 20%
    expect(needsPriceApproval(100_000, 119_000)).toBe(false);
    expect(needsPriceApproval(100_000, 121_000)).toBe(true);
  });
});

describe("eligibility runner", () => {
  const now = new Date();
  const base: Candidate = {
    userActive: true,
    depositBalance: 30_000,
    runner: { userId: 1, verification: "VERIFIED", dutyStatus: "ON_DUTY", activeOrderCount: 0, openOfferAttemptId: null, lastLat: near(100).lat, lastLng: near(100).lng, locationUpdatedAt: now },
  };
  const order = { paymentMethod: "CASH" as const, platformFee: 2_000, storeLat: near(200).lat, storeLng: near(200).lng, dropoffLat: C.lat, dropoffLng: C.lng };

  it("runner lengkap → layak", () => expect(ineligibleReason(base, order, now)).toBeNull());
  it("CASH butuh deposit ≥ biaya platform; order Deposit tanpa syarat deposit", () => {
    expect(ineligibleReason({ ...base, depositBalance: 1_999 }, order, now)).toMatch(/Deposit kurang/);
    expect(ineligibleReason({ ...base, depositBalance: 2_000 }, order, now)).toBeNull();
    expect(ineligibleReason({ ...base, depositBalance: 4_999 }, { ...order, platformFee: 5_000 }, now)).toMatch(/Rp\s?5\.000/);
    expect(ineligibleReason({ ...base, depositBalance: 0 }, { ...order, paymentMethod: "CUSTOMER_DEPOSIT" }, now)).toBeNull();
  });
  it("lokasi kedaluwarsa / luar zona / OFF DUTY / order aktif ditolak", () => {
    expect(ineligibleReason({ ...base, runner: { ...base.runner, locationUpdatedAt: new Date(now.getTime() - 6 * 60_000) } }, order, now)).toMatch(/kedaluwarsa/);
    expect(ineligibleReason({ ...base, runner: { ...base.runner, lastLat: near(3000).lat } }, order, now)).toMatch(/luar area/);
    expect(ineligibleReason({ ...base, runner: { ...base.runner, dutyStatus: "OFF_DUTY" } }, order, now)).toMatch(/OFF DUTY/);
    expect(ineligibleReason({ ...base, runner: { ...base.runner, activeOrderCount: 1 } }, order, now)).toMatch(/order aktif/);
    expect(ineligibleReason({ ...base, runner: { ...base.runner, verification: "PENDING" } }, order, now)).toMatch(/terverifikasi/);
  });
});

describe("security", () => {
  it("scrypt hash & verify", async () => {
    const h = await hashPassword("rahasia-yang-panjang-sekali");
    expect(await verifyPassword("rahasia-yang-panjang-sekali", h)).toBe(true);
    expect(await verifyPassword("salah", h)).toBe(false);
  });
  it("AES-GCM roundtrip & tamper detection", () => {
    const c = encrypt("JBSWY3DPEHPK3PXP");
    expect(decrypt(c)).toBe("JBSWY3DPEHPK3PXP");
    const parts = c.split(".");
    parts[2] = Buffer.from("tampered").toString("base64url");
    expect(() => decrypt(parts.join("."))).toThrow();
  });
  it("TOTP sesuai vektor RFC 6238 (SHA-1)", () => {
    const secret = base32Encode(Buffer.from("12345678901234567890"));
    expect(base32Decode(secret).toString()).toBe("12345678901234567890");
    expect(totpAt(secret, Math.floor(59 / 30))).toBe("287082");
    expect(totpAt(secret, Math.floor(1111111109 / 30))).toBe("081804");
    expect(verifyTotp(secret, "081804", 1111111109 * 1000)).toBe(true);
    expect(verifyTotp(secret, "000000", 1111111109 * 1000)).toBe(false);
  });
  it("webhook secret dibandingkan constant-time", () => {
    expect(verifySecret("x".repeat(40))).toBe(true);
    expect(verifySecret("x".repeat(39))).toBe(false);
    expect(verifySecret(undefined)).toBe(false);
  });
});

describe("area layanan & allowlist runner", () => {
  const now = new Date();
  const upi = configZone();
  const pungkur: Zone = { id: 2, name: "Pungkur", centerLat: -6.930357, centerLng: 107.609802, radiusKm: 3 };
  const zones = [upi, pungkur];
  const P = (dLatM: number) => ({ lat: pungkur.centerLat + dLatM / 111_320, lng: pungkur.centerLng });
  const runnerAt = (p: { lat: number; lng: number }, allowedZoneIds: number[] = []): Candidate => ({
    userActive: true,
    depositBalance: 30_000,
    allowedZoneIds,
    runner: { userId: 1, verification: "VERIFIED", dutyStatus: "ON_DUTY", activeOrderCount: 0, openOfferAttemptId: null, lastLat: p.lat, lastLng: p.lng, locationUpdatedAt: now },
  });
  const orderAt = (p: { lat: number; lng: number }, zoneId: number) => ({
    paymentMethod: "CUSTOMER_DEPOSIT" as const, storeLat: p.lat, storeLng: p.lng, dropoffLat: p.lat, dropoffLng: p.lng, zoneId,
  });

  it("order di Pungkur hanya untuk runner yang ada di Pungkur & diizinkan", () => {
    const o = orderAt(P(300), 2);
    expect(ineligibleReason(runnerAt(P(0)), o, now, { zones })).toBeNull();
    expect(ineligibleReason(runnerAt(P(0), [2]), o, now, { zones })).toBeNull();
    expect(ineligibleReason(runnerAt(P(0), [1]), o, now, { zones })).toMatch(/tidak ditugaskan di area Pungkur/);
    expect(ineligibleReason(runnerAt(near(0)), o, now, { zones })).toMatch(/luar area/);
  });
  it("area order nonaktif → tidak ditawarkan", () => {
    expect(ineligibleReason(runnerAt(P(0)), orderAt(P(300), 2), now, { zones: [upi] })).toMatch(/tidak aktif/);
  });
  it("toko & titik antar wajib satu area", () => {
    expect(resolveOrderZone(zones, P(100), P(-200))?.id).toBe(2);
    expect(resolveOrderZone(zones, near(0), P(0))).toBeNull();
    expect(resolveOrderZone(zones, near(0))?.id).toBe(1);
  });
  it.each([
    ["-6.930357, 107.609802", { lat: -6.930357, lng: 107.609802 }],
    ["https://www.google.com/maps/@-6.930357,107.609802,17z", { lat: -6.930357, lng: 107.609802 }],
    ["halo", null],
  ])("parseLatLng(%s)", (raw, want) => expect(parseLatLng(raw)).toEqual(want));
});

describe("Telegram client: tahan jaringan putus sesaat", () => {
  it("koneksi gagal 2x lalu berhasil → pesan tetap terkirim; timeout tidak diulang", async () => {
    const { vi } = await import("vitest");
    const { TelegramClient } = await import("../src/channels/telegram/client.js");
    const client = new TelegramClient("123:abc", "http://tg.invalid");
    let calls = 0;
    vi.stubGlobal("fetch", async () => {
      if (++calls <= 2) throw new TypeError("fetch failed");
      return new Response(JSON.stringify({ ok: true, result: { message_id: 7 } }));
    });
    try {
      await expect(client.call("sendMessage", { chat_id: 1, text: "hi" })).resolves.toEqual({ message_id: 7 });
      expect(calls).toBe(3);

      calls = 0;
      vi.stubGlobal("fetch", async () => {
        calls++;
        throw Object.assign(new Error("t"), { name: "TimeoutError" });
      });
      await expect(client.call("sendMessage", { chat_id: 1, text: "hi" })).rejects.toThrow(/timeout/);
      expect(calls).toBe(1);
    } finally {
      vi.unstubAllGlobals();
    }
  }, 10_000);
});

describe("ongkir berbasis tier jarak & nilai belanja (quoteFees)", () => {
  const rules = {
    distanceTiers: [
      { maxKm: 1.5, fee: 7_500 },
      { maxKm: 3, fee: 9_000 },
      { maxKm: null, fee: 10_500 },
    ],
    platformFee: 1_500,
    goodsSurcharges: [
      { above: 50_000, surcharge: 1_000 },
      { above: 100_000, surcharge: 2_000 },
    ],
    cashMaxEstimate: 50_000,
    defaultKm: 1.5,
    roadFactor: 1.3,
  };
  const q = async (dLatM: number, goods: number) => {
    const { quoteFees } = await import("../src/core/pricing.js");
    const s = near(0, 0);
    const d = near(dLatM, 0);
    return quoteFees({ storeLat: s.lat, storeLng: s.lng, dropoffLat: d.lat, dropoffLng: d.lng, estimatedGoodsAmount: goods }, rules);
  };

  it("tarif mengikuti tier jarak (jarak lurus × faktor jalan)", async () => {
    expect(await q(1_000, 20_000)).toMatchObject({ runnerFee: 7_500, platformFee: 1_500, ongkir: 9_000, surcharge: 0, distanceKm: 1.3, distanceAssumed: false }); // 1,3 km
    expect((await q(2_000, 20_000)).runnerFee).toBe(9_000); // 2,6 km
    expect((await q(5_000, 20_000)).runnerFee).toBe(10_500); // 6,5 km → tier terbuka
  });

  it("tambahan nilai belanja: ambil tier tertinggi yang terlewati (tidak dijumlah), batas = di atas", async () => {
    expect((await q(1_000, 50_000)).runnerFee).toBe(7_500);
    expect((await q(1_000, 50_001)).runnerFee).toBe(8_500);
    expect(await q(1_000, 120_000)).toMatchObject({ runnerFee: 9_500, surcharge: 2_000, ongkir: 11_000 });
  });

  it("warung tanpa titik lokasi → jarak default", async () => {
    const { quoteFees } = await import("../src/core/pricing.js");
    const d = near(0, 0);
    expect(quoteFees({ storeLat: null, storeLng: null, dropoffLat: d.lat, dropoffLng: d.lng, estimatedGoodsAmount: 30_000 }, rules)).toMatchObject({ runnerFee: 7_500, distanceKm: 1.5, distanceAssumed: true });
  });

  it("tanpa tier terbuka → di luar batas terakhir memakai tier terakhir", async () => {
    const { tierFor } = await import("../src/core/pricing.js");
    expect(tierFor(9, rules.distanceTiers.slice(0, 2)).fee).toBe(9_000);
  });

  it("CASH hanya untuk belanja ≤ batas deposit", async () => {
    const { cashAllowed } = await import("../src/core/pricing.js");
    expect(cashAllowed(50_000, rules)).toBe(true);
    expect(cashAllowed(50_001, rules)).toBe(false);
  });

  it("validatePricing: urutkan tier, tolak isian tidak valid", async () => {
    const { validatePricing } = await import("../src/core/pricing.js");
    const v = validatePricing({ ...rules, distanceTiers: [{ maxKm: null, fee: 10_500 }, { maxKm: 3, fee: 9_000 }, { maxKm: 1.5, fee: 7_500 }], goodsSurcharges: [...rules.goodsSurcharges].reverse() });
    expect(v.distanceTiers.map((t) => t.maxKm)).toEqual([1.5, 3, null]);
    expect(v.goodsSurcharges.map((g) => g.above)).toEqual([50_000, 100_000]);
    expect(() => validatePricing({ ...rules, distanceTiers: [] })).toThrow(/Tarif tidak valid/);
    expect(() => validatePricing({ ...rules, distanceTiers: [{ maxKm: null, fee: 1 }, { maxKm: null, fee: 2 }] })).toThrow(/Hanya satu baris/);
    expect(() => validatePricing({ ...rules, distanceTiers: [{ maxKm: 2, fee: 1 }, { maxKm: 2, fee: 2 }] })).toThrow(/harus berbeda/);
    expect(() => validatePricing({ ...rules, platformFee: Number.NaN })).toThrow(/Tarif tidak valid/);
  });

  it("form admin → tarif (baris kosong diabaikan, km kosong = tier terbuka)", async () => {
    const { parsePricingForm } = await import("../src/admin/pricing.js");
    const { validatePricing } = await import("../src/core/pricing.js");
    const raw = parsePricingForm({ tk0: "1,5", tf0: "7500", tk1: "3", tf1: "9000", tk2: "", tf2: "10500", tk3: "", tf3: "", ga0: "50000", gs0: "1000", ga1: "", gs1: "", platformFee: "1500", cashMaxEstimate: "50000", defaultKm: "1.5", roadFactor: "1.3" });
    expect(validatePricing(raw)).toEqual({ ...rules, goodsSurcharges: [{ above: 50_000, surcharge: 1_000 }] });
  });
});
