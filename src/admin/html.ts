import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { esc, rupiah } from "../lib/format.js";
import { STATUS_LABEL } from "../core/views.js";
import { ICONS } from "./icons.js";
import { config } from "../config.js";

/**
 * UI kit dashboard admin JustGO (Tailwind v4, dikompilasi ke public/admin.css saat build).
 * CSP: style-src 'self', script-src 'self' — JANGAN pakai atribut style="..." atau handler inline (onclick=...).
 * Posisi dinamis (peta, grafik) digambar dengan SVG (atribut x/y, bukan CSS).
 */

// ---------------------------------------------------------------- aset statis
const PUBLIC_DIR = path.resolve(process.cwd(), "public");
const req = createRequire(import.meta.url);
const ASSETS: Record<string, { type: string; file: () => string; immutable?: boolean }> = {
  "admin.css": { type: "text/css; charset=utf-8", file: () => path.join(PUBLIC_DIR, "admin.css") },
  "admin.js": { type: "text/javascript; charset=utf-8", file: () => path.join(PUBLIC_DIR, "admin.js") },
  "inter.woff2": { type: "font/woff2", immutable: true, file: () => req.resolve("@fontsource-variable/inter/files/inter-latin-wght-normal.woff2") },
  "jakarta.woff2": { type: "font/woff2", immutable: true, file: () => req.resolve("@fontsource-variable/plus-jakarta-sans/files/plus-jakarta-sans-latin-wght-normal.woff2") },
  "leaflet.js": { type: "text/javascript; charset=utf-8", immutable: true, file: () => req.resolve("leaflet/dist/leaflet.js") },
  "leaflet.css": { type: "text/css; charset=utf-8", immutable: true, file: () => req.resolve("leaflet/dist/leaflet.css") },
  "logo.png": { type: "image/png", file: () => path.join(PUBLIC_DIR, "brand", "logo.png") },
  "mark.png": { type: "image/png", file: () => path.join(PUBLIC_DIR, "brand", "mark.png") },
  "favicon.png": { type: "image/png", file: () => path.join(PUBLIC_DIR, "brand", "favicon.png") },
  "banner.png": { type: "image/png", file: () => path.join(PUBLIC_DIR, "brand", "banner.png") },
};
const assetCache = new Map<string, Buffer | null>();
/** Allowlist aset (tanpa path traversal). Di production di-cache di memori. */
export function asset(name: string): { type: string; data: Buffer; immutable?: boolean } | null {
  const a = ASSETS[name];
  if (!a) return null;
  const dev = process.env.NODE_ENV !== "production";
  let data = dev ? undefined : assetCache.get(name);
  if (data === undefined) {
    try {
      data = readFileSync(a.file());
    } catch {
      data = null;
    }
    if (!dev) assetCache.set(name, data);
  }
  return data ? { type: a.type, data, immutable: a.immutable } : null;
}

/** URL aset + ?v=hash isi file: setelah deploy, browser langsung memuat CSS/JS baru (tidak memakai cache lama). */
const versionCache = new Map<string, string>();
export function assetUrl(name: string) {
  let v = versionCache.get(name);
  if (v === undefined) {
    const a = asset(name);
    v = a ? createHash("sha256").update(a.data).digest("hex").slice(0, 10) : "";
    if (process.env.NODE_ENV === "production") versionCache.set(name, v);
  }
  return `/admin/assets/${name}${v ? `?v=${v}` : ""}`;
}

// ---------------------------------------------------------------- primitif
export function icon(name: string, cls = "w-4 h-4") {
  return `<svg class="${cls} shrink-0" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${ICONS[name] ?? ""}</svg>`;
}

export const BTN = {
  primary: "inline-flex items-center justify-center gap-1.5 px-4 py-2 rounded-xl bg-indigo-600 hover:bg-indigo-700 active:scale-[0.99] text-white text-xs font-semibold shadow-sm shadow-indigo-600/20 transition cursor-pointer whitespace-nowrap",
  success: "inline-flex items-center justify-center gap-1.5 px-3 py-1.5 rounded-lg bg-emerald-600 hover:bg-emerald-700 text-white text-xs font-semibold transition cursor-pointer whitespace-nowrap",
  successSoft: "inline-flex items-center justify-center gap-1.5 px-3 py-1.5 rounded-lg bg-emerald-50 hover:bg-emerald-600 text-emerald-700 hover:text-white border border-emerald-200 text-xs font-semibold transition cursor-pointer whitespace-nowrap",
  danger: "inline-flex items-center justify-center gap-1.5 px-3 py-1.5 rounded-lg bg-rose-600 hover:bg-rose-700 text-white text-xs font-semibold transition cursor-pointer whitespace-nowrap",
  dangerSoft: "inline-flex items-center justify-center gap-1.5 px-3 py-1.5 rounded-lg bg-rose-50 hover:bg-rose-100 text-rose-700 text-xs font-semibold transition cursor-pointer whitespace-nowrap",
  warn: "inline-flex items-center justify-center gap-1.5 px-3 py-1.5 rounded-lg bg-amber-500 hover:bg-amber-600 text-white text-xs font-semibold transition cursor-pointer whitespace-nowrap",
  ghost: "inline-flex items-center justify-center gap-1.5 px-3 py-1.5 rounded-lg border border-slate-200 bg-white hover:bg-slate-50 text-slate-700 text-xs font-semibold transition cursor-pointer whitespace-nowrap",
  small: "inline-flex items-center justify-center gap-1.5 px-3 py-1.5 rounded-lg bg-indigo-600 hover:bg-indigo-700 text-white text-xs font-semibold transition cursor-pointer whitespace-nowrap",
} as const;
export type BtnKind = keyof typeof BTN;

export const INPUT =
  "w-full min-w-0 px-3 py-2 rounded-xl border border-slate-200 bg-white text-sm text-slate-800 placeholder:text-slate-400 outline-none focus:border-indigo-400 focus:ring-4 focus:ring-indigo-100 transition";
export const INPUT_SM =
  "min-w-0 px-2.5 py-1.5 rounded-lg border border-slate-200 bg-white text-xs text-slate-800 placeholder:text-slate-400 outline-none focus:border-indigo-400 focus:ring-2 focus:ring-indigo-100 transition";
export const CHECK = "w-4 h-4 rounded accent-indigo-600";

export const csrfField = (csrf: string) => `<input type="hidden" name="_csrf" value="${esc(csrf)}">`;

export function postButton(
  action: string,
  label: string,
  csrf: string,
  opts: { kind?: BtnKind; danger?: boolean; icon?: string; fields?: Record<string, string>; cls?: string } = {},
) {
  const extra = Object.entries(opts.fields ?? {})
    .map(([k, v]) => `<input type="hidden" name="${esc(k)}" value="${esc(v)}">`)
    .join("");
  const kind: BtnKind = opts.kind ?? (opts.danger ? "dangerSoft" : "small");
  return `<form method="post" action="${esc(action)}" class="inline-flex">${csrfField(csrf)}${extra}<button class="${BTN[kind]}${opts.cls ? " " + opts.cls : ""}">${opts.icon ? icon(opts.icon, "w-3.5 h-3.5") : ""}${esc(label)}</button></form>`;
}

export const money = (n: number | null | undefined) => (n == null ? "—" : rupiah(n));
export const dt = (d: Date | null | undefined) =>
  d ? d.toLocaleString("id-ID", { timeZone: "Asia/Jakarta", dateStyle: "short", timeStyle: "short" }) : "—";

/** "3 mnt lalu", "2 jam lalu", "Kemarin", atau tanggal. */
export function ago(d: Date | null | undefined, now = new Date()) {
  if (!d) return "—";
  const s = Math.max(0, Math.round((now.getTime() - d.getTime()) / 1000));
  if (s < 60) return "baru saja";
  if (s < 3600) return `${Math.floor(s / 60)} mnt lalu`;
  if (s < 86400) return `${Math.floor(s / 3600)} jam lalu`;
  if (s < 2 * 86400) return "Kemarin";
  return d.toLocaleDateString("id-ID", { timeZone: "Asia/Jakarta", day: "numeric", month: "short" });
}

// ---------------------------------------------------------------- badge status
const LABEL: Record<string, string> = {
  ...STATUS_LABEL,
  AWAITING_PROOF: "Menunggu bukti",
  PENDING_VERIFICATION: "Menunggu",
  APPROVED: "Disetujui",
  REJECTED: "Ditolak",
  EXPIRED: "Kedaluwarsa",
  PENDING: "Menunggu",
  VERIFIED: "Terverifikasi",
  ACTIVE: "Aktif",
  SUSPENDED: "Dinonaktifkan",
  NONAKTIF: "Nonaktif",
  ON_DUTY: "ON DUTY",
  OFF_DUTY: "OFF DUTY",
  REQUESTED: "Menunggu",
  PAID: "Dicairkan",
  OPEN: "Terbuka",
  RESOLVED: "Selesai",
  CREDIT: "Masuk",
  DEBIT: "Keluar",
  NOT_REQUIRED: "Tidak perlu",
  OFFERED: "Ditawarkan",
  ACCEPTED: "Diterima",
  WAITING_LIVE: "Menunggu live",
  LIVE: "Live",
  STALE: "Tidak segar",
  CLOSED: "Ditutup",
  REPORT: "Laporan",
  DISPUTE: "Sengketa",
  CALL_ME: "Minta dihubungi",
  PRICE_REJECTED: "Harga ditolak",
  OPS_ALERT: "Peringatan ops",
};
type Tone = "ok" | "warn" | "bad" | "info" | "muted";
const TONE: Record<Tone, string> = {
  ok: "bg-emerald-100 text-emerald-700",
  warn: "bg-amber-100 text-amber-800",
  bad: "bg-rose-100 text-rose-700",
  info: "bg-blue-50 text-blue-700",
  muted: "bg-slate-100 text-slate-600",
};
const DOT: Record<Tone, string> = { ok: "bg-emerald-500", warn: "bg-amber-500", bad: "bg-rose-500", info: "bg-blue-500", muted: "bg-slate-400" };

function toneOf(s: string): Tone {
  if (/^(APPROVED|VERIFIED|COMPLETED|PAID|LIVE|RESOLVED|ACTIVE|ON_DUTY|CREDIT|ACCEPTED)$/.test(s)) return "ok";
  if (/^(REJECTED|CANCELLED|DISPUTED|SUSPENDED|STALE|NO_RUNNER_AVAILABLE|EXPIRED|NONAKTIF|DEBIT|REFUNDED)$/.test(s)) return "bad";
  if (/^(PENDING|PENDING_VERIFICATION|AWAITING_PROOF|WAITING_LIVE|REQUESTED|OPEN|DISPATCHING|OFFERED|REFUND_PENDING|ORDER_PLACED)$/.test(s)) return "warn";
  if (/^(RUNNER_TO_STORE|SHOPPING_DONE|ON_DELIVERY)$/.test(s)) return "info";
  return "muted";
}

export function badge(status: string, opts: { dot?: boolean; label?: string; tone?: Tone } = {}) {
  const t = opts.tone ?? toneOf(status);
  const label = opts.label ?? LABEL[status] ?? status.replace(/_/g, " ");
  return `<span class="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full text-xs font-bold whitespace-nowrap ${TONE[t]}">${opts.dot ? `<span class="w-1.5 h-1.5 rounded-full ${DOT[t]}"></span>` : ""}${esc(label)}</span>`;
}
export const pill = (text: string, tone: Tone = "muted") =>
  `<span class="inline-flex items-center px-2 py-0.5 rounded-md text-[11px] font-semibold whitespace-nowrap ${TONE[tone]}">${esc(text)}</span>`;

// ---------------------------------------------------------------- blok konten
export function sectionTitle(text: string, dot = "bg-amber-500", right = "") {
  return `<div class="flex items-center justify-between gap-3 mb-3"><div class="flex items-center gap-2"><span class="w-2 h-2 rounded-full ${dot}"></span><h2 class="text-[11px] font-extrabold uppercase tracking-wider text-slate-600">${text}</h2></div>${right ? `<span class="text-xs text-slate-400">${right}</span>` : ""}</div>`;
}

/** Kartu putih dengan header judul/deskripsi (gaya desain). */
export function card(title: string, content: string, opts: { desc?: string; right?: string; id?: string; flush?: boolean; cls?: string } = {}) {
  const head = title
    ? `<div class="px-5 sm:px-6 py-4 border-b border-slate-100 flex flex-wrap items-center justify-between gap-3"><div class="min-w-0"><h2 class="text-sm font-bold text-slate-900">${title}</h2>${opts.desc ? `<p class="text-xs text-slate-500 mt-0.5">${opts.desc}</p>` : ""}</div>${opts.right ? `<div class="flex flex-wrap items-center gap-2">${opts.right}</div>` : ""}</div>`
    : "";
  return `<section${opts.id ? ` id="${opts.id}"` : ""} class="bg-white rounded-2xl border border-slate-200/80 shadow-2xs overflow-hidden ${opts.cls ?? ""}">${head}${opts.flush ? content : `<div class="p-5 sm:p-6">${content}</div>`}</section>`;
}

export function kpi(
  n: number | string,
  label: string,
  opts: { href?: string; icon: string; color: "blue" | "indigo" | "rose" | "amber" | "purple" | "cyan" | "emerald"; alert?: "rose" | "amber"; numCls?: string; layout?: "top" | "center" },
) {
  const ICON_BG: Record<string, string> = {
    blue: "bg-blue-50 text-blue-600",
    indigo: "bg-indigo-50 text-indigo-600",
    rose: "bg-rose-50 text-rose-500",
    amber: "bg-amber-50 text-amber-500",
    purple: "bg-purple-50 text-purple-600",
    cyan: "bg-cyan-50 text-cyan-600",
    emerald: "bg-emerald-50 text-emerald-600",
  };
  const HOVER: Record<string, string> = {
    blue: "hover:border-blue-400", indigo: "hover:border-indigo-400", rose: "hover:border-rose-400", amber: "hover:border-amber-400",
    purple: "hover:border-purple-400", cyan: "hover:border-cyan-400", emerald: "hover:border-emerald-300",
  };
  const border =
    opts.alert === "rose" ? "border-rose-300 ring-1 ring-rose-200/60" : opts.alert === "amber" ? "border-amber-300 ring-1 ring-amber-200/60" : "border-slate-200/80";
  const num = opts.numCls ?? (opts.alert === "rose" ? "text-rose-600" : opts.alert === "amber" ? "text-amber-500" : "text-blue-600");
  const center = opts.layout === "center";
  const inner = `<div class="min-w-0"><p class="text-3xl font-extrabold ${num} tabular-nums truncate">${esc(String(n))}</p><p class="text-xs font-medium text-slate-500 ${center ? "mt-1.5" : "mt-2 leading-snug"}">${esc(label)}</p></div>
<div class="${center ? "w-10 h-10" : "w-9 h-9"} rounded-xl ${ICON_BG[opts.color]} flex items-center justify-center shrink-0">${icon(opts.icon, center ? "w-5 h-5" : "w-4 h-4")}</div>`;
  const cls = `bg-white rounded-2xl p-5 border ${border} ${opts.href ? HOVER[opts.color] : ""} transition shadow-2xs flex ${center ? "items-center" : "items-start"} justify-between gap-3`;
  return opts.href ? `<a href="${esc(opts.href)}" class="${cls}">${inner}</a>` : `<div class="${cls}">${inner}</div>`;
}

export function emptyState(text: string, ico = "inbox") {
  return `<div class="py-12 text-center text-slate-400 text-xs flex flex-col items-center gap-2">${icon(ico, "w-7 h-7 text-slate-300")}<span>${esc(text)}</span></div>`;
}

/** Tabel gaya desain; tanpa pembungkus kartu (bungkus dengan card(..., {flush:true})). */
export function table(headers: (string | { label: string; right?: boolean })[], rows: string[][], empty = "Tidak ada data.") {
  if (!rows.length) return emptyState(empty);
  const hs = headers.map((h) => (typeof h === "string" ? { label: h, right: false } : h));
  return `<div class="overflow-x-auto"><table class="w-full text-left border-collapse"><thead><tr class="bg-slate-50 border-b border-slate-100 text-[11px] font-bold uppercase tracking-wider text-slate-400">${hs
    .map((h) => `<th class="py-3.5 px-5 sm:px-6 whitespace-nowrap${h.right ? " text-right" : ""}">${esc(h.label)}</th>`)
    .join("")}</tr></thead><tbody class="divide-y divide-slate-100 text-xs sm:text-sm">${rows
    .map((r) => `<tr class="hover:bg-slate-50/70 align-top">${r.map((c, i) => `<td class="py-3.5 px-5 sm:px-6${hs[i]?.right ? " text-right" : ""}">${c}</td>`).join("")}</tr>`)
    .join("")}</tbody></table></div>`;
}

/** Daftar label → nilai (untuk detail). */
export function kv(items: [string, string][]) {
  return `<dl class="space-y-2.5 text-xs sm:text-sm">${items
    .map(([k, v]) => `<div class="flex justify-between gap-4"><dt class="text-slate-400 shrink-0">${k}</dt><dd class="font-semibold text-slate-800 text-right min-w-0 break-words">${v}</dd></div>`)
    .join("")}</dl>`;
}

export function tabs(items: { href: string; label: string; count?: number; on: boolean }[]) {
  return `<div class="flex flex-wrap gap-2">${items
    .map(
      (t) =>
        `<a href="${esc(t.href)}" class="px-3 py-1.5 rounded-xl text-xs font-semibold transition flex items-center gap-1.5 ${t.on ? "bg-indigo-600 text-white" : "bg-slate-100 text-slate-600 hover:bg-slate-200/70"}"><span>${esc(t.label)}</span>${
          t.count != null ? `<span class="tabular-nums px-1.5 rounded-full text-[10px] ${t.on ? "bg-white/20 text-white" : "bg-white text-slate-700"}">${t.count}</span>` : ""
        }</a>`,
    )
    .join("")}</div>`;
}

export const callout = (html: string, tone: "warn" | "info" = "warn") =>
  `<div class="flex gap-3 items-start rounded-2xl border px-4 py-3 text-xs sm:text-sm ${tone === "warn" ? "bg-amber-50 border-amber-200 text-amber-900" : "bg-indigo-50 border-indigo-100 text-indigo-900"}">${icon(tone === "warn" ? "triangle-alert" : "circle-alert", "w-4 h-4 mt-0.5")}<div>${html}</div></div>`;

// ---------------------------------------------------------------- layout
export type NavCounts = { order: number; runner: number; topup: number; pendaftar: number; penarikan: number; tiket: number; ulasan: number };

const NAV: { group: string; items: { key: keyof NavCounts | "dashboard" | "area" | "tarif" | "operasional" | "referral" | "audit" | "keuangan"; href: string; label: string; icon: string; badge?: string }[] }[] = [
  {
    group: "Pemantauan",
    items: [
      { key: "dashboard", href: "/admin", label: "Dashboard", icon: "layout-dashboard" },
      { key: "order", href: "/admin/orders", label: "Order", icon: "shopping-bag", badge: "bg-rose-500 text-white" },
      { key: "runner", href: "/admin/runners", label: "Runner", icon: "navigation", badge: "bg-emerald-500/20 text-emerald-400 border border-emerald-500/30" },
      { key: "area", href: "/admin/zones", label: "Area", icon: "map-pin" },
      { key: "tarif", href: "/admin/pricing", label: "Tarif", icon: "coins" },
      { key: "operasional", href: "/admin/operations", label: "Operasional", icon: "clock" },
      { key: "referral", href: "/admin/referrals", label: "Referral", icon: "users" },
    ],
  },
  {
    group: "Verifikasi & Saldo",
    items: [
      { key: "topup", href: "/admin/topups", label: "Top-up", icon: "wallet", badge: "bg-amber-400 text-navy-950" },
      { key: "pendaftar", href: "/admin/users", label: "Pendaftar", icon: "user-plus", badge: "bg-indigo-500 text-white" },
      { key: "penarikan", href: "/admin/payouts", label: "Penarikan", icon: "banknote", badge: "bg-cyan-400 text-navy-950" },
    ],
  },
  {
    group: "Laporan",
    items: [{ key: "keuangan", href: "/admin/finance", label: "Keuangan", icon: "chart-column" }],
  },
  {
    group: "Dukungan & Log",
    items: [
      { key: "tiket", href: "/admin/tickets", label: "Tiket", icon: "life-buoy", badge: "bg-rose-500 text-white" },
      { key: "ulasan", href: "/admin/reviews", label: "Ulasan", icon: "star", badge: "bg-rose-500/20 text-rose-300 border border-rose-500/30" },
      { key: "audit", href: "/admin/audit", label: "Audit", icon: "file-clock" },
    ],
  },
];

function isActive(href: string, p: string) {
  if (href === "/admin") return p === "/admin" || p === "/admin/";
  return p === href || p.startsWith(href + "/");
}

function head(title: string) {
  return `<!DOCTYPE html><html lang="id"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="robots" content="noindex,nofollow"><title>${esc(title)} · JustGO Admin</title>
<link rel="icon" type="image/png" href="/admin/assets/favicon.png">
<link rel="preload" href="/admin/assets/jakarta.woff2" as="font" type="font/woff2" crossorigin>
<link rel="stylesheet" href="/admin/assets/leaflet.css"><link rel="stylesheet" href="${assetUrl("admin.css")}">
<script src="/admin/assets/leaflet.js" defer></script><script src="${assetUrl("admin.js")}" defer></script></head>`;
}

function flashHtml(f?: { kind: "ok" | "err"; msg: string }) {
  if (!f) return "";
  const ok = f.kind === "ok";
  return `<div data-flash role="status" class="flex items-start gap-3 rounded-2xl border px-4 py-3 text-sm font-medium shadow-2xs ${ok ? "bg-emerald-50 border-emerald-200 text-emerald-800" : "bg-rose-50 border-rose-200 text-rose-800"}">${icon(ok ? "circle-check" : "circle-alert", "w-5 h-5 mt-px")}<span class="flex-1">${esc(f.msg)}</span></div>`;
}

export type LayoutOpts = {
  csrf?: string;
  username?: string;
  path?: string;
  flash?: { kind: "ok" | "err"; msg: string };
  counts?: NavCounts;
  heading?: string;
  crumb?: string;
  cta?: string;
  /** true = seluruh isi halaman diperbarui otomatis; "regions" = hanya elemen [data-live-id] di dalam body. */
  live?: boolean | "regions";
};

/** Tombol perbarui (tanpa JS = muat ulang halaman) + sakelar auto-refresh (dimunculkan admin.js). */
function liveControls(path: string, now: string) {
  return `<div class="flex items-center gap-1.5">
<label data-live-ctl hidden class="hidden sm:flex items-center gap-1.5 px-2.5 py-1.5 rounded-xl border border-slate-200 text-[11px] font-semibold text-slate-600 cursor-pointer select-none" title="Perbarui otomatis tiap 15 detik">
<input type="checkbox" data-live-toggle class="accent-emerald-500"><span>Auto</span></label>
<a href="${esc(path)}" data-live-now class="${BTN.ghost}" title="Perbarui data">${icon("refresh-cw", "w-3.5 h-3.5")}<span data-live-at class="tabular-nums">${now.slice(0, 5)}</span></a></div>`;
}

const MAINTENANCE_BANNER = `<div role="status" class="flex gap-3 items-start rounded-2xl border px-4 py-3 text-xs sm:text-sm bg-rose-50 border-rose-200 text-rose-900">${icon(
  "triangle-alert",
  "w-4 h-4 mt-0.5",
)}<div><b>Mode maintenance aktif.</b> Bot menolak customer &amp; driver, dispatch/auto-cancel dibekukan. Matikan dengan <code>MAINTENANCE_MODE=false</code> di .env lalu restart api &amp; worker.</div></div>`;

export function layout(title: string, body: string, opts: LayoutOpts = {}) {
  if (!opts.username) return `${head(title)}<body class="antialiased font-sans selection:bg-indigo-100 selection:text-indigo-900">${body.replace("<!--flash-->", flashHtml(opts.flash))}</body></html>`;

  const p = (opts.path ?? "").split("?")[0] ?? "";
  const counts = opts.counts;
  const nav = NAV.map(
    (g, gi) =>
      `<p class="px-3 ${gi ? "pt-4" : ""} pb-1.5 text-[10px] font-bold uppercase tracking-widest text-slate-500">${esc(g.group)}</p>` +
      g.items
        .map((i) => {
          const on = isActive(i.href, p);
          const n = counts && i.key in counts ? counts[i.key as keyof NavCounts] : 0;
          return `<a href="${i.href}"${on ? ' aria-current="page"' : ""} class="w-full flex items-center justify-between px-3.5 py-2.5 rounded-xl text-sm transition-all ${on ? "bg-slate-800/90 text-white font-semibold" : "font-medium text-slate-400 hover:bg-slate-900 hover:text-white"}">
<span class="flex items-center gap-3">${icon(i.icon, `w-[18px] h-[18px]${on ? " text-orange-400" : ""}`)}<span>${esc(i.label)}</span></span>${
            i.badge && n > 0 ? `<span class="tabular-nums min-w-5 h-5 px-1.5 flex items-center justify-center text-[11px] font-bold rounded-full ${i.badge}">${n > 99 ? "99+" : n}</span>` : ""
          }</a>`;
        })
        .join(""),
  ).join("");

  const initials = esc((opts.username.match(/[a-z0-9]/gi) ?? ["A"]).slice(0, 2).join("").toUpperCase());
  const now = new Date().toLocaleTimeString("en-GB", { timeZone: "Asia/Jakarta", hour12: false });
  const heading = opts.heading ?? title;

  return `${head(title)}<body class="antialiased font-sans selection:bg-indigo-100 selection:text-indigo-900 overflow-x-hidden">
<input type="checkbox" id="nav-toggle" class="peer sr-only" aria-label="Buka menu">
<label for="nav-toggle" class="fixed inset-0 bg-slate-950/60 z-30 hidden peer-checked:block lg:hidden!"></label>
<aside class="fixed top-0 left-0 z-40 h-screen w-64 bg-navy-950 text-slate-300 flex flex-col transition-transform duration-200 -translate-x-full peer-checked:translate-x-0 lg:translate-x-0 border-r border-slate-800/80">
  <div class="h-16 px-5 flex items-center justify-between border-b border-slate-800/80 shrink-0">
    <a href="/admin" class="flex items-center gap-3">
      <img src="/admin/assets/mark.png" alt="" width="36" height="36" class="w-9 h-9 rounded-xl bg-white p-0.5 shadow-md shadow-orange-500/20">
      <span><span class="font-extrabold text-base tracking-tight block leading-tight"><span class="text-green-400">Just</span><span class="text-orange-400">GO</span></span><span class="text-[11px] font-medium text-slate-400 block">Admin Console</span></span>
    </a>
    <label for="nav-toggle" class="lg:hidden p-1.5 rounded-lg text-slate-400 hover:text-white hover:bg-slate-800 cursor-pointer">${icon("x", "w-5 h-5")}</label>
  </div>
  <nav data-live-id="nav" class="flex-1 overflow-y-auto px-3 py-4 space-y-1">${nav}</nav>
  <div class="p-3.5 border-t border-slate-800/80 bg-slate-900/50 shrink-0 space-y-2.5">
    <div class="flex items-center gap-2.5 px-1">
      <div class="w-8 h-8 rounded-full bg-indigo-600 text-white flex items-center justify-center text-xs font-bold shrink-0">${initials}</div>
      <div class="min-w-0"><p class="text-xs font-bold text-white truncate">${esc(opts.username)}</p><p class="text-[11px] text-slate-400 truncate">Admin JustGO</p></div>
    </div>
    <form method="post" action="/admin/logout">${csrfField(opts.csrf ?? "")}<button class="w-full flex items-center justify-center gap-2 px-3 py-2 rounded-xl text-xs font-semibold text-slate-200 bg-slate-800 hover:bg-rose-600 hover:text-white border border-slate-700/80 transition-colors cursor-pointer">${icon("log-out", "w-3.5 h-3.5")}<span>Keluar (${esc(opts.username)})</span></button></form>
  </div>
</aside>
<div class="lg:pl-64 flex flex-col min-h-screen min-w-0">
  <header class="sticky top-0 z-20 h-16 bg-white/95 backdrop-blur-xs border-b border-slate-200/80 px-4 sm:px-7 flex items-center justify-between gap-4">
    <div class="flex items-center gap-3 min-w-0">
      <label for="nav-toggle" class="lg:hidden p-2 -ml-2 rounded-xl text-slate-600 hover:bg-slate-100 cursor-pointer">${icon("menu", "w-5 h-5")}</label>
      <div class="min-w-0">
        <div class="flex items-center gap-1.5 text-[11px] text-slate-400"><a href="/admin" class="hover:text-slate-600">JustGO</a><span>/</span><span class="text-slate-600 font-semibold truncate">${opts.crumb ?? esc(title)}</span></div>
        <h1 class="text-base sm:text-lg font-bold text-slate-900 truncate">${heading}</h1>
      </div>
    </div>
    <div class="flex items-center gap-2.5 sm:gap-3 shrink-0">
      <div class="hidden sm:flex items-center gap-2 px-3 py-1.5 rounded-xl bg-slate-900 text-white text-xs font-semibold shadow-2xs" title="Waktu WIB">
        <span class="w-2 h-2 rounded-full bg-emerald-400 animate-pulse"></span><span data-clock class="tabular-nums tracking-wider">${now}</span>
      </div>
      ${opts.live ? liveControls(opts.path ?? "/admin", now) : ""}
      ${opts.cta ?? `<a href="/admin/runners#daftar" class="${BTN.primary}">${icon("circle-plus")}<span class="hidden sm:inline">Daftarkan Runner</span></a>`}
    </div>
  </header>
  <main class="flex-1 p-4 sm:p-7 max-w-[1520px] w-full mx-auto space-y-6"${opts.live ? " data-live" : ""}>${config.MAINTENANCE_MODE ? MAINTENANCE_BANNER : ""}${flashHtml(opts.flash)}${
    opts.live === true ? `<div data-live-id="main" class="space-y-6">${body}</div>` : body
  }</main>
</div>
</body></html>`;
}
