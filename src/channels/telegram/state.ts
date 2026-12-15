import { prisma } from "../../db.js";
import type { Prisma } from "../../generated/prisma/client.js";

export type StateData = Record<string, unknown>;
export interface ConvState {
  state: string;
  data: StateData;
}

const STATE_TTL_MS = 2 * 60 * 60 * 1000; // percakapan setengah jalan kedaluwarsa setelah 2 jam

export async function getState(pid: string): Promise<ConvState | null> {
  const s = await prisma.conversationState.findUnique({ where: { platform_platformUserId: { platform: "TELEGRAM", platformUserId: pid } } });
  if (!s) return null;
  if (Date.now() - s.updatedAt.getTime() > STATE_TTL_MS) {
    await clearState(pid);
    return null;
  }
  return { state: s.state, data: (s.data ?? {}) as StateData };
}

export async function setState(pid: string, state: string, data: StateData = {}): Promise<void> {
  const json = data as Prisma.InputJsonValue;
  await prisma.conversationState.upsert({
    where: { platform_platformUserId: { platform: "TELEGRAM", platformUserId: pid } },
    create: { platform: "TELEGRAM", platformUserId: pid, state, data: json },
    update: { state, data: json },
  });
}

export async function clearState(pid: string): Promise<void> {
  await prisma.conversationState.deleteMany({ where: { platform: "TELEGRAM", platformUserId: pid } });
}
