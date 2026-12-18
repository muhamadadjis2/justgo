import { isUniqueViolation, prisma, tx, type Db } from "../db.js";
import { createHash } from "node:crypto";
import type { DocumentKind, Platform, Role, Vehicle } from "../generated/prisma/client.js";
import { decryptBytes, encryptBytes } from "../lib/security.js";
import { sniffImage } from "../lib/image.js";
import { compressDocumentPhoto } from "../lib/compress.js";
import { ensureWallet } from "./wallet.js";
import { audit } from "./audit.js";
import { notifier, safeNotify } from "./notifier.js";
import { esc, rupiah } from "../lib/format.js";
import { ACTIVE_ORDER_STATUSES } from "./views.js";
import { DomainError } from "../lib/errors.js";
import { config } from "../config.js";

export async function findUserByChannel(platform: Platform, platformUserId: string, db: Db = prisma) {
  const ch = await db.userChannel.findUnique({
    where: { platform_platformUserId: { platform, platformUserId } },
    include: { user: { include: { runner: true } } },
  });
  return ch?.user ?? null;
}

export type UserWithRunner = NonNullable<Awaited<ReturnType<typeof findUserByChannel>>>;

export async function channelFor(userId: number, platform: Platform = "TELEGRAM", db: Db = prisma) {
  return db.userChannel.findFirst({ where: { userId, platform } });
}

export interface RegisterInput {
  platform: Platform;
  platformUserId: string;
  platformChatId: string;
  role: Role;
  name: string;
  phone?: string | null;
  phoneVerified?: boolean;
  username?: string | null;
}

/** Username chat (tanpa @), hanya karakter aman. */
const cleanUsername = (u?: string | null) => (u ? u.replace(/[^A-Za-z0-9_]/g, "").slice(0, 64) || null : null);

export async function registerUser(input: RegisterInput) {
  const user = await tx(async (t) => {
    const u = await t.user.create({
      data: {
        role: input.role,
        name: input.name.slice(0, 100),
        phone: input.phone ?? null,
        channels: {
          create: {
            platform: input.platform,
            platformUserId: input.platformUserId,
            platformChatId: input.platformChatId,
            username: cleanUsername(input.username),
            verifiedAt: input.phoneVerified ? new Date() : null,
          },
        },
      },
    });
    if (input.role === "CUSTOMER") {
      await ensureWallet(t, u.id, "CUSTOMER_DEPOSIT");
    } else {
      await t.runner.create({ data: { userId: u.id, termsAcceptedAt: new Date() } });
      await ensureWallet(t, u.id, "RUNNER_DEPOSIT");
      await ensureWallet(t, u.id, "RUNNER_EARNINGS");
    }
    await audit(t, { actorType: "USER", actorId: u.id, action: "user.register", entity: "user", entityId: u.id, after: { role: u.role } });
    return u;
  });
  if (user.role === "RUNNER") {
    await safeNotify(() =>
      notifier().admins(`🆕 Runner baru mendaftar: <b>${esc(user.name)}</b> (#${user.id}). Verifikasi di dashboard admin.`),
    );
  }
  return user;
}

export async function setRunnerVerification(runnerUserId: number, verified: boolean, adminId: number, reason?: string) {
  const why = reason?.trim().slice(0, 255) || null;
  const runner = await tx(async (t) => {
    const before = await t.runner.findUniqueOrThrow({ where: { userId: runnerUserId } });
    if (verified && (await t.runnerDocument.count({ where: { runnerUserId } })) < 2)
      throw new DomainError("DOCUMENTS_REQUIRED", "Unggah foto KTP dan foto diri dulu sebelum memverifikasi runner.");
    const r = await t.runner.update({
      where: { userId: runnerUserId },
      data: verified
        ? { verification: "VERIFIED", verifiedAt: new Date(), rejectReason: null }
        : { verification: "REJECTED", dutyStatus: "OFF_DUTY", rejectReason: why },
    });
    await audit(t, {
      actorType: "ADMIN",
      actorId: adminId,
      action: verified ? "runner.verify" : "runner.reject",
      entity: "runner",
      entityId: runnerUserId,
      before: { verification: before.verification },
      after: { verification: r.verification, ...(why ? { reason: why } : {}) },
    });
    return r;
  });
  await safeNotify(() =>
    notifier().send(runnerUserId, {
      text: verified
        ? "✅ Akun runner kamu sudah <b>terverifikasi</b>. Tekan 🟢 <b>ON DUTY</b> lalu kirim lokasi untuk mulai menerima order."
        : `❌ Pendaftaran runner kamu belum bisa disetujui.${why ? `\nAlasan: ${esc(why)}` : ""}\nHubungi admin untuk info lebih lanjut.`,
    }),
  );
  return runner;
}

export async function setUserStatus(userId: number, active: boolean, adminId: number) {
  await tx(async (t) => {
    await t.user.update({ where: { id: userId }, data: { status: active ? "ACTIVE" : "SUSPENDED" } });
    if (!active) await t.runner.updateMany({ where: { userId }, data: { dutyStatus: "OFF_DUTY" } });
    await audit(t, { actorType: "ADMIN", actorId: adminId, action: active ? "user.activate" : "user.suspend", entity: "user", entityId: userId });
  });
}

/** Simpan nomor HP dari tombol kontak milik sendiri (pemanggil wajib cek contact.user_id === from.id). */
export async function setVerifiedPhone(userId: number, platform: Platform, platformUserId: string, rawPhone: string) {
  const phone = normalizePhone(rawPhone) ?? rawPhone.replace(/[^\d+]/g, "").slice(0, 20);
  if (phone.length < 8) throw new DomainError("INVALID_PHONE", "Nomor HP tidak valid.");
  await tx(async (t) => {
    await t.user.update({ where: { id: userId }, data: { phone } });
    await t.userChannel.updateMany({ where: { userId, platform, platformUserId }, data: { verifiedAt: new Date() } });
    await audit(t, { actorType: "USER", actorId: userId, action: "user.verify_phone", entity: "user", entityId: userId });
  });
  return phone;
}

// ------------------------------------------------------------------ runner: didaftarkan admin, ditautkan via nomor HP

/** Normalisasi nomor Indonesia ke format 62xxxxxxxxxx (hanya digit). Null bila tidak valid. */
export function normalizePhone(raw: string): string | null {
  let d = raw.replace(/\D/g, "");
  if (d.startsWith("0")) d = "62" + d.slice(1);
  else if (d.startsWith("8")) d = "62" + d;
  return /^62\d{8,13}$/.test(d) ? d : null;
}

/** Batas ukuran foto UPLOAD dokumen runner (KTP / foto diri). Yang disimpan hasil kompresi (umumnya < 200 KB). */
export const MAX_DOC_BYTES = 10 * 1024 * 1024;
export const DOC_LABEL: Record<DocumentKind, string> = { KTP: "Foto KTP", SELFIE: "Foto diri" };

/** Validasi foto: wajib ada, ≤ 10 MB, magic bytes JPEG/PNG/WebP (ekstensi/Content-Type dari browser tidak dipercaya). */
export function checkDocumentPhoto(b: Buffer | null | undefined, kind: DocumentKind) {
  const label = DOC_LABEL[kind];
  if (!b || b.length === 0) throw new DomainError("PHOTO_REQUIRED", `${label} wajib diunggah.`);
  if (b.length > MAX_DOC_BYTES) throw new DomainError("PHOTO_TOO_LARGE", `${label} maksimal ${MAX_DOC_BYTES / 1024 / 1024} MB.`);
  const mime = sniffImage(b);
  if (mime === "application/octet-stream") throw new DomainError("PHOTO_INVALID", `${label} harus berupa gambar JPG, PNG, atau WebP.`);
  return { data: b, mime };
}

/** Validasi lalu kompres (WebP ≤ 1280 px, tanpa metadata) — dipanggil di luar transaksi DB. */
export async function prepareDocumentPhoto(b: Buffer | null | undefined, kind: DocumentKind) {
  const photo = checkDocumentPhoto(b, kind);
  try {
    return await compressDocumentPhoto(photo.data);
  } catch {
    throw new DomainError("PHOTO_INVALID", `${DOC_LABEL[kind]} rusak atau tidak bisa dibaca. Coba foto ulang.`);
  }
}

/** AAD mengikat ciphertext ke runner & jenis dokumennya: blob tidak bisa dipindah ke baris lain. */
const docAad = (runnerUserId: number, kind: DocumentKind) => `runner:${runnerUserId}:${kind}`;

/** Simpan (atau ganti) dokumen terenkripsi AES-256-GCM. Mengembalikan id runner lain yang memakai foto KTP identik. */
async function storeDocument(t: Db, runnerUserId: number, kind: DocumentKind, photo: { data: Buffer; mime: string }, adminId: number) {
  const sha = createHash("sha256").update(photo.data).digest("hex");
  const data = new Uint8Array(encryptBytes(photo.data, docAad(runnerUserId, kind)));
  const row = { mime: photo.mime, size: photo.data.length, sha256: sha, data, uploadedBy: adminId };
  await t.runnerDocument.upsert({
    where: { runnerUserId_kind: { runnerUserId, kind } },
    create: { runnerUserId, kind, ...row },
    update: { ...row, createdAt: new Date() },
  });
  if (kind !== "KTP") return [] as number[];
  const same = await t.runnerDocument.findMany({ where: { kind: "KTP", sha256: sha, runnerUserId: { not: runnerUserId } }, select: { runnerUserId: true } });
  return same.map((s) => s.runnerUserId);
}

export interface AdminRunnerInput {
  /** Nama lengkap sesuai KTP. */
  name: string;
  /** Nomor yang terdaftar di akun Telegram driver — dipakai saat driver menautkan akunnya lewat tombol kontak. */
  telegramPhone: string;
  /** Nomor HP aktif (boleh sama dengan nomor Telegram). */
  phone: string;
  zoneId: number;
  vehicle: Vehicle;
  vehicleNote?: string | null;
  /** false = Menunggu verifikasi admin, true = langsung terverifikasi. */
  verified: boolean;
  ktp: Buffer | null | undefined;
  selfie: Buffer | null | undefined;
}

/**
 * Pendaftaran driver HANYA lewat dashboard admin (tidak ada daftar mandiri di bot).
 * Semua data wajib; foto KTP & foto diri disimpan terenkripsi di database.
 * Driver lalu menautkan akun Telegram-nya sendiri dengan membagikan kontak bernomor sama.
 */
export async function adminCreateRunner(input: AdminRunnerInput, adminId: number) {
  const name = input.name.trim().replace(/\s+/g, " ").slice(0, 100);
  if (name.length < 3 || !/\p{L}/u.test(name)) throw new DomainError("INVALID_NAME", "Nama lengkap (sesuai KTP) wajib diisi.");
  const tgPhone = normalizePhone(input.telegramPhone);
  if (!tgPhone) throw new DomainError("INVALID_TELEGRAM_PHONE", "Nomor Telegram tidak valid. Contoh: 081234567890.");
  const phone = normalizePhone(input.phone);
  if (!phone) throw new DomainError("INVALID_PHONE", "Nomor HP tidak valid. Contoh: 081234567890.");
  if (input.vehicle !== "MOTOR" && input.vehicle !== "OTHER") throw new DomainError("VEHICLE_REQUIRED", "Pilih jenis kendaraan.");
  const vehicleNote = input.vehicle === "OTHER" ? input.vehicleNote?.trim().slice(0, 60) || null : null;
  if (input.vehicle === "OTHER" && !vehicleNote) throw new DomainError("VEHICLE_REQUIRED", "Sebutkan jenis kendaraan lainnya.");
  const ktp = await prepareDocumentPhoto(input.ktp, "KTP");
  const selfie = await prepareDocumentPhoto(input.selfie, "SELFIE");
  const numbers = [...new Set([phone, tgPhone])];

  const user = await tx(async (t) => {
    const zone = await t.serviceZone.findFirst({ where: { id: input.zoneId, active: true } });
    if (!zone) throw new DomainError("INVALID_ZONE", "Pilih area operasional yang aktif.");
    const dup = await t.user.findFirst({
      where: { role: "RUNNER", OR: [{ phone: { in: numbers } }, { runner: { telegramPhone: { in: numbers } } }] },
    });
    if (dup) throw new DomainError("DUPLICATE_PHONE", `Nomor ini sudah terdaftar sebagai runner (#${dup.id} ${dup.name}).`);
    const u = await t.user.create({ data: { role: "RUNNER", name, phone } });
    await t.runner.create({
      data: {
        userId: u.id,
        telegramPhone: tgPhone,
        vehicle: input.vehicle,
        vehicleNote,
        zones: { create: { zoneId: zone.id } },
        ...(input.verified ? { verification: "VERIFIED", verifiedAt: new Date() } : {}),
      },
    });
    const sameKtp = await storeDocument(t, u.id, "KTP", ktp, adminId);
    await storeDocument(t, u.id, "SELFIE", selfie, adminId);
    await ensureWallet(t, u.id, "RUNNER_DEPOSIT");
    await ensureWallet(t, u.id, "RUNNER_EARNINGS");
    await audit(t, {
      actorType: "ADMIN",
      actorId: adminId,
      action: "runner.create",
      entity: "user",
      entityId: u.id,
      after: { name, phone, telegramPhone: tgPhone, zoneId: zone.id, vehicle: input.vehicle, verified: input.verified },
    });
    return Object.assign(u, { zoneName: zone.name, sameKtp });
  }).catch((e: unknown) => {
    if (isUniqueViolation(e)) throw new DomainError("DUPLICATE_PHONE", "Nomor ini sudah terdaftar sebagai runner.");
    throw e;
  });

  await safeNotify(() =>
    notifier().admins(
      [
        `🆕 <b>Driver baru didaftarkan</b> — ${input.verified ? "terverifikasi" : "menunggu verifikasi"}`,
        `👤 ${esc(user.name)} (#${user.id}) · 📍 ${esc(user.zoneName)}`,
        ...(user.sameKtp.length ? [`⚠️ Foto KTP identik dengan runner ${user.sameKtp.map((id) => `#${id}`).join(", ")}`] : []),
        `${config.PUBLIC_BASE_URL}/admin/runners`,
      ].join("\n"),
    ),
  );

  // Nomor ini sudah dipakai akun customer (nomor terverifikasi)? Kabari dia agar bisa beralih ke akun runner.
  const customer = await prisma.user.findFirst({
    where: { role: "CUSTOMER", phone: { in: numbers }, channels: { some: { verifiedAt: { not: null } } } },
  });
  if (customer) {
    await safeNotify(() =>
      notifier().send(customer.id, {
        text: `🛵 Admin mendaftarkan nomormu sebagai <b>runner</b> (${esc(user.name)}).
Tekan tombol di bawah untuk memindahkan akun Telegram ini ke akun runner.`,
        buttons: [[{ text: "🛵 Aktifkan akun runner", data: "reg:switch" }]],
      }),
    );
  }
  return Object.assign(user, { existingCustomerId: customer?.id ?? null });
}

/** Admin mengunggah / mengganti foto KTP atau foto diri runner yang sudah ada. */
export async function adminReplaceRunnerDocument(runnerUserId: number, kind: DocumentKind, file: Buffer | null | undefined, adminId: number) {
  const photo = await prepareDocumentPhoto(file, kind);
  return tx(async (t) => {
    await t.runner.findUniqueOrThrow({ where: { userId: runnerUserId } });
    const sameKtp = await storeDocument(t, runnerUserId, kind, photo, adminId);
    await audit(t, { actorType: "ADMIN", actorId: adminId, action: `runner.upload_${kind.toLowerCase()}`, entity: "runner", entityId: runnerUserId, after: { size: photo.data.length, mime: photo.mime } });
    return { sameKtp };
  });
}

/** Buka dokumen identitas runner (didekripsi). Setiap pembukaan dicatat di audit log. */
export async function readRunnerDocument(runnerUserId: number, kind: DocumentKind, adminId: number) {
  const doc = await prisma.runnerDocument.findUnique({ where: { runnerUserId_kind: { runnerUserId, kind } } });
  if (!doc) return null;
  const data = decryptBytes(Buffer.from(doc.data), docAad(runnerUserId, kind));
  if (sniffImage(data) !== doc.mime) throw new Error("dokumen runner rusak");
  await audit(prisma, { actorType: "ADMIN", actorId: adminId, action: `runner.view_${kind.toLowerCase()}`, entity: "runner", entityId: runnerUserId });
  return { data, mime: doc.mime };
}

/**
 * Runner menautkan akun chat-nya dengan nomor HP yang dibagikan lewat tombol kontak
 * (pemanggil wajib memastikan kontak itu milik pengirim sendiri, mis. contact.user_id === from.id).
 * Nomor dicocokkan ke Nomor Telegram atau Nomor HP yang diisi admin.
 */
export async function linkRunnerAccount(input: { platform: Platform; platformUserId: string; platformChatId: string; phone: string; username?: string | null }) {
  const phone = normalizePhone(input.phone);
  if (!phone) throw new DomainError("INVALID_PHONE", "Nomor HP tidak valid.");
  const byNumber = { role: "RUNNER" as const, OR: [{ runner: { telegramPhone: phone } }, { phone }] };
  const user = await tx(async (t) => {
    const existing = await t.userChannel.findUnique({
      where: { platform_platformUserId: { platform: input.platform, platformUserId: input.platformUserId } },
    });
    if (existing) throw new DomainError("ALREADY_REGISTERED", "Akun Telegram ini sudah terdaftar.");
    const runner = await t.user.findFirst({ where: { ...byNumber, channels: { none: { platform: input.platform } } } });
    if (!runner) {
      const linked = await t.user.findFirst({ where: byNumber });
      throw new DomainError(
        linked ? "ALREADY_LINKED" : "RUNNER_NOT_FOUND",
        linked
          ? "Nomor ini sudah tertaut ke akun Telegram lain. Hubungi admin."
          : "Nomor kamu belum terdaftar sebagai driver. Pendaftaran driver hanya dilakukan oleh admin JustGO — hubungi admin, lalu coba lagi.",
      );
    }
    await t.userChannel.create({
      data: { userId: runner.id, platform: input.platform, platformUserId: input.platformUserId, platformChatId: input.platformChatId, username: cleanUsername(input.username), verifiedAt: new Date() },
    });
    await t.runner.update({ where: { userId: runner.id }, data: { termsAcceptedAt: new Date() } });
    await audit(t, { actorType: "USER", actorId: runner.id, action: "runner.link_account", entity: "user", entityId: runner.id, after: { platform: input.platform } });
    return t.user.findUniqueOrThrow({ where: { id: runner.id }, include: { runner: true } });
  }).catch((e: unknown) => {
    // Unique (userId, platform) / (platform, platformUserId) = pertahanan terakhir saat penautan paralel.
    if (isUniqueViolation(e)) throw new DomainError("ALREADY_LINKED", "Nomor ini sudah tertaut ke akun Telegram lain. Hubungi admin.");
    throw e;
  });
  await safeNotify(() => notifier().admins(`🔗 Runner <b>${esc(user.name)}</b> (#${user.id}) menautkan akun Telegram.`));
  return user;
}

// ------------------------------------------------------------------ customer → runner (nomor sama dengan runner yang didaftarkan admin)

/**
 * Runner (dibuat admin, belum tertaut) yang nomornya sama dengan nomor TERVERIFIKASI customer ini.
 * Nomor customer dianggap terverifikasi hanya bila berasal dari tombol kontak milik sendiri (channel.verifiedAt).
 */
export async function pendingRunnerFor(platform: Platform, platformUserId: string, db: Db = prisma) {
  const ch = await db.userChannel.findUnique({
    where: { platform_platformUserId: { platform, platformUserId } },
    include: { user: true },
  });
  if (!ch || !ch.verifiedAt || ch.user.role !== "CUSTOMER" || !ch.user.phone) return null;
  const phone = ch.user.phone;
  return db.user.findFirst({
    where: { role: "RUNNER", OR: [{ phone }, { runner: { telegramPhone: phone } }], channels: { none: { platform } } },
  });
}

/**
 * Pindahkan akun chat dari akun customer ke akun runner yang didaftarkan admin (nomor HP sama & terverifikasi).
 * Ditolak bila customer masih punya order aktif atau saldo, supaya tidak ada uang/order yang tertinggal.
 */
export async function switchCustomerToRunner(input: { platform: Platform; platformUserId: string }) {
  const result = await tx(async (t) => {
    const ch = await t.userChannel.findUnique({
      where: { platform_platformUserId: { platform: input.platform, platformUserId: input.platformUserId } },
      include: { user: true },
    });
    if (!ch || ch.user.role !== "CUSTOMER") throw new DomainError("NOT_CUSTOMER", "Akun ini bukan akun customer.");
    const runner = await pendingRunnerFor(input.platform, input.platformUserId, t);
    if (!runner) throw new DomainError("RUNNER_NOT_FOUND", "Tidak ada akun runner untuk nomormu. Minta admin mendaftarkan nomormu dulu.");
    const active = await t.order.count({ where: { customerId: ch.userId, status: { in: [...ACTIVE_ORDER_STATUSES] } } });
    if (active > 0) throw new DomainError("HAS_ACTIVE_ORDER", "Selesaikan order aktif kamu sebagai customer dulu.");
    const w = await t.wallet.findUnique({ where: { userId_type: { userId: ch.userId, type: "CUSTOMER_DEPOSIT" } } });
    if (w && (w.balance > 0 || w.reservedAmount > 0))
      throw new DomainError("HAS_BALANCE", `Saldo customer kamu masih ${rupiah(w.balance)}. Minta admin memindahkan/mengembalikan saldo dulu.`);

    await t.userChannel.update({ where: { id: ch.id }, data: { userId: runner.id } });
    await t.runner.update({ where: { userId: runner.id }, data: { termsAcceptedAt: new Date() } });
    await audit(t, {
      actorType: "USER", actorId: runner.id, action: "runner.link_from_customer", entity: "user", entityId: runner.id,
      before: { customerId: ch.userId }, after: { runnerId: runner.id, platform: input.platform },
    });
    return { runner: await t.user.findUniqueOrThrow({ where: { id: runner.id }, include: { runner: true } }), customerId: ch.userId };
  }).catch((e: unknown) => {
    if (isUniqueViolation(e)) throw new DomainError("ALREADY_LINKED", "Akun runner ini sudah tertaut ke akun Telegram lain. Hubungi admin.");
    throw e;
  });
  await safeNotify(() =>
    notifier().admins(`🔁 Customer #${result.customerId} beralih ke akun runner <b>${esc(result.runner.name)}</b> (#${result.runner.id}).`),
  );
  return result.runner;
}

// ------------------------------------------------------------------ admin: hapus user

/**
 * Hapus akun customer/runner beserta data turunannya.
 *  - Selalu ditolak bila ada order aktif, penawaran terbuka, atau penarikan yang masih diproses.
 *  - hard=false (production): hanya akun TANPA riwayat transaksi (belum pernah order / tidak ada entri ledger).
 *  - hard=true (ADMIN_HARD_DELETE, dev/testing): riwayat order sebagai customer, ledger, top-up, dan tiket ikut dihapus.
 *    Order yang pernah dikerjakan sebagai runner tetap disimpan (riwayat milik customer lain), runner-nya dikosongkan.
 */
export async function adminDeleteUser(userId: number, adminId: number, opts: { hard?: boolean } = {}) {
  const hard = opts.hard ?? config.ADMIN_HARD_DELETE;
  return prisma.$transaction(async (t) => {
    const user = await t.user.findUnique({ where: { id: userId }, include: { runner: true, channels: true, wallets: true } });
    if (!user) throw new DomainError("NOT_FOUND", "User tidak ditemukan.");
    await t.$queryRaw`SELECT id FROM users WHERE id = ${userId} FOR UPDATE`;

    const active = await t.order.count({
      where: { status: { in: [...ACTIVE_ORDER_STATUSES] }, OR: [{ customerId: userId }, { runnerId: userId }] },
    });
    if (active > 0) throw new DomainError("HAS_ACTIVE_ORDER", "User masih punya order aktif. Batalkan/selesaikan dulu.");
    if (user.runner?.openOfferAttemptId) throw new DomainError("HAS_OFFER", "Runner sedang menerima penawaran order. Coba lagi sebentar.");
    if ((await t.runnerPayout.count({ where: { runnerUserId: userId, status: "REQUESTED" } })) > 0)
      throw new DomainError("HAS_PAYOUT", "Masih ada penarikan yang diproses. Selesaikan/tolak dulu.");

    const walletIds = user.wallets.map((w) => w.id);
    const ledgerCount = walletIds.length ? await t.ledgerEntry.count({ where: { walletId: { in: walletIds } } }) : 0;
    const orderCount = await t.order.count({ where: { OR: [{ customerId: userId }, { runnerId: userId }] } });
    if (!hard && (ledgerCount > 0 || orderCount > 0))
      throw new DomainError("HAS_HISTORY", "Akun ini punya riwayat transaksi, tidak bisa dihapus. Gunakan Suspend.");

    // Order sebagai customer (beserta seluruh data turunannya).
    const own = (await t.order.findMany({ where: { customerId: userId }, select: { id: true } })).map((o) => o.id);
    if (own.length) {
      const sessions = (await t.orderTrackingSession.findMany({ where: { orderId: { in: own } }, select: { id: true } })).map((s) => s.id);
      if (sessions.length) await t.locationPing.deleteMany({ where: { sessionId: { in: sessions } } });
      await t.orderTrackingSession.deleteMany({ where: { orderId: { in: own } } });
      await t.orderReceipt.deleteMany({ where: { orderId: { in: own } } });
      await t.relayMessage.deleteMany({ where: { orderId: { in: own } } });
      await t.dispatchAttempt.deleteMany({ where: { orderId: { in: own } } });
      await t.ticket.deleteMany({ where: { orderId: { in: own } } });
      await t.order.deleteMany({ where: { id: { in: own } } });
    }
    // Order yang dikerjakan sebagai runner: simpan untuk customer-nya, lepaskan referensi runner.
    await t.order.updateMany({ where: { runnerId: userId }, data: { runnerId: null } });
    await t.dispatchAttempt.deleteMany({ where: { runnerId: userId, status: { not: "OFFERED" } } });

    if (walletIds.length) await t.ledgerEntry.deleteMany({ where: { walletId: { in: walletIds } } });
    await t.wallet.deleteMany({ where: { userId } });
    await t.paymentTopup.deleteMany({ where: { userId } });
    await t.runnerPayout.deleteMany({ where: { runnerUserId: userId } });
    await t.ticket.deleteMany({ where: { userId } });
    await t.referral.deleteMany({ where: { OR: [{ referrerId: userId }, { refereeId: userId }] } });
    if (user.runner) {
      await t.runnerZone.deleteMany({ where: { runnerUserId: userId } });
      await t.runner.delete({ where: { userId } });
    }
    for (const ch of user.channels)
      await t.conversationState.deleteMany({ where: { platform: ch.platform, platformUserId: ch.platformUserId } });
    await t.userChannel.deleteMany({ where: { userId } });
    await t.user.delete({ where: { id: userId } });

    await audit(t, {
      actorType: "ADMIN", actorId: adminId, action: "user.delete", entity: "user", entityId: userId,
      before: { role: user.role, name: user.name, phone: user.phone, orders: orderCount, ledgerEntries: ledgerCount, hard },
    });
    return { name: user.name, role: user.role, linked: user.channels.length > 0 };
  }, { maxWait: 5_000, timeout: 30_000 });
}
