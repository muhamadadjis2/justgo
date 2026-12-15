/**
 * Grafik kolom satu seri (SVG statis, aman CSP). Spesifikasi: batang ≤ 24px, ujung data membulat 4px & dasar persegi,
 * garis bantu tipis, label nilai hanya di titik tertinggi & terakhir, tooltip per batang (<title>), dan tabel data
 * selalu disediakan di halaman pemanggil (identitas tidak bergantung warna).
 */
import { esc } from "../lib/format.js";

export interface ColumnPoint {
  label: string; // label sumbu x (pendek)
  value: number;
  tip: string; // teks tooltip lengkap
}

/** 1.250.000 → "1,3 jt"; 25.000 → "25 rb"; 950 → "950". */
export function compact(n: number) {
  const a = Math.abs(n);
  const f = (x: number, unit: string) => `${x.toLocaleString("id-ID", { maximumFractionDigits: x < 10 ? 1 : 0 })} ${unit}`;
  if (a >= 1e9) return f(n / 1e9, "M");
  if (a >= 1e6) return f(n / 1e6, "jt");
  if (a >= 1e3) return f(n / 1e3, "rb");
  return n.toLocaleString("id-ID");
}

function niceStep(max: number) {
  const raw = max / 4;
  const p = Math.pow(10, Math.floor(Math.log10(raw || 1)));
  for (const m of [1, 2, 2.5, 5, 10]) if (raw <= m * p) return m * p;
  return 10 * p;
}

/** Batang dengan ujung atas membulat & dasar persegi. */
function bar(x: number, y: number, w: number, h: number) {
  const r = Math.min(4, w / 2, h);
  return `M${x},${y + h}V${y + r}Q${x},${y} ${x + r},${y}H${x + w - r}Q${x + w},${y} ${x + w},${y + r}V${y + h}Z`;
}

export function columnChart(points: ColumnPoint[], opts: { aria: string; fmt?: (n: number) => string; height?: number }) {
  const fmt = opts.fmt ?? compact;
  const W = 640;
  const H = opts.height ?? 230;
  const [x0, x1, y0, y1] = [52, W - 8, 18, H - 26];
  const maxV = Math.max(...points.map((p) => p.value), 0);
  const step = niceStep(maxV || 1);
  const top = Math.max(step, Math.ceil(maxV / step) * step);
  const ticks: number[] = [];
  for (let t = 0; t <= top + 1e-9; t += step) ticks.push(t);
  const y = (v: number) => y1 - ((y1 - y0) * v) / top;
  const grid = ticks
    .map((t) => `<line x1="${x0}" x2="${x1}" y1="${y(t).toFixed(1)}" y2="${y(t).toFixed(1)}" stroke="#eef2f7"/><text x="${x0 - 8}" y="${(y(t) + 3.5).toFixed(1)}" text-anchor="end" font-size="10" fill="#64748b">${esc(compact(t))}</text>`)
    .join("");
  const n = Math.max(points.length, 1);
  const slot = (x1 - x0) / n;
  const bw = Math.max(2, Math.min(24, slot - 2)); // ≥ 2px celah antarbatang
  const every = Math.ceil(n / 12); // label sumbu x maksimal ±12
  const peak = points.reduce((b, p, i) => (p.value > (points[b]?.value ?? -1) ? i : b), 0);
  const labelAt = new Set([peak, points.length - 1]);
  const marks = points
    .map((p, i) => {
      const cx = x0 + slot * i + slot / 2;
      const h = p.value > 0 ? Math.max(2, y1 - y(p.value)) : 0;
      const hit = `<rect x="${(x0 + slot * i).toFixed(1)}" y="${y0}" width="${slot.toFixed(1)}" height="${y1 - y0}" fill="transparent"><title>${esc(p.tip)}</title></rect>`;
      const mark = h ? `<path class="bar" d="${bar(cx - bw / 2, y1 - h, bw, h)}"/>` : "";
      const val = h && labelAt.has(i) ? `<text x="${cx.toFixed(1)}" y="${(y1 - h - 6).toFixed(1)}" text-anchor="middle" font-size="10.5" font-weight="700" fill="#0f172a">${esc(fmt(p.value))}</text>` : "";
      const xl = i % every === 0 || i === points.length - 1 ? `<text x="${cx.toFixed(1)}" y="${y1 + 16}" text-anchor="middle" font-size="10" fill="#64748b">${esc(p.label)}</text>` : "";
      return mark + val + xl + hit;
    })
    .join("");
  return `<svg class="w-full h-auto" viewBox="0 0 ${W} ${H}" font-family="Inter, sans-serif" role="img" aria-label="${esc(opts.aria)}">${grid}<line x1="${x0}" x2="${x1}" y1="${y1}" y2="${y1}" stroke="#cbd5e1"/>${marks}</svg>`;
}
