import crypto from 'node:crypto';
import type { NextFunction, Request, Response } from 'express';

const COOKIE_NAME = 'chapter_one_session';
const maxAgeMs = 8 * 60 * 60 * 1000;

function secret(): string {
  return process.env.SESSION_SECRET || 'local-development-secret-change-me';
}

export function createSession(res: Response): void {
  const payload = `${Date.now()}.${crypto.randomBytes(18).toString('hex')}`;
  const token = `${payload}.${crypto.createHmac('sha256', secret()).update(payload).digest('hex')}`;
  res.cookie(COOKIE_NAME, token, {
    httpOnly: true,
    sameSite: 'lax',
    secure: process.env.NODE_ENV === 'production',
    maxAge: maxAgeMs,
    path: '/'
  });
}

export function revokeSession(req: Request, res: Response): void {
  res.clearCookie(COOKIE_NAME, { httpOnly: true, sameSite: 'lax', secure: process.env.NODE_ENV === 'production', path: '/' });
}

export function isAuthenticated(req: Request): boolean {
  const token = req.cookies?.[COOKIE_NAME] as string | undefined;
  if (!token) return false;
  const parts = token.split('.');
  if (parts.length !== 3) return false;
  const [createdAtStr, nonce, signature] = parts;
  const payload = `${createdAtStr}.${nonce}`;
  const expected = crypto.createHmac('sha256', secret()).update(payload).digest('hex');
  const left = Buffer.from(signature);
  const right = Buffer.from(expected);
  if (left.length !== right.length || !crypto.timingSafeEqual(left, right)) return false;
  const createdAt = Number(createdAtStr);
  return Number.isFinite(createdAt) && createdAt + maxAgeMs > Date.now();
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
