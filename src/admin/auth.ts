import type { FastifyReply, FastifyRequest } from "fastify";
import { prisma } from "../db.js";
import { config } from "../config.js";
import { decrypt, DUMMY_HASH, randomToken, safeEqual, sha256, verifyPassword, matchTotpStep } from "../lib/security.js";
import { audit } from "../core/audit.js";

export const COOKIE = "cj_admin";

export interface AdminCtx {
  adminId: number;
  username: string;
  csrf: string;
  sessionId: string;
}

declare module "fastify" {
  interface FastifyRequest {
    admin?: AdminCtx;
  }
}

export async function login(username: string, password: string, totp: string, ip: string): Promise<string | null> {
  const admin = await prisma.adminUser.findUnique({ where: { username } });
  const pwOk = await verifyPassword(password, admin?.passwordHash ?? DUMMY_HASH);
  let ok = !!admin && admin.active && pwOk;
  if (ok) {
    // Anti replay: kode TOTP hanya sekali pakai. Update bersyarat → dua login paralel dengan kode sama, hanya satu lolos.
    const step = matchTotpStep(decrypt(admin!.totpSecret), totp.replace(/\s/g, ""));
    ok =
      step != null &&
      (await prisma.adminUser.updateMany({ where: { id: admin!.id, OR: [{ lastTotpStep: null }, { lastTotpStep: { lt: step } }] }, data: { lastTotpStep: step } })).count === 1;
  }
  await audit(prisma, {
    actorType: "ADMIN",
    actorId: admin?.id ?? null,
    action: ok ? "admin.login" : "admin.login_failed",
    entity: "admin",
    entityId: admin?.id ?? username.slice(0, 64),
    after: { ip },
  });
  if (!ok) return null;
  const token = randomToken();
  await prisma.adminSession.create({
    data: {
      id: sha256(token),
      adminId: admin!.id,
      csrfToken: randomToken(),
      expiresAt: new Date(Date.now() + config.ADMIN_SESSION_HOURS * 3_600_000),
      ip,
    },
  });
  return token;
}

export function setSessionCookie(reply: FastifyReply, token: string) {
  reply.setCookie(COOKIE, token, {
    path: "/admin",
    httpOnly: true,
    secure: config.ADMIN_COOKIE_SECURE,
    sameSite: "strict",
    maxAge: config.ADMIN_SESSION_HOURS * 3600,
  });
}

export async function logout(req: FastifyRequest, reply: FastifyReply) {
  if (req.admin) await prisma.adminSession.deleteMany({ where: { id: req.admin.sessionId } });
  reply.clearCookie(COOKIE, { path: "/admin" });
}

/**
 * onRequest (sebelum body dibaca): wajib sesi valid. Dipakai di rute upload supaya request tanpa sesi
 * ditolak SEBELUM file multipart di-buffer ke memori.
 */
export async function requireAdminSession(req: FastifyRequest, reply: FastifyReply) {
  const token = req.cookies[COOKIE];
  if (!token) return reply.redirect("/admin/login");
  const s = await prisma.adminSession.findUnique({ where: { id: sha256(token) }, include: { admin: true } });
  if (!s || s.expiresAt < new Date() || !s.admin.active) {
    reply.clearCookie(COOKIE, { path: "/admin" });
    return reply.redirect("/admin/login");
  }
  req.admin = { adminId: s.adminId, username: s.admin.username, csrf: s.csrfToken, sessionId: s.id };
}

/** preHandler: wajib sesi valid; request yang mengubah data wajib CSRF token yang cocok. */
export async function requireAdmin(req: FastifyRequest, reply: FastifyReply) {
  if (!req.admin) {
    await requireAdminSession(req, reply);
    if (reply.sent || !req.admin) return reply;
  }
  if (req.method !== "GET" && req.method !== "HEAD") {
    const sent = (req.body as Record<string, unknown> | undefined)?._csrf;
    if (typeof sent !== "string" || !safeEqual(sent, req.admin.csrf)) return reply.code(403).send("CSRF token tidak valid.");
  }
}
