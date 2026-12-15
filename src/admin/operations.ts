/** Halaman dashboard → Operasional: aturan penarikan pendapatan driver (cutoff, bank gratis, biaya transfer, minimal). */
import { esc, rupiah } from "../lib/format.js";
import { hourText, payoutSchedule } from "../core/runners.js";
import type { OpsSettings } from "../core/settings.js";
import { BTN, INPUT, callout, card, csrfField, dt, icon, kv } from "./html.js";

/** Isi form → objek mentah untuk validateOps. */
export function parseOpsForm(b: Record<string, string>) {
  const n = (k: string) => {
    const v = String(b[k] ?? "").trim();
    return v === "" ? NaN : Number(v);
  };
  return {
    payoutCutoffHour: n("payoutCutoffHour"),
    payoutFreeBank: String(b.payoutFreeBank ?? ""),
    payoutTransferFee: n("payoutTransferFee"),
    payoutMin: n("payoutMin"),
  };
}

const field = (label: string, hint: string, input: string) =>
  `<label class="block"><span class="text-xs font-semibold text-slate-600">${label}</span><div class="mt-1.5">${input}</div><span class="block text-[11px] text-slate-400 mt-1">${hint}</span></label>`;

export function opsHtml(s: OpsSettings, csrf: string, meta: { updatedAt: Date; by: string | null } | null, now = new Date()) {
  const hours = Array.from({ length: 23 }, (_, i) => i + 1)
    .map((h) => `<option value="${h}"${h === s.payoutCutoffHour ? " selected" : ""}>${hourText(h)} WIB</option>`)
    .join("");
  const sched = payoutSchedule(now, s.payoutCutoffHour);
  const example = 50_000;

  return `
${callout(
  `Perubahan berlaku dalam ≤ 15 detik untuk bot driver, halaman Penarikan, dan pengingat admin. Penarikan yang sudah diajukan tetap memakai biaya &amp; jadwal saat diajukan.${
    meta ? ` Terakhir diubah ${dt(meta.updatedAt)}${meta.by ? ` oleh <b>${esc(meta.by)}</b>` : ""}.` : " <b>Belum pernah disimpan</b>: masih memakai nilai awal."
  }`,
  "info",
)}
<section class="grid grid-cols-1 xl:grid-cols-12 gap-5">
  <div class="xl:col-span-7">${card(
    "Penarikan pendapatan driver",
    `<form method="post" action="/admin/operations" class="space-y-5">${csrfField(csrf)}
<div class="grid grid-cols-1 sm:grid-cols-2 gap-5">
${field("Jam cutoff", "Diajukan sebelum jam ini → diproses hari yang sama; sesudahnya → besok. Admin diingatkan 1 jam sebelumnya.", `<select name="payoutCutoffHour" required class="${INPUT}">${hours}</select>`)}
${field("Bank gratis transfer", "Bank rekening JustGO. Penarikan ke bank ini tidak kena biaya.", `<input name="payoutFreeBank" value="${esc(s.payoutFreeBank)}" required minlength="2" maxlength="40" class="${INPUT}">`)}
${field("Biaya transfer bank lain / e-wallet (Rp)", "Dipotong dari nominal penarikan.", `<input type="number" name="payoutTransferFee" value="${s.payoutTransferFee}" min="0" max="100000" step="500" required class="${INPUT} tabular-nums">`)}
${field("Minimal penarikan (Rp)", "Harus lebih besar dari biaya transfer.", `<input type="number" name="payoutMin" value="${s.payoutMin}" min="1000" max="10000000" step="1000" required class="${INPUT} tabular-nums">`)}
</div>
<div class="flex justify-end"><button class="${BTN.primary}">${icon("check", "w-3.5 h-3.5")}Simpan pengaturan</button></div>
</form>`,
  )}</div>
  <div class="xl:col-span-5">${card(
    "Yang dilihat driver sekarang",
    kv([
      ["Jadwal penarikan yang diajukan sekarang", `${esc(sched.label)}${sched.nextDay ? " (lewat cutoff)" : ""}`],
      [`Tarik ${rupiah(example)} ke ${esc(s.payoutFreeBank)}`, `diterima ${rupiah(example)}`],
      [`Tarik ${rupiah(example)} ke bank lain`, `diterima ${rupiah(example - s.payoutTransferFee)}`],
      ["Minimal penarikan", rupiah(s.payoutMin)],
    ]),
    { desc: "Dihitung dari pengaturan tersimpan." },
  )}</div>
</section>`;
}
