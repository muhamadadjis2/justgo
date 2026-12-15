import type { Order, PaymentMethod } from "../generated/prisma/client.js";
import { esc, rupiah } from "../lib/format.js";
import type { Button } from "./notifier.js";

export const ACTIVE_ORDER_STATUSES = [
  "ORDER_PLACED",
  "DISPATCHING",
  "NO_RUNNER_AVAILABLE",
  "RUNNER_TO_STORE",
  "SHOPPING_DONE",
  "ON_DELIVERY",
  "DISPUTED",
] as const;

export const RUNNER_ACTIVE_STATUSES = ["RUNNER_TO_STORE", "SHOPPING_DONE", "ON_DELIVERY", "DISPUTED"] as const;

export const payLabel = (m: PaymentMethod) => (m === "CASH" ? "💵 Bayar CASH" : "💳 Deposit");

export const STATUS_LABEL: Record<string, string> = {
  ORDER_PLACED: "Dibuat",
  DISPATCHING: "Mencari runner",
  NO_RUNNER_AVAILABLE: "Belum ada runner",
  RUNNER_TO_STORE: "Runner menuju toko",
  SHOPPING_DONE: "Sudah belanja",
  ON_DELIVERY: "Sedang diantar",
  COMPLETED: "Selesai",
  CANCELLED: "Dibatalkan",
  DISPUTED: "Ditinjau admin",
  REFUND_PENDING: "Refund diproses",
  REFUNDED: "Direfund",
};

/** Link Google Maps (dibuka di aplikasi Maps runner) untuk titik koordinat. */
export const mapsLink = (lat: number, lng: number) => `https://www.google.com/maps/search/?api=1&query=${lat.toFixed(6)},${lng.toFixed(6)}`;

/** Baris toko untuk pesan Telegram: nama, alamat/patokan, dan link navigasi bila ada lokasi. */
export function storeLines(o: Pick<Order, "storeName" | "storeAddress" | "storeLat" | "storeLng">): string[] {
  const lines = [`🏪 ${esc(o.storeName)}`];
  const addr = o.storeAddress?.trim();
  if (addr) lines.push(/^https?:\/\//i.test(addr) ? `🗺️ <a href="${esc(addr)}">Buka lokasi warung</a>` : `🗺️ ${esc(addr)}`);
  if (o.storeLat != null && o.storeLng != null) lines.push(`🧭 <a href="${mapsLink(o.storeLat, o.storeLng)}">Navigasi ke warung</a>`);
  return lines;
}

export const estimatedTotal = (o: Pick<Order, "estimatedGoodsAmount" | "runnerFee" | "platformFee">) =>
  o.estimatedGoodsAmount + o.runnerFee + o.platformFee;

export const actualTotal = (o: Pick<Order, "actualGoodsAmount" | "estimatedGoodsAmount" | "runnerFee" | "platformFee">) =>
  (o.actualGoodsAmount ?? o.estimatedGoodsAmount) + o.runnerFee + o.platformFee;

/**
 * Rincian aliran uang satu order (teks HTML Telegram), dipakai di pesan selesai & dashboard.
 *  - DEPOSIT: customer membayar struk + jasa + platform fee dari saldonya; runner menerima struk + jasa
 *    di saldo pendapatan; deposit runner TIDAK disentuh.
 *  - CASH: customer bayar tunai ke runner; platform fee ditagih dari deposit runner.
 */
export function settlementLines(o: Pick<Order, "paymentMethod" | "actualGoodsAmount" | "estimatedGoodsAmount" | "runnerFee" | "platformFee">): string[] {
  const goods = o.actualGoodsAmount ?? o.estimatedGoodsAmount;
  const total = goods + o.runnerFee + o.platformFee;
  const head = `🧾 Struk ${rupiah(goods)} + jasa runner ${rupiah(o.runnerFee)} + platform fee ${rupiah(o.platformFee)} = <b>${rupiah(total)}</b>`;
  return o.paymentMethod === "CASH"
    ? [head, `💵 Customer bayar tunai ${rupiah(total)} ke runner.`, `🏦 Platform fee ${rupiah(o.platformFee)} dipotong dari <b>deposit runner</b>.`]
    : [
        head,
        `💳 ${rupiah(total)} dipotong dari <b>saldo customer</b> (platform fee sudah termasuk).`,
        `💰 Runner menerima ${rupiah(goods + o.runnerFee)} (ganti belanja ${rupiah(goods)} + jasa ${rupiah(o.runnerFee)}) di saldo pendapatan. Deposit runner tidak dipotong.`,
      ];
}

/** Ongkir yang dilihat customer (biaya platform sudah termasuk, tidak dirinci di Telegram). */
export const ongkirOf = (o: Pick<Order, "runnerFee" | "platformFee">) => o.runnerFee + o.platformFee;

/** Rincian singkat untuk customer di Telegram: belanja + ongkir = total. */
export const customerMoneyLine = (o: Pick<Order, "actualGoodsAmount" | "estimatedGoodsAmount" | "runnerFee" | "platformFee">) => {
  const goods = o.actualGoodsAmount ?? o.estimatedGoodsAmount;
  return `${o.actualGoodsAmount != null ? "Struk" : "Belanja ±"}${rupiah(goods)} + ongkir ${rupiah(ongkirOf(o))} = <b>${rupiah(goods + ongkirOf(o))}</b>`;
};

/** Rincian singkat untuk runner di Telegram: yang diterima runner (tanpa merinci biaya platform). */
export function runnerSettlementLine(o: Pick<Order, "paymentMethod" | "actualGoodsAmount" | "estimatedGoodsAmount" | "runnerFee" | "platformFee">): string {
  const goods = o.actualGoodsAmount ?? o.estimatedGoodsAmount;
  return o.paymentMethod === "CASH"
    ? `💵 Terima tunai ${rupiah(goods + ongkirOf(o))} dari customer · potongan aplikasi ${rupiah(o.platformFee)} dari deposit.`
    : `💰 ${rupiah(goods + o.runnerFee)} masuk saldo pendapatan (belanja ${rupiah(goods)} + ongkos ${rupiah(o.runnerFee)}).`;
}

export function orderSummary(o: Order, viewer: "CUSTOMER" | "RUNNER" = "CUSTOMER"): string {
  const goods = o.actualGoodsAmount ?? o.estimatedGoodsAmount;
  const money =
    viewer === "RUNNER"
      ? `💰 ${o.actualGoodsAmount != null ? "Struk" : "Belanja ±"}${rupiah(goods)} · ongkos kamu ${rupiah(o.runnerFee)}`
      : `💰 ${customerMoneyLine(o)}`;
  return [
    `🧾 <b>#${esc(o.code)}</b> · ${payLabel(o.paymentMethod)} · ${STATUS_LABEL[o.status] ?? o.status}`,
    `📦 ${esc(o.itemDescription)}`,
    ...storeLines(o),
    o.dropoffNote ? `📍 ${esc(o.dropoffNote)}` : null,
    money,
  ]
    .filter(Boolean)
    .join("\n");
}

export const QUICK_REPLIES = {
  RUNNER: ["Sudah di toko 🏪", "Barang habis, mau ganti? 🤔", "Sudah sampai 📍", "Antre sebentar ya ⏳"],
  CUSTOMER: ["Boleh ganti yang mirip 👍", "Saya di lobi 🏢", "Oke, ditunggu 🙏", "Tidak usah diganti ❌"],
} as const;

export function runnerPanelButtons(o: Pick<Order, "id" | "status">): Button[][] {
  const rows: Button[][] = [];
  if (o.status === "RUNNER_TO_STORE") rows.push([{ text: "🧾 Upload Struk", data: `o:rc:${o.id}` }]);
  if (o.status === "SHOPPING_DONE") rows.push([{ text: "🛵 Mulai Antar", data: `o:dl:${o.id}` }]);
  if (o.status === "ON_DELIVERY") rows.push([{ text: "📸 Foto serah terima & Selesai", data: `o:dn:${o.id}` }]);
  rows.push([
    { text: QUICK_REPLIES.RUNNER[0], data: `o:qr:${o.id}:0` },
    { text: QUICK_REPLIES.RUNNER[1], data: `o:qr:${o.id}:1` },
  ]);
  rows.push([
    { text: QUICK_REPLIES.RUNNER[2], data: `o:qr:${o.id}:2` },
    { text: QUICK_REPLIES.RUNNER[3], data: `o:qr:${o.id}:3` },
  ]);
  rows.push([
    { text: "🚩 Laporkan", data: `o:rp:${o.id}` },
    { text: "📞 Minta admin hubungi", data: `o:call:${o.id}` },
  ]);
  return rows;
}

export function customerPanelButtons(o: Pick<Order, "id" | "status">): Button[][] {
  const rows: Button[][] = [];
  if (o.status === "DISPATCHING" || o.status === "NO_RUNNER_AVAILABLE" || o.status === "ORDER_PLACED")
    rows.push([{ text: "❌ Batalkan Order", data: `o:cx:${o.id}` }]);
  else {
    rows.push([
      { text: QUICK_REPLIES.CUSTOMER[0], data: `o:qr:${o.id}:0` },
      { text: QUICK_REPLIES.CUSTOMER[1], data: `o:qr:${o.id}:1` },
    ]);
    rows.push([
      { text: QUICK_REPLIES.CUSTOMER[2], data: `o:qr:${o.id}:2` },
      { text: QUICK_REPLIES.CUSTOMER[3], data: `o:qr:${o.id}:3` },
    ]);
  }
  rows.push([
    { text: "🚩 Laporkan", data: `o:rp:${o.id}` },
    { text: "📞 Minta admin hubungi", data: `o:call:${o.id}` },
  ]);
  return rows;
}
