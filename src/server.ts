import Fastify from "fastify";
import formbody from "@fastify/formbody";
import cookie from "@fastify/cookie";
import helmet from "@fastify/helmet";
import rateLimit from "@fastify/rate-limit";
import { config } from "./config.js";
import { prisma } from "./db.js";
import { adminRoutes } from "./admin/routes.js";
import { ingest, verifySecret } from "./channels/telegram/updates.js";
import type { TgUpdate } from "./channels/telegram/types.js";

/** pino-pretty hanya ada di devDependencies; image production tidak memilikinya. */
function hasPrettyLogger(): boolean {
  try {
    import.meta.resolve("pino-pretty");
    return true;
  } catch {
    return false;
  }
}

export async function buildServer() {
  const app = Fastify({
    logger: {
      level: config.LOG_LEVEL,
      redact: {
        paths: ["req.headers.cookie", "req.headers.authorization", 'req.headers["x-telegram-bot-api-secret-token"]', "res.headers['set-cookie']"],
        censor: "[redacted]",
      },
      ...(config.NODE_ENV === "development" && hasPrettyLogger() ? { transport: { target: "pino-pretty" } } : {}),
    },
    // Hanya percaya X-Forwarded-For dari reverse proxy di jaringan privat Docker (Caddy).
    trustProxy: config.NODE_ENV === "production" ? "loopback,uniquelocal" : false,
    bodyLimit: 1024 * 1024,
  });

  await app.register(helmet, {
    contentSecurityPolicy: {
      directives: {
        defaultSrc: ["'self'"],
        // Tile peta OpenStreetMap (gratis, wajib atribusi; dipakai ringan oleh admin saja).
        imgSrc: ["'self'", "data:", "https://tile.openstreetmap.org"], // data: = GIF kosong placeholder tile Leaflet
        styleSrc: ["'self'"],
        fontSrc: ["'self'"], // Inter di-host sendiri, tidak perlu CDN font
        scriptSrc: ["'self'"], // hanya /admin/assets/admin.js (jam & flash); tanpa inline script/handler
        scriptSrcAttr: ["'none'"],
        formAction: ["'self'"],
        frameAncestors: ["'none'"],
        baseUri: ["'none'"],
        objectSrc: ["'none'"],
        upgradeInsecureRequests: config.NODE_ENV === "production" ? [] : null,
      },
    },
    hsts: config.NODE_ENV === "production" ? { maxAge: 31536000, includeSubDomains: true } : false,
    referrerPolicy: { policy: "no-referrer" },
  });
  await app.register(rateLimit, { global: true, max: 300, timeWindow: "1 minute" });
  await app.register(cookie);
  await app.register(formbody, { bodyLimit: 64 * 1024 });

  app.setErrorHandler((err, req, reply) => {
    req.log.error({ err }, "request error");
    const status = (err as { statusCode?: number }).statusCode ?? 500;
    reply.code(status >= 400 && status < 600 ? status : 500).send(status < 500 ? "Permintaan tidak valid." : "Terjadi kesalahan.");
  });
  app.setNotFoundHandler((_req, reply) => reply.code(404).send("Tidak ditemukan."));

  // Root → dashboard admin (di production, Caddy hanya meneruskan /admin, /webhooks/telegram, /healthz).
  app.get("/", async (_req, reply) => reply.redirect("/admin"));

  app.get("/healthz", { config: { rateLimit: false } }, async (_req, reply) => {
    try {
      await prisma.$queryRaw`SELECT 1`;
      return { ok: true };
    } catch {
      return reply.code(503).send({ ok: false });
    }
  });

  if (config.TELEGRAM_MODE === "webhook") {
    app.post("/webhooks/telegram", { config: { rateLimit: { max: 1200, timeWindow: "1 minute" } } }, async (req, reply) => {
      if (!verifySecret(req.headers["x-telegram-bot-api-secret-token"] as string | undefined)) return reply.code(401).send();
      // Simpan + dedupe dulu, proses asynchronous, balas 200 cepat.
      await ingest(req.body as TgUpdate);
      return reply.code(200).send();
    });
  }

  await adminRoutes(app);
  return app;
}
