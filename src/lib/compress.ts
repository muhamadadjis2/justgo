import sharp from "sharp";

/**
 * Kompresi foto dokumen (KTP / foto diri) sebelum dienkripsi & disimpan: hemat storage server.
 * - Sisi terpanjang maks 1280 px (teks KTP tetap terbaca), WebP kualitas 60.
 * - Orientasi EXIF diterapkan lalu SEMUA metadata dibuang (termasuk lokasi GPS kamera).
 * - Batas piksel input mencegah "decompression bomb".
 * Hasil kompresi selalu dipakai (walau foto asli sudah kecil) supaya metadata tidak pernah ikut tersimpan.
 */
export const DOC_MAX_SIDE = 1280;
export const DOC_WEBP_QUALITY = 60;
const MAX_INPUT_PIXELS = 50_000_000;
// Hemat memori di container kecil: satu thread libvips, tanpa cache operasi.
sharp.concurrency(1);
sharp.cache(false);

export async function compressDocumentPhoto(input: Buffer): Promise<{ data: Buffer; mime: string }> {
  const out = await sharp(input, { limitInputPixels: MAX_INPUT_PIXELS, failOn: "error" })
    .rotate()
    .resize({ width: DOC_MAX_SIDE, height: DOC_MAX_SIDE, fit: "inside", withoutEnlargement: true })
    .webp({ quality: DOC_WEBP_QUALITY, effort: 5 })
    .toBuffer();
  return { data: out, mime: "image/webp" };
}
