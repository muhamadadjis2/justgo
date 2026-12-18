/**
 * Area layanan (service zones) + allowlist area kerja runner.
 *  - Order valid bila titik antar (dan toko, bila ada) berada di dalam satu area aktif yang sama.
 *  - Runner hanya ditawari order di area yang diizinkan untuknya; runner tanpa allowlist = semua area aktif.
 *  - Tabel kosong → area default dari .env (ZONE_CENTER_*, ZONE_RADIUS_KM) dibuat otomatis dengan id 1.
 */
import { prisma, isUniqueViolation, tx } from "../db.js";
import { config } from "../config.js";
import { DomainError } from "../lib/errors.js";
import { haversineKm, isValidCoord, type LatLng } from "../lib/geo.js";
import { audit } from "./audit.js";

export interface Zone {
  id: number;
  name: string;
  centerLat: number;
  centerLng: number;
  radiusKm: number;
}

/** Area default dari konfigurasi (dipakai sebagai seed & di unit test murni). */
export const configZone = (): Zone => ({
  id: 1,
  name: "Area Utama",
  centerLat: config.ZONE_CENTER_LAT,
  centerLng: config.ZONE_CENTER_LNG,
  radiusKm: config.ZONE_RADIUS_KM,
});

const TTL_MS = 15_000;
let cache: { at: number; zones: Zone[] } | null = null;

export function invalidateZones() {
  cache = null;
}

async function ensureSeeded() {
  if ((await prisma.serviceZone.count()) > 0) return;
  const z = configZone();
  try {
    await prisma.serviceZone.create({ data: { ...z, active: true } });
  } catch (e) {
    if (!isUniqueViolation(e)) throw e; // proses lain (api/worker) sudah membuatnya
  }
}

/** Semua area aktif (cache singkat agar dispatch tidak query tiap kandidat). */
export async function activeZones(): Promise<Zone[]> {
  if (cache && Date.now() - cache.at < TTL_MS) return cache.zones;
  await ensureSeeded();
  const zones = await prisma.serviceZone.findMany({
    where: { active: true },
    select: { id: true, name: true, centerLat: true, centerLng: true, radiusKm: true },
    orderBy: { id: "asc" },
  });
  cache = { at: Date.now(), zones };
  return zones;
}

export const zoneCenterOf = (z: Zone): LatLng => ({ lat: z.centerLat, lng: z.centerLng });

export const insideZone = (z: Zone, p: LatLng) => isValidCoord(p) && haversineKm(zoneCenterOf(z), p) <= z.radiusKm;

/** Area yang memuat titik, diurutkan dari yang paling "dalam" (jarak relatif ke pusat terkecil). */
export function zonesForPoint(zones: Zone[], p: LatLng): Zone[] {
  return zones
    .filter((z) => insideZone(z, p))
    .sort((a, b) => haversineKm(zoneCenterOf(a), p) / a.radiusKm - haversineKm(zoneCenterOf(b), p) / b.radiusKm);
}

/** Tentukan area order: harus memuat titik antar dan (bila ada) lokasi toko. */
export function resolveOrderZone(zones: Zone[], drop: LatLng, store?: LatLng | null): Zone | null {
  return zonesForPoint(zones, drop).find((z) => !store || insideZone(z, store)) ?? null;
}

export const allowedZones = (zones: Zone[], allowedIds: readonly number[]) =>
  allowedIds.length ? zones.filter((z) => allowedIds.includes(z.id)) : zones;

export const zoneNames = (zones: Zone[]) => zones.map((z) => z.name).join(", ") || "-";

export async function runnerAllowedZoneIds(runnerUserId: number): Promise<number[]> {
  const rows = await prisma.runnerZone.findMany({ where: { runnerUserId }, select: { zoneId: true } });
  return rows.map((r) => r.zoneId);
}

// ------------------------------------------------------------------ admin

export interface ZoneInput {
  name: string;
  centerLat: number;
  centerLng: number;
  radiusKm: number;
}

function validateZone(z: ZoneInput): ZoneInput {
  const name = z.name.trim().slice(0, 80);
  if (name.length < 2) throw new DomainError("INVALID_ZONE", "Nama area wajib diisi.");
  if (!isValidCoord({ lat: z.centerLat, lng: z.centerLng })) throw new DomainError("INVALID_ZONE", "Koordinat pusat tidak valid.");
  if (!Number.isFinite(z.radiusKm) || z.radiusKm < 0.2 || z.radiusKm > 20)
    throw new DomainError("INVALID_ZONE", "Radius harus 0,2–20 km.");
  return { name, centerLat: z.centerLat, centerLng: z.centerLng, radiusKm: Math.round(z.radiusKm * 100) / 100 };
}

/** "lat, lng" atau link Google Maps yang memuat "@lat,lng" / "q=lat,lng". */
/**
 * Koordinat dari teks bebas: "-6.93, 107.60", link Google Maps (@lat,lng · q=lat,lng · !3dlat!4dlng),
 * atau link OpenStreetMap (mlat=..&mlon=..). Link pendek (maps.app.goo.gl) tidak berisi koordinat → null.
 */
export function parseLatLng(raw: string): LatLng | null {
  const pin = raw.match(/!3d(-?\d{1,2}\.\d+)!4d(-?\d{1,3}\.\d+)/) ?? raw.match(/mlat=(-?\d{1,2}\.\d+)&mlon=(-?\d{1,3}\.\d+)/);
  const m = pin ?? raw.match(/(-?\d{1,2}\.\d+)\s*,\s*(-?\d{1,3}\.\d+)/);
  if (!m) return null;
  const p = { lat: Number(m[1]), lng: Number(m[2]) };
  return isValidCoord(p) ? p : null;
}

export async function createZone(input: ZoneInput, adminId: number) {
  const data = validateZone(input);
  await ensureSeeded();
  const z = await tx(async (t) => {
    const z = await t.serviceZone.create({ data });
    await audit(t, { actorType: "ADMIN", actorId: adminId, action: "zone.create", entity: "zone", entityId: z.id, after: data });
    return z;
  });
  invalidateZones();
  return z;
}

export async function updateZone(
  id: number,
  patch: { name?: string; centerLat?: number; centerLng?: number; radiusKm?: number; active?: boolean },
  adminId: number,
) {
  const z = await tx(async (t) => {
    const before = await t.serviceZone.findUniqueOrThrow({ where: { id } });
    const geo =
      patch.name != null || patch.centerLat != null || patch.centerLng != null || patch.radiusKm != null
        ? validateZone({
            name: patch.name ?? before.name,
            centerLat: patch.centerLat ?? before.centerLat,
            centerLng: patch.centerLng ?? before.centerLng,
            radiusKm: patch.radiusKm ?? before.radiusKm,
          })
        : null;
    if (geo && geo.name.toLowerCase() !== before.name.toLowerCase()
      && (await t.serviceZone.count({ where: { name: geo.name, id: { not: id } } })) > 0)
      throw new DomainError("INVALID_ZONE", "Nama area sudah dipakai area lain.");
    if (patch.active === false && (await t.serviceZone.count({ where: { active: true, id: { not: id } } })) === 0)
      throw new DomainError("LAST_ZONE", "Minimal harus ada satu area aktif.");
    const z = await t.serviceZone.update({
      where: { id },
      data: {
        ...(geo ?? {}),
        ...(patch.active != null ? { active: patch.active } : {}),
      },
    });
    const pick = (x: typeof before) => ({ name: x.name, centerLat: x.centerLat, centerLng: x.centerLng, radiusKm: x.radiusKm, active: x.active });
    await audit(t, { actorType: "ADMIN", actorId: adminId, action: "zone.update", entity: "zone", entityId: id, before: pick(before), after: pick(z) });
    return z;
  });
  invalidateZones();
  return z;
}

/** Ganti allowlist area runner. Daftar kosong = boleh di semua area aktif. */
export async function setRunnerZones(runnerUserId: number, zoneIds: number[], adminId: number) {
  const ids = [...new Set(zoneIds.filter((n) => Number.isSafeInteger(n) && n > 0))];
  await tx(async (t) => {
    await t.runner.findUniqueOrThrow({ where: { userId: runnerUserId } });
    if (ids.length && (await t.serviceZone.count({ where: { id: { in: ids } } })) !== ids.length)
      throw new DomainError("INVALID_ZONE", "Area tidak ditemukan.");
    const before = (await t.runnerZone.findMany({ where: { runnerUserId } })).map((r) => r.zoneId);
    await t.runnerZone.deleteMany({ where: { runnerUserId } });
    if (ids.length) await t.runnerZone.createMany({ data: ids.map((zoneId) => ({ runnerUserId, zoneId })) });
    await audit(t, { actorType: "ADMIN", actorId: adminId, action: "runner.zones", entity: "runner", entityId: runnerUserId, before: { zones: before }, after: { zones: ids } });
  });
}
