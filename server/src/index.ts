import 'dotenv/config';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import express, { type Request, type Response } from 'express';
import cors from 'cors';
import helmet from 'helmet';
import compression from 'compression';
import cookieParser from 'cookie-parser';
import rateLimit from 'express-rate-limit';
import { db, getSetting, getSettings, setSetting, audit, logAutomation } from './db.js';
import { countWords, generateReply, isSensitiveComplaint, testGroqConnection } from './ai.js';
import { buildGoogleAuthUrl, disconnectGoogle, discoverLocations, ensureConfiguredAccount, finishGoogleOAuth, getGoogleStatus, listLocations, placesConfigured, publishReply, restoreGoogleAccountFromCookie, sealGoogleCookiePayload, selectLocation, syncPlacesReviews, syncReviews } from './google.js';
import { createSession, isAuthenticated, requireAuth, revokeSession, verifyAdminPassword } from './security.js';
import { startScheduler, triggerAutomation } from './scheduler.js';
import { appendReplyHistory, hydrateFromSheets, sheetsConfigured, upsertReviewsToSheets, upsertSettingsToSheets } from './sheets.js';

const app = express();
const port = Number(process.env.PORT || 4000);
const clientOrigin = process.env.CLIENT_ORIGIN || 'http://localhost:5173';
const here = path.dirname(fileURLToPath(import.meta.url));
const clientDist = path.resolve(here, '..', '..', 'client', 'dist');

app.set('trust proxy', 1);
app.use(helmet({ contentSecurityPolicy: false }));
app.use(compression());
app.use(cors({ origin: clientOrigin, credentials: true }));
app.use(cookieParser());
app.use(express.json({ limit: '256kb' }));
app.use('/api', rateLimit({ windowMs: 60_000, limit: 120, standardHeaders: true, legacyHeaders: false }));

function safeError(error: unknown): string { return error instanceof Error ? error.message : 'Unexpected server error'; }
function parseId(value: string): number { const id = Number(value); if (!Number.isInteger(id) || id < 1) throw new Error('Invalid review id.'); return id; }
function positiveInt(value: unknown, message = 'Expected a positive integer.'): number { const parsed = Number(value); if (!Number.isInteger(parsed) || parsed < 1) throw new Error(message); return parsed; }
function requiredText(value: unknown, message = 'Text is required.'): string { if (typeof value !== 'string' || !value.trim()) throw new Error(message); const text = value.trim(); if (text.length > 1200) throw new Error('Text is too long.'); return text; }
function publicReview(row: any): any {
  if (!row) return null;
  return { ...row, is_fixture: Boolean(row.is_fixture), has_owner_reply: Boolean(row.owner_reply_text), sensitive: isSensitiveComplaint(row.review_text || '') };
}
function findReview(id: number): any {
  return db.prepare('SELECT * FROM reviews WHERE id=?').get(id) as any;
}
function latestDraft(id: number): any {
  return db.prepare('SELECT * FROM generated_replies WHERE review_id=? ORDER BY updated_at DESC, id DESC LIMIT 1').get(id) as any;
}

app.get('/api/health', (_req, res) => res.json({ ok: true, service: 'chapter-one-review-manager', time: new Date().toISOString() }));

app.get('/api/auth/session', (req, res) => res.json({ authenticated: isAuthenticated(req), localMode: process.env.NODE_ENV !== 'production', requiresPassword: Boolean(process.env.ADMIN_PASSWORD) }));
app.post('/api/auth/login', (req, res) => {
  const result = verifyAdminPassword(req.body?.password);
  if (!result.ok) { res.status(401).json({ error: result.message }); return; }
  createSession(res);
  audit('login', 'admin');
  res.json({ authenticated: true });
});
app.post('/api/auth/logout', (req, res) => { revokeSession(req, res); res.json({ ok: true }); });

app.get('/api/cron/sync', async (req, res) => {
  const expected = process.env.CRON_SECRET;
  const received = req.headers.authorization?.replace(/^Bearer\s+/i, '') || req.headers['x-cron-secret'];
  if (!expected || received !== expected) { res.status(401).json({ error: 'Invalid cron authorization.' }); return; }
  try {
    await hydrateFromSheets(true);
    const result = await syncReviews();
    res.json({ ok: true, ...result });
  } catch (error) { res.status(500).json({ error: safeError(error) }); }
});

app.use('/api', requireAuth);
app.use('/api', (req, _res, next) => {
  restoreGoogleAccountFromCookie(req.cookies?.chapter_one_google);
  hydrateFromSheets().then(() => next()).catch(next);
});

app.get('/api/dashboard', (_req, res) => {
  const stats = db.prepare(`SELECT COUNT(*) as total, ROUND(AVG(star_rating), 1) as average, SUM(CASE WHEN reply_status='unanswered' THEN 1 ELSE 0 END) as unanswered, SUM(CASE WHEN reply_status='replied' THEN 1 ELSE 0 END) as replied, SUM(CASE WHEN reply_status='pending' THEN 1 ELSE 0 END) as pending, SUM(CASE WHEN reply_status='failed' THEN 1 ELSE 0 END) as failed FROM reviews`).get() as any;
  const generated = db.prepare('SELECT COUNT(*) as count FROM generated_replies').get() as any;
  const published = db.prepare("SELECT COUNT(*) as count FROM published_replies WHERE verification_state='approved'").get() as any;
  const distribution = db.prepare('SELECT star_rating as rating, COUNT(*) as count FROM reviews GROUP BY star_rating ORDER BY star_rating DESC').all() as any[];
  const trend = db.prepare(`SELECT substr(review_created_at, 1, 10) as date, COUNT(*) as reviews, ROUND(AVG(star_rating), 1) as rating FROM reviews WHERE review_created_at >= date('now', '-29 day') GROUP BY substr(review_created_at, 1, 10) ORDER BY date`).all() as any[];
  const recent = db.prepare(`SELECT r.*, g.content as latest_reply, g.status as latest_reply_status FROM reviews r LEFT JOIN generated_replies g ON g.id=(SELECT id FROM generated_replies WHERE review_id=r.id ORDER BY id DESC LIMIT 1) ORDER BY r.review_created_at DESC LIMIT 6`).all().map(publicReview);
  const activity = db.prepare('SELECT id, action, status, message, created_at, review_id FROM automation_logs ORDER BY id DESC LIMIT 8').all();
  const total = Number(stats.total || 0);
  res.json({ stats: { total: total, average: Number(stats.average || 0), unanswered: Number(stats.unanswered || 0), replied: Number(stats.replied || 0), pending: Number(stats.pending || 0), failed: Number(stats.failed || 0), generated: Number(generated.count || 0), published: Number(published.count || 0), coverage: total ? Math.round((Number(stats.replied || 0) / total) * 100) : 0 }, distribution, trend, recent, activity, google: getGoogleStatus(), settings: getSettings() });
});

app.get('/api/activity', (_req, res) => res.json({ activity: db.prepare('SELECT * FROM automation_logs ORDER BY id DESC LIMIT 50').all() }));

app.get('/api/reviews', (req, res) => {
  const query = typeof req.query.search === 'string' ? req.query.search.trim() : '';
  const status = typeof req.query.status === 'string' ? req.query.status : 'all';
  const rating = typeof req.query.rating === 'string' ? Number(req.query.rating) : 0;
  const sentiment = typeof req.query.sentiment === 'string' ? req.query.sentiment : 'all';
  const sort = req.query.sort === 'oldest' ? 'ASC' : 'DESC';
  const page = Math.max(1, Number(req.query.page || 1));
  const pageSize = Math.min(50, Math.max(1, Number(req.query.pageSize || 20)));
  const where: string[] = ['1=1'];
  const params: Array<string | number> = [];
  if (query) { where.push('(LOWER(reviewer_name) LIKE ? OR LOWER(review_text) LIKE ?)'); params.push(`%${query.toLowerCase()}%`, `%${query.toLowerCase()}%`); }
  if (rating >= 1 && rating <= 5) { where.push('star_rating = ?'); params.push(rating); }
  if (['positive', 'neutral', 'negative'].includes(sentiment)) { where.push('sentiment = ?'); params.push(sentiment); }
  if (status === 'unanswered') where.push("reply_status='unanswered'");
  if (status === 'replied') where.push("reply_status='replied'");
  if (status === 'negative') where.push("sentiment='negative'");
  if (status === 'pending') where.push("reply_status='pending'");
  if (status === 'failed') where.push("reply_status='failed'");
  const base = `FROM reviews WHERE ${where.join(' AND ')}`;
  const totalRow = db.prepare(`SELECT COUNT(*) as count ${base}`).get(...params) as any;
  const rows = db.prepare(`SELECT reviews.*, (SELECT content FROM generated_replies WHERE review_id=reviews.id ORDER BY id DESC LIMIT 1) as latest_reply, (SELECT status FROM generated_replies WHERE review_id=reviews.id ORDER BY id DESC LIMIT 1) as latest_reply_status ${base} ORDER BY review_created_at ${sort}, id ${sort} LIMIT ? OFFSET ?`).all(...params, pageSize, (page - 1) * pageSize).map(publicReview);
  res.json({ reviews: rows, total: Number(totalRow.count || 0), page, pageSize });
});

app.get('/api/reviews/:id', (req, res) => {
  const review = findReview(parseId(req.params.id));
  if (!review) { res.status(404).json({ error: 'Review not found.' }); return; }
  const generated = db.prepare('SELECT * FROM generated_replies WHERE review_id=? ORDER BY id DESC').all(review.id);
  const published = db.prepare('SELECT * FROM published_replies WHERE review_id=? ORDER BY id DESC').all(review.id);
  res.json({ review: publicReview(review), generated, published });
});

app.post('/api/reviews/:id/generate', async (req, res) => {
  try {
    const id = parseId(req.params.id);
    const review = findReview(id);
    if (!review) { res.status(404).json({ error: 'Review not found.' }); return; }
    const instruction = typeof req.body?.instruction === 'string' ? req.body.instruction.slice(0, 200) : undefined;
    const generated = await generateReply(review, instruction);
    const timestamp = new Date().toISOString();
    const result = db.prepare('INSERT INTO generated_replies (review_id, content, model, word_count, status, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)').run(id, generated.content, generated.model, countWords(generated.content), 'draft', timestamp, timestamp);
    if (sheetsConfigured()) await upsertReviewsToSheets([findReview(id)]);
    logAutomation('generate_reply', 'success', generated.source === 'groq' ? 'Generated with Groq.' : 'Generated with local preview; configure GROQ_API_KEY for live AI.', id, { model: generated.model, source: generated.source });
    audit('generate_reply', 'admin', 'review', String(id), { model: generated.model });
    res.json({ reply: { id: Number(result.lastInsertRowid), content: generated.content, model: generated.model, word_count: countWords(generated.content), status: 'draft', source: generated.source } });
  } catch (error) { res.status(400).json({ error: safeError(error) }); }
});

app.post('/api/reviews/:id/save-reply', async (req, res) => {
  try {
    const id = parseId(req.params.id);
    const content = requiredText(req.body?.content);
    if (!findReview(id)) { res.status(404).json({ error: 'Review not found.' }); return; }
    const replyId = req.body?.replyId ? Number(req.body.replyId) : 0;
    if (replyId) db.prepare('UPDATE generated_replies SET content=?, word_count=?, status=?, updated_at=? WHERE id=? AND review_id=?').run(content, countWords(content), 'draft', new Date().toISOString(), replyId, id);
    else db.prepare('INSERT INTO generated_replies (review_id, content, model, word_count, status, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)').run(id, content, 'manual-edit', countWords(content), 'draft', new Date().toISOString(), new Date().toISOString());
    const saved = latestDraft(id);
    if (sheetsConfigured()) await upsertReviewsToSheets([findReview(id)]);
    logAutomation('save_reply', 'success', 'Reply draft saved.', id);
    res.json({ reply: saved });
  } catch (error) { res.status(400).json({ error: safeError(error) }); }
});

app.post('/api/reviews/:id/approve', async (req, res) => {
  try {
    const id = parseId(req.params.id);
    const replyId = positiveInt(req.body?.replyId);
    const changed = db.prepare("UPDATE generated_replies SET status='approved', updated_at=? WHERE id=? AND review_id=?").run(new Date().toISOString(), replyId, id);
    if (!changed.changes) { res.status(404).json({ error: 'Draft not found for this review.' }); return; }
    if (sheetsConfigured()) await upsertReviewsToSheets([findReview(id)]);
    audit('approve_reply', 'admin', 'review', String(id), { replyId });
    res.json({ ok: true, reply: db.prepare('SELECT * FROM generated_replies WHERE id=?').get(replyId) });
  } catch (error) { res.status(400).json({ error: safeError(error) }); }
});

app.post('/api/reviews/:id/publish', async (req, res) => {
  try {
    const id = parseId(req.params.id);
    const review = findReview(id);
    if (!review) { res.status(404).json({ error: 'Review not found.' }); return; }
    const replyId = positiveInt(req.body?.replyId);
    const reply = db.prepare('SELECT * FROM generated_replies WHERE id=? AND review_id=?').get(replyId, id) as any;
    if (!reply) { res.status(404).json({ error: 'Save a reply draft before publishing.' }); return; }
    if (req.body?.content && req.body.content !== reply.content) { res.status(409).json({ error: 'The edited response is not saved yet. Save the final version before publishing.' }); return; }
    if (reply.status !== 'approved') { res.status(409).json({ error: 'Approve this saved response before publishing.' }); return; }
    const result = await publishReply(review, reply.content, reply.id);
    audit('publish_reply', 'admin', 'review', String(id), { replyId, state: result.state });
    res.json({ ok: true, ...result, review: publicReview(findReview(id)) });
  } catch (error) { res.status(400).json({ error: safeError(error) }); }
});

app.post('/api/reviews/batch/generate', async (req, res) => {
  try {
    if (!Array.isArray(req.body?.reviewIds) || req.body.reviewIds.length < 1 || req.body.reviewIds.length > 50) throw new Error('Select between 1 and 50 reviews.');
    const ids = req.body.reviewIds.map((value: unknown) => positiveInt(value, 'Each review id must be a positive integer.'));
    const results: any[] = [];
    for (const id of ids) {
      const review = findReview(id);
      if (!review) { results.push({ id, ok: false, error: 'Not found' }); continue; }
      try {
        const generated = await generateReply(review);
        const timestamp = new Date().toISOString();
        const inserted = db.prepare('INSERT INTO generated_replies (review_id, content, model, word_count, status, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)').run(id, generated.content, generated.model, countWords(generated.content), 'draft', timestamp, timestamp);
        if (sheetsConfigured()) await upsertReviewsToSheets([findReview(id)]);
        results.push({ id, ok: true, replyId: Number(inserted.lastInsertRowid), source: generated.source });
      } catch (error) { results.push({ id, ok: false, error: safeError(error) }); }
    }
    logAutomation('batch_generate', 'success', `Generated ${results.filter((item) => item.ok).length} of ${ids.length} selected replies.`);
    res.json({ results });
  } catch (error) { res.status(400).json({ error: safeError(error) }); }
});

app.post('/api/reviews/sync', async (_req, res) => {
  try { const result = await syncReviews(); res.json({ ok: true, ...result }); }
  catch (error) { res.status(400).json({ error: safeError(error) }); }
});

app.post('/api/reviews/sync-places', async (req, res) => {
  try {
    const query = typeof req.body?.query === 'string' && req.body.query.trim() ? req.body.query.trim().slice(0, 160) : undefined;
    const result = await syncPlacesReviews(query);
    res.json({ ok: true, ...result });
  } catch (error) { res.status(400).json({ error: safeError(error) }); }
});

app.post('/api/reviews/manual', async (req, res) => {
  try {
    const starRating = Number(req.body?.starRating);
    if (!Number.isInteger(starRating) || starRating < 1 || starRating > 5) throw new Error('Star rating must be between 1 and 5.');
    const reviewerName = typeof req.body?.reviewerName === 'string' && req.body.reviewerName.trim() ? req.body.reviewerName.trim().slice(0, 100) : 'Google user';
    const reviewText = typeof req.body?.reviewText === 'string' ? req.body.reviewText.trim().slice(0, 1200) : '';
    const timestamp = new Date().toISOString();
    const reviewDate = typeof req.body?.reviewDate === 'string' && !Number.isNaN(Date.parse(req.body.reviewDate)) ? new Date(req.body.reviewDate).toISOString() : timestamp;
    const sentiment = starRating >= 4 ? 'positive' : starRating <= 2 ? 'negative' : 'neutral';
    const googleReviewId = `manual-${Date.now()}-${crypto.randomBytes(4).toString('hex')}`;
    const inserted = db.prepare(`INSERT INTO reviews (google_review_id, google_location_name, reviewer_name, star_rating, review_text, review_created_at, review_updated_at, sentiment, language, reply_status, is_fixture, imported_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'en', 'unanswered', 0, ?, ?)`)
      .run(googleReviewId, 'manual:chapter-one-cafe', reviewerName, starRating, reviewText, reviewDate, reviewDate, sentiment, timestamp, timestamp);
    const created = findReview(Number(inserted.lastInsertRowid));
    if (sheetsConfigured()) await upsertReviewsToSheets([created]);
    logAutomation('manual_review_add', 'success', `Added review from ${reviewerName} (${starRating}★).`, created.id);
    audit('manual_review_add', 'admin', 'review', String(created.id));
    res.json({ ok: true, review: publicReview(created) });
  } catch (error) { res.status(400).json({ error: safeError(error) }); }
});

app.post('/api/reviews/:id/mark-replied', async (req, res) => {
  try {
    const id = parseId(req.params.id);
    const review = findReview(id);
    if (!review) { res.status(404).json({ error: 'Review not found.' }); return; }
    if (review.is_fixture) throw new Error('Test fixtures are local demo records and cannot be marked replied.');
    const content = requiredText(req.body?.content, 'Write or generate the reply you posted before marking as replied.');
    const timestamp = new Date().toISOString();
    const previousReply = review.owner_reply_text || '';
    const replyId = req.body?.replyId ? Number(req.body.replyId) : 0;
    let savedReplyId = replyId;
    if (replyId) {
      db.prepare('UPDATE generated_replies SET content=?, word_count=?, status=?, updated_at=? WHERE id=? AND review_id=?').run(content, countWords(content), 'approved', timestamp, replyId, id);
    } else {
      const insertedReply = db.prepare('INSERT INTO generated_replies (review_id, content, model, word_count, status, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)').run(id, content, 'manual-post', countWords(content), 'approved', timestamp, timestamp);
      savedReplyId = Number(insertedReply.lastInsertRowid);
    }
    db.prepare('INSERT INTO published_replies (review_id, generated_reply_id, google_reply_text, verification_state, google_state, attempted_at, verified_at) VALUES (?, ?, ?, ?, ?, ?, ?)').run(id, savedReplyId || null, content, 'approved', 'MANUAL', timestamp, timestamp);
    db.prepare('UPDATE reviews SET owner_reply_text=?, owner_reply_updated_at=?, owner_reply_state=?, reply_status=?, error_message=NULL, updated_at=? WHERE id=?').run(content, timestamp, 'MANUAL', 'replied', timestamp, id);
    if (sheetsConfigured()) {
      await upsertReviewsToSheets([findReview(id)]);
      await appendReplyHistory({ reviewId: review.google_review_id, previousReply, newReply: content, actionType: 'manual_publish', actionStatus: 'approved', performedBy: 'admin' });
    }
    logAutomation('mark_replied', 'success', 'Marked reply as posted manually on Google.', id);
    audit('mark_replied', 'admin', 'review', String(id), { replyId: savedReplyId });
    res.json({ ok: true, review: publicReview(findReview(id)) });
  } catch (error) { res.status(400).json({ error: safeError(error) }); }
});

app.get('/api/settings', (_req, res) => res.json({ settings: getSettings(), google: getGoogleStatus(), locations: listLocations(), groqConfigured: Boolean(process.env.GROQ_API_KEY), placesConfigured: placesConfigured() }));
app.patch('/api/settings', async (req, res) => {
  const allowed = ['brand_description', 'tone', 'languages', 'reply_length', 'use_reviewer_name', 'polling_interval_minutes', 'auto_publish_positive', 'auto_publish_neutral', 'negative_requires_approval', 'batch_size', 'test_mode', 'groq_model', 'groq_temperature', 'groq_max_tokens', 'google_place_id', 'google_places_query'];
  const updates = req.body && typeof req.body === 'object' ? req.body : {};
  for (const key of allowed) if (typeof updates[key] === 'string') setSetting(key, updates[key]);
  audit('settings_update', 'admin', 'settings');
  if (sheetsConfigured()) await upsertSettingsToSheets(getSettings());
  res.json({ settings: getSettings() });
});
app.post('/api/settings/groq/test', async (_req, res) => { try { res.json(await testGroqConnection()); } catch (error) { res.status(400).json({ ok: false, error: safeError(error) }); } });

app.get('/api/google/status', (_req, res) => res.json({ google: getGoogleStatus(), locations: listLocations() }));
app.get('/api/google/connect', (req, res) => {
  try {
    const state = crypto.randomBytes(24).toString('hex');
    res.cookie('google_oauth_state', state, { httpOnly: true, sameSite: 'lax', secure: process.env.NODE_ENV === 'production', maxAge: 10 * 60 * 1000, path: '/' });
    res.json({ url: buildGoogleAuthUrl(state) });
  } catch (error) { res.status(400).json({ error: safeError(error) }); }
});
app.get('/api/google/callback', async (req, res) => {
  const expected = req.cookies?.google_oauth_state;
  const received = typeof req.query.state === 'string' ? req.query.state : '';
  try {
    if (typeof req.query.error === 'string') throw new Error(`Google denied authorization: ${req.query.error}`);
    if (!expected || expected !== received) throw new Error('Google OAuth state validation failed.');
    if (typeof req.query.code !== 'string') throw new Error('Google did not return an authorization code.');
    const result = await finishGoogleOAuth(req.query.code);
    res.clearCookie('google_oauth_state', { path: '/' });
    if (result.refreshToken) {
      res.cookie('chapter_one_google', sealGoogleCookiePayload(result.refreshToken, result.email), {
        httpOnly: true,
        sameSite: 'lax',
        secure: process.env.NODE_ENV === 'production',
        maxAge: 30 * 24 * 60 * 60 * 1000,
        path: '/'
      });
    }
    const warning = result.discoveryError ? `&google_warning=${encodeURIComponent(result.discoveryError.slice(0, 180))}` : '';
    res.redirect(`${clientOrigin}/settings?google=connected${warning}`);
  } catch (error) {
    console.error('Google OAuth callback error:', error);
    res.redirect(`${clientOrigin}/settings?google_error=${encodeURIComponent(safeError(error).slice(0, 180))}`);
  }
});
app.get('/api/google/locations', (_req, res) => res.json({ locations: listLocations() }));
app.post('/api/google/discover', async (_req, res) => {
  try {
    const account = ensureConfiguredAccount();
    await discoverLocations(account.id);
    res.json({ locations: listLocations() });
  } catch (error) { res.status(400).json({ error: safeError(error) }); }
});
app.post('/api/google/select-location', async (req, res) => {
  try {
    const id = positiveInt(req.body?.id);
    selectLocation(id);
    if (sheetsConfigured()) {
      const selected = db.prepare('SELECT google_location_name, display_name, address FROM business_locations WHERE id=?').get(id) as any;
      const locations = db.prepare('SELECT google_location_name, display_name, address, is_selected FROM business_locations ORDER BY display_name').all() as any[];
      await upsertSettingsToSheets({ google_selected_location: selected?.google_location_name || '', google_business_locations: JSON.stringify(locations) });
    }
    res.json({ google: getGoogleStatus(), locations: listLocations() });
  }
  catch (error) { res.status(400).json({ error: safeError(error) }); }
});
app.post('/api/google/disconnect', async (_req, res) => { disconnectGoogle(); res.clearCookie('chapter_one_google', { path: '/' }); if (sheetsConfigured()) await upsertSettingsToSheets({ google_selected_location: '', google_business_locations: '[]' }); audit('google_disconnect', 'admin'); res.json({ google: getGoogleStatus(), locations: [] }); });

app.post('/api/automation/toggle', async (req, res) => {
  try {
    if (typeof req.body?.enabled !== 'boolean') throw new Error('Automation enabled must be true or false.');
    const enabled = req.body.enabled;
    if (enabled && req.body?.confirmed !== true) { res.status(400).json({ error: 'Explicit confirmation is required before enabling automated posting.' }); return; }
    setSetting('automation_enabled', String(enabled));
    if (enabled) setSetting('automation_paused', 'false');
    logAutomation('automation_toggle', 'success', enabled ? 'Automation enabled by admin.' : 'Automation disabled by admin.');
    audit('automation_toggle', 'admin', 'automation', undefined, { enabled });
    if (enabled) void triggerAutomation();
    res.json({ settings: getSettings() });
  } catch (error) { res.status(400).json({ error: safeError(error) }); }
});
app.post('/api/automation/pause', (req, res) => {
  const paused = req.body?.paused !== false;
  setSetting('automation_paused', String(paused));
  logAutomation('automation_pause', 'success', paused ? 'All automation paused.' : 'Automation resumed.');
  res.json({ settings: getSettings() });
});
app.post('/api/automation/run', async (_req, res) => { await triggerAutomation(); res.json({ ok: true, settings: getSettings() }); });

app.use('/api', (_req, res) => res.status(404).json({ error: 'API route not found.' }));
app.use(express.static(clientDist));
app.get('/*splat', (_req: Request, res: Response) => res.sendFile(path.join(clientDist, 'index.html')));
app.use((error: unknown, _req: Request, res: Response, _next: unknown) => { console.error(error); res.status(500).json({ error: 'Internal server error.' }); });

export { app };

if (process.env.VERCEL !== '1') {
  app.listen(port, () => {
    console.log(`Chapter One Review Manager API listening on http://localhost:${port}`);
    startScheduler();
  });
}

