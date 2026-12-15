/** Halaman dashboard → Referral: pengaturan program, ringkasan biaya bonus, dan daftar referral (untuk memantau kecurangan). */
import { prisma } from "../db.js";
import { esc, rupiah } from "../lib/format.js";
import type { ReferralSettings } from "../core/settings.js";
import { BTN, CHECK, INPUT, callout, card, csrfField, dt, icon, kpi, pill, table } from "./html.js";

/** Isi form → objek mentah untuk validateReferral. Checkbox tidak terkirim = nonaktif. */
export function parseReferralForm(b: Record<string, string>) {
  const n = (k: string) => {
    const v = String(b[k] ?? "").trim();
    return v === "" ? NaN : Number(v);
  };
  return {
    customerEnabled: b.customerEnabled === "1",
    customerReferrerBonus: n("customerReferrerBonus"),
    customerRefereeBonus: n("customerRefereeBonus"),
    customerMinGoods: n("customerMinGoods"),
    customerMonthlyCap: n("customerMonthlyCap"),
    customerLifetimeCap: n("customerLifetimeCap"),
    driverEnabled: b.driverEnabled === "1",
    driverBonus: n("driverBonus"),
    driverRequiredOrders: n("driverRequiredOrders"),
    driverMonthlyCap: n("driverMonthlyCap"),
    driverLifetimeCap: n("driverLifetimeCap"),
  };
}

const field = (label: string, name: string, value: number, attrs: string, hint = "") =>
  `<label class="block"><span class="text-xs font-semibold text-slate-600">${label}</span><input type="number" name="${name}" value="${value}" ${attrs} required class="${INPUT} mt-1.5 tabular-nums">${hint ? `<span class="block text-[11px] text-slate-400 mt-1">${hint}</span>` : ""}</label>`;
const toggle = (name: string, on: boolean, label: string) =>
  `<label class="inline-flex items-center gap-2 text-sm font-semibold text-slate-800"><input type="checkbox" name="${name}" value="1"${on ? " checked" : ""} class="${CHECK}">${label}</label>`;

export async function referralData() {
  const since = new Date(Date.now() - 30 * 86_400_000);
  const [byStatus, paid, paid30, recent, top] = await Promise.all([
    prisma.referral.groupBy({ by: ["kind", "status"], _count: true }),
    prisma.referral.aggregate({ where: { status: "REWARDED" }, _sum: { referrerBonus: true, refereeBonus: true } }),
    prisma.referral.aggregate({ where: { status: "REWARDED", rewardedAt: { gte: since } }, _sum: { referrerBonus: true, refereeBonus: true } }),
    prisma.referral.findMany({
      orderBy: { id: "desc" },
      take: 100,
      include: { referrer: { select: { id: true, name: true } }, referee: { select: { id: true, name: true } } },
    }),
    prisma.referral.groupBy({ by: ["referrerId"], where: { status: "REWARDED" }, _count: true, _sum: { referrerBonus: true }, orderBy: { _count: { referrerId: "desc" } }, take: 10 }),
  ]);
  const names = new Map((await prisma.user.findMany({ where: { id: { in: top.map((t) => t.referrerId) } }, select: { id: true, name: true } })).map((u) => [u.id, u.name]));
  const count = (kind: string, status?: string) => byStatus.filter((r) => r.kind === kind && (!status || r.status === status)).reduce((s, r) => s + r._count, 0);
  const sum = (a: { _sum: { referrerBonus: number | null; refereeBonus: number | null } }) => (a._sum.referrerBonus ?? 0) + (a._sum.refereeBonus ?? 0);
  return {
    customer: { total: count("CUSTOMER"), pending: count("CUSTOMER", "PENDING"), rewarded: count("CUSTOMER", "REWARDED") },
    driver: { total: count("DRIVER"), pending: count("DRIVER", "PENDING"), rewarded: count("DRIVER", "REWARDED") },
    paidTotal: sum(paid),
    paid30: sum(paid30),
    recent,
    top: top.map((t) => ({ id: t.referrerId, name: names.get(t.referrerId) ?? `#${t.referrerId}`, count: t._count, bonus: t._sum.referrerBonus ?? 0 })),
  };
}

const userLink = (u: { id: number; name: string }) => `<a href="/admin/users/${u.id}" class="font-semibold text-slate-800 hover:text-indigo-600">${esc(u.name)}</a>`;
const STATUS: Record<string, string> = { PENDING: "Menunggu", REWARDED: "Cair", REJECTED: "Ditolak" };

export function referralHtml(s: ReferralSettings, csrf: string, meta: { updatedAt: Date; by: string | null } | null, d: Awaited<ReturnType<typeof referralData>>) {
  const rows = d.recent.map((r) => [
    `<span class="whitespace-nowrap">${dt(r.createdAt)}</span>`,
    r.kind === "CUSTOMER" ? pill("Customer", "muted") : pill("Driver", "info"),
    userLink(r.referrer),
    userLink(r.referee),
    `${pill(STATUS[r.status] ?? r.status, r.status === "REWARDED" ? "ok" : r.status === "REJECTED" ? "bad" : "warn")}${r.note ? `<span class="block text-[11px] text-slate-400 mt-1">${esc(r.note)}</span>` : ""}`,
    `<span class="tabular-nums whitespace-nowrap">${r.status === "REWARDED" ? `${rupiah(r.referrerBonus)}${r.kind === "CUSTOMER" ? ` + ${rupiah(r.refereeBonus)}` : ""}` : "—"}</span>`,
  ]);
  const topRows = d.top.map((t) => [userLink(t), `<span class="tabular-nums">${t.count}</span>`, `<span class="tabular-nums">${rupiah(t.bonus)}</span>`]);
  const maxCustomer = s.customerLifetimeCap * s.customerReferrerBonus;

  return `
${callout(
  `Bonus cair hanya setelah order nyata selesai. Yang diajak wajib nomor HP terverifikasi; satu nomor hanya menghasilkan bonus sekali. Bonus customer berupa <b>saldo deposit</b> (tidak bisa ditarik). Pengajak customer harus sudah pernah menyelesaikan order dan dibatasi ${s.customerMonthlyCap}×/30 hari, ${s.customerLifetimeCap}× seumur akun (maks ${rupiah(maxCustomer)} per orang).${
    meta ? ` Terakhir diubah ${dt(meta.updatedAt)}${meta.by ? ` oleh <b>${esc(meta.by)}</b>` : ""}.` : " <b>Belum pernah disimpan</b>: memakai nilai awal."
  }`,
  "info",
)}
<section class="grid grid-cols-1 sm:grid-cols-2 xl:grid-cols-4 gap-4">
  ${kpi(rupiah(d.paidTotal), "Total bonus dibayar", { icon: "coins", color: "amber", layout: "center" })}
  ${kpi(rupiah(d.paid30), "Bonus 30 hari terakhir", { icon: "trending-up", color: "indigo", layout: "center" })}
  ${kpi(`${d.customer.rewarded} / ${d.customer.total}`, `Referral customer cair (menunggu ${d.customer.pending})`, { icon: "users", color: "emerald", layout: "center" })}
  ${kpi(`${d.driver.rewarded} / ${d.driver.total}`, `Referral driver cair (menunggu ${d.driver.pending})`, { icon: "bike", color: "rose", layout: "center" })}
</section>
<form method="post" action="/admin/referrals" class="space-y-5">${csrfField(csrf)}
<section class="grid grid-cols-1 xl:grid-cols-2 gap-5">
  ${card(
    "Customer ajak customer",
    `<div class="space-y-4">${toggle("customerEnabled", s.customerEnabled, "Program aktif")}
<div class="grid grid-cols-1 sm:grid-cols-2 gap-4">
${field("Bonus pengajak (Rp)", "customerReferrerBonus", s.customerReferrerBonus, 'min="0" max="100000" step="500"', "Saldo deposit.")}
${field("Bonus yang diajak (Rp)", "customerRefereeBonus", s.customerRefereeBonus, 'min="0" max="100000" step="500"', "Saldo deposit.")}
${field("Minimal belanja order pertama (Rp)", "customerMinGoods", s.customerMinGoods, 'min="0" step="1000"')}
<div></div>
${field("Batas bonus pengajak / 30 hari", "customerMonthlyCap", s.customerMonthlyCap, 'min="0" max="1000"')}
${field("Batas bonus pengajak seumur akun", "customerLifetimeCap", s.customerLifetimeCap, 'min="0" max="1000"', "Lewat batas: pengajak tidak dapat, yang diajak tetap dapat.")}
</div></div>`,
    { desc: "Customer membagikan link dari menu 🎁 Ajak Teman di bot." },
  )}
  ${card(
    "Driver ajak driver",
    `<div class="space-y-4">${toggle("driverEnabled", s.driverEnabled, "Program aktif")}
<div class="grid grid-cols-1 sm:grid-cols-2 gap-4">
${field("Bonus driver pengajak (Rp)", "driverBonus", s.driverBonus, 'min="0" max="500000" step="500"', "Masuk saldo pendapatan (bisa ditarik).")}
${field("Order selesai driver baru", "driverRequiredOrders", s.driverRequiredOrders, 'min="1" max="500"', "Bonus cair setelah driver baru menyelesaikan sekian order.")}
${field("Batas bonus / 30 hari", "driverMonthlyCap", s.driverMonthlyCap, 'min="0" max="1000"')}
${field("Batas bonus seumur akun", "driverLifetimeCap", s.driverLifetimeCap, 'min="0" max="1000"')}
</div></div>`,
    { desc: "Isi kode driver pengajak saat mendaftarkan driver baru di halaman Runner." },
  )}
</section>
<div class="flex justify-end"><button class="${BTN.primary}">${icon("check", "w-3.5 h-3.5")}Simpan pengaturan referral</button></div>
</form>
<section class="grid grid-cols-1 xl:grid-cols-12 gap-5">
  <div class="xl:col-span-8">${card("Referral terbaru", table(["Waktu", "Jenis", "Pengajak", "Diajak", "Status", { label: "Bonus", right: false }], rows, "Belum ada referral."), { flush: true, desc: "100 terbaru. Pantau pola mencurigakan (banyak referral dari satu orang dalam waktu singkat)." })}</div>
  <div class="xl:col-span-4">${card("Pengajak teratas", table(["Pengajak", "Cair", "Bonus"], topRows, "Belum ada."), { flush: true })}</div>
</section>`;
}
