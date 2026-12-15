export const rupiah = (n: number) => "Rp" + Math.round(n).toLocaleString("id-ID");

/** Parse input nominal pengguna: "25000", "25.000", "25rb", "25k", "Rp 25.000". */
export function parseRupiah(input: string): number | null {
  const s = input.toLowerCase().replace(/rp|\s/g, "");
  const m = s.match(/^(\d{1,3}(?:[.,]\d{3})+|\d+)(rb|k|ribu)?$/);
  if (!m || !m[1]) return null;
  let n = Number(m[1].replace(/[.,]/g, ""));
  if (m[2]) n *= 1000;
  return Number.isSafeInteger(n) ? n : null;
}

export function hhmm(d: Date): string {
  return d.toLocaleTimeString("id-ID", { hour: "2-digit", minute: "2-digit", timeZone: "Asia/Jakarta" });
}

/** Escape untuk Telegram parse_mode HTML dan halaman admin. */
export function esc(s: unknown): string {
  return String(s ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

export function truncate(s: string, max: number): string {
  return s.length <= max ? s : s.slice(0, max - 1) + "…";
}

/** Tanggal & jam kalender WIB (UTC+7, tanpa DST) dari sebuah instant. */
export function wibParts(d: Date) {
  const w = new Date(d.getTime() + 7 * 3_600_000);
  return { y: w.getUTCFullYear(), m: w.getUTCMonth(), d: w.getUTCDate(), h: w.getUTCHours() };
}

/** Tanggal (kolom DATE) → "Senin, 7 Des 2026". */
export function dayLabel(date: Date): string {
  return date.toLocaleDateString("id-ID", { weekday: "long", day: "numeric", month: "short", year: "numeric", timeZone: "UTC" });
}
