/**
 * Alur percakapan Telegram (satu bot untuk Customer & Runner, menu berbasis role).
 * Identitas = telegram user id (from.id), tujuan pesan = chat.id. Username tidak dipakai.
 */
import { randomUUID } from "node:crypto";
import { config } from "../../config.js";
import { prisma } from "../../db.js";
import { DomainError } from "../../lib/errors.js";
import { esc, parseRupiah, rupiah } from "../../lib/format.js";
import { activeZones, parseLatLng, resolveOrderZone, zoneNames, zonesForPoint } from "../../core/zones.js";
import {
  findUserByChannel,
  linkRunnerAccount,
  normalizePhone,
  pendingRunnerFor,
  registerUser,
  setVerifiedPhone,
  switchCustomerToRunner,
  type UserWithRunner,
} from "../../core/users.js";
import {
  createOrder,
  cancelByCustomer,
  uploadReceipt,
  startDelivery,
  submitDeliveryProof,
  customerConfirmReceived,
  decidePrice,
  feesFor,
  retryCapture,
  reportProblem,
  orderPanelFor,
  type OrderDraft,
} from "../../core/orders.js";
import { acceptOffer, rejectOffer, setDuty, offerNext, driverAvailability } from "../../core/dispatch.js";
import { handleRunnerLocation } from "../../core/tracking.js";
import { activeChatOrder, relayPhoto, relayText } from "../../core/relay.js";
import { createTopup, attachTopupProof, paymentDestinationText } from "../../core/topups.js";
import { cutoffText, feeText, lastPayoutAccount, payoutQuote, requestPayout, runnerBalances, transferEarningsToDeposit } from "../../core/runners.js";
import { FEEDBACK_CHIPS, appRatingButtons, feedbackButtons, pendingRatingOrder, ratingButtons, submitRating } from "../../core/ratings.js";
import { adminSummaryText, isAdminChat } from "../../core/ops.js";
import { available, ensureWallet } from "../../core/wallet.js";
import { cashAllowed } from "../../core/pricing.js";
import { getPricing } from "../../core/tariff.js";
import { getOps, getReferralSettings } from "../../core/settings.js";
import { attachCustomerReferral, normalizeCode, referralCodeFor, referralStats } from "../../core/referrals.js";
import { QUICK_REPLIES, STATUS_LABEL, payLabel, storeLines } from "../../core/views.js";
import { telegram } from "./client.js";
import { inlineKeyboard } from "./notifier.js";
import { clearState, getState, setState, type ConvState } from "./state.js";
import type { TgCallbackQuery, TgMessage, TgUpdate } from "./types.js";

// ------------------------------------------------------------------ keyboards

const M = {
  order: "🛒 Buat Pesanan",
  check: "🛵 Cek Driver",
  myOrders: "📦 Pesanan Saya",
  balance: "💳 Saldo & Top-up",
  help: "❓ Bantuan",
  on: "🟢 ON DUTY",
  off: "🔴 OFF DUTY",
  loc: "📍 Kirim Lokasi",
  active: "📦 Order Aktif",
  runnerBalance: "💰 Saldo & Deposit",
  refer: "🎁 Ajak Teman",
  cancel: "❌ Batal",
  skip: "⏭ Lewati",
  all: "Semua",
  sendLoc: "📍 Kirim lokasi saya sekarang",
  lastDrop: "🔁 Antar ke titik terakhir",
} as const;
const MENU_LABELS = new Set<string>([M.order, M.check, M.myOrders, M.balance, M.help, M.on, M.off, M.active, M.runnerBalance, M.refer]);

const CUSTOMER_MENU = {
  keyboard: [[{ text: M.order }, { text: M.check }], [{ text: M.myOrders }, { text: M.balance }], [{ text: M.refer }, { text: M.help }]],
  resize_keyboard: true,
  is_persistent: true,
};
const RUNNER_MENU = {
  keyboard: [
    [{ text: M.on }, { text: M.off }],
    [{ text: M.loc, request_location: true }, { text: M.active }],
    [{ text: M.runnerBalance }, { text: M.refer }],
    [{ text: M.help }],
  ],
  resize_keyboard: true,
  is_persistent: true,
};
const CANCEL_KB = { keyboard: [[{ text: M.cancel }]], resize_keyboard: true };
const EST_KB = { keyboard: [[{ text: "Rp15.000" }, { text: "Rp25.000" }, { text: "Rp50.000" }], [{ text: M.cancel }]], resize_keyboard: true };
const dropKb = (hasLast: boolean) => ({
  keyboard: [[{ text: M.sendLoc, request_location: true }], ...(hasLast ? [[{ text: M.lastDrop }]] : []), [{ text: M.cancel }]],
  resize_keyboard: true,
  one_time_keyboard: true,
});
const contactKb = (skippable: boolean, label = "📱 Bagikan Nomor HP") => ({
  keyboard: [[{ text: label, request_contact: true }], ...(skippable ? [[{ text: M.skip }]] : []), [{ text: M.cancel }]],
  resize_keyboard: true,
  one_time_keyboard: true,
});

const menuFor = (u: { role: string } | null) => (u?.role === "RUNNER" ? RUNNER_MENU : CUSTOMER_MENU);

async function reply(chatId: number | string, text: string, reply_markup?: unknown) {
  await telegram.call("sendMessage", { chat_id: chatId, text, parse_mode: "HTML", link_preview_options: { is_disabled: true }, reply_markup });
}
const buttons = (rows: { text: string; data: string }[][]) => inlineKeyboard({ text: "", buttons: rows });

const stripHtml = (s: string) => s.replace(/<[^>]+>/g, "");

// ------------------------------------------------------------------ entry

export const MAINTENANCE_TEXT =
  "🛠️ <b>JustGO sedang maintenance.</b>\nLayanan pesan antar & driver dihentikan sementara. Order yang sedang berjalan aman dan akan dilanjutkan setelah selesai. Coba lagi nanti ya 🙏";

/** Mode maintenance: hanya chat admin yang dilayani; customer & driver mendapat pesan maintenance. */
async function maintenanceBlock(u: TgUpdate): Promise<boolean> {
  if (!config.MAINTENANCE_MODE) return false;
  const q = u.callback_query;
  if (q) {
    if (isAdminChat(q.from.id)) return false;
    await telegram.call("answerCallbackQuery", { callback_query_id: q.id, text: "🛠️ JustGO sedang maintenance. Coba lagi nanti.", show_alert: true }).catch(() => {});
    return true;
  }
  const m = u.message ?? u.edited_message;
  if (!m || m.chat.type !== "private" || !m.from || m.from.is_bot) return true;
  if (isAdminChat(m.chat.id)) return false;
  if (u.message) await reply(m.chat.id, MAINTENANCE_TEXT).catch(() => {}); // edit live location: diam saja
  return true;
}

export async function handleUpdate(u: TgUpdate): Promise<void> {
  if (await maintenanceBlock(u)) return;
  if (u.callback_query) return onCallback(u.callback_query);
  const m = u.message ?? u.edited_message;
  if (!m || m.chat.type !== "private" || !m.from || m.from.is_bot) return;
  try {
    if (u.edited_message) {
      if (m.location) await onEditedLocation(m);
      return;
    }
    await onMessage(m);
  } catch (e) {
    if (e instanceof DomainError) return reply(m.chat.id, "⚠️ " + e.message);
    console.error("[bot] error:", e);
    await reply(m.chat.id, "Maaf, terjadi kesalahan. Coba lagi sebentar lagi ya.").catch(() => {});
  }
}

async function onEditedLocation(m: TgMessage) {
  const user = await findUserByChannel("TELEGRAM", String(m.from!.id));
  if (!user || user.role !== "RUNNER" || user.status !== "ACTIVE" || !m.location) return;
  const r = await handleRunnerLocation(user.id, {
    lat: m.location.latitude,
    lng: m.location.longitude,
    accuracyM: m.location.horizontal_accuracy,
    heading: m.location.heading,
    livePeriod: m.location.live_period,
    isEdit: true,
    at: new Date((m.edit_date ?? m.date) * 1000),
  });
  if (r) await reply(m.chat.id, r);
}

async function onMessage(m: TgMessage) {
  const pid = String(m.from!.id);
  const chatId = m.chat.id;
  const text = m.text?.trim() ?? "";

  // Perintah utilitas admin (tidak butuh akun customer/runner).
  if (text === "/myid") return reply(chatId, `🆔 Chat ID kamu: <code>${chatId}</code>\nIsi ke ADMIN_TELEGRAM_CHAT_IDS agar akun ini menerima notifikasi admin.`);
  if ((text === "/admin" || text === "/ringkasan") && isAdminChat(chatId)) return reply(chatId, await adminSummaryText());

  const user = await findUserByChannel("TELEGRAM", pid);
  if (text === "/start" || text.startsWith("/start ")) return onStart(chatId, pid, user, text.slice(7).trim());
  if (text === "/batal" || text === M.cancel) {
    await clearState(pid);
    return reply(chatId, "Dibatalkan.", user ? menuFor(user) : { remove_keyboard: true });
  }
  if (!user) return onRegistrationMessage(m, pid);
  if (user.status !== "ACTIVE") return reply(chatId, "Akun kamu sedang dinonaktifkan. Hubungi admin.");

  let st = await getState(pid);
  if (st && MENU_LABELS.has(text)) {
    await clearState(pid); // tombol menu menghentikan alur yang setengah jalan
    st = null;
  }
  if (m.location || m.venue) return onLocationMessage(m, user, st);
  // Verifikasi nomor HP kapan saja (customer): /nomor → tombol kontak → kontak milik sendiri.
  if (user.role === "CUSTOMER" && !st) {
    if (text === "/nomor") return reply(chatId, "📱 Tekan tombol di bawah untuk membagikan nomor HP kamu (tidak dibagikan ke driver).", contactKb(false));
    if (m.contact) {
      if (m.contact.user_id !== m.from!.id) return reply(chatId, "Bagikan nomor milikmu sendiri lewat tombol 📱 ya.", CUSTOMER_MENU);
      await setVerifiedPhone(user.id, "TELEGRAM", pid, m.contact.phone_number);
      return reply(chatId, "✅ Nomor HP terverifikasi.", CUSTOMER_MENU);
    }
  }
  if (st && (await onStateMessage(m, user, st))) return;

  if (text === "/help" || text === M.help) return help(chatId, user);
  if (text === M.refer || text === "/referral") return referralMenu(chatId, user);
  if (user.role === "CUSTOMER") {
    if (text === M.order) return startOrder(chatId, pid, user);
    if (text === M.check) return checkDrivers(chatId);
    if (text === M.myOrders) return myOrders(chatId, user);
    if (text === M.balance) return customerBalance(chatId, user);
  } else {
    if (text === M.on) return duty(chatId, user, true);
    if (text === M.off) return duty(chatId, user, false);
    if (text === M.active) return runnerActive(chatId, user);
    if (text === M.runnerBalance) return runnerBalance(chatId, user);
  }

  // Chat relay selama order aktif.
  const order = await activeChatOrder(user.id, user.role);
  if (order) {
    const photo = photoOf(m);
    const note = photo
      ? await relayPhoto(order, user.role, photo, m.caption)
      : text && !text.startsWith("/")
        ? await relayText(order, user.role, text)
        : "Pesan jenis ini tidak diteruskan.";
    if (note) await reply(chatId, note);
    return;
  }
  return reply(chatId, "Pilih menu di bawah ya 👇", menuFor(user));
}

function photoOf(m: TgMessage): string | null {
  if (m.photo?.length) return m.photo[m.photo.length - 1]!.file_id;
  if (m.document && /^image\/(jpeg|png|webp)$/.test(m.document.mime_type ?? "") && (m.document.file_size ?? 0) <= 10 * 1024 * 1024)
    return m.document.file_id;
  return null;
}

// ------------------------------------------------------------------ registrasi
// Customer daftar sendiri. Driver TIDAK bisa daftar di bot: admin mendaftarkan driver di dashboard,
// lalu driver hanya menautkan akun Telegram-nya dengan membagikan kontak bernomor sama.

const DRIVER_BY_ADMIN =
  "🛵 Pendaftaran driver JustGO <b>hanya dilakukan oleh admin</b> (dengan verifikasi KTP &amp; foto diri). Hubungi admin JustGO untuk mendaftar. Setelah didaftarkan, buka /start lalu pilih <b>Saya Driver</b>.";

async function onStart(chatId: number, pid: string, user: UserWithRunner | null, payload = "") {
  await clearState(pid);
  const ref = /^[A-Za-z0-9]{4,16}$/.test(payload) ? normalizeCode(payload) : null;
  if (user) {
    await reply(chatId, `Halo lagi, <b>${esc(user.name)}</b>! 👋${ref ? "\n<i>Kode referral hanya berlaku untuk akun baru.</i>" : ""}`, menuFor(user));
    if (user.role === "CUSTOMER" && (await pendingRunnerFor("TELEGRAM", pid)))
      await reply(
        chatId,
        "🛵 Nomormu sudah didaftarkan admin sebagai <b>runner</b>. Mau pindahkan akun Telegram ini ke akun runner?",
        buttons([[{ text: "🛵 Aktifkan akun runner", data: "reg:switch" }]]),
      );
    return;
  }
  await setState(pid, "REG_ROLE", ref ? { ref } : {});
  await reply(
    chatId,
    `👋 Selamat datang di <b>JustGO</b> — jasa titip belanja &amp; antar makanan di sekitarmu.${ref ? "\n🎁 Kamu diundang temanmu: daftar sebagai customer untuk dapat bonus saldo setelah order pertama." : ""}\n\nPilih salah satu:`,
    buttons([[{ text: "🛍️ Daftar sebagai Customer", data: "reg:c" }], [{ text: "🛵 Saya Driver (sudah didaftarkan admin)", data: "reg:r" }]]),
  );
}

const runnerTerms = (platformFee: number) => [
  "📜 <b>Syarat Runner JustGO</b>",
  "1. Akun runner dibuat oleh admin JustGO dan aktif setelah diverifikasi admin.",
  "2. Wajib membagikan <b>Live Location</b> ke bot selama order berjalan (sejak ACCEPT sampai selesai).",
  "3. Wajib kirim <b>foto serah terima</b> saat barang diberikan ke customer.",
  `4. Order <b>CASH</b>: kamu talangi belanja &amp; terima tunai dari customer. Potongan aplikasi (saat ini ${rupiah(platformFee)} per order) diambil dari deposit, jadi order CASH hanya ditawarkan bila deposit cukup.`,
  "5. Order <b>Deposit</b>: tanpa deposit. Belanja + ongkos masuk saldo pendapatan &amp; bisa ditarik.",
  "6. Komunikasi dengan customer hanya lewat bot. Dilarang meminta/membagikan nomor HP.",
].join("\n");

/** Customer yang nomornya didaftarkan admin sebagai runner: setujui syarat → akun Telegram pindah ke akun runner. */
async function onSwitchToRunner(chatId: number, pid: string, data: string): Promise<string | undefined> {
  if (data === "reg:switch") {
    if (!(await pendingRunnerFor("TELEGRAM", pid))) return "Tidak ada akun runner untuk nomormu.";
    await reply(
      chatId,
      runnerTerms((await getPricing()).platformFee) + "\n\n⚠️ Setelah beralih, akun Telegram ini menjadi akun <b>runner</b> dan menu customer tidak tersedia lagi di akun ini.",
      buttons([[{ text: "✅ Setuju & aktifkan runner", data: "reg:switchok" }]]),
    );
    return undefined;
  }
  await clearState(pid);
  const runner = await switchCustomerToRunner({ platform: "TELEGRAM", platformUserId: pid });
  const verified = runner.runner?.verification === "VERIFIED";
  await reply(
    chatId,
    `✅ Akun Telegram ini sekarang akun runner <b>${esc(runner.name)}</b>.\n` +
      (verified ? "Tekan 🟢 <b>ON DUTY</b> lalu kirim lokasi untuk mulai menerima order." : "Akunmu masih menunggu verifikasi admin. Kamu akan dapat notifikasi di sini."),
    RUNNER_MENU,
  );
  return "Akun runner aktif!";
}

async function onRegistrationCallback(chatId: number, pid: string, data: string): Promise<string | undefined> {
  if (data === "reg:c") {
    const ref = (await getState(pid))?.data.ref;
    await setState(pid, "REG_CONTACT", typeof ref === "string" ? { ref } : {});
    await reply(chatId, "📱 Bagikan nomor HP kamu (disarankan — <b>wajib untuk bayar CASH</b>). Nomor tidak dibagikan ke runner.", contactKb(true));
    return undefined;
  }
  if (data === "reg:r") {
    await setState(pid, "REG_RUNNER_TERMS");
    await reply(chatId, runnerTerms((await getPricing()).platformFee), buttons([[{ text: "✅ Saya setuju", data: "reg:agree" }]]));
    return undefined;
  }
  if (data === "reg:agree") {
    await setState(pid, "REG_RUNNER_CONTACT");
    await reply(
      chatId,
      "📱 Tekan tombol di bawah untuk membagikan <b>nomor Telegram</b> kamu. Nomornya harus sama dengan yang didaftarkan admin.",
      contactKb(false, "📱 Bagikan Nomor Telegram"),
    );
    return undefined;
  }
  return "Tombol ini sudah tidak berlaku. Ketik /start.";
}

async function onRegistrationMessage(m: TgMessage, pid: string) {
  const st = await getState(pid);
  const chatId = m.chat.id;
  const text = m.text?.trim() ?? "";
  const ownContact = m.contact && m.contact.user_id === m.from!.id ? m.contact : null;
  if (m.contact && !ownContact) return reply(chatId, "Bagikan nomor milikmu sendiri lewat tombol 📱 ya.");

  switch (st?.state) {
    case "REG_RUNNER_CONTACT": {
      if (!ownContact) return reply(chatId, "Tekan tombol 📱 <b>Bagikan Nomor Telegram</b> di bawah.", contactKb(false, "📱 Bagikan Nomor Telegram"));
      try {
        const runner = await linkRunnerAccount({ platform: "TELEGRAM", platformUserId: pid, platformChatId: String(chatId), phone: ownContact.phone_number, username: m.from!.username });
        await clearState(pid);
        const verified = runner.runner?.verification === "VERIFIED";
        return reply(
          chatId,
          `✅ Akun runner <b>${esc(runner.name)}</b> berhasil ditautkan.\n` +
            (verified ? "Tekan 🟢 <b>ON DUTY</b> lalu kirim lokasi untuk mulai menerima order." : "Akunmu masih menunggu verifikasi admin. Kamu akan dapat notifikasi di sini."),
          RUNNER_MENU,
        );
      } catch (e) {
        if (!(e instanceof DomainError)) throw e;
        await clearState(pid);
        return reply(chatId, e.code === "RUNNER_NOT_FOUND" ? `⚠️ Nomor ini belum terdaftar sebagai driver.\n\n${DRIVER_BY_ADMIN}` : `⚠️ ${e.message}`, {
          remove_keyboard: true,
        });
      }
    }
    case "REG_CONTACT": {
      if (!ownContact && text !== M.skip) return reply(chatId, "Tekan tombol 📱 <b>Bagikan Nomor HP</b>, atau Lewati.", contactKb(true));
      const name = [m.from!.first_name, m.from!.last_name].filter(Boolean).join(" ").trim() || "Pengguna";
      const phone = ownContact ? (normalizePhone(ownContact.phone_number) ?? ownContact.phone_number.replace(/[^\d+]/g, "").slice(0, 20)) : null;
      const user = await registerUser({
        platform: "TELEGRAM",
        platformUserId: pid,
        platformChatId: String(chatId),
        role: "CUSTOMER",
        name,
        phone,
        phoneVerified: phone != null,
        username: m.from!.username,
      });
      await clearState(pid);
      const joined = await attachCustomerReferral(user.id, typeof st.data.ref === "string" ? st.data.ref : null);
      const bonusLine = joined
        ? `\n\n🎁 Kamu diundang oleh <b>${esc(joined.referrerName)}</b>. Selesaikan order pertama (belanja min. ${rupiah(joined.settings.customerMinGoods)}) dengan nomor HP terverifikasi untuk dapat saldo <b>${rupiah(joined.settings.customerRefereeBonus)}</b>.`
        : "";
      return reply(chatId, `🎉 Pendaftaran berhasil, <b>${esc(user.name)}</b>! Tekan 🛒 <b>Buat Pesanan</b> untuk mulai titip, atau 🛵 <b>Cek Driver</b> untuk melihat driver yang siap.${bonusLine}`, CUSTOMER_MENU);
    }
  }
  return reply(chatId, "Ketik /start untuk mendaftar.");
}

// ------------------------------------------------------------------ customer: cek driver

async function availabilityText(): Promise<{ text: string; ready: number }> {
  const zones = await driverAvailability();
  const ready = zones.reduce((s, z) => s + z.ready, 0);
  const lines = zones.map((z) =>
    z.ready > 0
      ? `• <b>${esc(z.name)}</b>: 🟢 ${z.ready} driver siap${z.busy ? ` · 🔵 ${z.busy} sedang mengantar` : ""}`
      : z.busy > 0
        ? `• <b>${esc(z.name)}</b>: 🔵 ${z.busy} driver sedang mengantar (antre)`
        : `• <b>${esc(z.name)}</b>: 🔴 belum ada driver online`,
  );
  return { text: lines.join("\n") || "Belum ada area layanan.", ready };
}

async function checkDrivers(chatId: number) {
  const a = await availabilityText();
  await reply(
    chatId,
    `🛵 <b>Driver saat ini</b>\n${a.text}\n\n` +
      (a.ready > 0
        ? "Pesan sekarang supaya langsung ditawarkan ke driver terdekat."
        : `Belum ada driver yang siap. Kamu tetap bisa memesan — kami carikan selama ${config.NO_RUNNER_AUTO_CANCEL_MINUTES} menit.`),
    buttons([[{ text: "🛒 Buat Pesanan", data: "go:order" }, { text: "🔄 Cek lagi", data: "go:check" }]]),
  );
}

// ------------------------------------------------------------------ customer: buat pesanan

async function startOrder(chatId: number, pid: string, user: UserWithRunner) {
  const panel = await orderPanelFor(user.id, "CUSTOMER");
  if (panel) return reply(chatId, "Kamu masih punya order aktif:\n\n" + panel.text, inlineKeyboard(panel));
  const unrated = await pendingRatingOrder(user.id);
  if (unrated)
    return reply(
      chatId,
      `⭐ Sebelum pesan lagi, beri ulasan untuk order <b>#${esc(unrated.code)}</b> ya.\n<b>Bagaimana driver kamu?</b> (1 = buruk, 5 = sangat baik)`,
      buttons(ratingButtons(unrated.id)),
    );
  const a = await availabilityText();
  await setState(pid, "O_ITEM", {});
  await reply(
    chatId,
    (a.ready > 0
      ? `🟢 ${a.ready} driver siap.\n`
      : `🔴 Belum ada driver online, tetap bisa pesan.\n`) +
      "🛒 <b>Mau titip apa?</b> Contoh: <i>Nasi ayam geprek 2 porsi, level 3</i>",
    CANCEL_KB,
  );
}

const STORE_PROMPT =
  "🏪 <b>Beli di mana?</b> Kirim lokasi warung (📎 → Lokasi), link Google Maps, atau ketik <i>nama warung, patokan</i>.\n" +
  "Lokasi warung membuat ongkir lebih akurat.";

async function askEstimate(chatId: number, pid: string, d: Record<string, unknown>, prefix = "") {
  await setState(pid, "O_EST", d);
  await reply(chatId, prefix + "💰 <b>Perkiraan harga barang?</b> Pilih atau ketik (mis. 30rb).", EST_KB);
}

/** Titik antar order selesai terakhir (untuk tombol "antar ke titik terakhir"). */
async function lastDropoff(customerId: number) {
  return prisma.order.findFirst({
    where: { customerId, status: "COMPLETED" },
    orderBy: { createdAt: "desc" },
    select: { dropoffLat: true, dropoffLng: true, dropoffNote: true },
  });
}

async function storeOutsideZone(p: { lat: number; lng: number }) {
  const zones = await activeZones();
  return zonesForPoint(zones, p).length ? null : zoneNames(zones);
}

const km = (n: number) => String(n).replace(".", ",");

async function askPayment(chatId: number, user: UserWithRunner, d: Record<string, unknown>) {
  const w = await ensureWallet(prisma, user.id, "CUSTOMER_DEPOSIT");
  const goods = Number(d.est);
  const rules = await getPricing();
  const q = feesFor(draftFrom(d, "CUSTOMER_DEPOSIT"), rules);
  const cashOk = cashAllowed(goods, rules);
  const rows = [
    ...(cashOk ? [[{ text: "💵 Bayar CASH saat barang tiba", data: "pay:c" }]] : []),
    [{ text: `💳 Potong Saldo (tersedia ${rupiah(available(w))})`, data: "pay:d" }],
  ];
  await reply(
    chatId,
    [
      `💰 Belanja ±${rupiah(goods)} + ongkir ${rupiah(q.ongkir)}${q.distanceAssumed ? "" : ` (±${km(q.distanceKm)} km)`} = <b>${rupiah(goods + q.ongkir)}</b>`,
      cashOk ? null : `💳 Belanja di atas ${rupiah(rules.cashMaxEstimate)} wajib bayar pakai saldo deposit.`,
      d.note ? `📝 ${esc(d.note)}` : "📝 <i>Boleh ketik patokan antar, mis. Gedung A lt. 2</i>",
      "Pilih pembayaran 👇",
    ]
      .filter((x) => x !== null)
      .join("\n"),
    buttons(rows),
  );
}

function draftFrom(d: Record<string, unknown>, pay: "CASH" | "CUSTOMER_DEPOSIT"): OrderDraft {
  return {
    itemDescription: String(d.item ?? ""),
    storeName: String(d.store ?? ""),
    storeAddress: typeof d.storeAddr === "string" ? d.storeAddr : null,
    storeLat: typeof d.storeLat === "number" ? d.storeLat : null,
    storeLng: typeof d.storeLng === "number" ? d.storeLng : null,
    estimatedGoodsAmount: Number(d.est),
    dropoffLat: Number(d.dropLat),
    dropoffLng: Number(d.dropLng),
    dropoffNote: typeof d.note === "string" ? d.note : null,
    paymentMethod: pay,
  };
}

/** Titik antar dipilih → cek area → langsung ke pembayaran (patokan diketik di langkah pembayaran). */
async function setDropoff(chatId: number, pid: string, user: UserWithRunner, st: ConvState, p: { lat: number; lng: number }, note?: string | null) {
  const zones = await activeZones();
  if (!zonesForPoint(zones, p).length)
    return reply(chatId, `⚠️ Titik antar di luar area layanan (${esc(zoneNames(zones))}). Pilih titik lain.`, dropKb(!!st.data.hasLast));
  const store = typeof st.data.storeLat === "number" && typeof st.data.storeLng === "number" ? { lat: st.data.storeLat, lng: st.data.storeLng } : null;
  if (!resolveOrderZone(zones, p, store))
    return reply(chatId, "⚠️ Warung dan titik antar harus berada di area layanan yang sama. Pilih titik lain.", dropKb(!!st.data.hasLast));
  const d = { ...st.data, dropLat: p.lat, dropLng: p.lng, note: note ?? st.data.note ?? null };
  await setState(pid, "O_PAY", d);
  await askPayment(chatId, user, d);
}

async function onLocationMessage(m: TgMessage, user: UserWithRunner, st: ConvState | null) {
  const loc = m.location ?? m.venue?.location;
  if (!loc) return;
  const chatId = m.chat.id;
  if (user.role === "RUNNER") {
    const r = await handleRunnerLocation(user.id, {
      lat: loc.latitude,
      lng: loc.longitude,
      accuracyM: loc.horizontal_accuracy,
      heading: loc.heading,
      livePeriod: loc.live_period,
      isEdit: false,
      at: new Date(m.date * 1000),
    });
    if (r) await reply(chatId, r, RUNNER_MENU);
    return;
  }
  const p = { lat: loc.latitude, lng: loc.longitude };
  const pid = String(m.from!.id);
  if (st?.state === "O_STORE" || st?.state === "O_STORE_ADDR" || st?.state === "O_STORE_NAME") {
    const outside = await storeOutsideZone(p);
    if (outside) return reply(chatId, `⚠️ Lokasi warung di luar area layanan (${esc(outside)}). Pilih warung lain.`);
    const venueName = m.venue?.title?.trim().slice(0, 120);
    const d = {
      ...st.data,
      storeLat: p.lat,
      storeLng: p.lng,
      store: st.data.store ?? venueName ?? null,
      storeAddr: m.venue?.address?.trim().slice(0, 255) || st.data.storeAddr || null,
    };
    if (!d.store) {
      await setState(pid, "O_STORE_NAME", d);
      return reply(chatId, "📍 <b>Nama warungnya apa?</b>", CANCEL_KB);
    }
    return askEstimate(chatId, pid, d, `📍 <b>${esc(d.store)}</b>\n`);
  }
  // Di langkah pembayaran, lokasi baru = ganti titik antar.
  if (st?.state === "O_DROP" || st?.state === "O_PAY" || st?.state === "O_CONFIRM") return setDropoff(chatId, pid, user, st, p);
  return reply(chatId, "Lokasi hanya dipakai saat membuat pesanan. Tekan 🛒 Buat Pesanan dulu ya.");
}

/** Teks langkah "Beli di mana?": link Maps, "nama, patokan", atau nama saja (lalu ditanya patokannya). */
async function onStoreText(chatId: number, pid: string, d: Record<string, unknown>, text: string) {
  if (!text || text.length > 300) return reply(chatId, STORE_PROMPT);
  const url = text.match(/https?:\/\/\S+/i)?.[0];
  if (url) {
    if (url.length > 255) return reply(chatId, "Link terlalu panjang. Bagikan lokasi lewat 📎 → Lokasi saja ya.");
    const rest = text.replace(url, "").replace(/^[\s,.-]+|[\s,.-]+$/g, "").slice(0, 120);
    let decoded = url;
    try {
      decoded = decodeURIComponent(url);
    } catch {
      /* link tidak valid: pakai apa adanya */
    }
    const c = parseLatLng(decoded);
    if (c) {
      const outside = await storeOutsideZone(c);
      if (outside) return reply(chatId, `⚠️ Lokasi warung di luar area layanan (${esc(outside)}). Pilih warung lain.`);
    }
    const next = { ...d, storeAddr: url, ...(c ? { storeLat: c.lat, storeLng: c.lng } : {}), ...(rest.length >= 3 ? { store: rest } : {}) };
    if (rest.length < 3) {
      await setState(pid, "O_STORE_NAME", next);
      return reply(chatId, "🔗 <b>Nama warungnya apa?</b>", CANCEL_KB);
    }
    return askEstimate(chatId, pid, next);
  }
  const [name, ...restParts] = text.split(/\s*(?:,|\n| - )\s*/);
  const addr = restParts.join(", ").trim();
  if (name && name.length >= 3 && addr.length >= 5) return askEstimate(chatId, pid, { ...d, store: name.slice(0, 120), storeAddr: addr.slice(0, 255) });
  await setState(pid, "O_STORE_ADDR", { ...d, store: text.slice(0, 120) });
  return reply(
    chatId,
    "📍 <b>Patokan warungnya?</b> Mis. <i>depan gerbang belakang</i>, atau kirim lokasi (📎 → Lokasi).",
    CANCEL_KB,
  );
}

/** Return true bila pesan ditangani oleh state percakapan aktif. */
async function onStateMessage(m: TgMessage, user: UserWithRunner, st: ConvState): Promise<boolean> {
  const chatId = m.chat.id;
  const pid = String(m.from!.id);
  const text = m.text?.trim() ?? "";
  const d = st.data;

  switch (st.state) {
    case "O_ITEM":
      if (!text || text.length > 500) return void (await reply(chatId, "Tulis barang yang mau dititip (maks 500 karakter).")), true;
      await setState(pid, "O_STORE", { item: text });
      await reply(chatId, STORE_PROMPT, CANCEL_KB);
      return true;
    case "O_STORE":
      await onStoreText(chatId, pid, d, text);
      return true;
    case "O_STORE_NAME":
      if (text.length < 2 || text.length > 120) return void (await reply(chatId, "Tulis nama warung (maks 120 karakter).")), true;
      await askEstimate(chatId, pid, { ...d, store: text });
      return true;
    case "O_STORE_ADDR":
      if (text.length < 5 || text.length > 255)
        return void (await reply(chatId, "Tulis patokan yang jelas (min. 5 karakter), atau kirim lokasi lewat 📎 → Lokasi.")), true;
      await askEstimate(chatId, pid, { ...d, storeAddr: text });
      return true;
    case "O_EST": {
      const n = parseRupiah(text);
      if (!n || n < 1_000 || n > config.MAX_ESTIMATE)
        return void (await reply(chatId, `Masukkan angka ${rupiah(1_000)}–${rupiah(config.MAX_ESTIMATE)}. Contoh: 30000`, EST_KB)), true;
      const last = await lastDropoff(user.id);
      await setState(pid, "O_DROP", { ...d, est: n, hasLast: !!last });
      await reply(
        chatId,
        "📍 <b>Antar ke mana?</b> Tekan tombol di bawah, atau 📎 → Lokasi untuk titik lain.",
        dropKb(!!last),
      );
      return true;
    }
    case "O_DROP": {
      if (text === M.lastDrop) {
        const last = await lastDropoff(user.id);
        if (last) return void (await setDropoff(chatId, pid, user, st, { lat: last.dropoffLat, lng: last.dropoffLng }, last.dropoffNote)), true;
      }
      await reply(chatId, "Kirim titik antar lewat tombol 📍 di bawah ya.", dropKb(!!d.hasLast));
      return true;
    }
    case "O_PAY":
    case "O_CONFIRM": {
      // Teks di langkah pembayaran = patokan titik antar. Tombol dikirim ulang supaya tidak buntu.
      const { pay: _pay, nonce: _nonce, ...rest } = d;
      if (text === M.lastDrop) {
        const last = await lastDropoff(user.id);
        if (last) return void (await setDropoff(chatId, pid, user, st, { lat: last.dropoffLat, lng: last.dropoffLng }, last.dropoffNote)), true;
      }
      const note = text && text !== M.skip && text !== M.lastDrop && text.length <= 255 ? text : (rest.note ?? null);
      await setState(pid, "O_PAY", { ...rest, note });
      await askPayment(chatId, user, { ...rest, note });
      return true;
    }
    case "O_PHONE": {
      const own = m.contact && m.contact.user_id === m.from!.id ? m.contact : null;
      if (!own) return void (await reply(chatId, "Tekan tombol 📱 <b>Bagikan Nomor HP</b> di bawah, atau ❌ Batal.", contactKb(false))), true;
      await setVerifiedPhone(user.id, "TELEGRAM", pid, own.phone_number);
      await showConfirm(chatId, pid, d, "CASH", "✅ Nomor HP terverifikasi.\n\n");
      return true;
    }

    case "RATE_FB": {
      if (!text || text.startsWith("/")) return void (await reply(chatId, "Tulis masukanmu, atau pilih salah satu tombol di atas.")), true;
      await finishRating(chatId, pid, user, Number(d.orderId), Number(d.driver), Number(d.app), text);
      return true;
    }

    case "T_AMOUNT": {
      const n = parseRupiah(text);
      if (!n) return void (await reply(chatId, "Masukkan nominal, contoh: 75000")), true;
      await startTopup(chatId, pid, user, n);
      return true;
    }
    case "T_PROOF": {
      const photo = photoOf(m);
      if (!photo) return void (await reply(chatId, "Kirim <b>foto/screenshot bukti transfer</b> ya.", CANCEL_KB)), true;
      const t = await attachTopupProof(Number(d.topupId), user.id, photo);
      await clearState(pid);
      await reply(chatId, `📨 Bukti top-up <b>${esc(t.reference)}</b> diterima. Saldo bertambah setelah admin memverifikasi.`, menuFor(user));
      return true;
    }

    case "R_RECEIPT_PHOTO": {
      const photo = photoOf(m);
      if (!photo) return void (await reply(chatId, "Kirim <b>foto struk</b> belanja ya.", CANCEL_KB)), true;
      const amount = m.caption ? parseRupiah(m.caption) : null;
      if (amount) return void (await finishReceipt(chatId, pid, user, Number(d.orderId), photo, amount)), true;
      await setState(pid, "R_RECEIPT_AMOUNT", { orderId: d.orderId, fileRef: photo });
      await reply(chatId, "💰 Berapa <b>total harga di struk</b>? (contoh: 32000)", CANCEL_KB);
      return true;
    }
    case "R_DELIVERY_PHOTO": {
      const photo = photoOf(m);
      if (!photo) {
        if (text) return false; // teks biasa tetap diteruskan sebagai chat ke customer
        return void (await reply(chatId, "📸 Kirim <b>foto barang saat diserahkan</b>.", CANCEL_KB)), true;
      }
      const r = await submitDeliveryProof(Number(d.orderId), user.id, photo);
      await clearState(pid);
      await reply(chatId, r.completed ? "📸 Foto serah terima tersimpan." : "📸 Foto terkirim. Menunggu customer konfirmasi terima.", RUNNER_MENU);
      return true;
    }
    case "R_RECEIPT_AMOUNT": {
      const amount = parseRupiah(text);
      if (!amount) return void (await reply(chatId, "Masukkan angka total struk, contoh: 32000")), true;
      await finishReceipt(chatId, pid, user, Number(d.orderId), String(d.fileRef), amount);
      return true;
    }

    case "X_AMOUNT": {
      const b = await runnerBalances(user.id);
      const n = text === M.all ? b.earningsAvailable : parseRupiah(text);
      if (!n || n <= 0) return void (await reply(chatId, "Masukkan nominal atau tekan Semua.")), true;
      const after = await transferEarningsToDeposit(user.id, n);
      await clearState(pid);
      await reply(chatId, `🔁 ${rupiah(n)} dipindahkan ke deposit.\nDeposit: <b>${rupiah(after.deposit)}</b> · Pendapatan: ${rupiah(after.earnings)}`, RUNNER_MENU);
      return true;
    }
    case "P_BANKNAME": {
      if (text.length < 2 || text.length > 40) return void (await reply(chatId, "Tulis nama bank / e-wallet (mis. BRI, Mandiri, DANA).")), true;
      await setState(pid, "P_ACCOUNT", { bankName: text });
      await reply(chatId, `Kirim <b>nomor rekening / nomor akun ${esc(text)}</b> + nama pemilik.\nContoh: <i>1234567890 a.n. Budi Santoso</i>`, CANCEL_KB);
      return true;
    }
    case "P_ACCOUNT": {
      if (text.length < 5 || text.length > 255) return void (await reply(chatId, "Format: <i>nomor rekening a.n. nama pemilik</i>")), true;
      await payoutConfirm(chatId, pid, user, { bankName: String(d.bankName), bankInfo: text });
      return true;
    }

    case "REPORT": {
      if (!text) return void (await reply(chatId, "Ceritakan masalahnya dalam teks ya.")), true;
      const msg = await reportProblem(Number(d.orderId), user.id, "REPORT", text);
      await clearState(pid);
      await reply(chatId, msg, menuFor(user));
      return true;
    }
  }
  return false;
}

async function showConfirm(chatId: number, pid: string, data: Record<string, unknown>, pay: "CASH" | "CUSTOMER_DEPOSIT", prefix = "") {
  const draft = draftFrom(data, pay);
  const nonce = randomUUID();
  await setState(pid, "O_CONFIRM", { ...data, pay, nonce });
  const goods = draft.estimatedGoodsAmount;
  const q = feesFor(draft, await getPricing());
  await reply(
    chatId,
    [
      `${prefix}📋 <b>Cek pesanan</b> · ${payLabel(pay)}`,
      `📦 ${esc(draft.itemDescription)}`,
      ...storeLines({ storeName: draft.storeName, storeAddress: draft.storeAddress ?? null, storeLat: draft.storeLat ?? null, storeLng: draft.storeLng ?? null }),
      draft.dropoffNote ? `📍 ${esc(draft.dropoffNote)}` : null,
      `💰 Belanja ±${rupiah(goods)} + ongkir ${rupiah(q.ongkir)} = <b>${rupiah(goods + q.ongkir)}</b>`,
      pay === "CASH" ? "💵 Bayar tunai sesuai struk + ongkir." : "💳 Saldo ditahan sejumlah total; dipotong sesuai struk.",
    ]
      .filter((x) => x !== null)
      .join("\n"),
    buttons([[{ text: "✅ Pesan Sekarang", data: `ok:${nonce}` }, { text: "❌ Batal", data: "x:order" }]]),
  );
}

async function finishReceipt(chatId: number, pid: string, user: UserWithRunner, orderId: number, fileRef: string, amount: number) {
  const r = await uploadReceipt(orderId, user.id, fileRef, amount);
  await clearState(pid);
  await reply(chatId, r.message, RUNNER_MENU);
  const panel = await orderPanelFor(user.id, "RUNNER");
  if (panel) await reply(chatId, panel.text, inlineKeyboard(panel));
}

async function finishRating(chatId: number, pid: string, user: UserWithRunner, orderId: number, driver: number, app: number, feedback: string) {
  await submitRating({ orderId, customerId: user.id, driverStars: driver, appStars: app, feedback });
  await clearState(pid);
  await reply(chatId, "🙏 Terima kasih atas ulasanmu! Masukanmu membantu JustGO jadi lebih baik.", CUSTOMER_MENU);
}

// ------------------------------------------------------------------ menu customer

async function myOrders(chatId: number, user: UserWithRunner) {
  const panel = await orderPanelFor(user.id, "CUSTOMER");
  if (panel) return reply(chatId, panel.text, inlineKeyboard(panel));
  const recent = await prisma.order.findMany({ where: { customerId: user.id }, orderBy: { createdAt: "desc" }, take: 5, include: { rating: { select: { driverStars: true } } } });
  if (!recent.length) return reply(chatId, "Belum ada pesanan. Tekan 🛒 Buat Pesanan untuk mulai.");
  return reply(
    chatId,
    "📦 <b>Pesanan terakhir</b>\n" +
      recent
        .map((o) => `• #${esc(o.code)} — ${esc(o.itemDescription.slice(0, 40))} — ${STATUS_LABEL[o.status] ?? o.status}${o.rating ? ` · ${"⭐".repeat(o.rating.driverStars)}` : ""}`)
        .join("\n"),
  );
}

const TOPUP_BUTTONS = (prefix: string) => [
  [
    { text: "Rp25.000", data: `${prefix}:25000` },
    { text: "Rp50.000", data: `${prefix}:50000` },
    { text: "Rp100.000", data: `${prefix}:100000` },
  ],
  [{ text: "Nominal lain", data: `${prefix}:other` }],
];

async function customerBalance(chatId: number, user: UserWithRunner) {
  const w = await ensureWallet(prisma, user.id, "CUSTOMER_DEPOSIT");
  await reply(
    chatId,
    `💳 <b>Saldo deposit</b>: ${rupiah(w.balance)}\nTersedia: ${rupiah(available(w))}${w.reservedAmount ? ` · Ditahan untuk order: ${rupiah(w.reservedAmount)}` : ""}\n\n` +
      `Order deposit butuh saldo minimal ${rupiah(config.MIN_BALANCE)}. Top-up:`,
    buttons(TOPUP_BUTTONS("tp")),
  );
}

async function startTopup(chatId: number, pid: string, user: UserWithRunner, nominal: number) {
  const walletType = user.role === "RUNNER" ? "RUNNER_DEPOSIT" : "CUSTOMER_DEPOSIT";
  const t = await createTopup(user.id, walletType, nominal);
  await setState(pid, "T_PROOF", { topupId: t.id });
  await reply(
    chatId,
    `🧾 <b>Top-up ${esc(t.reference)}</b>\nTransfer <b>TEPAT ${rupiah(t.amount)}</b> (sudah termasuk kode unik ${t.uniqueCode} agar mudah dicocokkan — ikut masuk ke saldo).\n\n` +
      `${paymentDestinationText()}\n\nSetelah transfer, <b>kirim foto bukti transfer</b> di chat ini.`,
    CANCEL_KB,
  );
}

// ------------------------------------------------------------------ menu runner

async function duty(chatId: number, user: UserWithRunner, on: boolean) {
  await setDuty(user.id, on);
  if (!on) return reply(chatId, "🔴 Kamu OFF DUTY. Tidak ada order yang akan ditawarkan.", RUNNER_MENU);
  const b = await runnerBalances(user.id);
  return reply(
    chatId,
    "🟢 <b>ON DUTY</b>. Kirim lokasi (📍) atau bagikan Live Location supaya dapat order." +
      (b.depositAvailable < (await getPricing()).platformFee ? `\n⚠️ Deposit ${rupiah(b.depositAvailable)}: belum dapat order CASH sampai top-up.` : ""),
    RUNNER_MENU,
  );
}

async function runnerActive(chatId: number, user: UserWithRunner) {
  const panel = await orderPanelFor(user.id, "RUNNER");
  if (!panel) return reply(chatId, "Tidak ada order aktif.", RUNNER_MENU);
  return reply(chatId, panel.text, inlineKeyboard(panel));
}

async function runnerBalance(chatId: number, user: UserWithRunner) {
  const b = await runnerBalances(user.id);
  const fee = (await getPricing()).platformFee;
  const ops = await getOps();
  const v = user.runner?.verification;
  const status = v === "VERIFIED" ? "✅ Terverifikasi" : v === "REJECTED" ? "❌ Ditolak" : "⏳ Menunggu verifikasi";
  await reply(
    chatId,
    `💰 <b>Saldo Runner</b> (${status})\n` +
      `• Deposit (order CASH): <b>${rupiah(b.deposit)}</b>${b.depositAvailable !== b.deposit ? ` (tersedia ${rupiah(b.depositAvailable)})` : ""}${b.depositAvailable < fee ? " ⚠️ belum dapat order CASH" : ""}\n` +
      `• Pendapatan: <b>${rupiah(b.earnings)}</b>${b.earnings !== b.earningsAvailable ? ` (tersedia ${rupiah(b.earningsAvailable)})` : ""}\n` +
      `💸 ${feeText(ops)}\n\nTop-up deposit:`,
    buttons([...TOPUP_BUTTONS("tp"), [{ text: "🔁 Pindah pendapatan → deposit", data: "rw:xfer" }], [{ text: "💸 Tarik pendapatan", data: "rw:payout" }]]),
  );
}

const maskAccount = (s: string) => s.replace(/\d(?=\d{4})/g, "•");

async function payoutConfirm(chatId: number, pid: string, user: UserWithRunner, account: { bankName: string; bankInfo: string }) {
  const [b, ops] = await Promise.all([runnerBalances(user.id), getOps()]);
  if (b.earningsAvailable < ops.payoutMin) {
    await clearState(pid);
    return reply(chatId, `Minimal penarikan ${rupiah(ops.payoutMin)}.`, RUNNER_MENU);
  }
  const q = payoutQuote(b.earningsAvailable, account.bankName, ops);
  await setState(pid, "P_CONFIRM", account);
  await reply(
    chatId,
    [
      "💸 <b>Konfirmasi penarikan</b>",
      `Nominal: ${rupiah(q.amount)} (seluruh pendapatan tersedia)`,
      q.fee ? `Biaya transfer ke ${esc(account.bankName)}: −${rupiah(q.fee)}` : `Biaya transfer: gratis (sesama ${esc(ops.payoutFreeBank)})`,
      `Diterima: <b>${rupiah(q.net)}</b>`,
      `Tujuan: ${esc(account.bankName)} · ${esc(account.bankInfo)}`,
      `🗓 Diproses: <b>${q.schedule.label}</b>${q.schedule.nextDay ? " (lewat jam cutoff)" : ""}`,
      "",
      `<i>${cutoffText(ops)}</i>`,
    ].join("\n"),
    buttons([[{ text: "✅ Ajukan penarikan", data: "pb:ok" }], [{ text: "❌ Batal", data: "x:pay" }]]),
  );
}

let botUsername: string | null = null;
async function botLink(code: string) {
  if (!botUsername) {
    const me = await telegram.call<{ username?: string }>("getMe", {}).catch(() => null);
    botUsername = me?.username ?? null;
  }
  return botUsername ? `https://t.me/${botUsername}?start=${code}` : null;
}

async function referralMenu(chatId: number, user: UserWithRunner) {
  const s = await getReferralSettings();
  const isRunner = user.role === "RUNNER";
  if (isRunner ? !s.driverEnabled : !s.customerEnabled) return reply(chatId, "🎁 Program referral sedang tidak aktif.", menuFor(user));
  const [code, st] = await Promise.all([referralCodeFor(user.id), referralStats(user.id)]);
  const link = isRunner ? null : await botLink(code);
  const lines = isRunner
    ? [
        "🎁 <b>Ajak Driver</b>",
        `Kode referral kamu: <code>${esc(code)}</code>`,
        `Ajak teman jadi driver JustGO: minta dia menyebut kode ini ke admin saat didaftarkan. Setelah dia menyelesaikan <b>${s.driverRequiredOrders} order</b>, kamu dapat <b>${rupiah(s.driverBonus)}</b> ke saldo pendapatan.`,
        `Batas: ${s.driverMonthlyCap} bonus per 30 hari, ${s.driverLifetimeCap} seumur akun.`,
      ]
    : [
        "🎁 <b>Ajak Teman</b>",
        link ? `Bagikan link ini: ${esc(link)}` : `Kode referral kamu: <code>${esc(code)}</code>`,
        `Teman yang daftar lewat link kamu dan menyelesaikan order pertama (belanja min. ${rupiah(s.customerMinGoods)}, nomor HP terverifikasi): kamu dapat <b>${rupiah(s.customerReferrerBonus)}</b>, temanmu dapat <b>${rupiah(s.customerRefereeBonus)}</b>.`,
        "Bonus berupa saldo deposit untuk order (tidak bisa ditarik). Kamu harus sudah pernah menyelesaikan order sendiri.",
        `Batas: ${s.customerMonthlyCap} bonus per 30 hari, ${s.customerLifetimeCap} seumur akun.`,
      ];
  lines.push("", `👥 Diajak: <b>${st.invited}</b> · menunggu ${st.pending} · berhasil ${st.rewarded} · bonus diterima <b>${rupiah(st.earned)}</b>`);
  return reply(chatId, lines.join("\n"), menuFor(user));
}

async function help(chatId: number, user: UserWithRunner) {
  const ops = await getOps();
  const lines =
    user.role === "RUNNER"
      ? [
          "🛵 <b>Panduan Runner</b>",
          "1. 🟢 ON DUTY lalu kirim lokasi / live location.",
          `2. Order ditawarkan bergiliran; balas ACCEPT/REJECT dalam ${config.OFFER_TTL_SECONDS} detik.`,
          "3. Setelah ACCEPT: bagikan Live Location ke bot (wajib).",
          "4. Belanja → 🧾 Upload Struk → 🛵 Mulai Antar → 📸 Foto serah terima & Selesai.",
          "5. Ketik pesan biasa untuk chat customer (lewat bot).",
          "Order CASH butuh deposit untuk potongan aplikasi. Order Deposit tanpa deposit.",
          `💸 ${cutoffText(ops)} ${feeText(ops)}`,
        ]
      : [
          "🛍️ <b>Panduan Customer</b>",
          "1. 🛵 Cek Driver untuk melihat driver yang siap.",
          "2. 🛒 Buat Pesanan: tulis barang → alamat warung (lokasi/link Maps/nama + patokan) → perkiraan harga → titik antar.",
          "3. Pilih bayar CASH saat barang tiba, atau potong saldo deposit.",
          "4. Pantau runner lewat live location di chat ini; ketik pesan untuk chat runner.",
          "5. Setelah selesai, beri ulasan ⭐ driver &amp; JustGO (wajib sebelum order berikutnya).",
          `Area layanan: ${esc(zoneNames(await activeZones()))}.`,
        ];
  await reply(chatId, lines.join("\n") + "\n\n/batal untuk membatalkan langkah yang sedang berjalan.", menuFor(user));
}

// ------------------------------------------------------------------ callback (tombol inline)

async function onCallback(q: TgCallbackQuery) {
  const pid = String(q.from.id);
  const chatId = q.message?.chat.id ?? q.from.id;
  const data = q.data ?? "";
  let answer: string | undefined;
  let alert = false;
  try {
    const user = await findUserByChannel("TELEGRAM", pid);
    if ((data === "reg:switch" || data === "reg:switchok") && user?.role === "CUSTOMER" && user.status === "ACTIVE") {
      answer = await onSwitchToRunner(chatId, pid, data);
    } else if (data.startsWith("reg:")) {
      if (user) answer = "Kamu sudah terdaftar.";
      else answer = await onRegistrationCallback(chatId, pid, data);
    } else if (!user) answer = "Ketik /start untuk mendaftar.";
    else if (user.status !== "ACTIVE") answer = "Akun kamu dinonaktifkan.";
    else {
      answer = await routeCallback(chatId, pid, user, data);
      // Tombol ulasan sekali pakai: hapus dari pesan agar tidak diklik dua kali.
      if (data.startsWith("rt:") && q.message)
        await telegram.call("editMessageReplyMarkup", { chat_id: chatId, message_id: q.message.message_id, reply_markup: { inline_keyboard: [] } }).catch(() => {});
    }
  } catch (e) {
    alert = true;
    if (e instanceof DomainError) answer = stripHtml(e.message);
    else {
      console.error("[bot] callback error:", e);
      answer = "Terjadi kesalahan. Coba lagi.";
    }
  }
  await telegram
    .call("answerCallbackQuery", { callback_query_id: q.id, ...(answer ? { text: answer.slice(0, 190), show_alert: alert } : {}) })
    .catch(() => {});
}

async function routeCallback(chatId: number, pid: string, user: UserWithRunner, data: string): Promise<string | undefined> {
  let m: RegExpMatchArray | null;
  const isRunner = user.role === "RUNNER";
  const isCustomer = user.role === "CUSTOMER";

  if ((m = data.match(/^of:(a|r):(\d+)$/)) && isRunner) {
    const id = Number(m[2]);
    if (m[1] === "a") {
      const r = await acceptOffer(id, user.id);
      return r.ok ? "Order diambil! Bagikan live location sekarang." : stripHtml(r.message);
    }
    const r = await rejectOffer(id, user.id);
    return r.ok ? "Penawaran ditolak." : r.message;
  }

  if ((m = data.match(/^o:(rc|dl|dn):(\d+)$/)) && isRunner) {
    const orderId = Number(m[2]);
    if (m[1] === "rc") {
      await setState(pid, "R_RECEIPT_PHOTO", { orderId });
      await reply(chatId, "📸 Kirim <b>foto struk</b> (tulis total di caption, mis. 32000).", CANCEL_KB);
      return undefined;
    }
    if (m[1] === "dl") {
      await startDelivery(orderId, user.id);
      const panel = await orderPanelFor(user.id, "RUNNER");
      await reply(chatId, "🛵 <b>Sedang diantar.</b> Saat barang diserahkan, tekan 📸 Foto serah terima.", panel ? inlineKeyboard(panel) : undefined);
      return "Selamat mengantar!";
    }
    const o = await prisma.order.findFirst({ where: { id: orderId, runnerId: user.id, status: "ON_DELIVERY" }, select: { id: true } });
    if (!o) return "Order tidak sedang diantar.";
    await setState(pid, "R_DELIVERY_PHOTO", { orderId });
    await reply(chatId, "📸 Kirim <b>foto barang saat diserahkan</b> ke customer.", CANCEL_KB);
    return undefined;
  }

  if ((m = data.match(/^o:qr:(\d+):([0-3])$/))) {
    const order = await activeChatOrder(user.id, user.role);
    if (!order || order.id !== Number(m[1])) return "Chat untuk order ini sudah ditutup.";
    const text = QUICK_REPLIES[user.role][Number(m[2])]!;
    const note = await relayText(order, user.role, text);
    return note ? stripHtml(note) : "Terkirim ✓";
  }

  if ((m = data.match(/^o:(cx|ok|cap):(\d+)$/)) && isCustomer) {
    const orderId = Number(m[2]);
    if (m[1] === "cx") {
      const o = await cancelByCustomer(orderId, user.id);
      await reply(chatId, `🚫 Order #${esc(o.code)} dibatalkan.${o.paymentMethod === "CUSTOMER_DEPOSIT" ? " Saldo yang ditahan sudah dikembalikan." : ""}`, CUSTOMER_MENU);
      return "Order dibatalkan.";
    }
    if (m[1] === "ok") {
      await customerConfirmReceived(orderId, user.id);
      return "Terima kasih! Order selesai.";
    }
    const r = await retryCapture(orderId, user.id);
    return r.ok ? "Pembayaran berhasil ✓" : "Saldo masih kurang.";
  }

  if ((m = data.match(/^o:pa:(\d+):(y|n)$/)) && isCustomer) {
    const r = await decidePrice(Number(m[1]), user.id, m[2] === "y");
    await reply(chatId, r.message.replace(/Tekan .*$/, "").trim() || "Tercatat.");
    return m[2] === "y" ? "Harga disetujui." : "Harga ditolak, admin akan meninjau.";
  }

  if ((m = data.match(/^o:(rp|call):(\d+)$/))) {
    const orderId = Number(m[2]);
    if (m[1] === "call") return stripHtml(await reportProblem(orderId, user.id, "CALL_ME"));
    await setState(pid, "REPORT", { orderId });
    await reply(chatId, "🚩 Ceritakan masalahnya (teks). Admin akan meninjau struk, jejak lokasi, dan chat order ini.", CANCEL_KB);
    return undefined;
  }

  // ---- ulasan: driver → aplikasi → masukan
  if ((m = data.match(/^rt:d:(\d+):([1-5])$/)) && isCustomer) {
    const orderId = Number(m[1]);
    const driver = Number(m[2]);
    await reply(chatId, `Driver: ${"⭐".repeat(driver)}\n\n<b>Bagaimana pengalamanmu memakai JustGO?</b> (aplikasi, harga, kemudahan)`, buttons(appRatingButtons(orderId, driver)));
    return undefined;
  }
  if ((m = data.match(/^rt:a:(\d+):([1-5]):([1-5])$/)) && isCustomer) {
    const [orderId, driver, app] = [Number(m[1]), Number(m[2]), Number(m[3])];
    await setState(pid, "RATE_FB", { orderId, driver, app });
    await reply(
      chatId,
      `JustGO: ${"⭐".repeat(app)}\n\n💬 <b>Ada masukan?</b> Pilih di bawah, atau <b>ketik sendiri</b> (mis. ongkos terlalu mahal, driver ramah, dll.).`,
      buttons(feedbackButtons(orderId, driver, app)),
    );
    return undefined;
  }
  if ((m = data.match(/^rt:f:(\d+):([1-5]):([1-5]):(\d)$/)) && isCustomer) {
    const chip = FEEDBACK_CHIPS[Number(m[4])];
    if (!chip) return "Tombol tidak berlaku.";
    await finishRating(chatId, pid, user, Number(m[1]), Number(m[2]), Number(m[3]), chip);
    return "Terima kasih! 🙏";
  }

  if (data === "go:order" && isCustomer) {
    await startOrder(chatId, pid, user);
    return undefined;
  }
  if (data === "go:check" && isCustomer) {
    await checkDrivers(chatId);
    return undefined;
  }

  if ((m = data.match(/^pay:(c|d)$/)) && isCustomer) {
    const st = await getState(pid);
    if (st?.state !== "O_PAY" && st?.state !== "O_CONFIRM") return "Sesi pemesanan sudah berakhir. Mulai lagi dari 🛒 Buat Pesanan.";
    const pay = m[1] === "c" ? "CASH" : "CUSTOMER_DEPOSIT";
    const { pay: _p, nonce: _n, ...draftData } = st.data;
    if (pay === "CASH" && config.CASH_REQUIRE_PHONE && !user.phone) {
      await setState(pid, "O_PHONE", draftData);
      await reply(chatId, "📱 Order CASH butuh <b>nomor HP</b> (sekali saja, tidak dibagikan ke driver).", contactKb(false));
      return undefined;
    }
    await showConfirm(chatId, pid, draftData, pay);
    return undefined;
  }

  if ((m = data.match(/^ok:([0-9a-f-]{36})$/)) && isCustomer) {
    const key = `tg:${pid}:${m[1]}`;
    const st = await getState(pid);
    if (st?.state !== "O_CONFIRM" || st.data.nonce !== m[1]) {
      const existing = await prisma.order.findUnique({ where: { idempotencyKey: key } });
      return existing ? `Order #${existing.code} sudah dibuat.` : "Sesi pemesanan sudah berakhir.";
    }
    const order = await createOrder(user.id, draftFrom(st.data, st.data.pay === "CASH" ? "CASH" : "CUSTOMER_DEPOSIT"), key);
    await clearState(pid);
    await reply(
      chatId,
      `🚀 <b>#${esc(order.code)}</b> dibuat, mencarikan driver…` +
        (order.paymentMethod === "CUSTOMER_DEPOSIT" ? `\n💳 ${rupiah(order.reservedAmount)} ditahan dari saldo.` : ""),
      CUSTOMER_MENU,
    );
    await offerNext(order.id);
    return "Order dibuat!";
  }

  if (data === "x:order" || data === "x:pay") {
    await clearState(pid);
    await reply(chatId, data === "x:pay" ? "Penarikan dibatalkan." : "Pesanan dibatalkan.", menuFor(user));
    return undefined;
  }

  if ((m = data.match(/^tp:(\d+|other)$/))) {
    if (m[1] === "other") {
      await setState(pid, "T_AMOUNT");
      await reply(chatId, `Ketik nominal top-up (${rupiah(config.TOPUP_MIN)}–${rupiah(config.TOPUP_MAX)}):`, CANCEL_KB);
      return undefined;
    }
    await startTopup(chatId, pid, user, Number(m[1]));
    return undefined;
  }

  if (data === "rw:xfer" && isRunner) {
    const b = await runnerBalances(user.id);
    if (b.earningsAvailable <= 0) return "Belum ada pendapatan yang bisa dipindah.";
    await setState(pid, "X_AMOUNT");
    await reply(chatId, `Berapa yang dipindah ke deposit? (tersedia ${rupiah(b.earningsAvailable)})`, {
      keyboard: [[{ text: M.all }], [{ text: M.cancel }]],
      resize_keyboard: true,
    });
    return undefined;
  }

  // ---- penarikan: rekening terakhir (1 tap) atau pilih bank → rekening → konfirmasi
  if ((data === "rw:payout" || data === "pb:new") && isRunner) {
    const [b, ops] = await Promise.all([runnerBalances(user.id), getOps()]);
    if (b.earningsAvailable < ops.payoutMin) return `Minimal penarikan ${rupiah(ops.payoutMin)}.`;
    const last = data === "rw:payout" ? await lastPayoutAccount(user.id) : null;
    const free = ops.payoutFreeBank;
    const rows = last
      ? [[{ text: `🏦 ${last.bankName} · ${maskAccount(last.bankInfo).slice(0, 40)}`, data: "pb:last" }], [{ text: "➕ Rekening lain", data: "pb:new" }]]
      : [
          [{ text: `🏦 ${free} (gratis)`, data: "pb:free" }],
          [{ text: `🏦 Bank lain / e-wallet (biaya ${rupiah(ops.payoutTransferFee)})`, data: "pb:other" }],
        ];
    await setState(pid, "P_START");
    await reply(chatId, `💸 Tarik <b>${rupiah(b.earningsAvailable)}</b> dari saldo pendapatan.\n${feeText(ops)}\n${cutoffText(ops)}\n\nTransfer ke:`, buttons(rows));
    return undefined;
  }
  if (data === "pb:free" && isRunner) {
    const { payoutFreeBank } = await getOps();
    await setState(pid, "P_ACCOUNT", { bankName: payoutFreeBank });
    await reply(chatId, `Kirim <b>nomor rekening ${esc(payoutFreeBank)}</b> + nama pemilik.\nContoh: <i>1234567890 a.n. Budi Santoso</i>`, CANCEL_KB);
    return undefined;
  }
  if (data === "pb:other" && isRunner) {
    await setState(pid, "P_BANKNAME");
    await reply(chatId, "Nama bank / e-wallet tujuan? (mis. BRI, Mandiri, BNI, DANA, GoPay)", CANCEL_KB);
    return undefined;
  }
  if (data === "pb:last" && isRunner) {
    const last = await lastPayoutAccount(user.id);
    if (!last) return "Rekening terakhir tidak ditemukan.";
    await payoutConfirm(chatId, pid, user, last);
    return undefined;
  }
  if (data === "pb:ok" && isRunner) {
    const st = await getState(pid);
    if (st?.state !== "P_CONFIRM") return "Sesi penarikan sudah berakhir.";
    const b = await runnerBalances(user.id);
    const p = await requestPayout(user.id, b.earningsAvailable, { bankName: String(st.data.bankName), bankInfo: String(st.data.bankInfo) });
    await clearState(pid);
    await reply(
      chatId,
      `💸 Penarikan <b>${rupiah(p.amount)}</b> diajukan.\nDiterima: <b>${rupiah(p.net)}</b>${p.fee ? ` (biaya transfer ${rupiah(p.fee)})` : ""}\n🗓 Diproses: <b>${p.scheduleLabel}</b>. Kamu dapat notifikasi saat sudah ditransfer.`,
      RUNNER_MENU,
    );
    return "Penarikan diajukan.";
  }

  return "Tombol ini sudah tidak berlaku.";
}
