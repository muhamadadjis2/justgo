import type { Db } from "../db.js";
import { Prisma } from "../db.js";

export interface AuditInput {
  actorType: "ADMIN" | "SYSTEM" | "USER";
  actorId?: number | null;
  action: string;
  entity: string;
  entityId: string | number;
  before?: unknown;
  after?: unknown;
}

const json = (v: unknown) =>
  v === undefined ? undefined : v === null ? Prisma.JsonNull : (JSON.parse(JSON.stringify(v)) as Prisma.InputJsonValue);

export async function audit(db: Db, a: AuditInput): Promise<void> {
  await db.auditLog.create({
    data: {
      actorType: a.actorType,
      actorId: a.actorId ?? null,
      action: a.action,
      entity: a.entity,
      entityId: String(a.entityId),
      before: json(a.before),
      after: json(a.after),
    },
  });
}
