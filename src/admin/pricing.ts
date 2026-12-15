/** Halaman dashboard → Tarif: atur tier ongkir per jarak, biaya platform, tambahan per nilai belanja & batas CASH. */
import { esc, rupiah } from "../lib/format.js";
import { feesFromDistance, type PricingRules } from "../core/pricing.js";
import { BTN, INPUT_SM, callout, card, csrfField, dt, icon, table } from "./html.js";

const TIER_SLOTS = 6;
const SURCHARGE_SLOTS = 5;
const kmText = (n: number) => String(n).replace(".", ",");

/** Isi form → objek mentah untuk validatePricing (baris yang nominalnya kosong diabaikan). */
export function parsePricingForm(b: Record<string, string>) {
  const str = (k: string) => String(b[k] ?? "").trim();
  const n = (k: string) => (str(k) === "" ? NaN : Number(str(k).replace(",", ".")));
  const distanceTiers = [];
  for (let i = 0; i < TIER_SLOTS; i++) {
    if (str(`tf${i}`) === "") continue;
    distanceTiers.push({ maxKm: str(`tk${i}`) === "" ? null : n(`tk${i}`), fee: n(`tf${i}`) });
  }
  const goodsSurcharges = [];
  for (let i = 0; i < SURCHARGE_SLOTS; i++) {
    if (str(`ga${i}`) === "" && str(`gs${i}`) === "") continue;
    goodsSurcharges.push({ above: n(`ga${i}`), surcharge: n(`gs${i}`) });
  }
  return {
    distanceTiers,
    goodsSurcharges,
    platformFee: n("platformFee"),
    cashMaxEstimate: n("cashMaxEstimate"),
    defaultKm: n("defaultKm"),
    roadFactor: n("roadFactor"),
  };
}

/** Label rentang jarak tiap tier, mis. "≤ 1,5 km", "1,5–3 km", "> 3 km". */
export function tierLabels(r: PricingRules): string[] {
  return r.distanceTiers.map((t, i) => {
    const prev = i > 0 ? r.distanceTiers[i - 1]!.maxKm : null;
    if (t.maxKm == null) return prev == null ? "Semua jarak" : `> ${kmText(prev)} km`;
    const label = prev == null ? `≤ ${kmText(t.maxKm)} km` : `${kmText(prev)}–${kmText(t.maxKm)} km`;
    return i === r.distanceTiers.length - 1 ? `${label} (dan lebih jauh)` : label;
  });
}

const num = (name: string, value: number | string, attrs = "") =>
  `<input type="number" name="${name}" value="${esc(String(value))}" ${attrs} class="${INPUT_SM} w-full tabular-nums text-right">`;

export function pricingHtml(r: PricingRules, csrf: string, meta: { updatedAt: Date; by: string | null } | null) {
  const tierRows = Array.from({ length: TIER_SLOTS }, (_, i) => {
    const t = r.distanceTiers[i];
    return [
      `<span class="text-slate-400 tabular-nums">${i + 1}</span>`,
      `<div class="flex items-center gap-1.5 max-w-40">${num(`tk${i}`, t?.maxKm ?? "", `min="0.1" max="100" step="0.1" placeholder="${t ? "lebih jauh" : "—"}"`)}<span class="text-xs text-slate-500">km</span></div>`,
      `<div class="flex items-center gap-1.5 max-w-44"><span class="text-xs text-slate-500">Rp</span>${num(`tf${i}`, t?.fee ?? "", 'min="0" max="1000000" step="500"')}</div>`,
    ];
  });
  const surchargeRows = Array.from({ length: SURCHARGE_SLOTS }, (_, i) => {
    const g = r.goodsSurcharges[i];
    return [
      `<div class="flex items-center gap-1.5 max-w-48"><span class="text-xs text-slate-500">&gt; Rp</span>${num(`ga${i}`, g?.above ?? "", 'min="0" step="1000"')}</div>`,
      `<div class="flex items-center gap-1.5 max-w-44"><span class="text-xs text-slate-500">+ Rp</span>${num(`gs${i}`, g?.surcharge ?? "", 'min="0" max="1000000" step="500"')}</div>`,
    ];
  });

  // Simulasi dengan tarif tersimpan: baris = tier jarak, kolom = rentang nilai belanja.
  const brackets = [
    { label: r.goodsSurcharges.length ? `Belanja ≤ ${rupiah(r.goodsSurcharges[0]!.above)}` : "Semua belanja", goods: 0 },
    ...r.goodsSurcharges.map((g) => ({ label: `Belanja > ${rupiah(g.above)}`, goods: g.above + 1 })),
  ];
  const labels = tierLabels(r);
  const simRows = r.distanceTiers.map((t, i) => [
    `<b class="whitespace-nowrap">${esc(labels[i]!)}</b>`,
    ...brackets.map((b) => {
      const f = feesFromDistance(t.maxKm ?? (r.distanceTiers[i - 1]?.maxKm ?? 0) + 1, b.goods, r);
      return `<span class="font-bold text-slate-900 tabular-nums">${rupiah(f.runnerFee + f.platformFee)}</span><span class="block text-[11px] text-slate-400 tabular-nums whitespace-nowrap">driver ${rupiah(f.runnerFee)} + platform ${rupiah(f.platformFee)}</span>`;
    }),
  ]);

  const field = (label: string, hint: string, input: string) =>
    `<label class="block"><span class="text-[11px] font-semibold text-slate-500">${label}</span><div class="mt-1">${input}</div><span class="block text-[11px] text-slate-400 mt-1">${hint}</span></label>`;

  return `
${callout(
  `Ongkir yang dilihat customer = <b>ongkos driver</b> (tarif jarak + tambahan nilai belanja) + <b>biaya platform</b>. Perubahan berlaku untuk <b>order baru</b> dalam ≤ 15 detik; order yang sudah dibuat tetap memakai ongkos saat dipesan.${
    meta ? ` Terakhir diubah ${dt(meta.updatedAt)}${meta.by ? ` oleh <b>${esc(meta.by)}</b>` : ""}.` : " <b>Belum pernah disimpan</b>: masih memakai tarif awal."
  }`,
  "info",
)}
<form method="post" action="/admin/pricing" class="space-y-5">${csrfField(csrf)}
<section class="grid grid-cols-1 xl:grid-cols-2 gap-5">
  ${card(
    "Ongkos driver per jarak",
    table(["#", "Sampai jarak", "Ongkos driver"], tierRows),
    {
      flush: true,
      desc: "Jarak = garis lurus warung → titik antar × faktor jalan. Kosongkan km di baris terakhir untuk “lebih jauh dari itu”. Baris dengan ongkos kosong diabaikan.",
    },
  )}
  <div class="space-y-5">
    ${card(
      "Biaya platform &amp; pembayaran",
      `<div class="grid grid-cols-1 sm:grid-cols-2 gap-4">
${field("Biaya platform per order (Rp)", "Pendapatan JustGO; ikut ditampilkan sebagai bagian ongkir.", num("platformFee", r.platformFee, 'min="0" max="1000000" step="500" required'))}
${field("Wajib bayar deposit bila belanja di atas (Rp)", "Di atas nilai ini tombol CASH tidak ditawarkan.", num("cashMaxEstimate", r.cashMaxEstimate, 'min="0" step="1000" required'))}
</div>`,
    )}
    ${card(
      "Tambahan ongkos dari nilai belanja",
      table(["Estimasi belanja", "Tambahan ongkos driver"], surchargeRows),
      { flush: true, desc: "Yang dipakai hanya baris tertinggi yang terlewati (tidak dijumlah). Kosongkan baris untuk menghapus." },
    )}
    ${card(
      "Lanjutan",
      `<div class="grid grid-cols-1 sm:grid-cols-2 gap-4">
${field("Jarak bila warung tanpa lokasi (km)", "Dipakai bila customer hanya menulis alamat warung.", num("defaultKm", r.defaultKm, 'min="0" max="100" step="0.1" required'))}
${field("Faktor jalan", "Pengali garis lurus → jarak jalan (1–3).", num("roadFactor", r.roadFactor, 'min="1" max="3" step="0.05" required'))}
</div>`,
    )}
  </div>
</section>
<div class="flex justify-end"><button class="${BTN.primary}">${icon("check", "w-3.5 h-3.5")}Simpan tarif</button></div>
</form>
${card("Simulasi ongkir customer", table(["Jarak", ...brackets.map((b) => b.label)], simRows), {
  flush: true,
  desc: `Dihitung dari tarif tersimpan. Belanja di atas ${rupiah(r.cashMaxEstimate)} wajib bayar pakai saldo deposit.`,
})}`;
}
