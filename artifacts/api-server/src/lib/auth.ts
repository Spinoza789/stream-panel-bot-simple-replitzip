import crypto from 'crypto';
import type { AuthUser } from '@workspace/api-zod';
import { db, sessionsTable } from '@workspace/db';
import { eq, sql } from 'drizzle-orm';
import { type Request, type Response } from 'express';

export const SESSION_COOKIE = 'sid';
export const SESSION_TTL = 7 * 24 * 60 * 60 * 1000;

export interface SessionData {
  kind: 'password-v1';
  credentialVersion: number;
  device?: string;
  started?: number;
  user: AuthUser;
}

export async function createSession(data: SessionData): Promise<string> {
  const sid = crypto.randomBytes(32).toString('hex');
  await db.insert(sessionsTable).values({
    sid,
    sess: data as unknown as Record<string, unknown>,
    expire: new Date(Date.now() + SESSION_TTL),
  });
  return sid;
}

export async function getSession(sid: string): Promise<SessionData | null> {
  const [row] = await db
    .select()
    .from(sessionsTable)
    .where(eq(sessionsTable.sid, sid));

  if (!row || row.expire < new Date()) {
    if (row) await deleteSession(sid);
    return null;
  }

  return row.sess as unknown as SessionData;
}

export async function updateSession(
  sid: string,
  data: SessionData,
): Promise<void> {
  await db
    .update(sessionsTable)
    .set({
      sess: data as unknown as Record<string, unknown>,
      expire: new Date(Date.now() + SESSION_TTL),
    })
    .where(eq(sessionsTable.sid, sid));
}

export async function deleteSession(sid: string): Promise<void> {
  await db.delete(sessionsTable).where(eq(sessionsTable.sid, sid));
}
export async function deleteUserSessions(id: string): Promise<void> {
  await db.delete(sessionsTable).where(sql`${sessionsTable.sess}->'user'->>'id' = ${id}`);
}

export async function ownerSessions(userId: string, current: string, revoke?: string) {
  const rows = await db.select().from(sessionsTable)
    .where(sql`${sessionsTable.sess}->'user'->>'id' = ${userId} AND ${sessionsTable.expire} > now()`);
  const items = [];
  for (const row of rows) {
    const data = row.sess as unknown as SessionData;
    if (data.kind !== "password-v1") continue;
    const id = crypto.createHash("sha256").update(row.sid).digest("hex");
    if (id === revoke && row.sid !== current) { await deleteSession(row.sid); continue; }
    items.push({ id, current: row.sid === current, device: data.device ?? "Earlier session",
      started: data.started, expires: Math.floor(row.expire.getTime()/1000) });
  }
  return items;
}

export async function clearSession(res: Response, sid?: string): Promise<void> {
  if (sid) await deleteSession(sid);
  res.clearCookie(SESSION_COOKIE, { path: '/' });
}

export function getSessionId(req: Request): string | undefined {
  const sid = req.cookies?.[SESSION_COOKIE];
  return typeof sid === 'string' && /^[a-f0-9]{64}$/.test(sid) ? sid : undefined;
}
