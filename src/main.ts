/**
 * Entrypoint modular monolith. Satu image, beberapa peran proses:
 *   node dist/main.js          → api    (webhook/polling Telegram + dashboard admin)
 *   node dist/main.js worker   → worker (timeout dispatch, pengingat live location, housekeeping) — jalankan 1 instance
 *   node dist/main.js all      → keduanya (praktis untuk development)
 */
import { setDefaultResultOrder } from "node:dns";
import { setDefaultAutoSelectFamilyAttemptTimeout } from "node:net";
import { assertProductionConfig, config } from "./config.js";
import { prisma } from "./db.js";
import { setNotifier } from "./core/notifier.js";
import { telegram } from "./channels/telegram/client.js";
import { TelegramNotifier } from "./channels/telegram/notifier.js";
import { registerCommands, registerWebhook, startPolling } from "./channels/telegram/updates.js";
import { buildServer } from "./server.js";
import { startWorker } from "./worker.js";

// Banyak jaringan Docker/ISP tidak punya rute IPv6 → koneksi pertama ke Telegram timeout. Utamakan IPv4.
setDefaultResultOrder("ipv4first");
// Happy-eyeballs Node hanya memberi 250 ms per alamat; RTT ke server Telegram dari ID sering > 250 ms,
// sehingga IPv4 dibatalkan, IPv6 ENETUNREACH → fetch ETIMEDOUT. Beri waktu cukup per percobaan.
setDefaultAutoSelectFamilyAttemptTimeout(2500);

const role = (process.argv[2] ?? "api") as "api" | "worker" | "all";

async function retry<T>(fn: () => Promise<T>, attempts = 5): Promise<T> {
  for (let i = 1; ; i++) {
    try {
      return await fn();
    } catch (e) {
      if (i >= attempts) throw e;
      await new Promise((r) => setTimeout(r, 2_000 * i));
    }
  }
}
const controller = new AbortController();

async function main() {
  assertProductionConfig();
  setNotifier(new TelegramNotifier(telegram));

  if (role === "worker" || role === "all") startWorker(controller.signal);

  if (role === "api" || role === "all") {
    const app = await buildServer();
    await app.listen({ host: "0.0.0.0", port: config.PORT });
    controller.signal.addEventListener("abort", () => void app.close());

    if (!telegram.enabled || config.TELEGRAM_MODE === "off") {
      app.log.warn("Telegram nonaktif (TELEGRAM_BOT_TOKEN kosong atau TELEGRAM_MODE=off).");
    } else {
      void retry(registerCommands).catch((e) => app.log.error(`setMyCommands gagal: ${e.message}`));
      if (config.TELEGRAM_MODE === "webhook") await retry(registerWebhook);
      else void startPolling(controller.signal);
    }
  }
}

async function shutdown(signal: string) {
  console.info(`[main] ${signal} diterima, mematikan…`);
  controller.abort();
  setTimeout(() => process.exit(0), 5_000).unref();
  await prisma.$disconnect().catch(() => {});
}

process.on("SIGTERM", () => void shutdown("SIGTERM"));
process.on("SIGINT", () => void shutdown("SIGINT"));
process.on("unhandledRejection", (e) => console.error("[main] unhandledRejection:", e));

main().catch((e) => {
  console.error("[main] gagal start:", e);
  process.exit(1);
});
