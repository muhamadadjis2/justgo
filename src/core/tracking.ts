/**
 * Live location runner → bot → customer.
 * Bot tidak bisa menyalakan GPS runner; "wajib" = backend menahan status berikutnya
 * sampai live location aktif & segar, plus pengingat dan alert admin.
 */
import { prisma } from "../db.js";
import type { OrderTrackingSession } from "../generated/prisma/client.js";
import { config } from "../config.js";
import { DomainError } from "../lib/errors.js";
import { haversineKm, haversineM, isValidCoord } from "../lib/geo.js";
import { activeZones, allowedZones, runnerAllowedZoneIds, zoneNames, zonesForPoint } from "./zones.js";
import { esc, hhmm } from "../lib/format.js";
import { notifier, safeNotify, type LiveLoc } from "./notifier.js";
import { retryWaitingOrders, updateRunnerPosition } from "./dispatch.js";

export interface IncomingLocation {
  lat: number;
  lng: number;
  accuracyM?: number | null;
  heading?: number | null;
  livePeriod?: number | null;
  isEdit: boolean;
  at: Date;
}

const MAX_ACCURACY_M = 200;
const MAX_SPEED_KMH = 150;

export async function openSessionForRunner(runnerUserId: number) {
  return prisma.orderTrackingSession.findFirst({
    where: { runnerUserId, status: { not: "CLOSED" } },
    include: { order: true },
  });
}

/** Proses lokasi dari runner. Mengembalikan teks balasan untuk runner (atau null bila diam). */
export async function handleRunnerLocation(runnerUserId: number, loc: IncomingLocation): Promise<string | null> {
  if (!isValidCoord(loc)) return null;
  await updateRunnerPosition(runnerUserId, loc, loc.at);

  const session = await openSessionForRunner(runnerUserId);
  if (!session) {
    if (loc.isEdit) return null; // live location saat ON DUTY: cukup perbarui posisi diam-diam
    const runner = await prisma.runner.findUnique({ where: { userId: runnerUserId } });
    if (runner?.dutyStatus === "ON_DUTY") await retryWaitingOrders(loc.at, true);
    const mine = allowedZones(await activeZones(), await runnerAllowedZoneIds(runnerUserId));
    const here = zonesForPoint(mine, loc);
    return here.length
      ? `📍 Lokasi diperbarui. Kamu siap menerima order di area <b>${esc(zoneNames(here))}</b>.`
      : `⚠️ Lokasi diperbarui, tapi kamu berada di <b>luar area kerja kamu</b> (${esc(zoneNames(mine))}) sehingga belum bisa menerima order.`;
  }

  // Pesan lokasi pertama harus Live Location (punya live_period), bukan pin statis.
  if (!loc.isEdit && !loc.livePeriod)
    return "⚠️ Itu lokasi sekali kirim. Kirim <b>Live Location</b>: 📎 → Lokasi → <b>Bagikan Lokasi Terkini</b>.";

  let flagReason: string | null = null;
  if (loc.accuracyM != null && loc.accuracyM > MAX_ACCURACY_M) flagReason = "LOW_ACCURACY";
  if (session.lastLat != null && session.lastLng != null && session.lastPingAt) {
    const hours = (loc.at.getTime() - session.lastPingAt.getTime()) / 3_600_000;
    const km = haversineKm({ lat: session.lastLat, lng: session.lastLng }, loc);
    if (hours > 0 && km > 0.2 && km / hours > MAX_SPEED_KMH) flagReason = "IMPOSSIBLE_SPEED";
  }

  await prisma.locationPing.create({
    data: {
      sessionId: session.id,
      lat: loc.lat,
      lng: loc.lng,
      accuracyM: loc.accuracyM ?? null,
      heading: loc.heading ?? null,
      recordedAt: loc.at,
      flagged: flagReason != null,
      flagReason,
    },
  });
  const wasStatus = session.status;
  const updated = await prisma.orderTrackingSession.update({
    where: { id: session.id },
    data: {
      status: "LIVE",
      liveStartedAt: session.liveStartedAt ?? loc.at,
      lastPingAt: loc.at,
      lastLat: loc.lat,
      lastLng: loc.lng,
      ...(loc.livePeriod ? { liveUntil: new Date(loc.at.getTime() + loc.livePeriod * 1000) } : {}),
      ...(wasStatus !== "LIVE" ? { adminAlertedAt: null } : {}),
    },
  });

  if (wasStatus === "STALE")
    await safeNotify(() => notifier().send(session.customerUserId, { text: "📍 Lokasi driver aktif lagi." }));

  await maybeRelay(updated, loc);
  await checkArrival(session.order, loc, session.customerUserId);

  if (wasStatus === "WAITING_LIVE") return "✅ Live location aktif.";
  if (wasStatus === "STALE") return "✅ Live location aktif kembali.";
  return null;
}

/** Relay ke customer dengan throttle. Klaim slot relay secara atomic agar tidak dobel kirim. */
async function maybeRelay(s: OrderTrackingSession, loc: LiveLoc & { at: Date }) {
  const cutoff = new Date(loc.at.getTime() - config.RELAY_THROTTLE_SECONDS * 1000);
  const claim = await prisma.orderTrackingSession.updateMany({
    where: { id: s.id, status: { not: "CLOSED" }, OR: [{ lastRelayAt: null }, { lastRelayAt: { lte: cutoff } }] },
    data: { lastRelayAt: loc.at },
  });
  if (claim.count !== 1) return;

  const p: LiveLoc = { lat: loc.lat, lng: loc.lng, accuracyM: loc.accuracyM, heading: loc.heading };
  const botLiveExpired =
    !s.customerLiveSentAt || loc.at.getTime() - s.customerLiveSentAt.getTime() > (config.BOT_LIVE_PERIOD_SECONDS - 60) * 1000;
  if (s.customerLiveMessageRef && !botLiveExpired) {
    try {
      await notifier().updateLiveLocation(s.customerUserId, s.customerLiveMessageRef, p);
      return;
    } catch {
      // live period pesan bot habis / pesan dihapus → kirim pesan live baru
    }
  }
  const ref = await safeNotify(() => notifier().sendLiveLocation(s.customerUserId, p, config.BOT_LIVE_PERIOD_SECONDS));
  if (ref)
    await prisma.orderTrackingSession.update({
      where: { id: s.id },
      data: { customerLiveMessageRef: ref, customerLiveSentAt: loc.at },
    });
}

const arrivalNotified = new Set<string>();

async function checkArrival(
  order: { id: number; status: string; storeLat: number | null; storeLng: number | null; dropoffLat: number; dropoffLng: number },
  loc: { lat: number; lng: number },
  customerUserId: number,
) {
  if (order.status === "ON_DELIVERY") {
    const key = `drop:${order.id}`;
    if (!arrivalNotified.has(key) && haversineM(loc, { lat: order.dropoffLat, lng: order.dropoffLng }) <= config.ARRIVAL_RADIUS_M) {
      arrivalNotified.add(key);
      await safeNotify(() => notifier().send(customerUserId, { text: "🛵 Driver sudah dekat!" }));
    }
  }
}

/** Gate: lokasi live harus segar (dipakai untuk Mulai Antar). */
export function assertLiveFresh(s: Pick<OrderTrackingSession, "status" | "lastPingAt"> | null, maxAgeSeconds: number, now: Date) {
  if (!s || s.status === "WAITING_LIVE" || !s.lastPingAt || now.getTime() - s.lastPingAt.getTime() > maxAgeSeconds * 1000)
    throw new DomainError(
      "LIVE_REQUIRED",
      "📍 Aktifkan Live Location dulu: 📎 → Lokasi → <b>Bagikan Lokasi Terkini</b>, lalu coba lagi.",
    );
}

export async function closeSession(orderId: number, now = new Date()) {
  const s = await prisma.orderTrackingSession.findUnique({ where: { orderId } });
  if (!s || s.status === "CLOSED") return;
  await prisma.orderTrackingSession.update({ where: { id: s.id }, data: { status: "CLOSED", closedAt: now } });
  if (s.customerLiveMessageRef) await safeNotify(() => notifier().stopLiveLocation(s.customerUserId, s.customerLiveMessageRef!));
  await safeNotify(() =>
    notifier().send(s.runnerUserId, { text: "📍 Boleh stop live location." }),
  );
  arrivalNotified.delete(`drop:${orderId}`);
}

/** Worker: pengingat & alert untuk live location yang belum aktif / berhenti. */
export async function checkTracking(now = new Date()) {
  const sessions = await prisma.orderTrackingSession.findMany({
    where: { status: { in: ["WAITING_LIVE", "LIVE", "STALE"] } },
    include: { order: { select: { code: true, status: true } } },
    take: 200,
  });
  for (const s of sessions) {
    const code = esc(s.order.code);
    if (s.status === "WAITING_LIVE") {
      const elapsed = (now.getTime() - s.createdAt.getTime()) / 1000;
      if (elapsed >= config.LIVE_REMIND_AFTER_SECONDS && s.reminderCount === 0) {
        await prisma.orderTrackingSession.update({ where: { id: s.id }, data: { reminderCount: 1, lastReminderAt: now } });
        await safeNotify(() =>
          notifier().send(s.runnerUserId, {
            text: `⏰ #${code}: bagikan Live Location (📎 → Lokasi → Bagikan Lokasi Terkini).`,
          }),
        );
      }
      if (elapsed >= config.LIVE_ALERT_AFTER_SECONDS && !s.adminAlertedAt) {
        await prisma.orderTrackingSession.update({ where: { id: s.id }, data: { adminAlertedAt: now } });
        await raiseOpsAlert(s.orderId, `Runner belum share live location ${Math.round(elapsed / 60)} menit setelah ACCEPT (order #${s.order.code}).`);
      }
      continue;
    }
    if (!s.lastPingAt) continue;
    const age = (now.getTime() - s.lastPingAt.getTime()) / 1000;
    if (s.status === "LIVE" && age >= config.STALE_AFTER_SECONDS) {
      await prisma.orderTrackingSession.update({
        where: { id: s.id },
        data: { status: "STALE", reminderCount: { increment: 1 }, lastReminderAt: now },
      });
      await safeNotify(() =>
        notifier().send(s.runnerUserId, {
          text: `⏰ #${code}: live location berhenti, bagikan ulang.`,
        }),
      );
      await safeNotify(() =>
        notifier().send(s.customerUserId, { text: `📍 Lokasi driver terakhir ${hhmm(s.lastPingAt!)}, sudah kami ingatkan.` }),
      );
    }
    if (age >= config.STALE_ALERT_SECONDS && !s.adminAlertedAt) {
      await prisma.orderTrackingSession.update({ where: { id: s.id }, data: { adminAlertedAt: now } });
      await raiseOpsAlert(s.orderId, `Live location runner berhenti ≥ ${Math.round(age / 60)} menit (order #${s.order.code}).`);
    }
  }
}

async function raiseOpsAlert(orderId: number, message: string) {
  await prisma.ticket.create({ data: { kind: "OPS_ALERT", orderId, message } });
  await safeNotify(() => notifier().admins(`🚨 ${esc(message)}`));
}
