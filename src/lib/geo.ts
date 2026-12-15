import { config } from "../config.js";

export interface LatLng {
  lat: number;
  lng: number;
}

const R_KM = 6371.0088;
const rad = (d: number) => (d * Math.PI) / 180;

/** Jarak garis lurus (Haversine) dalam km. Filter cepat, bukan jarak jalan. */
export function haversineKm(a: LatLng, b: LatLng): number {
  const dLat = rad(b.lat - a.lat);
  const dLng = rad(b.lng - a.lng);
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(rad(a.lat)) * Math.cos(rad(b.lat)) * Math.sin(dLng / 2) ** 2;
  return 2 * R_KM * Math.asin(Math.min(1, Math.sqrt(h)));
}

export const haversineM = (a: LatLng, b: LatLng) => haversineKm(a, b) * 1000;

export const zoneCenter = (): LatLng => ({ lat: config.ZONE_CENTER_LAT, lng: config.ZONE_CENTER_LNG });

export function isInsideServiceZone(p: LatLng, radiusKm = config.ZONE_RADIUS_KM): boolean {
  return isValidCoord(p) && haversineKm(zoneCenter(), p) <= radiusKm;
}

export function isValidCoord(p: LatLng): boolean {
  return Number.isFinite(p.lat) && Number.isFinite(p.lng) && Math.abs(p.lat) <= 90 && Math.abs(p.lng) <= 180;
}

export function formatDistance(km: number): string {
  return km < 1 ? `${Math.round(km * 1000)} m` : `${km.toFixed(1).replace(".", ",")} km`;
}
