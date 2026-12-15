/**
 * Worker/scheduler (satu instance): timeout penawaran 60 detik, retry NO_RUNNER, auto-cancel,
 * pengingat live location, ringkasan admin, dan pembersihan data sesuai masa retensi.
 * Semua operasi idempotent & aman berjalan paralel dengan proses API (conditional update).
 */
import { prisma } from "./db.js";
import { config } from "./config.js";
import { expireOffers, retryWaitingOrders } from "./core/dispatch.js";
import { autoCancelStale, kickStuckDispatches } from "./core/orders.js";
import { checkTracking } from "./core/tracking.js";
import { reconcile } from "./core/wallet.js";
import { notifier, safeNotify } from "./core/notifier.js";
import { adminSchedules } from "./core/ops.js";

async function tick() {
  const now = new Date();
  // Maintenance: driver & customer tidak bisa merespons bot → bekukan dispatch, timeout, auto-cancel & pengingat.
  if (config.MAINTENANCE_MODE) return adminSchedules(now);
  await expireOffers(now);
  await kickStuckDispatches(now);
  await retryWaitingOrders(now);
  await autoCancelStale(now);
  await checkTracking(now);
  await adminSchedules(now); // ringkasan harian & pengingat cutoff penarikan ke admin Telegram
}

async function housekeeping() {
  const now = Date.now();
  const pingCutoff = new Date(now - config.PING_RETENTION_DAYS * 86_400_000);
  await prisma.locationPing.deleteMany({ where: { recordedAt: { lt: pingCutoff } } });
  await prisma.webhookEvent.deleteMany({ where: { receivedAt: { lt: new Date(now - 7 * 86_400_000) } } });
  await prisma.adminSession.deleteMany({ where: { expiresAt: { lt: new Date(now) } } });
  await prisma.paymentTopup.updateMany({
    where: { status: "AWAITING_PROOF", createdAt: { lt: new Date(now - 24 * 3_600_000) } },
    data: { status: "EXPIRED" },
  });
  const mismatch = await reconcile(prisma);
  if (mismatch.length) {
    console.error("[worker] REKONSILIASI GAGAL:", mismatch);
    await safeNotify(() => notifier().admins(`🚨 Rekonsiliasi saldo tidak cocok untuk ${mismatch.length} wallet. Cek segera.`));
  }
}

export function startWorker(signal: AbortSignal) {
  let running = false;
  const loop = setInterval(async () => {
    if (running || signal.aborted) return;
    running = true;
    try {
      await tick();
    } catch (e) {
      console.error("[worker] tick error:", e);
    } finally {
      running = false;
    }
  }, 2_000);

  const hk = setInterval(() => housekeeping().catch((e) => console.error("[worker] housekeeping error:", e)), 60 * 60_000);
  void housekeeping().catch((e) => console.error("[worker] housekeeping error:", e));

  signal.addEventListener("abort", () => {
    clearInterval(loop);
    clearInterval(hk);
  });
  console.info("[worker] berjalan");
}
