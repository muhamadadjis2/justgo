import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { z } from "zod";
import { prisma } from "../db.js";
import { config } from "../config.js";
import { DomainError } from "../lib/errors.js";
import { dayLabel, esc, rupiah, truncate, wibParts } from "../lib/format.js";
import { audit } from "../core/audit.js";
import { adminManualTopup, approveTopup, rejectTopup } from "../core/topups.js";
import multipart from "@fastify/multipart";
import type { DocumentKind } from "../generated/prisma/client.js";
import {
  MAX_DOC_BYTES,
  adminCreateRunner,
  adminDeleteUser,
  adminReplaceRunnerDocument,
  readRunnerDocument,
  setRunnerVerification,
  setUserStatus,
} from "../core/users.js";
import { adminApprovePrice, adminCancel, completeOrder, markOrderReviewed } from "../core/orders.js";
import { adminAdjust, hourText, markPayoutPaid, rejectPayout } from "../core/runners.js";
import { getOps, opsMeta, saveOps } from "../core/settings.js";
import { opsHtml, parseOpsForm } from "./operations.js";
import { attachDriverReferral, resolveDriverReferrer } from "../core/referrals.js";
import { getReferralSettings, referralMeta, saveReferralSettings } from "../core/settings.js";
import { parseReferralForm, referralData, referralHtml } from "./referrals.js";
import { runnerRatingMap } from "../core/ratings.js";
import { STATUS_LABEL, settlementLines } from "../core/views.js";
import { createZone, parseLatLng, setRunnerZones, updateZone } from "../core/zones.js";
import { getPricing, pricingMeta, savePricing } from "../core/tariff.js";
import { parsePricingForm, pricingHtml } from "./pricing.js";
import { telegram, sniffImage } from "../channels/telegram/client.js";
import { login, logout, requireAdmin, requireAdminSession, setSessionCookie } from "./auth.js";
import {
  BTN,
  CHECK,
  INPUT,
  INPUT_SM,
  ago,
  asset,
  badge,
  callout,
  card,
  csrfField,
  dt,
  emptyState,
  icon,
  kv,
  layout,
  money,
  pill,
  postButton,
  table,
  tabs,
  type LayoutOpts,
} from "./html.js";
import { financeCsv, financeReportHtml, projectionHtml } from "./finance.js";
import { actionCounts, dashboardHtml, liveMapData, mapJson, navCounts, startOfTodayWib } from "./dashboard.js";

const FLASH = "cj_flash";
type Flash = { kind: "ok" | "err"; msg: string };

function flash(reply: FastifyReply, f: Flash) {
  reply.setCookie(FLASH, JSON.stringify(f), { path: "/admin", httpOnly: true, sameSite: "strict", maxAge: 30 });
}
function takeFlash(req: FastifyRequest, reply: FastifyReply): Flash | undefined {
  const raw = req.cookies[FLASH];
  if (!raw) return undefined;
  reply.clearCookie(FLASH, { path: "/admin" });
  try {
    const f = JSON.parse(raw) as Flash;
    return (f.kind === "ok" || f.kind === "err") && typeof f.msg === "string" ? { kind: f.kind, msg: f.msg.slice(0, 300) } : undefined;
  } catch {
    return undefined;
  }
}

const idParam = z.object({ id: z.coerce.number().int().positive() });
const body = (req: FastifyRequest) => (req.body ?? {}) as Record<string, string>;

const DELETE_BACK = new Set(["/admin/runners", "/admin/users"]);
/** Tombol hapus permanen; wajib mengetik HAPUS supaya tidak terhapus karena salah klik. */
const deleteForm = (userId: number, csrf: string, back: string) =>
  `<details class="group inline-block text-left"><summary class="${BTN.dangerSoft}">${icon("trash-2", "w-3.5 h-3.5")}Hapus</summary>
<form method="post" action="/admin/users/${userId}/delete" class="mt-2 flex flex-wrap gap-1.5 p-2.5 rounded-xl border border-dashed border-rose-200 bg-rose-50/50">${csrfField(csrf)}<input type="hidden" name="back" value="${esc(back)}">
<input name="confirm" placeholder="ketik HAPUS" required pattern="HAPUS" autocomplete="off" class="${INPUT_SM} w-28"><button class="${BTN.danger}">Hapus permanen</button></form></details>`;

/** Form kecil yang muncul saat diklik (top-up cepat, dll.). */
const popForm = (label: string, ico: string, action: string, csrf: string, inner: string, kind: keyof typeof BTN = "ghost") =>
  `<details class="inline-block text-left"><summary class="${BTN[kind]}">${icon(ico, "w-3.5 h-3.5")}${esc(label)}</summary>
<form method="post" action="${esc(action)}" class="mt-2 flex flex-col gap-1.5 p-2.5 rounded-xl border border-slate-200 bg-white shadow-sm min-w-52">${csrfField(csrf)}${inner}</form></details>`;

/**
 * Halaman yang diperbarui otomatis (admin.js mengambil ulang halaman tiap 15 detik & mengganti bagian [data-live-id]).
 * Halaman yang mencatat audit saat dibuka (detail order: chat, runner: foto KTP) sengaja TIDAK live.
 * "regions" = halaman sudah menandai bagiannya sendiri (dashboard: peta live tidak ikut diganti).
 */
const LIVE_PAGES: Record<string, LayoutOpts["live"]> = {
  "/admin": "regions",
  "/admin/orders": true,
  "/admin/topups": true,
  "/admin/payouts": true,
  "/admin/tickets": true,
};

async function page(req: FastifyRequest, reply: FastifyReply, title: string, html: string, extra: Partial<LayoutOpts> = {}) {
  const a = req.admin!;
  const counts = navCounts(await actionCounts());
  const live = LIVE_PAGES[req.url.split("?")[0] ?? ""];
  return reply
    .type("text/html; charset=utf-8")
    .header("cache-control", "no-store")
    .send(layout(title, html, { csrf: a.csrf, username: a.username, path: req.url, counts, flash: takeFlash(req, reply), live, ...extra }));
}

/** Jalankan aksi admin, ubah DomainError jadi flash, lalu redirect balik. */
async function act(reply: FastifyReply, back: string, okMsg: string | (() => string), fn: () => Promise<unknown>) {
  try {
    await fn();
    flash(reply, { kind: "ok", msg: typeof okMsg === "function" ? okMsg() : okMsg });
  } catch (e) {
    if (!(e instanceof DomainError)) throw e;
    flash(reply, { kind: "err", msg: e.message.replace(/<[^>]+>/g, "") });
  }
  return reply.redirect(back, 303);
}

const roleChip = (role: string) => (role === "RUNNER" ? pill("🛵 Runner", "info") : pill("🛍️ Pemesan", "muted"));
const WALLET_LABEL: Record<string, string> = { CUSTOMER_DEPOSIT: "Deposit pemesan", RUNNER_DEPOSIT: "Deposit runner", RUNNER_EARNINGS: "Pendapatan runner" };
const userLink = (id: number, name: string) => `<a href="/admin/users/${id}" class="font-semibold text-slate-800 hover:text-indigo-600">${esc(name)}</a>`;
const code = (s: string) => `<span class="font-bold text-slate-900 tabular-nums">${esc(s)}</span>`;
const sub = (s: string) => `<span class="block text-xs text-slate-400 mt-0.5">${s}</span>`;
const stars = (n: number) => `<span class="text-amber-500 tabular-nums whitespace-nowrap" title="${n} dari 5">${"★".repeat(n)}<span class="text-slate-200">${"★".repeat(5 - n)}</span></span>`;
/** Link eksternal dari input pengguna: hanya http(s), selalu di-escape & dibuka tanpa referrer. */
const extLink = (url: string, label: string) =>
  /^https?:\/\//i.test(url) ? `<a href="${esc(url)}" target="_blank" rel="noopener noreferrer nofollow" class="text-indigo-600 break-all">${esc(label)}</a>` : esc(url);
const VEHICLE = (v: string | null, note: string | null) => (v === "MOTOR" ? "🛵 Motor" : v === "OTHER" ? `🚲 ${note ?? "Lainnya"}` : "—");
const DOC_KIND: Record<string, DocumentKind | undefined> = { ktp: "KTP", selfie: "SELFIE" };
/** Deposit runner yang tersedia (saldo − hold biaya platform order CASH berjalan). */
const depAvail = (wallets: { type: string; balance: number; reservedAmount: number }[]) => {
  const w = wallets.find((x) => x.type === "RUNNER_DEPOSIT");
  return w ? w.balance - w.reservedAmount : 0;
};
const FILE_INPUT =
  "block w-full text-xs text-slate-600 file:mr-3 file:rounded-lg file:border-0 file:bg-indigo-50 file:px-3 file:py-2 file:text-xs file:font-semibold file:text-indigo-700 hover:file:bg-indigo-100";
/** Isi form multipart: field teks = string, file = Buffer (lihat @fastify/multipart attachFieldsToBody: "keyValues"). */
const formStr = (b: Record<string, unknown>, k: string) => (typeof b[k] === "string" ? (b[k] as string) : "");
const formFile = (b: Record<string, unknown>, k: string) => (Buffer.isBuffer(b[k]) ? (b[k] as Buffer) : null);

export async function adminRoutes(app: FastifyInstance) {
  // ---------------------------------------------------------------- aset statis (allowlist)
  app.get("/admin/assets/:name", async (req, reply) => {
    const a = asset(String((req.params as Record<string, string>).name));
    if (!a) return reply.code(404).send("Tidak ditemukan.");
    return reply
      .type(a.type)
      // ?v=hash (lihat assetUrl) → isi file pasti sesuai versi, aman di-cache lama; tanpa versi → cache pendek.
      .header("cache-control", a.immutable || (req.query as Record<string, string>).v ? "public, max-age=604800, immutable" : "public, max-age=300")
      .header("x-content-type-options", "nosniff")
      .send(a.data);
  });

  // ---------------------------------------------------------------- login
  app.get("/admin/login", async (req, reply) => {
    const f = takeFlash(req, reply);
    return reply
      .type("text/html; charset=utf-8")
      .header("cache-control", "no-store")
      .send(
        layout(
          "Login",
          `<div class="min-h-screen grid lg:grid-cols-[1.1fr_1fr]">
<section class="auth-hero hidden lg:flex flex-col justify-between p-12 text-slate-300">
  <div class="flex items-center gap-3"><img src="/admin/assets/mark.png" alt="" width="40" height="40" class="w-10 h-10 rounded-xl bg-white p-0.5"><span class="font-extrabold text-lg tracking-tight"><span class="text-green-400">Just</span><span class="text-orange-400">GO</span> <span class="text-slate-400 font-medium text-sm">Admin Console</span></span></div>
  <div class="max-w-lg">
    <img src="/admin/assets/logo.png" alt="JustGO" width="480" height="194" class="w-80 h-auto drop-shadow-2xl mb-8">
    <h2 class="text-3xl font-extrabold text-white tracking-tight leading-tight">Makanan lokal, lebih dekat.</h2>
    <p class="mt-3 text-slate-400">Pantau order, verifikasi top-up, dan kelola runner jastip kampus dari satu tempat.</p>
    <ul class="mt-6 space-y-2.5 text-sm">
      <li class="flex items-center gap-2.5">${icon("circle-check", "w-4 h-4 text-orange-400")}Dispatch round-robin &amp; geofence area</li>
      <li class="flex items-center gap-2.5">${icon("circle-check", "w-4 h-4 text-orange-400")}Ledger saldo yang teraudit</li>
      <li class="flex items-center gap-2.5">${icon("circle-check", "w-4 h-4 text-orange-400")}Chat relay anonim pemesan ↔ runner</li>
    </ul>
  </div>
  <p class="text-xs text-slate-500">© JustGO · Local food, local delivery</p>
</section>
<section class="flex items-center justify-center p-6 sm:p-10">
  <div class="w-full max-w-sm">
    <img src="/admin/assets/logo.png" alt="JustGO" width="480" height="194" class="lg:hidden w-48 h-auto mx-auto mb-8">
    <h1 class="text-2xl font-extrabold text-slate-900 tracking-tight">Selamat datang 👋</h1>
    <p class="text-sm text-slate-500 mt-1 mb-7">Masuk ke admin console JustGO.</p>
    <div class="mb-4"><!--flash--></div>
    <form method="post" action="/admin/login" class="space-y-4">
      <label class="block"><span class="text-xs font-semibold text-slate-600">Username</span><input name="username" class="${INPUT} mt-1.5 py-2.5" placeholder="admin" autocomplete="username" required maxlength="64" autofocus></label>
      <label class="block"><span class="text-xs font-semibold text-slate-600">Password</span><input name="password" type="password" class="${INPUT} mt-1.5 py-2.5" placeholder="••••••••" autocomplete="current-password" required maxlength="200"></label>
      <label class="block"><span class="text-xs font-semibold text-slate-600">Kode authenticator</span><input name="totp" class="${INPUT} mt-1.5 py-2.5 tabular-nums tracking-widest" placeholder="6 digit" inputmode="numeric" autocomplete="one-time-code" required maxlength="8"></label>
      <button class="${BTN.primary} w-full py-3 text-sm">${icon("lock")}Masuk</button>
    </form>
    <p class="mt-6 flex items-center justify-center gap-1.5 text-xs text-slate-400">${icon("shield-check", "w-3.5 h-3.5")}Dilindungi 2FA &amp; rate limit</p>
  </div>
</section></div>`,
          { flash: f },
        ),
      );
  });

  app.post("/admin/login", { config: { rateLimit: { max: 5, timeWindow: "1 minute" } } }, async (req, reply) => {
    const b = body(req);
    const token = await login(String(b.username ?? "").slice(0, 64), String(b.password ?? "").slice(0, 200), String(b.totp ?? ""), req.ip);
    if (!token) {
      flash(reply, { kind: "err", msg: "Login gagal." });
      return reply.redirect("/admin/login", 303);
    }
    setSessionCookie(reply, token);
    return reply.redirect("/admin", 303);
  });

  // ---------------------------------------------------------------- area terproteksi
  await app.register(async (r) => {
    r.addHook("preHandler", requireAdmin);

    r.post("/admin/logout", async (req, reply) => {
      await logout(req, reply);
      return reply.redirect("/admin/login", 303);
    });

    // ---------------------------------------------------------------- dashboard
    r.get("/admin", async (req, reply) => {
      const html = await dashboardHtml((req.query as Record<string, unknown>)?.zone);
      return page(req, reply, "Dashboard", html, { heading: "Dashboard Operasional" });
    });
    // Posisi runner & order untuk peta live (di-poll admin.js tiap 20 detik).
    r.get("/admin/map.json", { config: { rateLimit: { max: 60, timeWindow: "1 minute" } } }, async (req, reply) => {
      const d = await liveMapData((req.query as Record<string, unknown>)?.zone);
      return reply.header("cache-control", "no-store").send(mapJson(d));
    });

    // ---------------------------------------------------------------- top-up
    r.get("/admin/topups", async (req, reply) => {
      const a = req.admin!;
      const [pending, recent, users] = await Promise.all([
        prisma.paymentTopup.findMany({
          where: { status: { in: ["PENDING_VERIFICATION", "AWAITING_PROOF"] } },
          include: { user: true },
          orderBy: { createdAt: "asc" },
          take: 100,
        }),
        prisma.paymentTopup.findMany({ where: { status: { in: ["APPROVED", "REJECTED"] } }, include: { user: true }, orderBy: { verifiedAt: "desc" }, take: 30 }),
        prisma.user.findMany({ orderBy: [{ role: "asc" }, { name: "asc" }], take: 500 }),
      ]);
      const rows = pending.map((t) => [
        `${code(t.reference)}${sub(ago(t.createdAt))}`,
        `${userLink(t.userId, t.user.name)} ${roleChip(t.user.role)}${sub(esc(WALLET_LABEL[t.walletType] ?? t.walletType))}`,
        `<span class="font-extrabold text-blue-600 tabular-nums whitespace-nowrap">${money(t.amount)}</span>${sub(`${money(t.nominal)} + kode <b class="text-slate-600">${t.uniqueCode}</b>`)}`,
        t.proofFileRef
          ? `<a href="/admin/files/topup/${t.id}" target="_blank" rel="noopener" class="block w-20"><img class="w-20 h-20 object-cover rounded-xl border border-slate-200 hover:scale-105 transition" src="/admin/files/topup/${t.id}" alt="bukti"></a>`
          : `<span class="text-xs text-slate-400 italic">Belum ada bukti</span>`,
        badge(t.status),
        `<div class="flex flex-col items-end gap-2">${postButton(`/admin/topups/${t.id}/approve`, "Setujui", a.csrf, { kind: "success", icon: "check" })}
<form method="post" action="/admin/topups/${t.id}/reject" class="flex gap-1.5">${csrfField(a.csrf)}<input name="reason" placeholder="Alasan tolak" maxlength="200" required class="${INPUT_SM} w-32"><button class="${BTN.dangerSoft}">Tolak</button></form></div>`,
      ]);
      const manual = card(
        "Top-up manual",
        `<form method="post" action="/admin/topups/manual" class="grid gap-3 sm:grid-cols-[1.4fr_1fr_1.4fr_auto]">${csrfField(a.csrf)}
<select name="userId" required class="${INPUT}"><option value="">Pilih user…</option>${users
          .map((u) => `<option value="${u.id}">${u.role === "RUNNER" ? "🛵" : "🛍️"} ${esc(u.name)} (#${u.id})</option>`)
          .join("")}</select>
<input name="amount" type="number" min="1000" step="1000" placeholder="Nominal, mis. 50000" required class="${INPUT}">
<input name="note" placeholder="Catatan (tunai / uji coba)" required minlength="3" maxlength="200" class="${INPUT}">
<button class="${BTN.primary}">${icon("plus")}Tambah saldo</button></form>`,
        { desc: "Untuk dana tunai / uji coba. Pemesan → deposit pemesan, runner → deposit runner." },
      );
      return page(
        req,
        reply,
        "Top-up",
        `${callout("Cocokkan <b>jumlah persis</b> (termasuk kode unik), waktu, dan rekening/merchant tujuan di mutasi bank/QRIS sebelum menyetujui. Bukti gambar saja tidak cukup.")}
${card("Antrean Verifikasi Top-up Saldo", table(["ID & Waktu", "Pengguna", "Nominal", "Bukti", "Status", { label: "Aksi", right: true }], rows, "Tidak ada top-up yang menunggu verifikasi."), {
  desc: "Periksa bukti transfer sebelum menyetujui penambahan saldo pengguna",
  flush: true,
  right: `<span class="px-3 py-1 rounded-full bg-amber-50 text-amber-700 text-xs font-bold tabular-nums">${pending.length} menunggu</span>`,
})}
${manual}
${card(
  "Riwayat terakhir",
  table(
    ["ID", "Pengguna", "Nominal", "Status", "Diproses"],
    recent.map((t) => [
      code(t.reference),
      userLink(t.userId, t.user.name),
      `<span class="font-semibold tabular-nums">${money(t.amount)}</span>`,
      badge(t.status) + (t.rejectReason ? sub(esc(t.rejectReason)) : ""),
      `<span class="text-xs text-slate-500">${dt(t.verifiedAt)}</span>`,
    ]),
    "Belum ada riwayat.",
  ),
  { flush: true },
)}`,
        { heading: "Verifikasi Top-up" },
      );
    });

    const manualTopup = (back: (userId: number) => string) => async (req: FastifyRequest, reply: FastifyReply) => {
      const b = body(req);
      const userId = Number((req.params as Record<string, string>).id ?? b.userId);
      const amount = Number(b.amount);
      if (!Number.isSafeInteger(userId) || userId <= 0) {
        flash(reply, { kind: "err", msg: "Pilih user dulu." });
        return reply.redirect("/admin/topups", 303);
      }
      return act(reply, back(userId), `Saldo ditambah ${rupiah(Number.isFinite(amount) ? amount : 0)}.`, () =>
        adminManualTopup(userId, amount, req.admin!.adminId, String(b.note ?? "")),
      );
    };
    r.post("/admin/topups/manual", manualTopup(() => "/admin/topups"));
    r.post("/admin/users/:id/topup", manualTopup((id) => `/admin/users/${id}`));

    r.post("/admin/topups/:id/approve", async (req, reply) => {
      const { id } = idParam.parse(req.params);
      return act(reply, "/admin/topups", "Top-up disetujui & saldo dikreditkan.", () => approveTopup(id, req.admin!.adminId));
    });
    r.post("/admin/topups/:id/reject", async (req, reply) => {
      const { id } = idParam.parse(req.params);
      const reason = String(body(req).reason ?? "").slice(0, 200);
      return act(reply, "/admin/topups", "Top-up ditolak.", () => rejectTopup(id, req.admin!.adminId, reason));
    });

    // ---------------------------------------------------------------- data pendaftar (pemesan & runner)
    const usersQuery = z.object({
      role: z.enum(["CUSTOMER", "RUNNER"]).optional().catch(undefined),
      q: z.string().trim().max(60).optional().catch(undefined),
    });
    const findUsers = (req: FastifyRequest, take: number) => {
      const { role, q } = usersQuery.parse(req.query ?? {});
      const digits = q?.replace(/\D/g, "") ?? "";
      return {
        role,
        q,
        users: prisma.user.findMany({
          where: {
            ...(role ? { role } : {}),
            ...(q
              ? {
                  OR: [
                    { name: { contains: q } },
                    ...(digits.length >= 4 ? [{ phone: { contains: digits.replace(/^0/, "") } }] : []),
                    { channels: { some: { username: { contains: q.replace(/^@/, "") } } } },
                  ],
                }
              : {}),
          },
          include: {
            wallets: true,
            runner: true,
            channels: { select: { platform: true, platformUserId: true, username: true, createdAt: true } },
            _count: { select: { customerOrders: true, runnerOrders: true } },
          },
          orderBy: { id: "desc" },
          take,
        }),
      };
    };
    const tgOf = (chs: { platform: string; platformUserId: string; username: string | null }[]) => chs.find((c) => c.platform === "TELEGRAM");

    r.get("/admin/users", async (req, reply) => {
      const a = req.admin!;
      const f = findUsers(req, 300);
      const [users, nCust, nRun, nToday] = await Promise.all([
        f.users,
        prisma.user.count({ where: { role: "CUSTOMER" } }),
        prisma.user.count({ where: { role: "RUNNER" } }),
        prisma.user.count({ where: { createdAt: { gte: new Date(Date.now() - 24 * 3600_000) } } }),
      ]);
      const bal = (u: (typeof users)[number], t: string) => u.wallets.find((w) => w.type === t)?.balance ?? 0;
      const qs = new URLSearchParams({ ...(f.role ? { role: f.role } : {}), ...(f.q ? { q: f.q } : {}) }).toString();
      const withQ = (role?: string) => {
        const p = new URLSearchParams({ ...(role ? { role } : {}), ...(f.q ? { q: f.q } : {}) }).toString();
        return `/admin/users${p ? `?${p}` : ""}`;
      };
      const filterBar = `<div class="flex flex-wrap items-center justify-between gap-3">
${tabs([
  { href: withQ(), label: "Semua", count: nCust + nRun, on: !f.role },
  { href: withQ("CUSTOMER"), label: "Pemesan", count: nCust, on: f.role === "CUSTOMER" },
  { href: withQ("RUNNER"), label: "Runner", count: nRun, on: f.role === "RUNNER" },
])}
<div class="flex flex-wrap items-center gap-2">
<form method="get" action="/admin/users" class="flex gap-2">${f.role ? `<input type="hidden" name="role" value="${f.role}">` : ""}<div class="relative"><span class="absolute left-2.5 top-1/2 -translate-y-1/2 text-slate-400">${icon("search", "w-3.5 h-3.5")}</span><input name="q" value="${esc(f.q ?? "")}" placeholder="Nama / no HP / @username" maxlength="60" class="${INPUT_SM} pl-8 w-56"></div><button class="${BTN.ghost}">Cari</button></form>
<a href="/admin/users.csv${qs ? `?${qs}` : ""}" class="${BTN.ghost}">${icon("download", "w-3.5 h-3.5")}Export CSV</a></div></div>`;
      const rows = users.map((u) => {
        const tg = tgOf(u.channels);
        return [
          `${userLink(u.id, u.name)}${sub(`#${u.id}`)}`,
          `<div class="flex flex-col items-start gap-1">${roleChip(u.role)}${u.runner ? badge(u.runner.verification) : ""}</div>`,
          `<span class="tabular-nums text-slate-700">${esc(u.phone ?? "-")}</span>${sub(tg ? (tg.username ? `@${esc(tg.username)}` : `TG ${esc(tg.platformUserId)}`) : `<span class="text-amber-600 font-semibold">Telegram belum tertaut</span>`)}`,
          `<span class="text-xs text-slate-500 whitespace-nowrap">${ago(u.createdAt)}</span>${sub(dt(u.createdAt))}`,
          badge(u.status, { dot: true }),
          `<span class="font-bold tabular-nums">${u.role === "RUNNER" ? u._count.runnerOrders : u._count.customerOrders}</span>`,
          `<span class="font-semibold tabular-nums whitespace-nowrap">${money(bal(u, u.role === "RUNNER" ? "RUNNER_DEPOSIT" : "CUSTOMER_DEPOSIT"))}</span>${u.role === "RUNNER" ? sub(`Pendapatan ${money(bal(u, "RUNNER_EARNINGS"))}`) : ""}`,
          `<div class="flex flex-wrap justify-end gap-1.5">${popForm(
            "Saldo",
            "plus",
            `/admin/users/${u.id}/topup`,
            a.csrf,
            `<input name="amount" type="number" min="1000" step="1000" placeholder="Nominal, mis. 50000" required class="${INPUT_SM}"><input name="note" placeholder="Catatan (tunai / uji coba)" required minlength="3" maxlength="200" class="${INPUT_SM}"><button class="${BTN.small}">Tambah saldo</button>`,
          )}${deleteForm(u.id, a.csrf, "/admin/users")}</div>`,
        ];
      });
      return page(
        req,
        reply,
        "Pendaftar",
        `<div class="grid grid-cols-1 sm:grid-cols-3 gap-4">
<div class="bg-white rounded-2xl p-5 border border-slate-200/80 shadow-2xs flex items-center justify-between"><div><p class="text-3xl font-extrabold text-blue-600 tabular-nums">${nCust}</p><p class="text-xs font-medium text-slate-500 mt-1.5">Pemesan terdaftar</p></div><div class="w-10 h-10 rounded-xl bg-blue-50 text-blue-600 flex items-center justify-center">${icon("shopping-bag", "w-5 h-5")}</div></div>
<div class="bg-white rounded-2xl p-5 border border-slate-200/80 shadow-2xs flex items-center justify-between"><div><p class="text-3xl font-extrabold text-emerald-600 tabular-nums">${nRun}</p><p class="text-xs font-medium text-slate-500 mt-1.5">Runner terdaftar</p></div><div class="w-10 h-10 rounded-xl bg-emerald-50 text-emerald-600 flex items-center justify-center">${icon("bike", "w-5 h-5")}</div></div>
<div class="bg-white rounded-2xl p-5 border border-slate-200/80 shadow-2xs flex items-center justify-between"><div><p class="text-3xl font-extrabold text-indigo-600 tabular-nums">${nToday}</p><p class="text-xs font-medium text-slate-500 mt-1.5">Daftar 24 jam terakhir</p></div><div class="w-10 h-10 rounded-xl bg-indigo-50 text-indigo-600 flex items-center justify-center">${icon("user-plus", "w-5 h-5")}</div></div></div>
${card("", `<div class="px-5 sm:px-6 py-4 border-b border-slate-100">${filterBar}</div>${table(["Pengguna", "Role", "Kontak", "Daftar", "Status", "Order", "Saldo", { label: "Aksi", right: true }], rows, "Tidak ada pendaftar yang cocok.")}`, { flush: true })}`,
        { heading: "Data Pendaftar" },
      );
    });

    r.get("/admin/users.csv", async (req, reply) => {
      const f = findUsers(req, 10_000);
      const users = await f.users;
      // Cegah CSV/formula injection saat dibuka di Excel/Sheets.
      const cell = (v: unknown) => {
        let x = v == null ? "" : String(v);
        if (/^[=+\-@\t\r]/.test(x)) x = "'" + x;
        return `"${x.replace(/"/g, '""')}"`;
      };
      const bal = (u: (typeof users)[number], t: string) => u.wallets.find((w) => w.type === t)?.balance ?? 0;
      const lines = [
        ["id", "nama", "role", "no_hp", "telegram_username", "telegram_id", "status", "verifikasi_runner", "tanggal_daftar", "jumlah_order", "saldo_deposit", "saldo_pendapatan"].join(","),
        ...users.map((u) => {
          const tg = tgOf(u.channels);
          return [
            u.id, u.name, u.role, u.phone, tg?.username, tg?.platformUserId, u.status, u.runner?.verification ?? "",
            u.createdAt.toISOString(), u.role === "RUNNER" ? u._count.runnerOrders : u._count.customerOrders,
            bal(u, u.role === "RUNNER" ? "RUNNER_DEPOSIT" : "CUSTOMER_DEPOSIT"), u.role === "RUNNER" ? bal(u, "RUNNER_EARNINGS") : "",
          ].map(cell).join(",");
        }),
      ];
      await audit(prisma, { actorType: "ADMIN", actorId: req.admin!.adminId, action: "users.export", entity: "user", entityId: "export", after: { role: f.role ?? "ALL", q: f.q ?? null, rows: users.length } });
      const stamp = new Date().toISOString().slice(0, 10);
      return reply
        .type("text/csv; charset=utf-8")
        .header("cache-control", "no-store")
        .header("content-disposition", `attachment; filename="pendaftar-${f.role?.toLowerCase() ?? "semua"}-${stamp}.csv"`)
        .send("﻿" + lines.join("\r\n"));
    });

    // ---------------------------------------------------------------- runner
    r.get("/admin/runners", async (req, reply) => {
      const a = req.admin!;
      const cashFee = (await getPricing()).platformFee;
      const [zones, runners, trips] = await Promise.all([
        prisma.serviceZone.findMany({ orderBy: { id: "asc" } }),
        prisma.runner.findMany({
          include: { user: { include: { wallets: true, channels: { select: { platform: true } } } }, zones: { select: { zoneId: true } } },
          orderBy: [{ verification: "asc" }, { createdAt: "desc" }],
          take: 200,
        }),
        prisma.order.groupBy({ by: ["runnerId"], where: { status: "COMPLETED", completedAt: { gte: startOfTodayWib() }, runnerId: { not: null } }, _count: { _all: true } }),
      ]);
      const tripMap = new Map(trips.map((t) => [t.runnerId, t._count._all]));
      const ratings = await runnerRatingMap(runners.map((x) => x.userId));
      const zoneName = new Map(zones.map((z) => [z.id, z.name]));
      const pending = runners.filter((x) => x.verification === "PENDING");
      const docs = await prisma.runnerDocument.findMany({
        where: { runnerUserId: { in: runners.map((x) => x.userId) } },
        select: { runnerUserId: true, kind: true, sha256: true },
      });
      const hasDoc = new Set(docs.map((d) => `${d.runnerUserId}:${d.kind}`));
      const ktpOwners = new Map<string, number[]>();
      for (const d of docs) if (d.kind === "KTP") ktpOwners.set(d.sha256, [...(ktpOwners.get(d.sha256) ?? []), d.runnerUserId]);
      const sameKtp = (id: number) => {
        const sha = docs.find((d) => d.runnerUserId === id && d.kind === "KTP")?.sha256;
        return sha ? (ktpOwners.get(sha) ?? []).filter((x) => x !== id) : [];
      };
      const docsComplete = (id: number) => hasDoc.has(`${id}:KTP`) && hasDoc.has(`${id}:SELFIE`);
      const photo = (id: number, kind: "ktp" | "selfie", label: string) =>
        hasDoc.has(`${id}:${DOC_KIND[kind]}`)
          ? `<a href="/admin/files/runner/${id}/${kind}" target="_blank" rel="noopener" class="block rounded-xl overflow-hidden border border-slate-200 bg-slate-100 group"><img src="/admin/files/runner/${id}/${kind}" alt="${label}" loading="lazy" class="w-full h-36 object-cover group-hover:opacity-90"><span class="block px-2 py-1 text-[11px] font-semibold text-slate-600 bg-white border-t border-slate-100">${icon(kind === "ktp" ? "id-card" : "user", "w-3 h-3 inline -mt-0.5")} ${label}</span></a>`
          : `<div class="rounded-xl border border-dashed border-amber-300 bg-amber-50/60 h-[10.5rem] flex flex-col items-center justify-center gap-1 text-xs font-semibold text-amber-700">${icon(kind === "ktp" ? "id-card" : "user", "w-5 h-5")}Belum ada ${label.toLowerCase()}</div>`;
      const uploadForm = (id: number) =>
        `<details class="inline-block text-left"><summary class="${BTN.ghost}">${icon("upload", "w-3.5 h-3.5")}Unggah / ganti foto</summary>
<form method="post" action="/admin/runners/${id}/documents" enctype="multipart/form-data" class="mt-2 flex flex-col gap-2 p-3 rounded-xl border border-slate-200 bg-white shadow-sm min-w-64">${csrfField(a.csrf)}
<select name="kind" class="${INPUT_SM}"><option value="ktp">Foto KTP</option><option value="selfie">Foto diri</option></select>
<input type="file" name="photo" accept="image/jpeg,image/png,image/webp" required class="${FILE_INPUT}">
<button class="${BTN.primary}">Simpan foto</button></form></details>`;
      const applicants = pending.length
        ? card(
            `Driver menunggu verifikasi · ${pending.length}`,
            `<div class="grid grid-cols-1 lg:grid-cols-2 gap-4">${pending
              .map((rn) => {
                const dupKtp = sameKtp(rn.userId);
                const complete = docsComplete(rn.userId);
                return `<div class="rounded-2xl border border-indigo-100 bg-indigo-50/30 p-4 flex flex-col gap-3">
<div class="flex items-start justify-between gap-3"><div class="min-w-0"><p class="font-bold text-slate-900"><a href="/admin/users/${rn.userId}" class="hover:text-indigo-600">${esc(rn.user.name)}</a></p>
<p class="text-xs text-slate-500 tabular-nums">#${rn.userId} · didaftarkan ${ago(rn.createdAt)}</p></div>${badge("PENDING")}</div>
${kv([
  ["Nomor Telegram", esc(rn.telegramPhone ?? "—")],
  ["Nomor HP", esc(rn.user.phone ?? "—")],
  ["Akun Telegram", rn.user.channels.length ? pill("Tertaut", "ok") : pill("Belum ditautkan", "warn")],
  ["Area operasional", esc(rn.zones.map((z) => zoneName.get(z.zoneId) ?? `#${z.zoneId}`).join(", ") || "Semua area")],
  ["Kendaraan", esc(VEHICLE(rn.vehicle, rn.vehicleNote))],
])}
<div class="grid grid-cols-2 gap-3">${photo(rn.userId, "ktp", "Foto KTP")}${photo(rn.userId, "selfie", "Foto diri")}</div>
${dupKtp.length ? callout(`Foto KTP identik dengan runner ${dupKtp.map((x) => `<a class="font-semibold underline" href="/admin/users/${x}">#${x}</a>`).join(", ")} — cek kemungkinan akun ganda.`, "warn") : ""}
<p class="text-[11px] text-slate-400">🔒 Foto tersimpan terenkripsi; setiap pembukaan tercatat di audit log. Cocokkan nama &amp; wajah dengan KTP.</p>
<div class="flex flex-wrap items-center gap-2 pt-1">${complete ? postButton(`/admin/runners/${rn.userId}/verify`, "Setujui & aktifkan", a.csrf, { kind: "success", icon: "check" }) : `<span class="text-xs font-semibold text-amber-700">Lengkapi foto dulu untuk menyetujui</span>`}${uploadForm(rn.userId)}
<form method="post" action="/admin/runners/${rn.userId}/reject" class="flex gap-1.5">${csrfField(a.csrf)}<input name="reason" placeholder="Alasan tolak (dikirim ke driver)" required maxlength="200" class="${INPUT_SM} w-56"><button class="${BTN.dangerSoft}">Tolak</button></form></div>
</div>`;
              })
              .join("")}</div>`,
            { desc: "Periksa data & foto identitas sebelum menyetujui. Driver menerima notifikasi di Telegram setelah akunnya ditautkan." },
          )
        : "";
      const activeOrders = await prisma.order.findMany({
        where: { runnerId: { in: runners.map((x) => x.userId) }, status: { in: ["RUNNER_TO_STORE", "SHOPPING_DONE", "ON_DELIVERY", "DISPUTED"] } },
        select: { id: true, code: true, runnerId: true },
      });
      const busy = new Map(activeOrders.map((o) => [o.runnerId, o]));
      const field = (label: string, input: string, hint = "") =>
        `<label class="block"><span class="text-xs font-semibold text-slate-600">${label}</span><div class="mt-1.5">${input}</div>${hint ? `<span class="block mt-1 text-[11px] text-slate-400">${hint}</span>` : ""}</label>`;
      const activeZoneList = zones.filter((z) => z.active);
      const createForm = card(
        "Daftarkan driver baru",
        activeZoneList.length
          ? `<form method="post" action="/admin/runners/create" enctype="multipart/form-data" class="grid gap-4 sm:grid-cols-2 lg:grid-cols-3">${csrfField(a.csrf)}
${field("Nama lengkap", `<input name="name" placeholder="Sesuai KTP" required minlength="3" maxlength="100" autocomplete="off" class="${INPUT}">`)}
${field("Nomor Telegram", `<input name="telegramPhone" placeholder="081234567890" required maxlength="20" inputmode="tel" autocomplete="off" class="${INPUT}">`, "Nomor yang terdaftar di akun Telegram driver — dipakai untuk menautkan akun.")}
${field("Nomor HP", `<input name="phone" placeholder="081234567890" required maxlength="20" inputmode="tel" autocomplete="off" class="${INPUT}">`, "Nomor aktif yang bisa dihubungi (boleh sama).")}
${field("Foto KTP", `<input type="file" name="ktp" accept="image/jpeg,image/png,image/webp" required class="${FILE_INPUT}">`, `JPG/PNG/WebP, maks ${MAX_DOC_BYTES / 1024 / 1024} MB. Disimpan terenkripsi.`)}
${field("Foto diri", `<input type="file" name="selfie" accept="image/jpeg,image/png,image/webp" required class="${FILE_INPUT}">`, "Wajah jelas, sebaiknya sambil memegang KTP.")}
${field("Area operasional", `<select name="zoneId" required class="${INPUT}">${activeZoneList.map((z) => `<option value="${z.id}">${esc(z.name)}</option>`).join("")}</select>`)}
${field("Kendaraan", `<select name="vehicle" class="${INPUT}"><option value="MOTOR">🛵 Motor</option><option value="OTHER">🚲 Lainnya</option></select>`)}
${field("Kendaraan lainnya", `<input name="vehicleNote" placeholder="mis. sepeda, mobil" maxlength="60" class="${INPUT}">`, "Isi bila memilih Lainnya.")}
${field("Status persetujuan", `<select name="status" class="${INPUT}"><option value="PENDING">⏳ Menunggu verifikasi admin</option><option value="VERIFIED">✅ Langsung terverifikasi</option></select>`)}
${field("Kode referral driver pengajak", `<input name="referralCode" placeholder="opsional, mis. K7QM2X" maxlength="16" autocomplete="off" class="${INPUT} uppercase">`, "Bila driver baru diajak driver lain (kode ada di menu 🎁 bot driver).")}
<div class="sm:col-span-2 lg:col-span-3 flex flex-wrap items-center justify-between gap-3 pt-1 border-t border-slate-100">
<p class="text-xs text-slate-500">Setelah didaftarkan, driver membuka bot → <b>/start</b> → <b>Saya Driver</b> → bagikan nomor Telegram yang sama.</p>
<button class="${BTN.primary}">${icon("circle-plus")}Daftarkan driver</button></div></form>`
          : `${emptyState("Belum ada area layanan aktif.", "map-pin")}<p class="text-center text-xs -mt-8 pb-6"><a href="/admin/zones" class="text-indigo-600 font-semibold">Buat area dulu</a> sebelum mendaftarkan driver.</p>`,
        { id: "daftar", desc: "Pendaftaran driver <b>hanya dari dashboard ini</b> — tidak ada pendaftaran driver di bot Telegram. Semua data wajib diisi." },
      );
      const zoneForm = (runnerId: number, allowed: number[]) =>
        zones.length
          ? `<form method="post" action="/admin/runners/${runnerId}/zones" class="space-y-1.5">${csrfField(a.csrf)}${zones
              .map(
                (z) =>
                  `<label class="flex items-center gap-2 text-xs text-slate-700 whitespace-nowrap"><input type="checkbox" name="zone" value="${z.id}"${allowed.includes(z.id) ? " checked" : ""} class="${CHECK}"> ${esc(z.name)}${z.active ? "" : ` <span class="text-slate-400">(nonaktif)</span>`}</label>`,
              )
              .join("")}${allowed.length ? "" : `<p class="text-[11px] text-slate-400">kosong = semua area</p>`}<button class="${BTN.ghost} mt-1">Simpan area</button></form>`
          : `<a href="/admin/zones" class="text-xs font-semibold text-indigo-600">Buat area dulu</a>`;
      const rows = runners.map((rn) => {
        const w = (t: string) => rn.user.wallets.find((x) => x.type === t)?.balance ?? 0;
        const linked = rn.user.channels.some((c) => c.platform === "TELEGRAM");
        const on = rn.dutyStatus === "ON_DUTY";
        const job = busy.get(rn.userId);
        const actions = [
          rn.verification === "REJECTED" ? postButton(`/admin/runners/${rn.userId}/verify`, "Verifikasi", a.csrf, { kind: "success", icon: "check" }) : "",
          rn.verification === "VERIFIED" ? postButton(`/admin/runners/${rn.userId}/reject`, "Cabut verifikasi", a.csrf, { danger: true, fields: { reason: "Verifikasi dicabut admin" } }) : "",
          rn.user.status === "ACTIVE"
            ? postButton(`/admin/users/${rn.userId}/suspend`, "Suspend", a.csrf, { kind: "ghost" })
            : postButton(`/admin/users/${rn.userId}/activate`, "Aktifkan", a.csrf, { kind: "success" }),
          deleteForm(rn.userId, a.csrf, "/admin/runners"),
        ].join("");
        return [
          `<p class="font-bold text-slate-900"><a href="/admin/users/${rn.userId}" class="hover:text-indigo-600">${esc(rn.user.name)}</a></p><p class="text-xs text-slate-400 tabular-nums">#${rn.userId} • ${esc(rn.user.phone ?? "-")}</p><div class="mt-1.5 flex flex-wrap gap-1">${linked ? pill("Telegram tertaut", "ok") : pill("Belum tautkan Telegram", "warn")}${rn.vehicle ? pill(VEHICLE(rn.vehicle, rn.vehicleNote), "muted") : ""}${ratings.get(rn.userId) ? pill(`★ ${ratings.get(rn.userId)!.avg.toLocaleString("id-ID", { maximumFractionDigits: 1 })} (${ratings.get(rn.userId)!.n})`, ratings.get(rn.userId)!.avg < 3.5 ? "bad" : "warn") : ""}</div>${rn.verification === "REJECTED" && rn.rejectReason ? sub(`Ditolak: ${esc(rn.rejectReason)}`) : ""}`,
          zoneForm(rn.userId, rn.zones.map((z) => z.zoneId)),
          `<div class="flex flex-col items-start gap-1.5">${badge(rn.dutyStatus, { dot: true })}${badge(rn.verification)}${rn.user.status !== "ACTIVE" ? badge(rn.user.status) : ""}</div>`,
          `${job ? `<a href="/admin/orders/${job.id}" class="px-2 py-0.5 rounded-md bg-blue-50 text-blue-700 font-semibold text-xs tabular-nums whitespace-nowrap">Mengantar ${esc(job.code)}</a>` : on ? `<span class="text-xs text-emerald-600 font-medium">Standby</span>` : `<span class="text-xs text-slate-400">Off</span>`}${sub(rn.locationUpdatedAt ? `Lokasi ${ago(rn.locationUpdatedAt)}` : "Belum ada lokasi")}`,
          `<span class="font-bold text-slate-800 tabular-nums">${tripMap.get(rn.userId) ?? 0} trip</span>`,
          `<span class="font-semibold text-slate-800 tabular-nums whitespace-nowrap">${money(w("RUNNER_DEPOSIT"))}</span>${depAvail(rn.user.wallets) < cashFee ? `<div class="mt-1">${pill("Tanpa order CASH", "warn")}</div>` : ""}${sub(`Pendapatan ${money(w("RUNNER_EARNINGS"))}`)}`,
          `<div class="flex flex-wrap justify-end gap-1.5 max-w-56 ml-auto">${actions}</div>`,
        ];
      });
      const nOn = runners.filter((x) => x.dutyStatus === "ON_DUTY").length;
      return page(
        req,
        reply,
        "Runner",
        `${applicants}
${createForm}
${card("Direktori Runner", table(["Runner", "Area kerja", "Status", "Aktivitas", "Trip hari ini", "Deposit", { label: "Aksi", right: true }], rows, "Belum ada runner terdaftar."), {
  desc: "Status ON/OFF DUTY, area kerja, aktivitas, dan saldo runner",
  flush: true,
  right: `<span class="px-3 py-1 rounded-full bg-emerald-50 text-emerald-700 text-xs font-bold tabular-nums">${nOn} Runner ON DUTY</span>`,
})}`,
        { heading: "Direktori Runner" },
      );
    });

    // Upload foto identitas driver (multipart). Scope terpisah: hanya rute ini yang menerima multipart,
    // sesi admin dicek di onRequest SEBELUM file dibaca, CSRF dicek di preHandler setelah body terbaca.
    await r.register(async (up) => {
      up.addHook("onRequest", requireAdminSession);
      await up.register(multipart, {
        attachFieldsToBody: "keyValues",
        limits: { fileSize: MAX_DOC_BYTES, files: 2, fields: 12, parts: 14, fieldSize: 2048, headerPairs: 200 },
      });
      up.setErrorHandler((err, req, reply) => {
        const code = (err as { code?: string }).code ?? "";
        if (/^FST_(REQ_FILE_TOO_LARGE|PARTS_LIMIT|FILES_LIMIT|FIELDS_LIMIT|PROTO_VIOLATION|INVALID_MULTIPART_CONTENT_TYPE)$/.test(code)) {
          flash(reply, { kind: "err", msg: code === "FST_REQ_FILE_TOO_LARGE" ? `Foto terlalu besar (maks ${MAX_DOC_BYTES / 1024 / 1024} MB).` : "Upload tidak valid. Coba lagi." });
          req.log.warn({ code }, "upload ditolak");
          return reply.redirect("/admin/runners", 303);
        }
        throw err;
      });

      up.post("/admin/runners/create", async (req, reply) => {
        const b = (req.body ?? {}) as Record<string, unknown>;
        let msg = "";
        return act(reply, "/admin/runners", () => msg, async () => {
          const refCode = formStr(b, "referralCode").trim();
          const referrer = refCode ? await resolveDriverReferrer(refCode) : null; // validasi sebelum akun dibuat
          const res = await adminCreateRunner(
            {
              name: formStr(b, "name"),
              telegramPhone: formStr(b, "telegramPhone"),
              phone: formStr(b, "phone"),
              zoneId: Number(formStr(b, "zoneId")),
              vehicle: formStr(b, "vehicle") === "OTHER" ? "OTHER" : "MOTOR",
              vehicleNote: formStr(b, "vehicleNote"),
              verified: formStr(b, "status") === "VERIFIED",
              ktp: formFile(b, "ktp"),
              selfie: formFile(b, "selfie"),
            },
            req.admin!.adminId,
          );
          msg = `Driver ${res.name} (#${res.id}) didaftarkan. Minta driver membuka bot → /start → Saya Driver → bagikan nomor Telegram yang sama.`;
          if (referrer) {
            try {
              await attachDriverReferral(res.id, referrer.id, req.admin!.adminId);
              msg += ` Referral dari ${referrer.name} tercatat.`;
            } catch (e) {
              if (!(e instanceof DomainError)) throw e;
              msg += ` ⚠️ Referral tidak dicatat: ${e.message}`;
            }
          }
          if (res.sameKtp.length) msg += ` ⚠️ Foto KTP identik dengan runner ${res.sameKtp.map((x) => `#${x}`).join(", ")}.`;
          if (res.existingCustomerId) msg += ` Nomor ini dipakai customer #${res.existingCustomerId}: bot sudah mengirim tombol "Aktifkan akun runner".`;
        });
      });

      up.post("/admin/runners/:id/documents", async (req, reply) => {
        const { id } = idParam.parse(req.params);
        const b = (req.body ?? {}) as Record<string, unknown>;
        const kind = DOC_KIND[formStr(b, "kind")];
        let msg = "Foto disimpan.";
        return act(reply, "/admin/runners", () => msg, async () => {
          if (!kind) throw new DomainError("INVALID_KIND", "Pilih jenis foto.");
          const res = await adminReplaceRunnerDocument(id, kind, formFile(b, "photo"), req.admin!.adminId);
          if (res.sameKtp.length) msg += ` ⚠️ Foto KTP identik dengan runner ${res.sameKtp.map((x) => `#${x}`).join(", ")}.`;
        });
      });
    });

    r.post("/admin/runners/:id/zones", async (req, reply) => {
      const { id } = idParam.parse(req.params);
      const raw = (req.body as Record<string, unknown> | undefined)?.zone;
      const ids = (Array.isArray(raw) ? raw : raw == null ? [] : [raw]).map((v) => Number(v));
      return act(reply, "/admin/runners", ids.length ? "Area kerja runner disimpan." : "Allowlist dikosongkan: runner boleh di semua area aktif.", () =>
        setRunnerZones(id, ids, req.admin!.adminId),
      );
    });

    // ---------------------------------------------------------------- area layanan
    r.get("/admin/zones", async (req, reply) => {
      const a = req.admin!;
      const zones = await prisma.serviceZone.findMany({ orderBy: { id: "asc" }, include: { _count: { select: { runners: true, orders: true } } } });
      const cards = zones
        .map(
          (z) => `<div class="bg-white rounded-2xl p-5 border border-slate-200/80 shadow-2xs flex flex-col justify-between gap-4">
<div>
  <div class="flex items-center justify-between mb-3"><div class="w-9 h-9 rounded-xl ${z.active ? "bg-indigo-50 text-indigo-600" : "bg-slate-100 text-slate-400"} flex items-center justify-center">${icon("map-pin")}</div>${badge(z.active ? "ACTIVE" : "NONAKTIF")}</div>
  <h3 class="text-base font-bold text-slate-900">${esc(z.name)}</h3>
  <p class="text-xs text-slate-400">Area #${z.id}</p>
  <div class="mt-3 space-y-2 text-xs text-slate-600 border-t border-slate-100 pt-3">
    <div class="flex justify-between gap-2"><span>Titik pusat</span><a class="font-semibold text-indigo-600 tabular-nums" href="https://www.google.com/maps/search/?api=1&query=${z.centerLat},${z.centerLng}" target="_blank" rel="noopener noreferrer">${z.centerLat.toFixed(5)}, ${z.centerLng.toFixed(5)}</a></div>
    <div class="flex justify-between"><span>Runner khusus</span><strong class="text-slate-900 tabular-nums">${z._count.runners} runner</strong></div>
    <div class="flex justify-between"><span>Total order</span><strong class="text-blue-600 tabular-nums">${z._count.orders} order</strong></div>
    <div class="flex justify-between"><span>Radius</span><strong class="text-slate-900 tabular-nums">${z.radiusKm} km</strong></div>
  </div>
  <details class="mt-3 border-t border-slate-100 pt-3 group">
    <summary class="cursor-pointer text-xs font-semibold text-indigo-600 select-none">Ubah area</summary>
    <form method="post" action="/admin/zones/${z.id}/edit" class="space-y-2 mt-2">${csrfField(a.csrf)}
      <label class="block text-[11px] text-slate-500">Nama area<input name="name" value="${esc(z.name)}" required minlength="2" maxlength="80" class="${INPUT_SM} w-full mt-0.5"></label>
      <label class="block text-[11px] text-slate-500">Titik pusat (koordinat / link Maps)<input name="center" value="${z.centerLat}, ${z.centerLng}" required maxlength="200" class="${INPUT_SM} w-full mt-0.5 tabular-nums"></label>
      <div class="flex items-end gap-2"><label class="block text-[11px] text-slate-500">Radius (km)<input name="radiusKm" type="number" min="0.2" max="20" step="0.1" value="${z.radiusKm}" required class="${INPUT_SM} w-24 mt-0.5 tabular-nums"></label><button class="${BTN.small} ml-auto">Simpan</button></div>
      <p class="text-[11px] text-slate-400">Berlaku untuk order baru (≤ 15 detik). Order yang sudah dibuat tidak berubah.</p>
    </form>
  </details>
</div>
${postButton(`/admin/zones/${z.id}/active`, z.active ? "Nonaktifkan Zona" : "Aktifkan Zona", a.csrf, { kind: "ghost", fields: { active: z.active ? "0" : "1" }, cls: "w-full py-2! rounded-xl!" }).replace('class="inline-flex"', 'class="flex"')}
</div>`,
        )
        .join("");
      const addCard = `<div class="bg-white rounded-2xl p-5 border-2 border-dashed border-slate-200 flex flex-col gap-3">
<div class="flex items-center gap-2"><div class="w-9 h-9 rounded-xl bg-orange-50 text-orange-500 flex items-center justify-center">${icon("circle-plus")}</div><h3 class="text-sm font-bold text-slate-900">Tambah area</h3></div>
<form method="post" action="/admin/zones" class="space-y-2">${csrfField(a.csrf)}
<input name="name" placeholder="Nama area, mis. Pungkur" required minlength="2" maxlength="80" class="${INPUT_SM} w-full">
<input name="center" placeholder="-6.930357, 107.609802 / link Maps" required maxlength="200" class="${INPUT_SM} w-full">
<div class="flex items-center gap-2"><input name="radiusKm" type="number" min="0.2" max="20" step="0.1" value="2" class="${INPUT_SM} w-20 tabular-nums"><span class="text-xs text-slate-500">km</span><button class="${BTN.small} ml-auto">Tambah</button></div></form>
<p class="text-[11px] text-slate-400">Koordinat dari Google Maps: klik kanan → salin angka koordinat.</p></div>`;
      return page(
        req,
        reply,
        "Area",
        `${callout("Order diterima bila <b>toko &amp; titik antar</b> berada di satu area aktif. Allowlist per runner diatur di halaman <a class=\"font-semibold underline\" href=\"/admin/runners\">Runner</a>; runner tanpa allowlist boleh bekerja di semua area aktif. Perubahan berlaku ≤ 15 detik.", "info")}
<div class="grid grid-cols-1 md:grid-cols-2 xl:grid-cols-4 gap-5">${cards}${addCard}</div>`,
        { heading: "Area Layanan" },
      );
    });

    r.post("/admin/zones", async (req, reply) => {
      const b = body(req);
      const c = parseLatLng(String(b.center ?? ""));
      return act(reply, "/admin/zones", "Area ditambahkan.", async () => {
        if (!c) throw new DomainError("INVALID_ZONE", "Format koordinat: -6.930357, 107.609802");
        await createZone({ name: String(b.name ?? ""), centerLat: c.lat, centerLng: c.lng, radiusKm: Number(b.radiusKm) }, req.admin!.adminId);
      });
    });
    r.post("/admin/zones/:id/edit", async (req, reply) => {
      const { id } = idParam.parse(req.params);
      const b = body(req);
      const c = parseLatLng(String(b.center ?? ""));
      return act(reply, "/admin/zones", "Area diperbarui.", async () => {
        if (!c) throw new DomainError("INVALID_ZONE", "Format koordinat: -6.930357, 107.609802 (link pendek maps.app.goo.gl tidak berisi koordinat).");
        await updateZone(id, { name: String(b.name ?? ""), centerLat: c.lat, centerLng: c.lng, radiusKm: Number(b.radiusKm) }, req.admin!.adminId);
      });
    });
    r.post("/admin/zones/:id/radius", async (req, reply) => {
      const { id } = idParam.parse(req.params);
      return act(reply, "/admin/zones", "Radius diperbarui.", () => updateZone(id, { radiusKm: Number(body(req).radiusKm) }, req.admin!.adminId));
    });
    r.post("/admin/zones/:id/active", async (req, reply) => {
      const { id } = idParam.parse(req.params);
      const on = body(req).active === "1";
      return act(reply, "/admin/zones", on ? "Area diaktifkan." : "Area dinonaktifkan.", () => updateZone(id, { active: on }, req.admin!.adminId));
    });

    // ---------------------------------------------------------------- tarif ongkir
    r.get("/admin/pricing", async (req, reply) => {
      const [rules, meta] = await Promise.all([getPricing(), pricingMeta()]);
      const by = meta?.updatedBy ? (await prisma.adminUser.findUnique({ where: { id: meta.updatedBy }, select: { username: true } }))?.username ?? null : null;
      return page(req, reply, "Tarif", pricingHtml(rules, req.admin!.csrf, meta ? { updatedAt: meta.updatedAt, by } : null), { heading: "Tarif Ongkir" });
    });
    r.post("/admin/pricing", async (req, reply) => {
      const raw = parsePricingForm(body(req));
      return act(reply, "/admin/pricing", "Tarif disimpan. Berlaku untuk order baru.", () => savePricing(raw, req.admin!.adminId));
    });

    // ---------------------------------------------------------------- referral
    r.get("/admin/referrals", async (req, reply) => {
      const [s, meta, d] = await Promise.all([getReferralSettings(), referralMeta(), referralData()]);
      const by = meta?.updatedBy ? (await prisma.adminUser.findUnique({ where: { id: meta.updatedBy }, select: { username: true } }))?.username ?? null : null;
      return page(req, reply, "Referral", referralHtml(s, req.admin!.csrf, meta ? { updatedAt: meta.updatedAt, by } : null, d), { heading: "Program Referral" });
    });
    r.post("/admin/referrals", async (req, reply) => {
      const raw = parseReferralForm(body(req));
      return act(reply, "/admin/referrals", "Pengaturan referral disimpan.", () => saveReferralSettings(raw, req.admin!.adminId));
    });

    // ---------------------------------------------------------------- pengaturan operasional
    r.get("/admin/operations", async (req, reply) => {
      const [s, meta] = await Promise.all([getOps(), opsMeta()]);
      const by = meta?.updatedBy ? (await prisma.adminUser.findUnique({ where: { id: meta.updatedBy }, select: { username: true } }))?.username ?? null : null;
      return page(req, reply, "Operasional", opsHtml(s, req.admin!.csrf, meta ? { updatedAt: meta.updatedAt, by } : null), { heading: "Pengaturan Operasional" });
    });
    r.post("/admin/operations", async (req, reply) => {
      const raw = parseOpsForm(body(req));
      return act(reply, "/admin/operations", "Pengaturan disimpan.", () => saveOps(raw, req.admin!.adminId));
    });

    r.post("/admin/runners/:id/verify", async (req, reply) => {
      const { id } = idParam.parse(req.params);
      return act(reply, "/admin/runners", "Runner diverifikasi.", () => setRunnerVerification(id, true, req.admin!.adminId));
    });
    r.post("/admin/runners/:id/reject", async (req, reply) => {
      const { id } = idParam.parse(req.params);
      return act(reply, "/admin/runners", "Runner ditolak.", () => setRunnerVerification(id, false, req.admin!.adminId, String(body(req).reason ?? "")));
    });
    r.post("/admin/users/:id/delete", async (req, reply) => {
      const { id } = idParam.parse(req.params);
      const b = body(req);
      const back = DELETE_BACK.has(String(b.back)) ? String(b.back) : "/admin/users";
      let msg = "User dihapus.";
      return act(reply, back, () => msg, async () => {
        if (b.confirm !== "HAPUS") throw new DomainError("CONFIRM", "Ketik HAPUS untuk konfirmasi.");
        const d = await adminDeleteUser(id, req.admin!.adminId);
        msg = `${d.role === "RUNNER" ? "Runner" : "Customer"} "${d.name}" (#${id}) dihapus.` + (d.linked ? " Akun Telegram-nya bisa /start untuk daftar ulang." : "");
      });
    });
    r.post("/admin/users/:id/suspend", async (req, reply) => {
      const { id } = idParam.parse(req.params);
      return act(reply, `/admin/users/${id}`, "User dinonaktifkan.", () => setUserStatus(id, false, req.admin!.adminId));
    });
    r.post("/admin/users/:id/activate", async (req, reply) => {
      const { id } = idParam.parse(req.params);
      return act(reply, `/admin/users/${id}`, "User diaktifkan.", () => setUserStatus(id, true, req.admin!.adminId));
    });

    // ---------------------------------------------------------------- user & ledger
    r.get("/admin/users/:id", async (req, reply) => {
      const a = req.admin!;
      const { id } = idParam.parse(req.params);
      const user = await prisma.user.findUnique({ where: { id }, include: { wallets: true, runner: true, channels: true } });
      if (!user) return reply.code(404).send("Tidak ditemukan");
      const ledger = await prisma.ledgerEntry.findMany({ where: { walletId: { in: user.wallets.map((w) => w.id) } }, orderBy: { id: "desc" }, take: 100 });
      const wType = new Map(user.wallets.map((w) => [w.id, w.type]));
      const back = user.role === "RUNNER" ? "/admin/runners" : "/admin/users";
      const wallets = user.wallets
        .map(
          (w) => `<div class="bg-white rounded-2xl p-5 border border-slate-200/80 shadow-2xs">
<div class="flex items-start justify-between gap-3"><div><p class="text-xs font-medium text-slate-500">${esc(WALLET_LABEL[w.type] ?? w.type)}</p><p class="text-3xl font-extrabold text-blue-600 tabular-nums mt-1">${money(w.balance)}</p><p class="text-xs text-slate-400 mt-1">Ditahan ${money(w.reservedAmount)}</p></div><div class="w-10 h-10 rounded-xl bg-blue-50 text-blue-600 flex items-center justify-center">${icon("wallet", "w-5 h-5")}</div></div>
<details class="mt-4 pt-3 border-t border-slate-100"><summary class="text-xs font-semibold text-slate-500 hover:text-slate-700">Koreksi saldo…</summary>
<form method="post" action="/admin/wallets/${w.id}/adjust" class="mt-2 grid gap-2">${csrfField(a.csrf)}<input type="hidden" name="userId" value="${user.id}">
<input name="delta" type="number" step="1" placeholder="+/- nominal" required class="${INPUT_SM}"><input name="note" placeholder="Alasan koreksi (wajib)" required minlength="5" maxlength="200" class="${INPUT_SM}">
<button class="${BTN.danger}">Koreksi saldo</button></form></details></div>`,
        )
        .join("");
      const tg = user.channels.length
        ? user.channels.map((c) => `${c.username ? `@${esc(c.username)}` : "—"} <span class="text-slate-400 font-normal">· ID ${esc(c.platformUserId)}</span>`).join("<br>")
        : `<span class="text-amber-600">Belum tertaut</span>`;
      const headerActions = `<div class="flex flex-wrap gap-1.5">${user.status === "ACTIVE" ? postButton(`/admin/users/${user.id}/suspend`, "Suspend", a.csrf, { kind: "ghost" }) : postButton(`/admin/users/${user.id}/activate`, "Aktifkan", a.csrf, { kind: "success" })}${deleteForm(user.id, a.csrf, back)}</div>`;
      return page(
        req,
        reply,
        user.name,
        `<div class="grid grid-cols-1 xl:grid-cols-3 gap-5">
${card(
  `${esc(user.name)} <span class="text-slate-400 font-medium">#${user.id}</span>`,
  `<div class="flex flex-wrap gap-1.5 mb-4">${roleChip(user.role)}${badge(user.status, { dot: true })}${user.runner ? badge(user.runner.verification) + badge(user.runner.dutyStatus, { dot: true }) : ""}</div>
${kv([
  ["No. HP", `<span class="tabular-nums">${esc(user.phone ?? "-")}</span>`],
  ["Telegram", tg],
  ["Terdaftar", dt(user.createdAt)],
  ...(user.runner ? ([["Lokasi terakhir", user.runner.locationUpdatedAt ? ago(user.runner.locationUpdatedAt) : "—"]] as [string, string][]) : []),
])}`,
  { right: headerActions },
)}
<div class="xl:col-span-2 grid grid-cols-1 md:grid-cols-2 gap-5 content-start">${wallets || emptyState("Belum ada dompet.")}
${card(
  "Top-up manual",
  `<form method="post" action="/admin/users/${user.id}/topup" class="grid gap-2">${csrfField(a.csrf)}
<input name="amount" type="number" min="1000" step="1000" placeholder="Nominal, mis. 50000" required class="${INPUT}">
<input name="note" placeholder="Catatan (tunai / uji coba)" required minlength="3" maxlength="200" class="${INPUT}">
<button class="${BTN.primary}">${icon("plus")}Tambah saldo</button></form>`,
  { desc: `Masuk ke ${user.role === "RUNNER" ? "deposit runner" : "deposit pemesan"}.` },
)}</div></div>
${card(
  "Ledger",
  table(
    ["#", "Dompet", "Arah", "Jumlah", "Saldo setelah", "Jenis", "Referensi", "Waktu"],
    ledger.map((l) => [
      `<span class="text-xs text-slate-400 tabular-nums">${l.id}</span>`,
      esc(WALLET_LABEL[wType.get(l.walletId) ?? ""] ?? wType.get(l.walletId) ?? ""),
      badge(l.direction),
      `<span class="font-bold tabular-nums whitespace-nowrap ${l.direction === "CREDIT" ? "text-emerald-600" : "text-rose-600"}">${l.direction === "CREDIT" ? "+" : "−"}${money(l.amount)}</span>`,
      `<span class="tabular-nums whitespace-nowrap">${money(l.balanceAfter)}</span>`,
      pill(l.entryType.replace(/_/g, " ").toLowerCase()),
      `<span class="text-xs text-slate-500">${esc(l.referenceType)}:${esc(l.referenceId)}</span>${l.note ? sub(esc(l.note)) : ""}`,
      `<span class="text-xs text-slate-500 whitespace-nowrap">${dt(l.createdAt)}</span>`,
    ]),
    "Belum ada transaksi.",
  ),
  { desc: "100 transaksi terakhir", flush: true },
)}`,
        { heading: "Detail Pengguna", crumb: `<a href="${back}" class="hover:text-slate-800">${user.role === "RUNNER" ? "Runner" : "Pendaftar"}</a> / ${esc(user.name)}` },
      );
    });

    r.post("/admin/wallets/:id/adjust", async (req, reply) => {
      const { id } = idParam.parse(req.params);
      const b = body(req);
      const userId = Number(b.userId) || 0;
      return act(reply, `/admin/users/${userId}`, "Koreksi saldo tercatat.", () => adminAdjust(id, req.admin!.adminId, Number(b.delta), String(b.note ?? "").slice(0, 200)));
    });

    // ---------------------------------------------------------------- order
    const ACTIVE_LIST = ["DISPATCHING", "NO_RUNNER_AVAILABLE", "RUNNER_TO_STORE", "SHOPPING_DONE", "ON_DELIVERY", "DISPUTED"] as const;
    r.get("/admin/orders", async (req, reply) => {
      const status = String((req.query as Record<string, string>).status ?? "active");
      const reviewWhere = { OR: [{ needsReview: true }, { status: "DISPUTED" as const }] };
      const where =
        status === "active" ? { status: { in: [...ACTIVE_LIST] } } : status === "review" ? reviewWhere : Object.hasOwn(STATUS_LABEL, status) ? { status: status as never } : {};
      const [orders, grouped, nReview, nAll] = await Promise.all([
        prisma.order.findMany({ where: where as never, include: { customer: true, runner: true }, orderBy: { createdAt: "desc" }, take: 100 }),
        prisma.order.groupBy({ by: ["status"], _count: true }),
        prisma.order.count({ where: reviewWhere }),
        prisma.order.count(),
      ]);
      const by = Object.fromEntries(grouped.map((g) => [g.status, g._count])) as Record<string, number>;
      const nActive = ACTIVE_LIST.reduce((s, k) => s + (by[k] ?? 0), 0);
      const tab = (key: string, label: string, count: number) => ({ href: `/admin/orders?status=${key}`, label, count, on: status === key });
      const otherStatus = Object.keys(STATUS_LABEL).filter((k) => !["NO_RUNNER_AVAILABLE", "COMPLETED", "CANCELLED"].includes(k) && (by[k] ?? 0) > 0);
      const rows = orders.map((o) => {
        const btn =
          o.status === "NO_RUNNER_AVAILABLE" || o.needsReview || o.status === "DISPUTED"
            ? `<a href="/admin/orders/${o.id}" class="${BTN.warn}">Tinjau</a>`
            : `<a href="/admin/orders/${o.id}" class="${BTN.ghost}">${icon("eye", "w-3.5 h-3.5")}Detail</a>`;
        return [
          `<a href="/admin/orders/${o.id}" class="font-bold text-slate-900 hover:text-indigo-600 tabular-nums whitespace-nowrap">${esc(o.code)}</a>${sub(ago(o.createdAt))}`,
          `<p class="font-semibold text-slate-800">${esc(o.customer.name)}</p><p class="text-xs text-indigo-600">→ ${esc(truncate(o.dropoffNote || `${o.dropoffLat.toFixed(4)}, ${o.dropoffLng.toFixed(4)}`, 40))}</p>`,
          `<p class="font-medium text-slate-800">${esc(o.storeName)}</p><p class="text-xs text-slate-500">${esc(truncate(o.itemDescription, 60))}</p>`,
          `<span class="font-bold text-slate-900 tabular-nums whitespace-nowrap">${money((o.actualGoodsAmount ?? o.estimatedGoodsAmount) + o.runnerFee + o.platformFee)}</span>${sub(o.paymentMethod === "CASH" ? "Tunai" : "Deposit")}`,
          o.runner ? `<span class="whitespace-nowrap">${esc(o.runner.name)}</span>` : `<span class="text-xs text-slate-400 italic">Menunggu...</span>`,
          `<div class="flex flex-col items-start gap-1">${badge(o.status)}${o.needsReview ? badge("REVIEW", { label: "Perlu ditinjau", tone: "warn" }) : ""}</div>`,
          btn,
        ];
      });
      return page(
        req,
        reply,
        "Order",
        card(
          "",
          `<div class="px-5 sm:px-6 py-4 border-b border-slate-100 flex flex-wrap items-center justify-between gap-3">${tabs([
            tab("active", "Berjalan", nActive),
            tab("NO_RUNNER_AVAILABLE", "Tanpa Runner", by.NO_RUNNER_AVAILABLE ?? 0),
            tab("review", "Perlu Ditinjau", nReview),
            tab("COMPLETED", "Selesai", by.COMPLETED ?? 0),
            tab("CANCELLED", "Dibatalkan", by.CANCELLED ?? 0),
            tab("all", "Semua Order", nAll),
            ...otherStatus.map((k) => tab(k, STATUS_LABEL[k] ?? k, by[k] ?? 0)),
          ])}<span class="text-xs text-slate-400">Menampilkan ${orders.length}${orders.length === 100 ? " terbaru" : ""}</span></div>
${table(["ID Order", "Pemesan & Tujuan", "Toko & Barang", "Total", "Runner", "Status", { label: "Aksi", right: true }], rows, "Tidak ada order pada filter ini.")}`,
          { flush: true },
        ),
        { heading: "Daftar Order" },
      );
    });

    r.get("/admin/orders/:id", async (req, reply) => {
      const a = req.admin!;
      const { id } = idParam.parse(req.params);
      const o = await prisma.order.findUnique({
        where: { id },
        include: { customer: true, runner: true, zone: true, rating: true, attempts: { orderBy: { id: "asc" } }, receipts: true, tracking: true, messages: { orderBy: { id: "asc" }, take: 300 } },
      });
      if (!o) return reply.code(404).send("Tidak ditemukan");
      // Membuka log chat adalah tindakan sensitif → dicatat di audit log.
      await audit(prisma, { actorType: "ADMIN", actorId: a.adminId, action: "order.view_chat", entity: "order", entityId: o.id });
      const [pings, tickets] = await Promise.all([
        o.tracking ? prisma.locationPing.findMany({ where: { sessionId: o.tracking.id }, orderBy: { recordedAt: "desc" }, take: 20 }) : Promise.resolve([]),
        prisma.ticket.findMany({ where: { orderId: o.id }, orderBy: { id: "desc" } }),
      ]);
      const osm = (lat: number, lng: number) =>
        `<a href="https://www.openstreetmap.org/?mlat=${lat}&mlon=${lng}#map=18/${lat}/${lng}" target="_blank" rel="noopener noreferrer" class="text-indigo-600 tabular-nums">${lat.toFixed(5)}, ${lng.toFixed(5)}</a>`;
      const final = ["COMPLETED", "CANCELLED", "REFUNDED"].includes(o.status);
      const actions = final
        ? ""
        : card(
            "Aksi admin",
            `<div class="flex flex-wrap items-center gap-2">
${["ON_DELIVERY", "DISPUTED"].includes(o.status) && o.runnerId ? postButton(`/admin/orders/${o.id}/complete`, "Selesaikan order", a.csrf, { kind: "successSoft", icon: "circle-check" }) : ""}
${o.status === "DISPUTED" && o.priceApproval === "REJECTED" ? postButton(`/admin/orders/${o.id}/approve-price`, "Setujui harga struk & lanjutkan", a.csrf, { kind: "small" }) : ""}
<form method="post" action="/admin/orders/${o.id}/cancel" class="flex flex-wrap items-center gap-2">${csrfField(a.csrf)}
<input name="reason" placeholder="Alasan batal" required maxlength="200" class="${INPUT_SM} w-52"><label class="flex items-center gap-1.5 text-xs text-slate-600"><input type="checkbox" name="refund" value="1" checked class="${CHECK}"> Refund dana terpotong (${money(o.capturedAmount)})</label>
<button class="${BTN.danger}">Batalkan order</button></form></div>`,
          );
      // Tanda "perlu ditinjau": admin memeriksa lalu menutupnya (sengketa harga ditutup lewat Setujui harga / Batalkan).
      const reviewBox = o.needsReview
        ? `<div class="rounded-2xl border border-amber-200 bg-amber-50 p-4 flex flex-col lg:flex-row lg:items-center gap-3 justify-between">
<div class="flex gap-3 items-start text-sm text-amber-900">${icon("triangle-alert", "w-5 h-5 mt-0.5 shrink-0")}<div><p class="font-bold">Perlu ditinjau</p><p>${esc(o.reviewNote ?? "Ditandai sistem")}</p><p class="text-xs text-amber-700 mt-1">${
            o.status === "DISPUTED"
              ? "Sengketa harga: selesaikan dengan <b>Setujui harga struk</b> atau <b>Batalkan order</b> di bawah."
              : "Cek struk, foto serah terima, jejak lokasi &amp; chat. Bila tidak ada masalah, tandai sudah ditinjau."
          }</p></div></div>${
            o.status === "DISPUTED"
              ? ""
              : `<form method="post" action="/admin/orders/${o.id}/reviewed" class="flex flex-wrap gap-2 shrink-0">${csrfField(a.csrf)}<input name="note" placeholder="Catatan (opsional)" maxlength="200" class="${INPUT_SM} w-52 bg-white"><button class="${BTN.successSoft}">${icon("check", "w-3.5 h-3.5")}Tandai sudah ditinjau</button></form>`
          }</div>`
        : "";
      const steps: [string, Date | null][] = [
        ["Order dibuat", o.createdAt],
        ["Diterima runner", o.acceptedAt],
        ["Selesai belanja", o.shoppingDoneAt],
        ["Mulai antar", o.deliveryStartedAt],
        ["Foto serah terima", o.deliveryProofAt],
        ["Selesai", o.completedAt],
      ];
      const timeline = `<ol class="relative border-l-2 border-slate-100 ml-2 space-y-4">${steps
        .map(
          ([k, v]) =>
            `<li class="pl-5 relative"><span class="absolute -left-[7px] top-1 w-3 h-3 rounded-full ring-4 ring-white ${v ? "bg-emerald-500" : "bg-slate-200"}"></span><p class="text-xs font-semibold ${v ? "text-slate-800" : "text-slate-400"}">${k}</p><p class="text-[11px] text-slate-400 tabular-nums">${v ? dt(v) : "—"}</p></li>`,
        )
        .join("")}${o.cancelReason ? `<li class="pl-5 relative"><span class="absolute -left-[7px] top-1 w-3 h-3 rounded-full ring-4 ring-white bg-rose-500"></span><p class="text-xs font-semibold text-rose-700">Dibatalkan</p><p class="text-[11px] text-slate-500">${esc(o.cancelReason)}</p></li>` : ""}</ol>`;
      return page(
        req,
        reply,
        o.code,
        `<div class="flex flex-wrap items-center gap-2">${badge(o.status, { dot: true })}${o.needsReview ? badge("REVIEW", { label: `Perlu ditinjau: ${o.reviewNote ?? ""}`, tone: "warn" }) : ""}${pill(o.paymentMethod === "CASH" ? "💵 Tunai" : "💳 Deposit", "muted")}${o.zone ? pill(`📍 ${o.zone.name}`, "muted") : ""}</div>
${reviewBox}
${actions}
<div class="grid grid-cols-1 xl:grid-cols-3 gap-5">
${card(
  "Detail order",
  kv([
    ["Pemesan", userLink(o.customerId, o.customer.name)],
    ["Runner", o.runner ? userLink(o.runner.id, o.runner.name) : `<span class="text-slate-400 italic font-normal">Belum ada</span>`],
    ["Barang", esc(o.itemDescription)],
    ["Toko", `${esc(o.storeName)}${o.storeAddress ? `<br><span class="text-slate-500 font-normal">${extLink(o.storeAddress, o.storeAddress)}</span>` : ""}${o.storeLat != null && o.storeLng != null ? `<br>${osm(o.storeLat, o.storeLng)}` : ""}`],
    ["Antar ke", `${osm(o.dropoffLat, o.dropoffLng)}${o.dropoffNote ? `<br><span class="text-slate-500 font-normal">${esc(o.dropoffNote)}</span>` : ""}`],
    ["Persetujuan harga", badge(o.priceApproval)],
  ]),
)}
${card(
  "Rincian uang",
  `${kv([
    ["Estimasi barang", money(o.estimatedGoodsAmount)],
    ["Sesuai struk", money(o.actualGoodsAmount)],
    ["Jasa runner", money(o.runnerFee)],
    ["Platform fee", money(o.platformFee)],
    ["Ditahan (saldo pemesan)", money(o.reservedAmount)],
    ...(o.paymentMethod === "CASH" ? ([["Ditahan (deposit runner)", money(o.runnerHold)]] as [string, string][]) : []),
    ["Terpotong", `<span class="text-blue-600 font-extrabold">${money(o.capturedAmount)}</span>`],
  ])}<div class="mt-4 text-xs text-slate-600 bg-slate-50 p-3.5 rounded-xl border border-slate-100 space-y-1">${settlementLines(o).map((l) => `<p>${esc(l.replace(/<\/?b>/g, ""))}</p>`).join("")}</div>`,
)}
${card("Timeline", timeline)}
</div>
${o.rating ? card("Ulasan pemesan", `<div class="flex flex-wrap items-center gap-x-6 gap-y-2 text-sm"><span>Driver ${stars(o.rating.driverStars)}</span><span>JustGO ${stars(o.rating.appStars)}</span><span class="text-xs text-slate-400">${dt(o.rating.createdAt)}</span></div><p class="mt-3 text-sm text-slate-700 bg-slate-50 p-3 rounded-xl border border-slate-100 break-words">“${esc(o.rating.feedback)}”</p>`) : o.status === "COMPLETED" ? callout("Pemesan belum memberi ulasan untuk order ini.", "info") : ""}
${card(
  "Struk & foto serah terima",
  o.receipts.length || o.deliveryProofRef
    ? `<div class="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-5 gap-4">${o.receipts
        .map(
          (rc) =>
            `<div class="rounded-xl border border-slate-200 overflow-hidden"><a href="/admin/files/receipt/${rc.id}" target="_blank" rel="noopener"><img class="w-full h-40 object-cover bg-slate-100" src="/admin/files/receipt/${rc.id}" alt="struk"></a><div class="p-2.5 text-xs"><b class="tabular-nums">🧾 ${money(rc.amount)}</b><span class="text-slate-400"> · ${dt(rc.createdAt)}</span>${rc.flagged ? `<div class="mt-1">${pill(rc.flagReason ?? "ditandai", "warn")}</div>` : ""}</div></div>`,
        )
        .join("")}${
        o.deliveryProofRef
          ? `<div class="rounded-xl border border-emerald-200 overflow-hidden"><a href="/admin/files/delivery/${o.id}" target="_blank" rel="noopener"><img class="w-full h-40 object-cover bg-slate-100" src="/admin/files/delivery/${o.id}" alt="foto serah terima"></a><div class="p-2.5 text-xs"><b>📸 Serah terima</b><span class="text-slate-400"> · ${dt(o.deliveryProofAt)}</span></div></div>`
          : ""
      }</div>`
    : emptyState("Belum ada struk / foto serah terima.", "receipt"),
)}
<div class="grid grid-cols-1 xl:grid-cols-2 gap-5">
${card(
  "Tracking",
  `${o.tracking ? `<div class="px-5 sm:px-6 py-3 border-b border-slate-100 flex flex-wrap items-center gap-2 text-xs text-slate-600">${badge(o.tracking.status, { dot: true })}<span>live sejak ${dt(o.tracking.liveStartedAt)}</span><span>· ping terakhir ${ago(o.tracking.lastPingAt)}</span>${o.tracking.lastLat != null && o.tracking.lastLng != null ? `<span>· ${osm(o.tracking.lastLat, o.tracking.lastLng)}</span>` : ""}<span>· pengingat ${o.tracking.reminderCount}x</span></div>` : ""}
${table(["Waktu", "Posisi", "Akurasi", "Flag"], pings.map((p) => [`<span class="text-xs text-slate-500 whitespace-nowrap">${dt(p.recordedAt)}</span>`, osm(p.lat, p.lng), p.accuracyM != null ? `${Math.round(p.accuracyM)} m` : "—", p.flagged ? pill(p.flagReason ?? "FLAG", "bad") : ""]), o.tracking ? "Belum ada ping lokasi." : "Belum ada sesi tracking.")}`,
  { flush: true },
)}
${card(
  "Dispatch",
  table(["Runner", "Ronde", "Status", "Ditawarkan", "Respon"], o.attempts.map((x) => [`<a href="/admin/users/${x.runnerId}" class="font-semibold text-indigo-600">#${x.runnerId}</a>`, String(x.round), badge(x.status), `<span class="text-xs text-slate-500">${dt(x.offeredAt)}</span>`, `<span class="text-xs text-slate-500">${dt(x.respondedAt)}</span>`]), "Belum ada penawaran."),
  { flush: true },
)}
</div>
${card(
  "Chat relay",
  o.messages.length
    ? `<div class="space-y-2.5 max-h-[480px] overflow-y-auto">${o.messages
        .map((m) => {
          const mine = m.senderRole === "RUNNER";
          return `<div class="flex ${mine ? "justify-end" : "justify-start"}"><div class="max-w-[75%] rounded-2xl px-3.5 py-2 text-sm ${mine ? "bg-indigo-600 text-white rounded-br-md" : "bg-slate-100 text-slate-800 rounded-bl-md"}"><p class="text-[10px] font-bold uppercase tracking-wider ${mine ? "text-indigo-200" : "text-slate-400"}">${esc(m.senderRole)} · ${dt(m.createdAt)}</p><p class="mt-0.5 break-words">${esc(m.bodyFiltered ?? (m.mediaRef ? "[foto]" : ""))}</p>${m.blockedReason ? `<p class="mt-1 text-[11px] font-semibold ${mine ? "text-rose-200" : "text-rose-600"}">Disaring: ${esc(m.blockedReason)}</p>` : ""}</div></div>`;
        })
        .join("")}</div>`
    : emptyState("Belum ada pesan.", "message-circle"),
  { desc: "Pesan setelah disaring (nomor HP/link disembunyikan). Membuka halaman ini tercatat di audit." },
)}
${card(
  "Tiket",
  table(["#", "Jenis", "Status", "Pesan", "Waktu"], tickets.map((t) => [String(t.id), badge(t.kind, { tone: "muted" }), badge(t.status), esc(t.message), `<span class="text-xs text-slate-500">${dt(t.createdAt)}</span>`]), "Tidak ada tiket untuk order ini."),
  { flush: true },
)}`,
        { heading: `Order ${esc(o.code)}`, crumb: `<a href="/admin/orders" class="hover:text-slate-800">Order</a> / ${esc(o.code)}` },
      );
    });

    r.post("/admin/orders/:id/complete", async (req, reply) => {
      const { id } = idParam.parse(req.params);
      return act(reply, `/admin/orders/${id}`, "Order diselesaikan.", () => completeOrder(id, new Date(), { type: "ADMIN", id: req.admin!.adminId }));
    });
    r.post("/admin/orders/:id/reviewed", async (req, reply) => {
      const { id } = idParam.parse(req.params);
      const b = body(req);
      return act(reply, `/admin/orders/${id}`, "Order ditandai sudah ditinjau.", () => markOrderReviewed(id, req.admin!.adminId, String(b.note ?? "")));
    });
    r.post("/admin/orders/:id/approve-price", async (req, reply) => {
      const { id } = idParam.parse(req.params);
      return act(reply, `/admin/orders/${id}`, "Harga disetujui, settlement dilanjutkan.", () => adminApprovePrice(id, req.admin!.adminId));
    });
    r.post("/admin/orders/:id/cancel", async (req, reply) => {
      const { id } = idParam.parse(req.params);
      const b = body(req);
      return act(reply, `/admin/orders/${id}`, "Order dibatalkan.", () => adminCancel(id, req.admin!.adminId, String(b.reason ?? ""), b.refund === "1"));
    });

    // ---------------------------------------------------------------- tiket
    r.get("/admin/tickets", async (req, reply) => {
      const a = req.admin!;
      const [tickets, resolved] = await Promise.all([
        prisma.ticket.findMany({ where: { status: "OPEN" }, orderBy: { createdAt: "asc" }, take: 200 }),
        prisma.ticket.findMany({ where: { status: "RESOLVED" }, orderBy: { resolvedAt: "desc" }, take: 10 }),
      ]);
      const all = [...tickets, ...resolved];
      const orderIds = [...new Set(all.map((t) => t.orderId).filter((x): x is number => x != null))];
      const userIds = [...new Set(all.map((t) => t.userId).filter((x): x is number => x != null))];
      const [orders, users] = await Promise.all([
        prisma.order.findMany({ where: { id: { in: orderIds } }, select: { id: true, code: true } }),
        prisma.user.findMany({ where: { id: { in: userIds } }, select: { id: true, name: true, role: true } }),
      ]);
      const oMap = new Map(orders.map((o) => [o.id, o.code]));
      const uMap = new Map(users.map((u) => [u.id, u]));
      const ticketCard = (t: (typeof all)[number]) => {
        const open = t.status === "OPEN";
        const u = t.userId ? uMap.get(t.userId) : undefined;
        return `<div class="bg-white rounded-2xl p-5 sm:p-6 border ${open ? "border-rose-200" : "border-slate-200/80"} shadow-2xs flex flex-col lg:flex-row lg:items-center justify-between gap-4">
<div class="space-y-1.5 min-w-0 flex-1">
  <div class="flex flex-wrap items-center gap-2"><span class="text-xs font-bold text-slate-900 tabular-nums">TKT-${String(t.id).padStart(3, "0")}</span>${badge(t.status)}${badge(t.kind, { tone: "muted" })}<span class="text-xs text-slate-400">• ${ago(t.createdAt)}${t.orderId ? ` • Order <a class="font-semibold text-indigo-600" href="/admin/orders/${t.orderId}">${esc(oMap.get(t.orderId) ?? String(t.orderId))}</a>` : ""}</span></div>
  <p class="text-xs sm:text-sm text-slate-700 bg-slate-50 p-3 rounded-xl border border-slate-100 break-words">"${esc(t.message)}"</p>
  <p class="text-[11px] text-slate-400">Pelapor: ${u ? `<a class="font-semibold text-slate-600 hover:text-indigo-600" href="/admin/users/${u.id}">${esc(u.name)}</a> (${u.role === "RUNNER" ? "Runner" : "Pemesan"})` : "Sistem"}${!open && t.resolution ? ` • Penyelesaian: <span class="text-slate-600">${esc(t.resolution)}</span>` : ""}</p>
</div>
${open ? `<form method="post" action="/admin/tickets/${t.id}/resolve" class="flex flex-col sm:flex-row gap-2 shrink-0 lg:w-96">${csrfField(a.csrf)}<input name="resolution" placeholder="Catatan penyelesaian" required maxlength="500" class="${INPUT_SM} flex-1"><button class="${BTN.small}">${icon("check", "w-3.5 h-3.5")}Selesaikan</button></form>` : ""}
</div>`;
      };
      return page(
        req,
        reply,
        "Tiket",
        `${sectionTitle2(`Tiket terbuka · ${tickets.length}`, "bg-rose-500")}
<div class="space-y-4">${tickets.length ? tickets.map(ticketCard).join("") : `<div class="bg-white rounded-2xl border border-slate-200/80">${emptyState("Tidak ada tiket terbuka. 🎉", "life-buoy")}</div>`}</div>
${resolved.length ? `${sectionTitle2("Baru diselesaikan", "bg-emerald-500")}<div class="space-y-4">${resolved.map(ticketCard).join("")}</div>` : ""}`,
        { heading: "Tiket Dukungan" },
      );
    });

    r.post("/admin/tickets/:id/resolve", async (req, reply) => {
      const { id } = idParam.parse(req.params);
      const resolution = String(body(req).resolution ?? "").slice(0, 500);
      return act(reply, "/admin/tickets", "Tiket diselesaikan.", async () => {
        const n = await prisma.ticket.updateMany({
          where: { id, status: "OPEN" },
          data: { status: "RESOLVED", resolution, resolvedBy: req.admin!.adminId, resolvedAt: new Date() },
        });
        if (n.count !== 1) throw new DomainError("TICKET_STATE", "Tiket sudah diselesaikan.");
        await audit(prisma, { actorType: "ADMIN", actorId: req.admin!.adminId, action: "ticket.resolve", entity: "ticket", entityId: id, after: { resolution } });
      });
    });

    // ---------------------------------------------------------------- penarikan runner
    r.get("/admin/payouts", async (req, reply) => {
      const a = req.admin!;
      const ops = await getOps();
      const [open, done] = await Promise.all([
        prisma.runnerPayout.findMany({ where: { status: "REQUESTED" }, orderBy: [{ scheduledFor: "asc" }, { createdAt: "asc" }], take: 200 }),
        prisma.runnerPayout.findMany({ where: { status: { not: "REQUESTED" } }, orderBy: { createdAt: "desc" }, take: 60 }),
      ]);
      const payouts = [...open, ...done];
      const ids = [...new Set(payouts.map((p) => p.runnerUserId))];
      const [users, tix, risky] = await Promise.all([
        prisma.user.findMany({ where: { id: { in: ids } }, select: { id: true, name: true } }),
        prisma.ticket.groupBy({ by: ["userId"], where: { status: "OPEN", userId: { in: ids } }, _count: { _all: true } }),
        prisma.order.groupBy({ by: ["runnerId"], where: { runnerId: { in: ids }, OR: [{ status: "DISPUTED" }, { needsReview: true, status: { notIn: ["CANCELLED", "REFUNDED"] } }] }, _count: { _all: true } }),
      ]);
      const names = new Map(users.map((u) => [u.id, u.name]));
      const ticketMap = new Map(tix.map((t) => [t.userId, t._count._all]));
      const riskMap = new Map(risky.map((r) => [r.runnerId, r._count._all]));
      const p = wibParts(new Date());
      const today = Date.UTC(p.y, p.m, p.d);
      const schedule = (d: Date | null, requested: boolean) => {
        if (!d) return `<span class="text-xs text-slate-400">—</span>`;
        const t = d.getTime();
        const label = `<span class="text-xs text-slate-600 whitespace-nowrap">${esc(dayLabel(d))}</span>`;
        if (!requested) return label;
        return label + (t < today ? `<div class="mt-1">${pill("Terlambat", "bad")}</div>` : t === today ? `<div class="mt-1">${pill("Hari ini", "warn")}</div>` : `<div class="mt-1">${pill("Besok", "muted")}</div>`);
      };
      const dueToday = open.filter((x) => !x.scheduledFor || x.scheduledFor.getTime() <= today);
      const dueTotal = dueToday.reduce((sum, x) => sum + x.amount - x.fee, 0);
      return page(
        req,
        reply,
        "Penarikan",
        `${callout(
          `<b>Cutoff ${hourText(ops.payoutCutoffHour)} WIB</b>: permintaan sebelum cutoff diproses hari yang sama, setelahnya keesokan hari. Transfer ke <b>${esc(ops.payoutFreeBank)}</b> gratis; bank lain / e-wallet dipotong biaya ${money(ops.payoutTransferFee)} — <b>transfer sebesar kolom "Ditransfer"</b>. Periksa tanda ⚠️ (tiket/sengketa) sebelum membayar. Ubah aturan ini di <a class="font-semibold underline" href="/admin/operations">Operasional</a>.`,
          "info",
        )}
${card(
  "Permintaan Penarikan Dana Runner",
  table(
    ["ID & Waktu", "Runner", "Rekening Tujuan", "Nominal", "Jadwal", "Status", { label: "Aksi", right: true }],
    payouts.map((x) => {
      const requested = x.status === "REQUESTED";
      const warn = [
        ticketMap.get(x.runnerUserId) ? `${ticketMap.get(x.runnerUserId)} tiket terbuka` : "",
        riskMap.get(x.runnerUserId) ? `${riskMap.get(x.runnerUserId)} order ditinjau/sengketa` : "",
      ].filter(Boolean);
      return [
        `${code(`WD-${String(x.id).padStart(3, "0")}`)}${sub(ago(x.createdAt))}`,
        userLink(x.runnerUserId, names.get(x.runnerUserId) ?? `#${x.runnerUserId}`) + (requested && warn.length ? `<div class="mt-1">${pill(`⚠️ ${warn.join(" · ")}`, "bad")}</div>` : ""),
        `<span class="text-xs font-bold text-slate-800">${esc(x.bankName ?? "—")}</span>${x.bankName && x.fee === 0 ? ` ${pill("gratis", "ok")}` : ""}${sub(esc(x.bankInfo))}`,
        `<span class="font-extrabold text-blue-600 tabular-nums whitespace-nowrap">${money(x.amount - x.fee)}</span>${sub(`Ditransfer${x.fee ? ` · ${money(x.amount)} − biaya ${money(x.fee)}` : ""}`)}`,
        schedule(x.scheduledFor, requested),
        badge(x.status) + (x.transferRef ? sub(`Ref ${esc(x.transferRef)}`) : ""),
        requested
          ? `<div class="flex flex-col items-end gap-2"><form method="post" action="/admin/payouts/${x.id}/paid" class="flex gap-1.5">${csrfField(a.csrf)}<input name="ref" placeholder="Ref transfer" required maxlength="64" class="${INPUT_SM} w-32"><button class="${BTN.success}">Tandai dibayar</button></form>
<form method="post" action="/admin/payouts/${x.id}/reject" class="flex gap-1.5">${csrfField(a.csrf)}<input name="reason" placeholder="Alasan tolak" required maxlength="200" class="${INPUT_SM} w-32"><button class="${BTN.dangerSoft}">Tolak</button></form></div>`
          : `<span class="text-xs text-slate-400">Selesai</span>`,
      ];
    }),
    "Belum ada permintaan penarikan.",
  ),
  {
    desc: "Transfer dulu ke rekening runner sebesar kolom Ditransfer, lalu tandai dibayar dengan nomor referensi transfer.",
    flush: true,
    right: `<span class="px-3 py-1 rounded-full bg-cyan-50 text-cyan-700 text-xs font-bold tabular-nums">${dueToday.length} jatuh tempo · ${money(dueTotal)}</span>`,
  },
)}`,
        { heading: "Penarikan Runner" },
      );
    });

    r.post("/admin/payouts/:id/paid", async (req, reply) => {
      const { id } = idParam.parse(req.params);
      return act(reply, "/admin/payouts", "Penarikan ditandai dibayar.", () => markPayoutPaid(id, req.admin!.adminId, String(body(req).ref ?? "")));
    });
    r.post("/admin/payouts/:id/reject", async (req, reply) => {
      const { id } = idParam.parse(req.params);
      return act(reply, "/admin/payouts", "Penarikan ditolak.", () => rejectPayout(id, req.admin!.adminId, String(body(req).reason ?? "")));
    });

    // ---------------------------------------------------------------- ulasan customer
    r.get("/admin/reviews", async (req, reply) => {
      const q = req.query as Record<string, string | undefined>;
      const low = q.f === "low";
      const where = low ? { OR: [{ driverStars: { lte: 2 } }, { appStars: { lte: 2 } }] } : {};
      const [list, agg, byDriver] = await Promise.all([
        prisma.orderRating.findMany({ where, orderBy: { createdAt: "desc" }, take: 200, include: { order: { select: { code: true, customer: { select: { id: true, name: true } }, runner: { select: { id: true, name: true } } } } } }),
        prisma.orderRating.aggregate({ _avg: { driverStars: true, appStars: true }, _count: true }),
        prisma.orderRating.groupBy({ by: ["driverStars"], _count: { _all: true } }),
      ]);
      const total = agg._count;
      const dist = [5, 4, 3, 2, 1]
        .map((n) => {
          const c = byDriver.find((x) => x.driverStars === n)?._count._all ?? 0;
          const pct = total ? Math.round((c / total) * 100) : 0;
          return `<div class="flex items-center gap-2 text-xs"><span class="w-6 text-slate-500 tabular-nums">${n}★</span><svg class="flex-1 h-2" viewBox="0 0 100 2" preserveAspectRatio="none" aria-hidden="true"><rect width="100" height="2" rx="1" fill="#f1f5f9"/><rect width="${pct}" height="2" rx="1" fill="#f59e0b"/></svg><span class="w-10 text-right text-slate-500 tabular-nums">${c}</span></div>`;
        })
        .join("");
      const avg = (v: number | null) => (v == null ? "—" : `${v.toLocaleString("id-ID", { maximumFractionDigits: 2 })}★`);
      return page(
        req,
        reply,
        "Ulasan",
        `<div class="grid grid-cols-1 lg:grid-cols-3 gap-5">
${card("Rata-rata driver", `<p class="text-3xl font-extrabold text-amber-500 tabular-nums">${avg(agg._avg.driverStars)}</p><div class="mt-3 space-y-1.5">${dist}</div>`)}
${card("Rata-rata JustGO", `<p class="text-3xl font-extrabold text-amber-500 tabular-nums">${avg(agg._avg.appStars)}</p><p class="mt-2 text-xs text-slate-500">Penilaian pemesan untuk aplikasi, harga, dan kemudahan.</p>`)}
${card("Total ulasan", `<p class="text-3xl font-extrabold text-slate-900 tabular-nums">${total}</p><p class="mt-2 text-xs text-slate-500">Ulasan wajib setelah order selesai. Nilai ≤ 2★ otomatis dikirim ke admin Telegram.</p>`)}
</div>
${card(
  "Masukan pemesan",
  table(
    ["Order", "Pemesan", "Driver", "Nilai", "Masukan", "Waktu"],
    list.map((x) => [
      `<a href="/admin/orders/${x.orderId}" class="font-bold text-slate-900 hover:text-indigo-600 tabular-nums">${esc(x.order.code)}</a>`,
      userLink(x.order.customer.id, x.order.customer.name),
      x.order.runner ? userLink(x.order.runner.id, x.order.runner.name) : `<span class="text-slate-400">—</span>`,
      `<div class="text-xs space-y-0.5"><div>Driver ${stars(x.driverStars)}</div><div>JustGO ${stars(x.appStars)}</div></div>`,
      `<p class="text-xs sm:text-sm text-slate-700 max-w-md break-words">“${esc(x.feedback)}”</p>`,
      `<span class="text-xs text-slate-400 whitespace-nowrap" title="${esc(dt(x.createdAt))}">${ago(x.createdAt)}</span>`,
    ]),
    low ? "Tidak ada ulasan rendah. 🎉" : "Belum ada ulasan.",
  ),
  { flush: true, right: tabs([{ href: "/admin/reviews", label: "Semua", on: !low }, { href: "/admin/reviews?f=low", label: "Nilai rendah (≤2★)", on: low }]) },
)}`,
        { heading: "Ulasan Customer" },
      );
    });

    // ---------------------------------------------------------------- keuangan
    r.get("/admin/finance", async (req, reply) =>
      page(req, reply, "Keuangan", await financeReportHtml(req.query as Record<string, string>), { heading: "Laporan Keuangan" }),
    );

    r.get("/admin/finance/projection", async (req, reply) =>
      page(req, reply, "Proyeksi", await projectionHtml(req.query as Record<string, string>), { heading: "Proyeksi Keuangan", crumb: "Keuangan" }),
    );

    r.get("/admin/finance.csv", async (req, reply) => {
      const f = await financeCsv(req.query as Record<string, string>);
      await audit(prisma, { actorType: "ADMIN", actorId: req.admin!.adminId, action: "finance.export", entity: "finance", entityId: "export", after: { file: f.name, rows: f.rows } });
      return reply
        .type("text/csv; charset=utf-8")
        .header("cache-control", "no-store")
        .header("content-disposition", `attachment; filename="${f.name}"`)
        .send(f.csv);
    });

    // ---------------------------------------------------------------- audit log
    r.get("/admin/audit", async (req, reply) => {
      const logs = await prisma.auditLog.findMany({ orderBy: { id: "desc" }, take: 200 });
      const adminIds = [...new Set(logs.filter((l) => l.actorType === "ADMIN" && l.actorId != null).map((l) => Number(l.actorId)))];
      const admins = new Map(
        (await prisma.adminUser.findMany({ where: { id: { in: adminIds } }, select: { id: true, username: true } }).catch(() => [])).map((x) => [x.id, x.username]),
      );
      const ICON_BY: Record<string, string> = { topup: "wallet", runner: "bike", user: "user", order: "shopping-bag", ticket: "life-buoy", payout: "banknote", zone: "map-pin", wallet: "coins", admin: "shield-check", finance: "chart-column" };
      const actor = (l: (typeof logs)[number]) =>
        l.actorType === "ADMIN" ? (admins.get(Number(l.actorId)) ?? `admin #${l.actorId ?? "-"}`) : `${l.actorType.toLowerCase()} #${l.actorId ?? "-"}`;
      const list = logs.length
        ? `<div class="divide-y divide-slate-100">${logs
            .map((l) => {
              const cat = l.action.split(".")[0] ?? l.entity;
              return `<div class="px-5 sm:px-6 py-4 flex items-start justify-between gap-4 hover:bg-slate-50/70">
<div class="flex items-start gap-3 min-w-0"><div class="w-8 h-8 rounded-xl bg-slate-100 text-slate-600 flex items-center justify-center shrink-0">${icon(ICON_BY[cat] ?? "file-clock")}</div>
<div class="min-w-0"><p class="text-xs sm:text-sm font-medium text-slate-800"><span class="font-bold">${esc(l.action)}</span> <span class="text-slate-400">→ ${esc(l.entity)}:${esc(l.entityId)}</span></p>
<p class="text-[11px] text-slate-400 mt-0.5">Oleh: <strong class="text-slate-600">${esc(actor(l))}</strong> • <span class="px-1.5 py-0.5 rounded bg-slate-100 text-slate-600">${esc(cat)}</span></p>
${l.after ? `<p class="text-[11px] text-slate-400 mt-1 font-mono break-all">${esc(truncate(JSON.stringify(l.after), 180))}</p>` : ""}</div></div>
<span class="text-xs text-slate-400 whitespace-nowrap tabular-nums" title="${esc(dt(l.createdAt))}">${ago(l.createdAt)}</span></div>`;
            })
            .join("")}</div>`
        : emptyState("Belum ada catatan audit.", "file-clock");
      return page(
        req,
        reply,
        "Audit",
        card("Log Audit Aktivitas Sistem &amp; Admin", list, {
          desc: "Riwayat kronologis setiap tindakan admin dan perubahan saldo di JustGO",
          flush: true,
          right: `<span class="text-xs text-slate-400 tabular-nums">${logs.length} catatan</span>`,
        }),
        { heading: "Audit Log" },
      );
    });

    // ---------------------------------------------------------------- file privat (bukti transfer & struk)
    const serveFile = async (reply: FastifyReply, fileRef: string | null | undefined) => {
      if (!fileRef) return reply.code(404).send("Tidak ada file");
      const f = await telegram.downloadFile(fileRef).catch(() => null);
      if (!f || sniffImage(f.data) === "application/octet-stream") return reply.code(415).send("Bukan gambar yang didukung");
      return reply
        .type(f.contentType)
        .header("cache-control", "private, no-store")
        .header("content-disposition", "inline")
        .header("x-content-type-options", "nosniff")
        .send(f.data);
    };
    r.get("/admin/files/topup/:id", async (req, reply) => {
      const { id } = idParam.parse(req.params);
      const t = await prisma.paymentTopup.findUnique({ where: { id }, select: { proofFileRef: true } });
      return serveFile(reply, t?.proofFileRef);
    });
    // Foto KTP & foto diri runner (PII, terenkripsi di DB): hanya admin, tidak di-cache, setiap akses dicatat di audit log.
    r.get("/admin/files/runner/:id/:kind", async (req, reply) => {
      const { id } = idParam.parse(req.params);
      const kind = DOC_KIND[(req.params as Record<string, string>).kind ?? ""];
      if (!kind) return reply.code(404).send("Tidak ditemukan.");
      const doc = await readRunnerDocument(id, kind, req.admin!.adminId);
      if (!doc) return reply.code(404).send("Belum ada foto");
      return reply
        .type(doc.mime)
        .header("cache-control", "private, no-store")
        .header("content-disposition", "inline")
        .header("x-content-type-options", "nosniff")
        .send(doc.data);
    });
    r.get("/admin/files/delivery/:id", async (req, reply) => {
      const { id } = idParam.parse(req.params);
      const o = await prisma.order.findUnique({ where: { id }, select: { deliveryProofRef: true } });
      return serveFile(reply, o?.deliveryProofRef);
    });
    r.get("/admin/files/receipt/:id", async (req, reply) => {
      const { id } = idParam.parse(req.params);
      const rc = await prisma.orderReceipt.findUnique({ where: { id }, select: { fileRef: true } });
      return serveFile(reply, rc?.fileRef);
    });
  });
}

function sectionTitle2(text: string, dot: string) {
  return `<div class="flex items-center gap-2"><span class="w-2 h-2 rounded-full ${dot}"></span><h2 class="text-[11px] font-extrabold uppercase tracking-wider text-slate-600">${esc(text)}</h2></div>`;
}
