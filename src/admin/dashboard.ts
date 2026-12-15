import { prisma } from "../db.js";
import { esc, rupiah } from "../lib/format.js";
import { ICONS } from "./icons.js";
import { ago, kpi, sectionTitle } from "./html.js";

const FINAL = ["COMPLETED", "CANCELLED", "REFUNDED"] as const;
const ACTIVE = ["DISPATCHING", "RUNNER_TO_STORE", "SHOPPING_DONE", "ON_DELIVERY"] as const;
const STALE_MS = 15 * 60_000;

/** Awal hari ini (WIB) sebagai Date UTC. */
export function startOfTodayWib(now = new Date()) {
  return new Date(now.toLocaleDateString("en-CA", { timeZone: "Asia/Jakarta" }) + "T00:00:00+07:00");
}

import { actionCounts } from "../core/ops.js";
export { actionCounts };
import type { ActionCounts } from "../core/ops.js";

export const navCounts = (c: ActionCounts) => ({
  order: c.noRunner + c.review,
  runner: c.onDuty,
  topup: c.topups,
  pendaftar: c.newUsers,
  penarikan: c.payouts,
  tiket: c.tickets,
  ulasan: c.lowRatings,
});

// ---------------------------------------------------------------- peta (SVG)
type Pt = { lat: number; lng: number };
type MapZone = { id: number; name: string; centerLat: number; centerLng: number; radiusKm: number };
type MapRunner = { id: number; name: string; lat: number; lng: number; busy: boolean; stale: boolean; seen: Date | null };
type MapOrder = { id: number; code: string; lat: number; lng: number; reason: string };

const W = 600;
const H = 340;
const svgIcon = (name: string, x: number, y: number, size: number, stroke = "#fff") =>
  `<svg x="${x}" y="${y}" width="${size}" height="${size}" viewBox="0 0 24 24" fill="none" stroke="${stroke}" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round">${ICONS[name] ?? ""}</svg>`;

function projector(zone: MapZone) {
  const scale = 135 / Math.max(zone.radiusKm, 0.2); // px per km → lingkaran area ±135 px
  const cos = Math.cos((zone.centerLat * Math.PI) / 180);
  return (p: Pt) => {
    const x = W / 2 + (p.lng - zone.centerLng) * 111.32 * cos * scale;
    const y = H / 2 - (p.lat - zone.centerLat) * 110.574 * scale;
    const inside = x >= 18 && x <= W - 18 && y >= 18 && y <= H - 18;
    return { x: Math.min(W - 18, Math.max(18, x)), y: Math.min(H - 18, Math.max(18, y)), inside, scale };
  };
}

function mapSvg(zone: MapZone, zones: MapZone[], runners: MapRunner[], orders: MapOrder[]) {
  const proj = projector(zone);
  const r1 = proj({ lat: zone.centerLat, lng: zone.centerLng }).scale;
  const fences = zones
    .map((z) => {
      const c = proj({ lat: z.centerLat, lng: z.centerLng });
      const sel = z.id === zone.id;
      return `<circle cx="${c.x.toFixed(1)}" cy="${c.y.toFixed(1)}" r="${(z.radiusKm * r1).toFixed(1)}" fill="${sel ? "rgba(249,115,22,0.05)" : "rgba(148,163,184,0.04)"}" stroke="${sel ? "rgba(249,115,22,0.55)" : "rgba(148,163,184,0.25)"}" stroke-width="1.5" stroke-dasharray="8 8"/>`;
    })
    .join("");
  const center = proj({ lat: zone.centerLat, lng: zone.centerLng });
  const runnerPins = runners
    .map((r) => {
      const p = proj(r);
      const color = r.stale ? "#64748b" : r.busy ? "#2563eb" : "#10b981";
      const label = esc(r.name.length > 12 ? r.name.slice(0, 11) + "…" : r.name);
      const w = Math.max(34, label.length * 6.4 + 14);
      const state = r.stale ? "lokasi lama" : r.busy ? "mengantar" : "standby";
      return `<a href="/admin/users/${r.id}" class="map-pin"${p.inside ? "" : ' opacity="0.6"'}><title>${esc(r.name)} — ${state}${r.seen ? ` · lokasi ${ago(r.seen)}` : ""}${p.inside ? "" : " · di luar peta"}</title>
<circle cx="${p.x.toFixed(1)}" cy="${p.y.toFixed(1)}" r="19" fill="${color}" fill-opacity="0.25"/>
<circle cx="${p.x.toFixed(1)}" cy="${p.y.toFixed(1)}" r="14" fill="${color}" stroke="#fff" stroke-width="2"/>
${svgIcon("bike", p.x - 8, p.y - 8, 16)}
<rect x="${(p.x - w / 2).toFixed(1)}" y="${(p.y + 20).toFixed(1)}" width="${w.toFixed(1)}" height="16" rx="4" fill="#020617" fill-opacity="0.9" stroke="#334155"/>
<text x="${p.x.toFixed(1)}" y="${(p.y + 31.5).toFixed(1)}" text-anchor="middle" font-size="10" font-weight="700" fill="#fff">${label}</text></a>`;
    })
    .join("");
  const orderPins = orders
    .map((o) => {
      const p = proj(o);
      const w = o.code.length * 7.2 + 30;
      const x = p.x - w / 2;
      const y = p.y - 11;
      return `<a href="/admin/orders/${o.id}" class="map-pin"><title>${esc(o.code)} — ${esc(o.reason)}${p.inside ? "" : " · di luar peta"}</title>
<rect class="pin-pulse" x="${x.toFixed(1)}" y="${y.toFixed(1)}" width="${w.toFixed(1)}" height="22" rx="11" fill="#e11d48"/>
<rect x="${x.toFixed(1)}" y="${y.toFixed(1)}" width="${w.toFixed(1)}" height="22" rx="11" fill="#e11d48" stroke="#fda4af"/>
${svgIcon("circle-alert", x + 8, y + 5, 12)}
<text x="${(x + 24).toFixed(1)}" y="${(y + 15).toFixed(1)}" font-size="11" font-weight="800" fill="#fff" letter-spacing="0.4">${esc(o.code)}</text></a>`;
    })
    .join("");
  const empty =
    !runners.length && !orders.length
      ? `<text x="${W / 2}" y="${H / 2 + 34}" text-anchor="middle" font-size="12" fill="#94a3b8">Belum ada runner ON DUTY dengan lokasi live di area ini</text>`
      : "";
  return `<svg class="absolute inset-0 w-full h-full" viewBox="0 0 ${W} ${H}" preserveAspectRatio="xMidYMid meet" font-family="Plus Jakarta Sans, Inter, sans-serif">
<path d="M -20 95 Q 280 140 620 85" fill="none" stroke="rgba(148,163,184,0.12)" stroke-width="2" stroke-dasharray="10 10"/>
<path d="M 40 330 Q 260 220 560 290" fill="none" stroke="rgba(59,130,246,0.18)" stroke-width="2.5"/>
${fences}
<circle cx="${center.x}" cy="${center.y}" r="4" fill="#f97316"/><circle cx="${center.x}" cy="${center.y}" r="9" fill="none" stroke="rgba(249,115,22,0.5)"/>
${empty}${runnerPins}${orderPins}</svg>`;
}

// ---------------------------------------------------------------- grafik per jam (SVG)
const HOURS = Array.from({ length: 16 }, (_, i) => i + 7); // 07:00–22:00

function niceMax(n: number) {
  // kelipatan 4 → 5 garis bantu (0, ¼, ½, ¾, maks) selalu bilangan bulat
  for (const s of [4, 8, 12, 20, 40, 60, 80, 100, 200, 400, 600, 1000]) if (n <= s) return s;
  return Math.ceil(n / 400) * 400;
}

function chartSvg(counts: number[]) {
  const max = niceMax(Math.max(...counts, 1));
  const [x0, x1, y0, y1] = [34, 512, 12, 196];
  const ticks = [0, 0.25, 0.5, 0.75, 1].map((f) => Math.round(max * f));
  const grid = ticks
    .map((t) => {
      const y = y1 - ((y1 - y0) * t) / max;
      return `<line x1="${x0}" x2="${x1}" y1="${y}" y2="${y}" stroke="#f1f5f9"/><text x="${x0 - 8}" y="${y + 3.5}" text-anchor="end" font-size="10" fill="#94a3b8">${t}</text>`;
    })
    .join("");
  const slot = (x1 - x0) / counts.length;
  const bw = Math.min(26, slot * 0.62);
  const bars = counts
    .map((c, i) => {
      const cx = x0 + slot * i + slot / 2;
      const h = Math.max(c ? 4 : 2, ((y1 - y0) * c) / max);
      const hour = String(HOURS[i]).padStart(2, "0");
      return `<rect class="${c ? "bar" : ""}" x="${(cx - bw / 2).toFixed(1)}" y="${(y1 - h).toFixed(1)}" width="${bw.toFixed(1)}" height="${h.toFixed(1)}" rx="4"${c ? "" : ' fill="#e2e8f0"'}><title>${hour}:00 — ${c} order</title></rect>${
        i % 2 === 0 ? `<text x="${cx.toFixed(1)}" y="${y1 + 18}" text-anchor="middle" font-size="10" fill="#94a3b8">${hour}:00</text>` : ""
      }`;
    })
    .join("");
  return `<svg class="w-full h-auto" viewBox="0 0 520 220" font-family="Inter, sans-serif" role="img" aria-label="Grafik order per jam">${grid}<line x1="${x0}" x2="${x1}" y1="${y1}" y2="${y1}" stroke="#e2e8f0"/>${bars}</svg>`;
}

// ---------------------------------------------------------------- data peta live (dipakai halaman & /admin/map.json)
export async function liveMapData(zoneParam: unknown) {
  const [zones, runners, urgent] = await Promise.all([
    prisma.serviceZone.findMany({ where: { active: true }, orderBy: { id: "asc" }, select: { id: true, name: true, centerLat: true, centerLng: true, radiusKm: true } }),
    prisma.runner.findMany({
      where: { dutyStatus: "ON_DUTY", lastLat: { not: null }, lastLng: { not: null } },
      select: { userId: true, activeOrderCount: true, lastLat: true, lastLng: true, locationUpdatedAt: true, user: { select: { name: true } } },
      take: 200,
    }),
    prisma.order.findMany({
      where: { OR: [{ status: "NO_RUNNER_AVAILABLE" }, { status: "DISPUTED" }, { needsReview: true, status: { notIn: [...FINAL] } }] },
      select: { id: true, code: true, status: true, dropoffLat: true, dropoffLng: true, reviewNote: true },
      orderBy: { createdAt: "desc" },
      take: 30,
    }),
  ]);
  const zoneId = Number(zoneParam);
  const zone = zones.find((z) => z.id === zoneId) ?? zones[0] ?? null;
  const now = Date.now();
  const mapRunners: MapRunner[] = runners.map((r) => ({
    id: r.userId,
    name: r.user.name.split(/\s+/)[0] || r.user.name,
    lat: r.lastLat!,
    lng: r.lastLng!,
    busy: r.activeOrderCount > 0,
    stale: !r.locationUpdatedAt || now - r.locationUpdatedAt.getTime() > STALE_MS,
    seen: r.locationUpdatedAt,
  }));
  const mapOrders: MapOrder[] = urgent.map((o) => ({
    id: o.id,
    code: o.code,
    lat: o.dropoffLat,
    lng: o.dropoffLng,
    reason: o.status === "NO_RUNNER_AVAILABLE" ? "belum ada runner" : o.status === "DISPUTED" ? "sengketa / ditinjau admin" : (o.reviewNote ?? "perlu ditinjau"),
  }));
  return { zone, zones, runners: mapRunners, orders: mapOrders };
}

/** Versi JSON untuk browser (nama dikirim mentah; admin.js menampilkan via textContent, bukan innerHTML). */
export function mapJson(d: Awaited<ReturnType<typeof liveMapData>>) {
  return {
    zoneId: d.zone?.id ?? null,
    zones: d.zones.map((z) => ({ id: z.id, name: z.name, lat: z.centerLat, lng: z.centerLng, radiusM: Math.round(z.radiusKm * 1000) })),
    runners: d.runners.map((r) => ({ id: r.id, name: r.name, lat: r.lat, lng: r.lng, state: r.stale ? "stale" : r.busy ? "busy" : "idle", seen: r.seen ? ago(r.seen) : null })),
    orders: d.orders.map((o) => ({ id: o.id, code: o.code, lat: o.lat, lng: o.lng, reason: o.reason })),
  };
}

const starStat = (label: string, avg: number | null) =>
  `<div class="rounded-xl bg-slate-50 border border-slate-100 p-3"><p class="text-[11px] text-slate-400">${label}</p><p class="text-xl font-extrabold ${avg != null && avg < 3.5 ? "text-rose-600" : "text-amber-500"} tabular-nums mt-0.5">${avg == null ? "—" : avg.toLocaleString("id-ID", { maximumFractionDigits: 1 }) + "★"}</p></div>`;

/** JSON aman disisipkan di <script type="application/json"> (tidak bisa menutup tag). */
const inlineJson = (v: unknown) => JSON.stringify(v).replace(/</g, "\\u003c").replace(/>/g, "\\u003e").replace(/&/g, "\\u0026");

// ---------------------------------------------------------------- halaman
export async function dashboardHtml(zoneParam: unknown) {
  const today = startOfTodayWib();
  const week = new Date(Date.now() - 7 * 86400_000);
  const [c, active, done, live, todayOrders, weekDone, weekEnded, topStore, ratingAgg, recentRatings] = await Promise.all([
    actionCounts(),
    prisma.order.count({ where: { status: { in: [...ACTIVE] } } }),
    prisma.order.aggregate({ where: { status: "COMPLETED", completedAt: { gte: today } }, _count: true, _sum: { platformFee: true } }),
    liveMapData(zoneParam),
    prisma.order.findMany({ where: { createdAt: { gte: today } }, select: { createdAt: true } }),
    prisma.order.findMany({ where: { status: "COMPLETED", completedAt: { gte: week }, acceptedAt: { not: null } }, select: { acceptedAt: true, completedAt: true } }),
    prisma.order.groupBy({ by: ["status"], where: { status: { in: [...FINAL] }, updatedAt: { gte: week } }, _count: true }),
    prisma.order.groupBy({ by: ["storeName"], where: { createdAt: { gte: week } }, _count: { _all: true }, orderBy: { _count: { storeName: "desc" } }, take: 1 }),
    prisma.orderRating.aggregate({ where: { createdAt: { gte: week } }, _avg: { driverStars: true, appStars: true }, _count: true }),
    prisma.orderRating.findMany({ orderBy: { createdAt: "desc" }, take: 5, include: { order: { select: { code: true } } } }),
  ]);

  // --- peta
  const { zone, zones, runners: mapRunners, orders: mapOrders } = live;
  const zoneTabs =
    zones.length > 1
      ? `<div class="flex flex-wrap gap-1.5">${zones
          .map((z) => `<a href="/admin?zone=${z.id}" class="px-2.5 py-1 rounded-lg text-[11px] font-semibold ${z.id === zone?.id ? "bg-slate-900 text-white" : "bg-slate-100 text-slate-600 hover:bg-slate-200"}">${esc(z.name)}</a>`)
          .join("")}</div>`
      : "";
  const legend = `<div class="flex flex-wrap items-center gap-3 text-[11px] font-medium text-slate-600">
<span class="flex items-center gap-1.5"><span class="w-2 h-2 rounded-full bg-emerald-500"></span>Standby</span>
<span class="flex items-center gap-1.5"><span class="w-2 h-2 rounded-full bg-blue-500"></span>Mengantar</span>
<span class="flex items-center gap-1.5"><span class="w-2 h-2 rounded-full bg-slate-500"></span>Lokasi lama</span>
<span class="flex items-center gap-1.5"><span class="w-2 h-2 rounded-full bg-rose-500"></span>Perlu Aksi</span></div>`;
  const mapPill = (pos: string, emoji: string, text: string) =>
    `<div class="absolute ${pos} px-3 py-1.5 rounded-lg bg-slate-900/90 border border-slate-700/80 text-[11px] font-semibold text-slate-200 flex items-center gap-1.5 shadow-md pointer-events-none"><span>${emoji}</span><span>${text}</span></div>`;
  // Peta jalan asli (Leaflet + OpenStreetMap) dipasang admin.js di #live-map; SVG di dalamnya = fallback tanpa JS/tile.
  const map = zone
    ? `<div class="relative w-full aspect-[600/340] rounded-xl campus-map-bg overflow-hidden border border-slate-800 select-none">
<div id="live-map" class="absolute inset-0 z-0" data-src="/admin/map.json?zone=${zone.id}">${mapSvg(zone, zones, mapRunners, mapOrders)}</div>
<script type="application/json" id="live-map-data">${inlineJson(mapJson(live))}</script>
${mapPill("top-3.5 left-3.5 z-[500]", "📍", esc(zone.name))}
${mapPill("top-3.5 right-3.5 z-[500]", "⭕", `Radius ${zone.radiusKm.toLocaleString("id-ID")} km`)}
${mapPill("bottom-7 left-3.5 z-[500]", "🛵", `<span data-map-runners>${mapRunners.length}</span> runner di peta`)}
${mapPill("bottom-7 right-3.5 z-[500]", "🚨", `<span data-map-orders>${mapOrders.length}</span> order perlu aksi`)}
</div>`
    : `<div class="rounded-xl campus-map-bg aspect-[600/340] flex items-center justify-center text-sm text-slate-400">Belum ada area aktif. <a class="ml-1 text-orange-400 font-semibold" href="/admin/zones">Buat area</a></div>`;

  // --- grafik
  const counts = HOURS.map(() => 0);
  for (const o of todayOrders) {
    const h = Number(o.createdAt.toLocaleString("en-GB", { timeZone: "Asia/Jakarta", hour: "2-digit", hour12: false }));
    const i = HOURS.indexOf(h);
    if (i >= 0) counts[i]! += 1;
  }
  const peak = Math.max(...counts);
  const peakHour = peak ? `Puncak: ${String(HOURS[counts.indexOf(peak)]).padStart(2, "0")}:00 WIB` : "Belum ada order hari ini";
  const avgMin = weekDone.length
    ? Math.round(weekDone.reduce((s, o) => s + (o.completedAt!.getTime() - o.acceptedAt!.getTime()), 0) / weekDone.length / 60_000)
    : null;
  const ended = Object.fromEntries(weekEnded.map((g) => [g.status, g._count]));
  const totalEnded = (ended.COMPLETED ?? 0) + (ended.CANCELLED ?? 0) + (ended.REFUNDED ?? 0);
  const ratio = totalEnded ? (((ended.COMPLETED ?? 0) / totalEnded) * 100).toLocaleString("id-ID", { maximumFractionDigits: 1 }) + "%" : "—";
  const store = topStore[0]?.storeName ?? "—";

  return `
<section data-live-id="kpi-action">
  ${sectionTitle("Perlu tindakan segera", "bg-amber-500", "Klik kartu untuk membuka antrean")}
  <div class="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-6 gap-4">
    ${kpi(c.topups, "Top-up menunggu verifikasi", { href: "/admin/topups", icon: "wallet", color: "blue" })}
    ${kpi(c.runnersPending, "Runner menunggu verifikasi", { href: "/admin/runners", icon: "user-plus", color: "indigo" })}
    ${kpi(c.noRunner, "Order tanpa runner", { href: "/admin/orders?status=NO_RUNNER_AVAILABLE", icon: "user-x", color: "rose", alert: c.noRunner ? "rose" : undefined })}
    ${kpi(c.review, "Order perlu ditinjau", { href: "/admin/orders?status=review", icon: "circle-alert", color: "amber", alert: c.review ? "amber" : undefined })}
    ${kpi(c.tickets, "Tiket terbuka", { href: "/admin/tickets", icon: "life-buoy", color: "purple" })}
    ${kpi(c.payouts, "Penarikan runner", { href: "/admin/payouts", icon: "banknote", color: "cyan" })}
  </div>
</section>
<section data-live-id="kpi-today">
  ${sectionTitle("Ringkasan operasional hari ini", "bg-indigo-500")}
  <div class="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-4">
    ${kpi(active, "Order berjalan", { href: "/admin/orders?status=active", icon: "shopping-bag", color: "blue", layout: "center" })}
    ${kpi(c.onDuty, "Runner ON DUTY", { href: "/admin/runners", icon: "bike", color: "emerald", layout: "center", numCls: "text-emerald-600" })}
    ${kpi(done._count, "Order selesai hari ini", { href: "/admin/orders?status=COMPLETED", icon: "circle-check", color: "indigo", layout: "center" })}
    ${kpi(rupiah(done._sum.platformFee ?? 0), "Platform fee hari ini", { icon: "coins", color: "amber", layout: "center", numCls: "text-blue-600 text-2xl! sm:text-3xl!" })}
  </div>
</section>
<section class="grid grid-cols-1 xl:grid-cols-12 gap-5">
  <div class="xl:col-span-7 bg-white rounded-2xl border border-slate-200/80 shadow-2xs p-5 flex flex-col gap-4">
    <div class="flex flex-wrap items-start justify-between gap-2">
      <div><h3 class="text-sm font-bold text-slate-900">Peta Sebaran Runner &amp; Titik Order</h3>
      <p class="text-xs text-slate-500">Posisi live runner ON DUTY dan order yang perlu aksi. Klik pin untuk membuka detail.</p></div>
      ${legend}
    </div>
    ${zoneTabs}
    ${map}
  </div>
  <div data-live-id="chart" class="xl:col-span-5 bg-white rounded-2xl border border-slate-200/80 shadow-2xs p-5 flex flex-col justify-between gap-4">
    <div>
      <div class="flex items-start justify-between gap-2 mb-4">
        <div><h3 class="text-sm font-bold text-slate-900">Tren Pesanan per Jam</h3><p class="text-xs text-slate-500">Jumlah order masuk hari ini (WIB)</p></div>
        <span class="px-3 py-1 rounded-full bg-indigo-50 text-indigo-600 text-[11px] font-bold tabular-nums shrink-0">${esc(peakHour)}</span>
      </div>
      ${chartSvg(counts)}
    </div>
    <div class="grid grid-cols-3 gap-2 pt-4 border-t border-slate-100 text-center">
      <div><p class="text-[11px] text-slate-400">Rata-rata Antar <span class="text-slate-300">(7h)</span></p><p class="text-xs sm:text-sm font-extrabold text-slate-900 mt-0.5 tabular-nums">${avgMin == null ? "—" : `${avgMin} Menit`}</p></div>
      <div class="border-x border-slate-100 px-1 min-w-0"><p class="text-[11px] text-slate-400">Toko Teramai <span class="text-slate-300">(7h)</span></p><p class="text-xs sm:text-sm font-extrabold text-slate-900 mt-0.5 truncate" title="${esc(store)}">${esc(store)}</p></div>
      <div><p class="text-[11px] text-slate-400">Rasio Selesai <span class="text-slate-300">(7h)</span></p><p class="text-xs sm:text-sm font-extrabold text-emerald-600 mt-0.5 tabular-nums">${ratio}</p></div>
    </div>
  </div>
</section>
<section data-live-id="ratings" class="bg-white rounded-2xl border border-slate-200/80 shadow-2xs p-5">
  <div class="flex flex-wrap items-start justify-between gap-3 mb-4">
    <div><h3 class="text-sm font-bold text-slate-900">Ulasan Customer</h3><p class="text-xs text-slate-500">Rata-rata 7 hari terakhir &amp; masukan terbaru</p></div>
    <a href="/admin/reviews" class="text-xs font-semibold text-indigo-600 hover:text-indigo-700">Semua ulasan →</a>
  </div>
  <div class="grid grid-cols-1 lg:grid-cols-12 gap-5">
    <div class="lg:col-span-4 grid grid-cols-3 gap-2 text-center content-start">
      ${starStat("Driver", ratingAgg._avg.driverStars)}
      ${starStat("JustGO", ratingAgg._avg.appStars)}
      <div class="rounded-xl bg-slate-50 border border-slate-100 p-3"><p class="text-[11px] text-slate-400">Ulasan</p><p class="text-xl font-extrabold text-slate-900 tabular-nums mt-0.5">${ratingAgg._count}</p></div>
    </div>
    <div class="lg:col-span-8 divide-y divide-slate-100">${
      recentRatings.length
        ? recentRatings
            .map(
              (r) => `<div class="py-2.5 first:pt-0 flex items-start justify-between gap-3"><p class="text-xs sm:text-sm text-slate-700 min-w-0 break-words">“${esc(r.feedback)}”</p>
<a href="/admin/orders/${r.orderId}" class="shrink-0 text-right"><span class="block text-[11px] font-bold text-slate-900 tabular-nums">${esc(r.order.code)}</span><span class="block text-[11px] ${r.driverStars <= 2 || r.appStars <= 2 ? "text-rose-600" : "text-amber-500"} tabular-nums">D ${r.driverStars}★ · A ${r.appStars}★</span></a></div>`,
            )
            .join("")
        : `<p class="text-xs text-slate-400">Belum ada ulasan.</p>`
    }</div>
  </div>
</section>`;
}
