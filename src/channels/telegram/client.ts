/** Klien Telegram Bot API minimal (fetch). Token tidak pernah ikut tercatat di log/error. */
import { config } from "../../config.js";
import { sniffImage } from "../../lib/image.js";

export class TelegramApiError extends Error {
  constructor(
    public readonly method: string,
    public readonly errorCode: number,
    public readonly description: string,
  ) {
    super(`Telegram ${method} gagal (${errorCode}): ${description}`);
    this.name = "TelegramApiError";
  }
}

export const isNotModified = (e: unknown) =>
  e instanceof TelegramApiError && /message is not modified/i.test(e.description);

export class TelegramClient {
  constructor(
    private readonly token = config.TELEGRAM_BOT_TOKEN,
    private readonly base = config.TELEGRAM_API_BASE,
  ) {}

  get enabled() {
    return this.token.length > 0;
  }

  async call<T = unknown>(method: string, params: Record<string, unknown> = {}, timeoutMs = 15_000): Promise<T> {
    if (!this.enabled) throw new TelegramApiError(method, 0, "TELEGRAM_BOT_TOKEN belum diatur");
    let netFails = 0;
    for (let attempt = 0; attempt < 4; attempt++) {
      let res: Response;
      try {
        res = await fetch(`${this.base}/bot${this.token}/${method}`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(params),
          signal: AbortSignal.timeout(timeoutMs),
        });
      } catch (e) {
        const timeout = (e as Error).name === "TimeoutError";
        // Koneksi putus sebelum ada respons (reset/DNS/jaringan hilang sesaat) → ulangi maks 2x dengan jeda.
        // Timeout tidak diulang: permintaan mungkin sudah diproses Telegram (hindari pesan dobel).
        if (!timeout && netFails < 2) {
          netFails++;
          await new Promise((r) => setTimeout(r, 700 * netFails));
          continue;
        }
        throw new TelegramApiError(method, -1, timeout ? "timeout" : "network error");
      }
      const body = (await res.json().catch(() => ({}))) as {
        ok?: boolean;
        result?: T;
        error_code?: number;
        description?: string;
        parameters?: { retry_after?: number };
      };
      if (body.ok) return body.result as T;
      const retryAfter = body.parameters?.retry_after;
      // 429: hormati retry_after sekali (maks 5 detik) — hanya untuk panggilan yang aman diulang.
      if (res.status === 429 && retryAfter && retryAfter <= 5 && attempt < 2) {
        await new Promise((r) => setTimeout(r, retryAfter * 1000));
        continue;
      }
      // Pengaman: HTML tidak valid → kirim ulang sebagai teks biasa daripada pesan hilang.
      if (params.parse_mode && /can't parse entities/i.test(body.description ?? "")) {
        console.error(`[telegram] ${method}: HTML ditolak (${body.description}), kirim ulang sebagai teks biasa`);
        const { parse_mode: _drop, ...rest } = params;
        params = { ...rest };
        for (const k of ["text", "caption"] as const) if (typeof params[k] === "string") params[k] = htmlToPlain(params[k] as string);
        continue;
      }
      throw new TelegramApiError(method, body.error_code ?? res.status, body.description ?? "unknown");
    }
    throw new TelegramApiError(method, -1, "gagal setelah beberapa percobaan");
  }

  /** Unduh file (mis. foto struk/bukti transfer) untuk ditampilkan di dashboard admin. */
  async downloadFile(fileId: string): Promise<{ data: Buffer; contentType: string } | null> {
    const f = await this.call<{ file_path?: string; file_size?: number }>("getFile", { file_id: fileId });
    if (!f.file_path || (f.file_size ?? 0) > 10 * 1024 * 1024) return null;
    const res = await fetch(`${this.base}/file/bot${this.token}/${f.file_path}`, { signal: AbortSignal.timeout(20_000) });
    if (!res.ok) return null;
    const data = Buffer.from(await res.arrayBuffer());
    return { data, contentType: sniffImage(data) };
  }
}

export function htmlToPlain(s: string): string {
  return s
    .replace(/<\/?(b|i|u|s|code|pre|a)(\s[^>]*)?>/gi, "")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&amp;/g, "&");
}

export { sniffImage };

export const telegram = new TelegramClient();
