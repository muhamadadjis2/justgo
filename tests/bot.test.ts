/** Simulasi percakapan Telegram end-to-end (Telegram API di-stub, handler bot asli). */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { prisma } from "../src/db.js";
import { config } from "../src/config.js";
import { handleUpdate } from "../src/channels/telegram/bot.js";
import { telegram } from "../src/channels/telegram/client.js";
import { driverAvailability } from "../src/core/dispatch.js";
import { adminCreateRunner } from "../src/core/users.js";
import { makeRunner, near, resetDb, runnerInput, useFakeNotifier } from "./helpers.js";
import type { TgMessage, TgUpdate } from "../src/channels/telegram/types.js";

type Sent = { method: string; params: Record<string, unknown> };
let sent: Sent[] = [];
let uid = 0;
const from = (id: number) => ({ id, is_bot: false, first_name: "Uji", last_name: "Coba" });

function msg(id: number, extra: Partial<TgMessage>): TgUpdate {
  return { update_id: ++uid, message: { message_id: uid, from: from(id), chat: { id, type: "private" }, date: Math.floor(Date.now() / 1000), ...extra } };
}
const text = (id: number, t: string) => handleUpdate(msg(id, { text: t }));
const tap = (id: number, data: string) =>
  handleUpdate({ update_id: ++uid, callback_query: { id: String(uid), from: from(id), data, message: { message_id: 1, chat: { id, type: "private" }, date: 0 } } });
const lastText = () => [...sent].reverse().find((s) => s.method === "sendMessage")?.params.text as string;
const answers = () => sent.filter((s) => s.method === "answerCallbackQuery").map((s) => s.params.text);
/** Callback data dari pesan bertombol terakhir. */
const lastButtons = () => {
  const m = [...sent].reverse().find((s) => (s.params.reply_markup as { inline_keyboard?: unknown })?.inline_keyboard);
  return ((m?.params.reply_markup as { inline_keyboard: { callback_data: string }[][] }).inline_keyboard ?? []).flat().map((b) => b.callback_data);
};

beforeEach(async () => {
  await resetDb();
  useFakeNotifier();
  sent = [];
  vi.spyOn(telegram, "call").mockImplementation(async (method: string, params: Record<string, unknown> = {}) => {
    sent.push({ method, params });
    return { message_id: sent.length } as never;
  });
  await driverAvailability(); // area default
});
afterEach(() => vi.restoreAllMocks());

describe("bot: driver tidak bisa daftar sendiri, hanya menautkan akun yang dibuat admin", () => {
  it("nomor belum didaftarkan admin → diarahkan ke admin, tidak ada akun/formulir yang dibuat", async () => {
    const id = 5001;
    await text(id, "/start");
    expect(lastButtons()).toEqual(["reg:c", "reg:r"]);
    await tap(id, "reg:r");
    await tap(id, "reg:agree");
    await handleUpdate(msg(id, { contact: { phone_number: "+6281299998888", first_name: "Uji", user_id: id } }));
    expect(lastText()).toMatch(/belum terdaftar sebagai driver/);
    expect(lastText()).toMatch(/hanya dilakukan oleh admin/);
    expect(await prisma.user.count()).toBe(0);
    expect(await prisma.conversationState.count({ where: { platformUserId: String(id) } })).toBe(0);
    // callback lama dari wizard daftar mandiri tidak lagi berlaku
    await tap(id, "ra:ok");
    expect(await prisma.user.count()).toBe(0);
  });

  it("nomor sudah didaftarkan admin → akun Telegram tertaut ke driver itu", async () => {
    const r = await adminCreateRunner(await runnerInput({ name: "Budi Santoso", phone: "081233334444", telegramPhone: "081299998888" }), 1);
    const id = 5003;
    await text(id, "/start");
    await tap(id, "reg:r");
    await tap(id, "reg:agree");
    await handleUpdate(msg(id, { contact: { phone_number: "+6281299998888", first_name: "Uji", user_id: id } }));
    expect(lastText()).toMatch(/berhasil ditautkan/);
    expect(lastText()).toMatch(/menunggu verifikasi/);
    expect((await prisma.userChannel.findFirstOrThrow({ where: { platformUserId: String(id) } })).userId).toBe(r.id);
  });

  it("kontak milik orang lain ditolak", async () => {
    const id = 5002;
    await text(id, "/start");
    await tap(id, "reg:r");
    await tap(id, "reg:agree");
    await handleUpdate(msg(id, { contact: { phone_number: "+6281200000000", first_name: "X", user_id: 999 } }));
    expect(lastText()).toMatch(/nomor milikmu sendiri/);
  });
});

describe("bot: customer — cek driver, pesan (alamat warung wajib), ulasan", () => {
  it("alur lengkap dengan langkah ringkas", async () => {
    const id = 6001;
    await text(id, "/start");
    await tap(id, "reg:c");
    await handleUpdate(msg(id, { contact: { phone_number: "081277776666", first_name: "Uji", user_id: id } }));
    expect(lastText()).toMatch(/Pendaftaran berhasil/);

    // cek driver: belum ada → ada 1 siap
    await text(id, "🛵 Cek Driver");
    expect(lastText()).toMatch(/belum ada driver online/);
    const runner = await makeRunner({ deposit: 30_000 });
    await tap(id, "go:check");
    expect(lastText()).toMatch(/1 driver siap/);

    // buat pesanan
    await text(id, "🛒 Buat Pesanan");
    expect(lastText()).toMatch(/1 driver siap/);
    await text(id, "Nasi ayam geprek 2 porsi");
    expect(lastText()).toMatch(/Beli di mana/);
    await text(id, "Warung Bu Siti"); // tanpa patokan → ditanya patokan
    expect(lastText()).toMatch(/Patokan warungnya/);
    await text(id, "depan Masjid Al-Furqon");
    expect(lastText()).toMatch(/Perkiraan harga/);
    await text(id, "Rp25.000");
    const drop = near(-300, 100);
    await handleUpdate(msg(id, { location: { latitude: drop.lat, longitude: drop.lng } }));
    expect(lastText()).toMatch(/Pilih pembayaran/);
    await text(id, "Gedung A lt. 2");
    await tap(id, "pay:c");
    expect(lastText()).toMatch(/Cek pesanan/);
    expect(lastText()).toMatch(/depan Masjid Al-Furqon/);
    const ok = lastButtons().find((d) => d.startsWith("ok:"))!;
    await tap(id, ok);
    const order = await prisma.order.findFirstOrThrow({ where: { customer: { channels: { some: { platformUserId: String(id) } } } } });
    expect(order).toMatchObject({ storeName: "Warung Bu Siti", storeAddress: "depan Masjid Al-Furqon", dropoffNote: "Gedung A lt. 2", paymentMethod: "CASH" });
    expect(await prisma.dispatchAttempt.count({ where: { orderId: order.id, runnerId: runner.id } })).toBe(1);

    // order selesai (disingkat) → ulasan wajib sebelum pesan lagi
    await prisma.order.update({ where: { id: order.id }, data: { status: "COMPLETED", runnerId: runner.id, completedAt: new Date() } });
    await text(id, "🛒 Buat Pesanan");
    expect(lastText()).toMatch(/beri ulasan/);
    expect(lastButtons()).toContain(`rt:d:${order.id}:5`);
    await tap(id, `rt:d:${order.id}:5`);
    await tap(id, `rt:a:${order.id}:5:3`);
    await text(id, "Ongkosnya agak mahal untuk jarak dekat");
    expect(lastText()).toMatch(/Terima kasih atas ulasanmu/);
    expect(await prisma.orderRating.findUniqueOrThrow({ where: { orderId: order.id } })).toMatchObject({ driverStars: 5, appStars: 3, feedback: "Ongkosnya agak mahal untuk jarak dekat" });
    expect(sent.some((s) => s.method === "editMessageReplyMarkup")).toBe(true);
    await text(id, "🛒 Buat Pesanan");
    expect(lastText()).toMatch(/Mau titip apa/);
  });

  it("warung dari link Google Maps & 'nama, patokan' sekali ketik", async () => {
    const id = 6002;
    await text(id, "/start");
    await tap(id, "reg:c");
    await text(id, "⏭ Lewati");
    await text(id, "🛒 Buat Pesanan");
    await text(id, "Kopi susu 1");
    const s = near(100, -100);
    await text(id, `Kopi Kenangan https://www.google.com/maps/place/x/@${s.lat},${s.lng},17z`);
    expect(lastText()).toMatch(/Perkiraan harga/);
    const st = await prisma.conversationState.findFirstOrThrow({ where: { platformUserId: String(id) } });
    expect(st.data).toMatchObject({ store: "Kopi Kenangan", storeLat: s.lat, storeLng: s.lng });

    await text(id, "❌ Batal");
    await text(id, "🛒 Buat Pesanan");
    await text(id, "Roti 2");
    await text(id, "Toko Roti Enak, samping Indomaret Gerlong");
    expect(lastText()).toMatch(/Perkiraan harga/);
  });

  it("CASH tanpa nomor HP → diminta bagikan kontak dulu", async () => {
    const id = 6003;
    await text(id, "/start");
    await tap(id, "reg:c");
    await text(id, "⏭ Lewati");
    await text(id, "🛒 Buat Pesanan");
    await text(id, "Es teh 2");
    await text(id, "Warung Teh, depan kampus");
    await text(id, "10000");
    const drop = near(-300, 100);
    await handleUpdate(msg(id, { location: { latitude: drop.lat, longitude: drop.lng } }));
    await tap(id, "pay:c");
    expect(lastText()).toMatch(/butuh <b>nomor HP/);
    await handleUpdate(msg(id, { contact: { phone_number: "081255554444", first_name: "Uji", user_id: id } }));
    expect(lastText()).toMatch(/Cek pesanan/);
  });

  it("/myid membalas chat id; /admin hanya untuk chat admin", async () => {
    await text(7001, "/myid");
    expect(lastText()).toMatch(/7001/);
    await text(7001, "/admin");
    expect(lastText()).not.toMatch(/Ringkasan JustGO/);
    expect(answers()).toEqual([]);
  });
});

describe("bot: mode maintenance", () => {
  afterEach(() => {
    (config as { MAINTENANCE_MODE: boolean }).MAINTENANCE_MODE = false;
    config.ADMIN_TELEGRAM_CHAT_IDS.length = 0;
  });

  it("customer & driver dibalas pesan maintenance tanpa diproses; chat admin tetap dilayani", async () => {
    (config as { MAINTENANCE_MODE: boolean }).MAINTENANCE_MODE = true;
    config.ADMIN_TELEGRAM_CHAT_IDS.push("7001");
    const runner = await makeRunner();
    const runnerTg = Number((await prisma.userChannel.findFirstOrThrow({ where: { userId: runner.id } })).platformUserId);

    await text(6001, "/start");
    expect(lastText()).toMatch(/sedang maintenance/);
    expect([...sent].reverse().find((x) => x.method === "sendMessage")?.params.reply_markup).toBeUndefined();
    expect(await prisma.user.count()).toBe(1); // hanya runner dari makeRunner: /start tidak mendaftarkan user

    await text(runnerTg, "🟢 ON DUTY");
    expect(lastText()).toMatch(/sedang maintenance/);
    await tap(runnerTg, "of:ac:1");
    expect(answers().at(-1)).toMatch(/maintenance/);

    // edit live location: diam (tidak membanjiri chat) dan tidak diproses
    const before = sent.length;
    await handleUpdate({ update_id: ++uid, edited_message: { message_id: 1, from: from(runnerTg), chat: { id: runnerTg, type: "private" }, date: 0, edit_date: 1, location: { latitude: near(0).lat, longitude: near(0).lng } } });
    expect(sent.length).toBe(before);

    await text(7001, "/myid");
    expect(lastText()).toMatch(/Chat ID kamu/);
  });
});
