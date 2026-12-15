/** Halaman Keuangan: laporan dari data nyata + proyeksi 6 bulan (model asumsi). */
import { prisma } from "../db.js";
import { esc, rupiah } from "../lib/format.js";
import { balanceSnapshot, dummyOrderCount, financeReport, financeSeries, recentOrdersPerDay, type Granularity, type SeriesPoint } from "../core/finance.js";
import { SCENARIOS, defaultProjectionInput, project, type ProjectionInput, type ScenarioKey } from "../core/projection.js";
import { getPricing } from "../core/tariff.js";
import { columnChart, compact } from "./charts.js";
import { BTN, INPUT_SM, callout, card, icon, kpi, kv, table, tabs } from "./html.js";

/** " · riil X · bonus Y" bila ada saldo bonus referral di dalamnya. */
const splitText = (total: number, bonus: number) =>
  bonus > 0 ? ` <span class="text-slate-400 font-normal">· riil ${rupiah(total - bonus)} · bonus ${rupiah(bonus)}</span>` : "";

type Q = Record<string, string | undefined>;

// ---------------------------------------------------------------- periode
const PRESETS = [
  ["today", "Hari ini"],
  ["7d", "7 hari"],
  ["30d", "30 hari"],
  ["month", "Bulan ini"],
  ["lastmonth", "Bulan lalu"],
  ["6m", "6 bulan"],
  ["12m", "12 bulan"],
] as const;

const wibDate = (d: Date) => d.toLocaleDateString("en-CA", { timeZone: "Asia/Jakarta" });
const wibMidnight = (ymd: string) => new Date(`${ymd}T00:00:00+07:00`);
const isYmd = (s?: string) => !!s && /^\d{4}-\d{2}-\d{2}$/.test(s) && !Number.isNaN(wibMidnight(s).getTime());
const addDays = (d: Date, n: number) => new Date(d.getTime() + n * 86_400_000);
const fmtDay = (d: Date) => d.toLocaleDateString("id-ID", { timeZone: "Asia/Jakarta", day: "numeric", month: "short", year: "numeric" });

export function parsePeriod(q: Q, now = new Date()) {
  const today = wibMidnight(wibDate(now));
  const tomorrow = addDays(today, 1);
  const [y, m] = wibDate(now).split("-").map(Number) as [number, number];
  const monthStart = (yy: number, mm: number) => wibMidnight(`${yy + Math.floor((mm - 1) / 12)}-${String((((mm - 1) % 12) + 12) % 12 + 1).padStart(2, "0")}-01`);
  let preset = q.p ?? "30d";
  let from: Date;
  let to = tomorrow;
  if (preset === "custom" && isYmd(q.from) && isYmd(q.to) && q.from! <= q.to!) {
    from = wibMidnight(q.from!);
    to = addDays(wibMidnight(q.to!), 1);
    if (to.getTime() - from.getTime() > 731 * 86_400_000) from = addDays(to, -731);
  } else {
    if (preset === "custom") preset = "30d";
    switch (preset) {
      case "today": from = today; break;
      case "7d": from = addDays(tomorrow, -7); break;
      case "month": from = monthStart(y, m); break;
      case "lastmonth": from = monthStart(y, m - 1); to = monthStart(y, m); break;
      case "6m": from = monthStart(y, m - 5); break;
      case "12m": from = monthStart(y, m - 11); break;
      default: preset = "30d"; from = addDays(tomorrow, -30);
    }
  }
  const days = Math.round((to.getTime() - from.getTime()) / 86_400_000);
  const granularity: Granularity = days > 62 ? "month" : "day";
  const zoneId = q.zone && /^\d+$/.test(q.zone) ? Number(q.zone) : null;
  return { from, to, preset, days, granularity, zoneId, label: `${fmtDay(from)} – ${fmtDay(addDays(to, -1))}` };
}
type PeriodView = ReturnType<typeof parsePeriod>;

const qs = (p: PeriodView, extra: Q = {}) => {
  const u = new URLSearchParams();
  u.set("p", p.preset);
  if (p.preset === "custom") {
    u.set("from", wibDate(p.from));
    u.set("to", wibDate(addDays(p.to, -1)));
  }
  if (p.zoneId) u.set("zone", String(p.zoneId));
  for (const [k, v] of Object.entries(extra)) if (v != null) u.set(k, v);
  return u.toString();
};

const MONTH_SHORT = ["Jan", "Feb", "Mar", "Apr", "Mei", "Jun", "Jul", "Agu", "Sep", "Okt", "Nov", "Des"];
const keyLabel = (k: string, g: Granularity) => {
  const [yy, mm, dd] = k.split("-");
  return g === "month" ? `${MONTH_SHORT[Number(mm) - 1]} ${yy!.slice(2)}` : `${Number(dd)}/${Number(mm)}`;
};
const keyLong = (k: string, g: Granularity) => {
  const [yy, mm, dd] = k.split("-");
  return g === "month" ? `${MONTH_SHORT[Number(mm) - 1]} ${yy}` : `${Number(dd)} ${MONTH_SHORT[Number(mm) - 1]} ${yy}`;
};

const financeTabs = (on: "report" | "projection") =>
  tabs([
    { href: "/admin/finance", label: "Laporan", on: on === "report" },
    { href: "/admin/finance/projection", label: "Proyeksi 6 bulan", on: on === "projection" },
  ]);

const pct = (x: number, digits = 1) => `${x.toLocaleString("id-ID", { maximumFractionDigits: digits })}%`;
const num = (x: number) => x.toLocaleString("id-ID");
const right = (s: string, cls = "") => `<span class="tabular-nums whitespace-nowrap ${cls}">${s}</span>`;
const signed = (n: number) => (n < 0 ? `−${rupiah(-n)}` : rupiah(n));
const BIG = "text-blue-600 text-2xl! sm:text-[1.7rem]!";

function seriesCard(title: string, desc: string, s: SeriesPoint[], g: Granularity, pick: (p: SeriesPoint) => number, fmt: (n: number) => string, unit: string) {
  const pts = s.map((p) => ({ label: keyLabel(p.key, g), value: pick(p), tip: `${keyLong(p.key, g)} — ${fmt(pick(p))}` }));
  const rows = s.map((p) => [keyLong(p.key, g), right(fmt(pick(p)))]);
  return card(
    title,
    `${columnChart(pts, { aria: title, fmt: unit === "rp" ? (n) => compact(n) : (n) => num(n) })}
<details class="mt-3 text-xs"><summary class="cursor-pointer text-slate-500 hover:text-slate-700 font-semibold">Lihat tabel data</summary>
<div class="mt-2 max-h-64 overflow-y-auto border border-slate-100 rounded-xl">${table(["Periode", { label: title, right: true }], rows.reverse())}</div></details>`,
    { desc },
  );
}

// ---------------------------------------------------------------- laporan
export async function financeReportHtml(q: Q) {
  const p = parsePeriod(q);
  const [rep, series, snap, zones, dummy] = await Promise.all([
    financeReport(p),
    financeSeries(p, p.granularity),
    balanceSnapshot(),
    prisma.serviceZone.findMany({ orderBy: { id: "asc" }, select: { id: true, name: true } }),
    dummyOrderCount(),
  ]);
  const t = rep.totals;
  const gLabel = p.granularity === "day" ? "per hari" : "per bulan";

  const presetTabs = tabs(PRESETS.map(([k, l]) => ({ href: `/admin/finance?${qs({ ...p, preset: k })}`, label: l, on: p.preset === k })));
  const filter = `<form method="get" action="/admin/finance" class="flex flex-wrap items-end gap-2">
<input type="hidden" name="p" value="custom">
<label class="text-[11px] font-semibold text-slate-500">Dari<input type="date" name="from" value="${wibDate(p.from)}" class="${INPUT_SM} block mt-1"></label>
<label class="text-[11px] font-semibold text-slate-500">Sampai<input type="date" name="to" value="${wibDate(addDays(p.to, -1))}" class="${INPUT_SM} block mt-1"></label>
<label class="text-[11px] font-semibold text-slate-500">Area<select name="zone" class="${INPUT_SM} block mt-1"><option value="">Semua area</option>${zones
    .map((z) => `<option value="${z.id}"${p.zoneId === z.id ? " selected" : ""}>${esc(z.name)}</option>`)
    .join("")}</select></label>
<button class="${BTN.primary}">Terapkan</button>
<a href="/admin/finance.csv?${qs(p)}" class="${BTN.ghost}">${icon("download", "w-3.5 h-3.5")}Unduh CSV</a></form>`;

  const methodRows = rep.methods.map((m) => [
    m.method === "CASH" ? "💵 CASH (tunai ke driver)" : "💳 Saldo deposit",
    right(num(m.orders)),
    right(rupiah(m.goods)),
    right(rupiah(m.runnerFee)),
    right(rupiah(m.platformFee), "font-bold text-slate-900"),
    right(rupiah(m.goods + m.runnerFee + m.platformFee)),
  ]);
  methodRows.push([
    "<b>Total</b>",
    right(`<b>${num(t.orders)}</b>`),
    right(`<b>${rupiah(t.goods)}</b>`),
    right(`<b>${rupiah(t.runnerFee)}</b>`),
    right(`<b>${rupiah(t.platformFee)}</b>`),
    right(`<b>${rupiah(t.gmv)}</b>`),
  ]);

  const f = rep.flows;
  const zoneRows = rep.zones.map((z) => [esc(z.name), right(num(z.orders)), right(rupiah(z.gmv)), right(rupiah(z.platformFee), "font-semibold text-slate-900")]);
  const runnerRows = rep.runners.map((r, i) => [`${i + 1}. <a class="font-semibold hover:text-indigo-600" href="/admin/users/${r.id}">${esc(r.name)}</a>`, right(num(r.orders)), right(rupiah(r.runnerFee), "font-semibold text-slate-900")]);
  const cancelPct = rep.created.total ? (rep.created.cancelled / rep.created.total) * 100 : 0;

  return `
${financeTabs("report")}
${dummy ? callout(`<b>Data simulasi aktif:</b> ${num(dummy)} order dummy (kode <code>DMY…</code>) ikut dihitung di laporan ini. Hapus dengan <code>npm run dummy:clean</code> sebelum memakai laporan untuk keputusan nyata.`) : ""}
${card("", `<div class="flex flex-col gap-4">${presetTabs}${filter}</div>`)}
<p class="text-xs text-slate-500 -mt-2">Periode <b>${esc(p.label)}</b> (WIB) · ${p.zoneId ? `Area <b>${esc(zones.find((z) => z.id === p.zoneId)?.name ?? "?")}</b>` : "Semua area"} · berdasarkan waktu order selesai.</p>
<section class="grid grid-cols-1 sm:grid-cols-2 xl:grid-cols-4 gap-4">
  ${kpi(rupiah(t.platformFee), "Pendapatan JustGO (biaya platform)", { icon: "landmark", color: "emerald", layout: "center", numCls: "text-emerald-600 text-2xl! sm:text-[1.7rem]!" })}
  ${kpi(rupiah(t.gmv), "GMV (nilai transaksi selesai)", { icon: "trending-up", color: "indigo", layout: "center", numCls: BIG })}
  ${kpi(num(t.orders), "Order selesai", { icon: "circle-check", color: "blue", layout: "center", numCls: BIG })}
  ${kpi(rupiah(t.avgOngkir), "Rata-rata ongkir / order", { icon: "bike", color: "amber", layout: "center", numCls: BIG })}
</section>
<section class="grid grid-cols-1 sm:grid-cols-2 xl:grid-cols-4 gap-4">
  ${kpi(rupiah(t.runnerFee), "Ongkos untuk driver", { icon: "users", color: "cyan", layout: "center", numCls: BIG })}
  ${kpi(rupiah(t.avgBasket), "Rata-rata belanja / order", { icon: "shopping-bag", color: "purple", layout: "center", numCls: BIG })}
  ${kpi(`${num(rep.customers.active)} · +${num(rep.customers.newCustomers)}`, "Customer aktif · customer baru", { icon: "user-plus", color: "indigo", layout: "center", numCls: BIG })}
  ${kpi(pct(cancelPct), `Order batal (${num(rep.created.cancelled)} dari ${num(rep.created.total)})`, { icon: "circle-x", color: "rose", layout: "center", numCls: "text-rose-600 text-2xl! sm:text-[1.7rem]!" })}
</section>
${rep.uncollected.orders ? callout(`<b>Piutang biaya platform:</b> ${num(rep.uncollected.orders)} order CASH, total <b>${rupiah(rep.uncollected.amount)}</b>, gagal dipotong dari deposit driver (deposit kurang). Tagih driver lalu tandai order sudah ditinjau. Pendapatan yang sudah terkumpul: <b>${rupiah(t.collected)}</b>.`) : ""}
<section class="grid grid-cols-1 xl:grid-cols-2 gap-5">
  ${seriesCard("Pendapatan JustGO", `Biaya platform order selesai, ${gLabel} (WIB)`, series, p.granularity, (x) => x.platformFee, rupiah, "rp")}
  ${seriesCard("Order selesai", `Jumlah order selesai, ${gLabel} (WIB)`, series, p.granularity, (x) => x.orders, num, "n")}
</section>
${card("Rincian per metode bayar", table(["Metode", { label: "Order", right: true }, { label: "Belanja (struk)", right: true }, { label: "Ongkos driver", right: true }, { label: "Biaya platform", right: true }, { label: "GMV", right: true }], methodRows), {
  flush: true,
  desc: `Take rate JustGO ${pct(t.takeRatePct, 2)} dari GMV. Saldo deposit: biaya platform dipotong dari saldo customer · CASH: dipotong dari deposit driver.`,
})}
<section class="grid grid-cols-1 xl:grid-cols-2 gap-5">
  ${card(
    "Arus kas periode ini",
    kv([
      ["Top-up saldo customer", `${rupiah(f.topupCustomer)} <span class="text-slate-400 font-normal">(${num(f.topupCustomerCount)}×)</span>`],
      ["Top-up deposit driver", `${rupiah(f.topupRunner)} <span class="text-slate-400 font-normal">(${num(f.topupRunnerCount)}×)</span>`],
      ["Penarikan driver ditransfer", `−${rupiah(f.payoutNet)} <span class="text-slate-400 font-normal">(${num(f.payoutCount)}×)</span>`],
      ["Biaya transfer penarikan (menutup biaya bank)", rupiah(f.payoutFee)],
      ["Refund ke saldo customer", rupiah(f.refund)],
      ["Penyesuaian admin (+ / −)", `${rupiah(f.adjustmentIn)} / −${rupiah(f.adjustmentOut)}`],
      ["<b>Kas bersih masuk</b>", `<b>${rupiah(f.topupCustomer + f.topupRunner - f.payoutNet)}</b>`],
    ]),
    { desc: "Dari buku besar (ledger), semua area. Top-up = uang masuk ke rekening JustGO; penarikan = uang keluar." },
  )}
  ${card(
    "Posisi saldo saat ini",
    kv([
      ["Saldo customer (titipan)", `${rupiah(snap.customer)}${splitText(snap.customer, snap.customerBonus)}${snap.customerReserved ? ` <span class="text-slate-400 font-normal">· ditahan ${rupiah(snap.customerReserved)}</span>` : ""}`],
      ["Deposit driver (jaminan CASH)", `${rupiah(snap.runnerDeposit)}${splitText(snap.runnerDeposit, snap.runnerDepositBonus)}`],
      ["Pendapatan driver belum ditarik", `${rupiah(snap.runnerEarnings)}${splitText(snap.runnerEarnings, snap.runnerEarningsBonus)}`],
      ["<b>Total dana milik pengguna</b>", `<b>${rupiah(snap.held)}</b>${splitText(snap.held, snap.heldBonus)}`],
      ["Kas di rekening (perkiraan)", rupiah(snap.cashEstimate)],
      ['<b class="text-emerald-700">Milik JustGO (kas − dana pengguna)</b>', `<b class="text-emerald-700">${rupiah(snap.justgoEquity)}</b>`],
      ["Penarikan menunggu transfer", `${rupiah(snap.payoutsPending)} <span class="text-slate-400 font-normal">(${num(snap.payoutsPendingCount)})</span>`],
      ["Top-up menunggu verifikasi", `${rupiah(snap.topupsPending)} <span class="text-slate-400 font-normal">(${num(snap.topupsPendingCount)})</span>`],
    ]),
    { desc: "Real-time, tidak tergantung periode. Dana pengguna bukan pendapatan: jangan dipakai untuk operasional. \"riil\" = dari top-up/pendapatan, \"bonus\" = saldo bonus referral." },
  )}
</section>
${card(
  "Bonus referral vs uang riil",
  `<div class="grid grid-cols-1 lg:grid-cols-2 gap-x-8">${kv([
    ["<b>Periode ini</b>", ""],
    ["Bonus diberikan ke customer", `${rupiah(f.referralBonusCustomer)}`],
    ["Bonus diberikan ke driver", rupiah(f.referralBonusDriver)],
    ["Total bonus diberikan", `<b>${rupiah(f.referralBonus)}</b> <span class="text-slate-400 font-normal">(${num(f.referralBonusCount)}×)</span>`],
    ["Pembayaran order memakai saldo bonus", rupiah(f.bonusSpentOnOrders)],
    ["Penarikan driver yang berasal dari bonus", rupiah(f.bonusPaidOut)],
    ["Biaya platform terkumpul", rupiah(t.platformFee)],
    ['<b class="text-emerald-700">Pendapatan bersih setelah bonus</b>', `<b class="text-emerald-700">${rupiah(t.platformFee - f.referralBonus)}</b>`],
  ])}${kv([
    ["<b>Sejak awal</b>", ""],
    ["Total bonus diberikan", rupiah(snap.bonusIssuedAll)],
    ["Sudah terpakai untuk order", rupiah(snap.bonusSpentAll)],
    ["Ikut ditarik driver (uang keluar nyata)", rupiah(snap.bonusPaidOutAll)],
    ["Saldo bonus belum terpakai (customer)", rupiah(snap.customerBonus)],
    ["Saldo bonus belum terpakai (driver)", rupiah(snap.runnerEarningsBonus + snap.runnerDepositBonus)],
    ["<b>Uang riil milik pengguna</b>", `<b>${rupiah(snap.heldReal)}</b>`],
  ])}</div>`,
  { desc: "Bonus referral bukan uang masuk: JustGO yang menanggungnya. Saldo bonus dipakai lebih dulu saat bayar order. Kas di rekening hanya bergerak lewat top-up & penarikan; bonus mengurangi bagian \"Milik JustGO\" karena tetap menjadi kewajiban ke pengguna." },
)}
<section class="grid grid-cols-1 xl:grid-cols-2 gap-5">
  ${card("Per area", table(["Area", { label: "Order", right: true }, { label: "GMV", right: true }, { label: "Pendapatan", right: true }], zoneRows, "Belum ada order selesai."), { flush: true, desc: "Semua area, periode yang sama." })}
  ${card("Driver dengan ongkos terbanyak", table(["Driver", { label: "Order", right: true }, { label: "Ongkos", right: true }], runnerRows, "Belum ada order selesai."), { flush: true })}
</section>
${callout(
  "<b>Cara membaca:</b> <b>GMV</b> = belanja sesuai struk + ongkos driver + biaya platform dari order selesai. <b>Pendapatan JustGO</b> = biaya platform saja (ongkos driver milik driver, belanja milik warung). " +
    "<b>Kas (perkiraan)</b> = semua top-up masuk − semua penarikan ditransfer, sejak awal; top-up manual tunai oleh admin ikut terhitung. Cocokkan dengan mutasi rekening secara berkala.",
  "info",
)}`;
}

/** CSV deret waktu (per hari/bulan) untuk dibuka di Excel/Sheets. */
export async function financeCsv(q: Q) {
  const p = parsePeriod(q);
  const s = await financeSeries(p, p.granularity);
  const lines = [["periode", "order_selesai", "gmv", "pendapatan_justgo"].join(","), ...s.map((x) => [x.key, x.orders, x.gmv, x.platformFee].join(","))];
  return { csv: "﻿" + lines.join("\r\n"), name: `keuangan-${wibDate(p.from)}_${wibDate(addDays(p.to, -1))}.csv`, rows: s.length };
}

// ---------------------------------------------------------------- proyeksi
const FIELDS: { k: keyof ProjectionInput; label: string; step?: string; unit?: string }[][] = [
  [
    { k: "startOrdersPerDay", label: "Order/hari bulan pertama", step: "0.5" },
    { k: "monthlyGrowthPct", label: "Pertumbuhan per bulan", unit: "%" },
    { k: "completionPct", label: "Order selesai (sisanya batal)", unit: "%" },
    { k: "activeDays", label: "Hari operasional per bulan" },
  ],
  [
    { k: "avgBasket", label: "Rata-rata belanja", unit: "Rp" },
    { k: "avgDistanceKm", label: "Rata-rata jarak tempuh", step: "0.1", unit: "km" },
    { k: "cashSharePct", label: "Porsi order CASH", unit: "%" },
    { k: "ordersPerCustomerPerMonth", label: "Order per customer / bulan", step: "0.5" },
  ],
  [
    { k: "ordersPerDriverPerDay", label: "Kapasitas order / driver / hari" },
    { k: "platformFee", label: "Biaya platform per order", unit: "Rp" },
  ],
  [
    { k: "opexPerMonth", label: "Biaya operasional / bulan", unit: "Rp" },
    { k: "marketingPerMonth", label: "Biaya promosi / bulan", unit: "Rp" },
  ],
];

const projQs = (i: ProjectionInput, over: Partial<ProjectionInput> = {}) =>
  new URLSearchParams(Object.entries({ ...i, ...over }).filter(([, v]) => v != null).map(([k, v]): [string, string] => [k, String(v)])).toString();

export async function projectionHtml(q: Q) {
  // input kosong dari form → abaikan (pakai default)
  const clean = Object.fromEntries(Object.entries(q).filter(([, v]) => v != null && v !== ""));
  const rules = await getPricing();
  const pr = project(clean as never, undefined, rules);
  const i = pr.input;
  const [actualPerDay, dummy] = await Promise.all([recentOrdersPerDay(30), dummyOrderCount()]);
  const last = pr.months[pr.months.length - 1]!;
  const scenarioOf = (Object.keys(SCENARIOS) as ScenarioKey[]).find((k) => SCENARIOS[k].startOrdersPerDay === i.startOrdersPerDay && SCENARIOS[k].monthlyGrowthPct === i.monthlyGrowthPct);

  const scenarioTabs = tabs([
    ...(Object.keys(SCENARIOS) as ScenarioKey[]).map((k) => ({
      href: `/admin/finance/projection?${projQs(i, { startOrdersPerDay: SCENARIOS[k].startOrdersPerDay, monthlyGrowthPct: SCENARIOS[k].monthlyGrowthPct })}`,
      label: `${SCENARIOS[k].label} · ${SCENARIOS[k].startOrdersPerDay}/hari, +${SCENARIOS[k].monthlyGrowthPct}%`,
      on: scenarioOf === k,
    })),
    { href: `/admin/finance/projection?${projQs(defaultProjectionInput())}`, label: "Reset", on: false },
  ]);

  const form = `<form method="get" action="/admin/finance/projection" class="space-y-4">
<div class="grid grid-cols-1 md:grid-cols-2 xl:grid-cols-4 gap-x-4 gap-y-3">${FIELDS.flat()
    .map(
      (f) => `<label class="text-[11px] font-semibold text-slate-500">${esc(f.label)}${f.unit ? ` <span class="font-normal text-slate-400">(${esc(f.unit)})</span>` : ""}
<input type="number" name="${f.k}" value="${i[f.k]}" step="${f.step ?? "1"}" class="${INPUT_SM} block w-full mt-1 tabular-nums"></label>`,
    )
    .join("")}</div>
<input type="hidden" name="months" value="${i.months}">
<div class="flex flex-wrap items-center gap-2"><button class="${BTN.primary}">${icon("calculator", "w-3.5 h-3.5")}Hitung ulang</button>
<span class="text-xs text-slate-500">Data nyata 30 hari terakhir: <b>${num(actualPerDay)}</b> order selesai/hari${actualPerDay > 0 ? ` · <a class="font-semibold text-indigo-600 hover:underline" href="/admin/finance/projection?${projQs(i, { startOrdersPerDay: Math.max(1, actualPerDay) })}">pakai sebagai titik awal</a>` : ""}${dummy ? " (termasuk data dummy)" : ""}.</span></div></form>`;

  const rows = pr.months.map((m) => [
    `<b class="whitespace-nowrap">${esc(m.label)}</b>`,
    right(num(m.ordersPerDay)),
    right(num(m.completed)),
    right(rupiah(m.gmv)),
    right(rupiah(m.platformRevenue), "font-bold text-slate-900"),
    right(signed(m.net), m.net < 0 ? "text-rose-600 font-semibold" : "text-emerald-700 font-semibold"),
    right(signed(m.cumulativeNet), m.cumulativeNet < 0 ? "text-rose-600" : "text-emerald-700"),
    right(num(m.driversNeeded)),
    right(rupiah(m.driverIncomeAvg)),
    right(num(m.customersActive)),
  ]);

  const cmp = (Object.keys(SCENARIOS) as ScenarioKey[]).map((k) => {
    const s = project({ ...i, startOrdersPerDay: SCENARIOS[k].startOrdersPerDay, monthlyGrowthPct: SCENARIOS[k].monthlyGrowthPct }, undefined, rules);
    const l = s.months[s.months.length - 1]!;
    return [
      `<span class="whitespace-nowrap"><b>${SCENARIOS[k].label}</b>${scenarioOf === k ? ` <span class="text-indigo-600 text-[11px] font-bold">· dipilih</span>` : ""}</span>`,
      right(`${SCENARIOS[k].startOrdersPerDay} → ${num(l.ordersPerDay)}`),
      right(rupiah(s.totals.gmv)),
      right(rupiah(s.totals.platformRevenue), "font-bold text-slate-900"),
      right(signed(s.totals.net), s.totals.net < 0 ? "text-rose-600 font-semibold" : "text-emerald-700 font-semibold"),
      right(num(l.driversNeeded)),
      right(s.breakEvenMonth ? `bulan ke-${s.breakEvenMonth}` : "belum"),
    ];
  });

  const variants: [string, Partial<ProjectionInput>][] = [
    [`Simulasi: ${rupiah(i.platformFee)} per order${i.platformFee === rules.platformFee ? " (tarif sekarang)" : ""}`, {}],
    ...[1_000, 1_500, 2_000, 3_000].filter((v) => v !== i.platformFee).map((v): [string, Partial<ProjectionInput>] => [`${rupiah(v)} per order`, { platformFee: v }]),
  ];
  const sens = variants.map(([label, over]) => {
    const s = project({ ...i, ...over }, undefined, rules);
    return [
      `<span class="whitespace-nowrap">${esc(label)}</span>`,
      right(rupiah(s.perOrder.platformFee)),
      right(rupiah(s.perOrder.ongkir)),
      right(rupiah(s.totals.platformRevenue), "font-bold text-slate-900"),
      right(signed(s.totals.net), s.totals.net < 0 ? "text-rose-600 font-semibold" : "text-emerald-700 font-semibold"),
    ];
  });

  const chart = columnChart(
    pr.months.map((m) => ({ label: m.label, value: m.platformRevenue, tip: `${m.label} — pendapatan ${rupiah(m.platformRevenue)} · ${num(m.completed)} order selesai` })),
    { aria: "Proyeksi pendapatan JustGO per bulan" },
  );
  const take = pr.perOrder.platformFee / (i.avgBasket + pr.perOrder.ongkir);

  return `
${financeTabs("projection")}
${callout(
  `<b>Ini proyeksi, bukan data nyata.</b> Angka dihitung dari asumsi di bawah (bisa diubah) memakai rumus ongkir &amp; biaya platform yang sama dengan aplikasi. Dibuat ${esc(new Date().toLocaleDateString("id-ID", { timeZone: "Asia/Jakarta", dateStyle: "long" }))} untuk ${i.months} bulan ke depan.`,
  "info",
)}
${card("Skenario &amp; asumsi", `<div class="space-y-4">${scenarioTabs}${form}</div>`, { desc: "Pilih skenario cepat, atau ubah angka lalu tekan Hitung ulang." })}
<section class="grid grid-cols-1 sm:grid-cols-2 xl:grid-cols-4 gap-4">
  ${kpi(rupiah(pr.totals.platformRevenue), `Pendapatan JustGO ${i.months} bulan`, { icon: "landmark", color: "emerald", layout: "center", numCls: "text-emerald-600 text-2xl! sm:text-[1.7rem]!" })}
  ${kpi(rupiah(last.platformRevenue), `Pendapatan bulan ke-${i.months} (${last.label})`, { icon: "trending-up", color: "indigo", layout: "center", numCls: BIG })}
  ${kpi(signed(pr.totals.net), `Laba bersih ${i.months} bulan (setelah biaya)`, { icon: "piggy-bank", color: pr.totals.net < 0 ? "rose" : "emerald", layout: "center", numCls: `${pr.totals.net < 0 ? "text-rose-600" : "text-emerald-600"} text-2xl! sm:text-[1.7rem]!` })}
  ${kpi(pr.breakEvenMonth ? `Bulan ke-${pr.breakEvenMonth}` : "Belum", "Balik modal (laba kumulatif ≥ 0)", { icon: "circle-check", color: "amber", layout: "center", numCls: BIG })}
</section>
<section class="grid grid-cols-1 xl:grid-cols-12 gap-5">
  <div class="xl:col-span-8">${card("Proyeksi pendapatan JustGO per bulan", chart, { desc: `Skenario ${scenarioOf ? SCENARIOS[scenarioOf].label.toLowerCase() : "kustom"}: ${num(i.startOrdersPerDay)} → ${num(last.ordersPerDay)} order/hari.` })}</div>
  <div class="xl:col-span-4">${card(
    "Hitungan per order",
    kv([
      ["Rata-rata belanja", rupiah(i.avgBasket)],
      ["Ongkos driver", rupiah(pr.perOrder.runnerFee)],
      ["Biaya platform (JustGO)", rupiah(pr.perOrder.platformFee)],
      ["Ongkir dilihat customer", rupiah(pr.perOrder.ongkir)],
      ["Take rate JustGO", pct(take * 100, 2)],
      ["Order/hari untuk menutup biaya", num(Math.ceil((i.opexPerMonth + i.marketingPerMonth) / Math.max(1, pr.perOrder.platformFee) / i.activeDays / (i.completionPct / 100)))],
    ]),
    { desc: "Biaya platform kecil per order, jadi volume yang menentukan." },
  )}</div>
</section>
${card(
  "Rincian per bulan",
  table(
    ["Bulan", { label: "Order/hari", right: true }, { label: "Order selesai", right: true }, { label: "GMV", right: true }, { label: "Pendapatan", right: true }, { label: "Laba", right: true }, { label: "Kumulatif", right: true }, { label: "Driver perlu", right: true }, { label: "Ongkos/driver", right: true }, { label: "Customer aktif", right: true }],
    rows,
  ),
  { flush: true, desc: `Laba = pendapatan − biaya operasional & promosi (${rupiah(i.opexPerMonth + i.marketingPerMonth)}/bulan). Ongkos/driver = rata-rata ongkos yang diterima satu driver per bulan (sebelum bensin).` },
)}
<section class="grid grid-cols-1 gap-5">
  ${card("Perbandingan skenario", table(["Skenario", { label: "Order/hari awal → akhir", right: true }, { label: "GMV", right: true }, { label: "Pendapatan", right: true }, { label: "Laba bersih", right: true }, { label: "Driver akhir", right: true }, { label: "Balik modal", right: true }], cmp), {
    flush: true,
    desc: `Asumsi lain sama dengan di atas; total ${i.months} bulan.`,
  })}
  ${card("Kalau biaya platform diubah", table(["Pengaturan", { label: "Platform/order", right: true }, { label: "Ongkir/order", right: true }, { label: "Pendapatan", right: true }, { label: "Laba bersih", right: true }], sens), {
    flush: true,
    desc: `Volume tetap seperti skenario terpilih; total ${i.months} bulan. Berlaku di aplikasi setelah biaya platform diubah di halaman <a class="font-semibold text-indigo-600 hover:underline" href="/admin/pricing">Tarif</a>.`,
  })}
</section>
${callout(
  "<b>Yang belum dihitung:</b> potongan payment gateway (bila nanti top-up otomatis), biaya OTP/SMS, gaji admin, promo per order, dan musim libur kampus (volume bisa turun tajam). Semua order dianggap bernilai rata-rata. Bandingkan tiap bulan dengan tab <b>Laporan</b> lalu sesuaikan asumsi.",
)}`;
}
