/**
 * Antarmuka notifikasi yang tidak tahu platform chat (Telegram sekarang, WhatsApp nanti).
 * Core hanya memanggil fungsi ini; adapter channel yang merender ke API masing-masing.
 * Teks memakai subset HTML (<b>, <i>, <code>) — nilai dinamis wajib di-escape dengan esc().
 */
export interface Button {
  text: string;
  data: string;
}

export interface OutMessage {
  text: string;
  buttons?: Button[][];
}

export interface LiveLoc {
  lat: number;
  lng: number;
  accuracyM?: number | null;
  heading?: number | null;
}

export interface Notifier {
  send(userId: number, msg: OutMessage): Promise<string | null>;
  edit(userId: number, ref: string, msg: OutMessage): Promise<void>;
  sendPhoto(userId: number, fileRef: string, caption: string): Promise<void>;
  sendLiveLocation(userId: number, loc: LiveLoc, livePeriodSeconds: number): Promise<string | null>;
  updateLiveLocation(userId: number, ref: string, loc: LiveLoc): Promise<void>;
  stopLiveLocation(userId: number, ref: string): Promise<void>;
  admins(text: string): Promise<void>;
}

class NullNotifier implements Notifier {
  async send() {
    return null;
  }
  async edit() {}
  async sendPhoto() {}
  async sendLiveLocation() {
    return null;
  }
  async updateLiveLocation() {}
  async stopLiveLocation() {}
  async admins() {}
}

let current: Notifier = new NullNotifier();

export const setNotifier = (n: Notifier) => {
  current = n;
};
export const notifier = (): Notifier => current;

/** Kirim tanpa melempar error: kegagalan kirim tidak boleh membatalkan transaksi bisnis yang sudah commit. */
export async function safeNotify<T>(fn: () => Promise<T>): Promise<T | null> {
  try {
    return await fn();
  } catch (e) {
    console.error("[notify] gagal:", (e as Error).message);
    return null;
  }
}
