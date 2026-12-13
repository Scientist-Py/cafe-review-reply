import { db, now } from './db.js';

const tabs = {
  reviews: 'Reviews',
  history: 'Reply History',
  settings: 'Settings',
  logs: 'Sync Logs'
} as const;

let hydratedAt = 0;

export function sheetsConfigured(): boolean {
  return Boolean(process.env.GOOGLE_APPS_SCRIPT_URL && process.env.GOOGLE_APPS_SCRIPT_SECRET);
}

function scriptUrl(): string {
  if (!process.env.GOOGLE_APPS_SCRIPT_URL) throw new Error('GOOGLE_APPS_SCRIPT_URL is not configured.');
  return process.env.GOOGLE_APPS_SCRIPT_URL;
}

async function request<T>(action: string, payload: Record<string, unknown> = {}, attempts = 4): Promise<T> {
  if (!sheetsConfigured()) throw new Error('Google Apps Script Sheets bridge is not configured.');
  let lastError: unknown;
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    try {
      const response = await fetch(scriptUrl(), {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action, secret: process.env.GOOGLE_APPS_SCRIPT_SECRET, ...payload })
      });
      const body = await response.json().catch(() => ({})) as { ok?: boolean; data?: T; error?: string };
      if (!response.ok || !body.ok) throw new Error(body.error || `Apps Script returned HTTP ${response.status}.`);
      return body.data as T;
    } catch (error) {
      lastError = error;
      if (attempt < attempts - 1) await new Promise((resolve) => setTimeout(resolve, 250 * 2 ** attempt));
    }
  }
  throw lastError instanceof Error ? lastError : new Error('Google Apps Script request failed.');
}

function reviewRow(review: any): Record<string, string> {
  const generated = db.prepare('SELECT content FROM generated_replies WHERE review_id=? ORDER BY id DESC LIMIT 1').get(review.id) as { content?: string } | undefined;
  return {
    review_id: String(review.google_review_id || ''),
    account_id: String(review.google_account_id || ''),
    location_id: String(review.google_location_name || ''),
    reviewer_name: String(review.reviewer_name || ''),
    reviewer_profile_photo: String(review.reviewer_photo_url || ''),
    star_rating: String(review.star_rating || ''),
    review_text: String(review.review_text || ''),
    review_create_time: String(review.review_created_at || ''),
    review_update_time: String(review.review_updated_at || ''),
    owner_reply: String(review.owner_reply_text || ''),
    reply_status: String(review.reply_status || 'unanswered'),
    ai_generated_reply: String(generated?.content || ''),
    last_synced_at: String(review.updated_at || now()),
    last_replied_at: String(review.owner_reply_updated_at || ''),
    error_message: String(review.error_message || '')
  };
}

export async function upsertReviewsToSheets(reviews: any[]): Promise<void> {
  if (!sheetsConfigured() || !reviews.length) return;
  await request('upsertReviews', { rows: reviews.map(reviewRow) });
}

export async function appendReplyHistory(entry: { reviewId: string; previousReply?: string | null; newReply: string; actionType: string; actionStatus: string; performedBy?: string; errorMessage?: string | null }): Promise<void> {
  if (!sheetsConfigured()) return;
  await request('appendReplyHistory', { row: {
    history_id: `history-${Date.now()}-${Math.random().toString(36).slice(2, 9)}`,
    review_id: entry.reviewId,
    previous_reply: entry.previousReply || '',
    new_reply: entry.newReply,
    action_type: entry.actionType,
    action_status: entry.actionStatus,
    performed_by: entry.performedBy || 'admin',
    timestamp: now(),
    error_message: entry.errorMessage || ''
  } });
}

export async function upsertSettingsToSheets(settings: Record<string, string>): Promise<void> {
  if (!sheetsConfigured()) return;
  await request('upsertSettings', { rows: Object.entries(settings).map(([setting_key, setting_value]) => ({ setting_key, setting_value, updated_at: now() })) });
}

export async function appendSyncLog(entry: { startedAt: string; completedAt?: string; found: number; updated: number; errors?: string; status: string }): Promise<void> {
  if (!sheetsConfigured()) return;
  await request('appendSyncLog', { row: {
    sync_id: `sync-${Date.now()}-${Math.random().toString(36).slice(2, 9)}`,
    sync_started_at: entry.startedAt,
    sync_completed_at: entry.completedAt || now(),
    reviews_found: String(entry.found),
    reviews_updated: String(entry.updated),
    errors: entry.errors || '',
    sync_status: entry.status
  } });
}

export async function hydrateFromSheets(force = false): Promise<void> {
  if (!sheetsConfigured() || (!force && Date.now() - hydratedAt < 30_000)) return;
  const data = await request<{ reviews?: Array<Record<string, string>>; settings?: Array<Record<string, string>> }>('readAll');
  const reviewRows = data.reviews || [];
  const settingRows = data.settings || [];
  db.prepare('DELETE FROM reviews WHERE is_fixture=1').run();
  if (process.env.GOOGLE_REFRESH_TOKEN && !db.prepare('SELECT id FROM google_accounts LIMIT 1').get()) {
    db.prepare('INSERT INTO google_accounts (google_account_name, email, scopes, status, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)').run('env:chapter-one-cafe', process.env.GOOGLE_ACCOUNT_EMAIL || null, 'https://www.googleapis.com/auth/business.manage', 'connected', now(), now());
  }
  const reviewInsert = db.prepare(`INSERT INTO reviews (google_review_id, google_location_name, reviewer_name, reviewer_photo_url, star_rating, review_text, review_created_at, review_updated_at, owner_reply_text, owner_reply_updated_at, owner_reply_state, sentiment, language, reply_status, is_fixture, imported_at, updated_at, error_message) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?, ?) ON CONFLICT(google_review_id) DO UPDATE SET google_location_name=excluded.google_location_name, reviewer_name=excluded.reviewer_name, reviewer_photo_url=excluded.reviewer_photo_url, star_rating=excluded.star_rating, review_text=excluded.review_text, review_created_at=excluded.review_created_at, review_updated_at=excluded.review_updated_at, owner_reply_text=excluded.owner_reply_text, owner_reply_updated_at=excluded.owner_reply_updated_at, sentiment=excluded.sentiment, language=excluded.language, reply_status=excluded.reply_status, updated_at=excluded.updated_at, error_message=excluded.error_message`);
  for (const item of reviewRows) {
    if (!item.review_id) continue;
    const rating = Math.max(1, Math.min(5, Number(item.star_rating || 3)));
    const reply = item.owner_reply || null;
    reviewInsert.run(item.review_id, item.location_id || null, item.reviewer_name || null, item.reviewer_profile_photo || null, rating, item.review_text || '', item.review_create_time || now(), item.review_update_time || item.review_create_time || now(), reply, item.last_replied_at || null, reply ? 'APPROVED' : null, rating >= 4 ? 'positive' : rating <= 2 ? 'negative' : 'neutral', 'en', item.reply_status || (reply ? 'replied' : 'unanswered'), item.last_synced_at || now(), item.last_synced_at || now(), item.error_message || null);
    if (item.ai_generated_reply) {
      const localReview = db.prepare('SELECT id FROM reviews WHERE google_review_id=?').get(item.review_id) as { id?: number } | undefined;
      if (localReview?.id && !db.prepare('SELECT id FROM generated_replies WHERE review_id=? ORDER BY id DESC LIMIT 1').get(localReview.id)) {
        db.prepare('INSERT INTO generated_replies (review_id, content, model, word_count, status, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)').run(localReview.id, item.ai_generated_reply, 'apps-script-hydrated', item.ai_generated_reply.trim().split(/\s+/).length, 'draft', item.last_synced_at || now(), item.last_synced_at || now());
      }
    }
  }
  for (const item of settingRows) {
    if (item.setting_key) db.prepare('INSERT INTO settings (key, value, updated_at) VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET value=excluded.value, updated_at=excluded.updated_at').run(item.setting_key, item.setting_value || '', item.updated_at || now());
  }
  const storedLocations = (() => { try { return JSON.parse((db.prepare('SELECT value FROM settings WHERE key=?').get('google_business_locations') as { value?: string } | undefined)?.value || '[]'); } catch { return []; } })() as Array<{ google_location_name: string; display_name: string; address?: string; is_selected?: number }>;
  const account = db.prepare('SELECT id FROM google_accounts ORDER BY id LIMIT 1').get() as { id?: number } | undefined;
  if (account?.id) for (const location of storedLocations) if (location.google_location_name) db.prepare('INSERT INTO business_locations (google_account_id, google_location_name, display_name, address, is_selected, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?) ON CONFLICT(google_location_name) DO UPDATE SET display_name=excluded.display_name, address=excluded.address, is_selected=excluded.is_selected, updated_at=excluded.updated_at').run(account.id, location.google_location_name, location.display_name || location.google_location_name, location.address || null, location.is_selected ? 1 : 0, now(), now());
  hydratedAt = Date.now();
}

export { tabs };
