import { PrismaMariaDb } from "@prisma/adapter-mariadb";
import { PrismaClient, Prisma } from "./generated/prisma/client.js";
import { config } from "./config.js";

export { Prisma };
export type Tx = Prisma.TransactionClient;
export type Db = PrismaClient | Tx;

function poolConfigFromUrl(raw: string) {
  const u = new URL(raw);
  return {
    host: u.hostname,
    port: Number(u.port || 3306),
    user: decodeURIComponent(u.username),
    password: decodeURIComponent(u.password),
    database: u.pathname.replace(/^\//, ""),
    connectionLimit: Number(u.searchParams.get("connection_limit") ?? 10),
    // MySQL 8.4 memakai caching_sha2_password. Koneksi hanya di jaringan Docker privat.
    allowPublicKeyRetrieval: true,
  };
}

export function createPrisma(url = config.DATABASE_URL): PrismaClient {
  const adapter = new PrismaMariaDb(poolConfigFromUrl(url));
  return new PrismaClient({ adapter });
}

export const prisma = createPrisma();

/** Interactive transaction dengan timeout wajar untuk operasi saldo/dispatch. */
export function tx<T>(fn: (t: Tx) => Promise<T>, client: PrismaClient = prisma): Promise<T> {
  return client.$transaction(fn, { maxWait: 5_000, timeout: 10_000 });
}

export function isUniqueViolation(e: unknown): boolean {
  return e instanceof Prisma.PrismaClientKnownRequestError && e.code === "P2002";
}
