import crypto from 'node:crypto';
import type { NextFunction, Request, Response } from 'express';
import { db, now } from './db.js';

const COOKIE_NAME = 'chapter_one_session';
const maxAgeMs = 8 * 60 * 60 * 1000;

function secret(): string {
  return process.env.SESSION_SECRET || 'local-development-secret-change-me';
}

function hashToken(token: string): string {
  return crypto.createHash('sha256').update(token).digest('hex');
}

export function createSession(res: Response): void {
  const token = crypto.randomBytes(32).toString('hex');
  const expiresAt = new Date(Date.now() + maxAgeMs).toISOString();
  db.prepare('INSERT INTO sessions (token_hash, expires_at, created_at) VALUES (?, ?, ?)').run(hashToken(token), expiresAt, now());
  res.cookie(COOKIE_NAME, token, {
    httpOnly: true,
    sameSite: 'lax',
    secure: process.env.NODE_ENV === 'production',
    maxAge: maxAgeMs,
    path: '/'
  });
}

export function revokeSession(req: Request, res: Response): void {
  const token = req.cookies?.[COOKIE_NAME] as string | undefined;
  if (token) db.prepare('DELETE FROM sessions WHERE token_hash = ?').run(hashToken(token));
  res.clearCookie(COOKIE_NAME, { httpOnly: true, sameSite: 'lax', secure: process.env.NODE_ENV === 'production', path: '/' });
}

export function isAuthenticated(req: Request): boolean {
  const token = req.cookies?.[COOKIE_NAME] as string | undefined;
  if (!token) return false;
  const row = db.prepare('SELECT expires_at FROM sessions WHERE token_hash = ?').get(hashToken(token)) as { expires_at: string } | undefined;
  if (!row) return false;
  if (new Date(row.expires_at).getTime() <= Date.now()) {
    db.prepare('DELETE FROM sessions WHERE token_hash = ?').run(hashToken(token));
    return false;
  }
  return true;
}

export function requireAuth(req: Request, res: Response, next: NextFunction): void {
  if (!isAuthenticated(req)) {
    res.status(401).json({ error: 'Authentication required.' });
    return;
  }
  next();
}

export function verifyAdminPassword(input: unknown): { ok: boolean; message?: string } {
  const password = typeof input === 'string' ? input : '';
  const configured = process.env.ADMIN_PASSWORD || '';
  if (configured) {
    const left = Buffer.from(password);
    const right = Buffer.from(configured);
    return left.length === right.length && crypto.timingSafeEqual(left, right)
      ? { ok: true }
      : { ok: false, message: 'Incorrect admin password.' };
  }
  const localOrigin = (process.env.CLIENT_ORIGIN || '').includes('localhost');
  const liveConfigurationPresent = Boolean(process.env.GOOGLE_CLIENT_ID || process.env.GROQ_API_KEY);
  if (process.env.NODE_ENV === 'production' && liveConfigurationPresent && !localOrigin && process.env.ALLOW_INSECURE_LOCAL_AUTH !== 'true') return { ok: false, message: 'Set ADMIN_PASSWORD before enabling production access.' };
  return password.trim().length > 0 ? { ok: true } : { ok: false, message: 'Enter any non-empty password for local development.' };
}

export const sessionCookieName = COOKIE_NAME;
export const sessionSecret = secret;
