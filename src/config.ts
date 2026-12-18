import "dotenv/config";
import { z } from "zod";

const bool = z
  .enum(["true", "false", "1", "0"])
  .transform((v) => v === "true" || v === "1");
const int = (def: number) => z.coerce.number().int().default(def);

const schema = z.object({
  NODE_ENV: z.enum(["development", "production", "test"]).default("development"),
  LOG_LEVEL: z.string().default("info"),
  PORT: int(3000),
  PUBLIC_BASE_URL: z.url().default("http://localhost:3000"),

  DATABASE_URL: z.string().min(1),

  TELEGRAM_BOT_TOKEN: z.string().default(""),
  TELEGRAM_MODE: z.enum(["polling", "webhook", "off"]).default("polling"),
  TELEGRAM_WEBHOOK_SECRET: z.string().default(""),
  TELEGRAM_API_BASE: z.url().default("https://api.telegram.org"),
  ADMIN_TELEGRAM_CHAT_IDS: z
    .string()
    .default("")
    .transform((s) => s.split(",").map((x) => x.trim()).filter(Boolean)),

  APP_ENCRYPTION_KEY: z.string().default(""),
  ADMIN_COOKIE_SECURE: bool.default(true),
  /** Dev/testing: tombol Hapus di dashboard ikut menghapus riwayat order & ledger user. Wajib false di production. */
  ADMIN_HARD_DELETE: bool.default(false),
  ADMIN_SESSION_HOURS: int(8),
  /**
   * Mode maintenance: bot menolak semua interaksi customer & driver (dibalas pesan maintenance), worker menghentikan
   * dispatch/timeout/auto-cancel/pengingat supaya order tidak batal selama driver tidak bisa merespons.
   * Dashboard admin, webhook (diterima lalu dibalas maintenance) & chat admin (ADMIN_TELEGRAM_CHAT_IDS) tetap jalan.
   */
  MAINTENANCE_MODE: bool.default(false),

  // Area awal bila tabel service_zones masih kosong (selanjutnya dikelola di dashboard → Area)
  ZONE_CENTER_LAT: z.coerce.number().default(-6.8607),
  ZONE_CENTER_LNG: z.coerce.number().default(107.5935),
  ZONE_RADIUS_KM: z.coerce.number().default(1.5),
  MAX_PICKUP_RADIUS_KM: z.coerce.number().default(1.5),

  // Bisnis
  MIN_BALANCE: int(25_000),
  // Tarif ongkir, biaya platform & batas CASH diatur di dashboard admin → Tarif (tabel pricing_settings).
  OFFER_TTL_SECONDS: int(60),
  RUNNER_LOCATION_FRESH_MINUTES: int(5),
  NO_RUNNER_RETRY_SECONDS: int(60),
  NO_RUNNER_AUTO_CANCEL_MINUTES: int(30),
  PRICE_DIFF_PCT: int(20),
  PRICE_DIFF_MIN: int(5_000),
  MAX_ESTIMATE: int(500_000),
  TOPUP_MIN: int(25_000),
  TOPUP_MAX: int(1_000_000),
  /** Order CASH: runner menalangi belanja, jadi nominalnya dibatasi & customer wajib punya nomor HP terverifikasi. */
  CASH_REQUIRE_PHONE: bool.default(true),
  /** Customer wajib memberi ulasan order selesai (dalam N hari terakhir) sebelum membuat order baru. 0 = nonaktif. */
  RATING_REQUIRED_DAYS: int(14),

  // Aturan penarikan pendapatan runner (cutoff, bank gratis, biaya transfer, minimal) diatur di dashboard → Operasional.
  /** Jam ringkasan harian ke admin Telegram (WIB). -1 = nonaktif. */
  ADMIN_DIGEST_HOUR: z.coerce.number().int().min(-1).max(23).default(8),

  // Live tracking (usulan masterplan v9)
  LIVE_REMIND_AFTER_SECONDS: int(180),
  LIVE_ALERT_AFTER_SECONDS: int(360),
  DELIVERY_PING_MAX_AGE_SECONDS: int(90),
  STALE_AFTER_SECONDS: int(120),
  STALE_ALERT_SECONDS: int(300),
  ARRIVAL_RADIUS_M: int(150),
  RELAY_THROTTLE_SECONDS: int(10),
  BOT_LIVE_PERIOD_SECONDS: int(3600),
  RELAY_RATE_PER_MINUTE: int(20),
  PING_RETENTION_DAYS: int(30),

  /** Rekening tujuan top-up yang ditampilkan bot. Ubah di .env lalu restart api & worker. */
  TOPUP_BANK_NAME: z.string().trim().max(40).default(""),
  TOPUP_ACCOUNT_NUMBER: z.string().trim().max(40).default(""),
  TOPUP_ACCOUNT_NAME: z.string().trim().max(80).default(""),
  /** Catatan tambahan opsional di bawah rekening (mis. "atau scan QRIS di bio bot"). */
  PAYMENT_INSTRUCTIONS: z.string().trim().max(300).default(""),
});

const parsed = schema.safeParse(process.env);
if (!parsed.success) {
  console.error("Konfigurasi .env tidak valid:", z.prettifyError(parsed.error));
  process.exit(1);
}

export const config = parsed.data;
export type Config = typeof config;

/** Validasi tambahan yang hanya wajib di production. */
export function assertProductionConfig(): void {
  if (config.NODE_ENV !== "production") return;
  const problems: string[] = [];
  if (!config.TELEGRAM_BOT_TOKEN) problems.push("TELEGRAM_BOT_TOKEN kosong");
  if (config.TELEGRAM_MODE === "webhook" && config.TELEGRAM_WEBHOOK_SECRET.length < 32)
    problems.push("TELEGRAM_WEBHOOK_SECRET minimal 32 karakter");
  if (Buffer.from(config.APP_ENCRYPTION_KEY, "base64").length !== 32)
    problems.push("APP_ENCRYPTION_KEY harus 32 byte base64");
  if (!config.ADMIN_COOKIE_SECURE) problems.push("ADMIN_COOKIE_SECURE harus true");
  if (config.ADMIN_HARD_DELETE) problems.push("ADMIN_HARD_DELETE harus false (ledger append-only)");
  if (!config.PUBLIC_BASE_URL.startsWith("https://")) problems.push("PUBLIC_BASE_URL harus https");
  // Nilai contoh dari .env.example (GANTI_..., example.com) tidak boleh terbawa ke production.
  if (/GANTI_/i.test(config.DATABASE_URL)) problems.push("DATABASE_URL masih memakai password contoh (GANTI_...)");
  if (/example\.(com|org|net)/i.test(config.PUBLIC_BASE_URL)) problems.push("PUBLIC_BASE_URL masih alamat contoh (example.com)");
  if (problems.length) {
    console.error("Konfigurasi production tidak aman:\n- " + problems.join("\n- "));
    process.exit(1);
  }
}
