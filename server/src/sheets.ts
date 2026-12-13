import { google, sheets_v4 } from 'googleapis';
import { db, getSettings, now } from './db.js';

const sheetsScope = 'https://www.googleapis.com/auth/spreadsheets';
const tabs = {
  reviews: 'Reviews',
  history: 'Reply History',
  settings: 'Settings',
  logs: 'Sync Logs'
} as const;

const headers = {
  [tabs.reviews]: ['review_id', 'account_id', 'location_id', 'reviewer_name', 'reviewer_profile_photo', 'star_rating', 'review_text', 'review_create_time', 'review_update_time', 'owner_reply', 'reply_status', 'ai_generated_reply', 'last_synced_at', 'last_replied_at', 'error_message'],
  [tabs.history]: ['history_id', 'review_id', 'previous_reply', 'new_reply', 'action_type', 'action_status', 'performed_by', 'timestamp', 'error_message'],
  [tabs.settings]: ['setting_key', 'setting_value', 'updated_at'],
  [tabs.logs]: ['sync_id', 'sync_started_at', 'sync_completed_at', 'reviews_found', 'reviews_updated', 'errors', 'sync_status']
};

let hydratedAt = 0;
let schemaReadyAt = 0;

export function sheetsConfigured(): boolean {
  return Boolean(process.env.GOOGLE_SHEETS_SPREADSHEET_ID && process.env.GOOGLE_SERVICE_ACCOUNT_EMAIL && process.env.GOOGLE_SERVICE_ACCOUNT_PRIVATE_KEY);
}

function spreadsheetId(): string {
  if (!process.env.GOOGLE_SHEETS_SPREADSHEET_ID) throw new Error('GOOGLE_SHEETS_SPREADSHEET_ID is not configured.');
  return process.env.GOOGLE_SHEETS_SPREADSHEET_ID;
}

function sheetsClient(): sheets_v4.Sheets {
  if (!sheetsConfigured()) throw new Error('Google Sheets is not configured. Add the spreadsheet ID and service account credentials.');
  const privateKey = (process.env.GOOGLE_SERVICE_ACCOUNT_PRIVATE_KEY || '').replace(/\\n/g, '\n');
  const auth = new google.auth.JWT({ email: process.env.GOOGLE_SERVICE_ACCOUNT_EMAIL, key: privateKey, scopes: [sheetsScope] });
  return google.sheets({ version: 'v4', auth });
}

async function retry<T>(operation: () => Promise<T>, attempts = 4): Promise<T> {
  let lastError: unknown;
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    try { return await operation(); }
    catch (error) {
      lastError = error;
      const status = (error as { response?: { status?: number } })?.response?.status;
      if (status && ![408, 429, 500, 502, 503, 504].includes(status)) throw error;
      if (attempt < attempts - 1) await new Promise((resolve) => setTimeout(resolve, 250 * 2 ** attempt));
    }
  }
  throw lastError instanceof Error ? lastError : new Error('Google Sheets request failed.');
}

async function ensureSchema(): Promise<void> {
  if (!sheetsConfigured() || Date.now() - schemaReadyAt < 5 * 60_000) return;
  const client = sheetsClient();
  const metadata = await retry(() => client.spreadsheets.get({ spreadsheetId: spreadsheetId(), fields: 'sheets.properties' }));
  const existing = new Set((metadata.data.sheets || []).map((sheet) => sheet.properties?.title).filter(Boolean));
  const missing = Object.values(tabs).filter((tab) => !existing.has(tab));
  if (missing.length) {
    await retry(() => client.spreadsheets.batchUpdate({ spreadsheetId: spreadsheetId(), requestBody: { requests: missing.map((title) => ({ addSheet: { properties: { title } } })) } }));
  }
  for (const tab of Object.values(tabs)) {
    const existingValues = await retry(() => client.spreadsheets.values.get({ spreadsheetId: spreadsheetId(), range: `${tab}!A1:Z1` }));
    if (!existingValues.data.values?.[0]?.length) await retry(() => client.spreadsheets.values.update({ spreadsheetId: spreadsheetId(), range: `${tab}!A1`, valueInputOption: 'RAW', requestBody: { values: [headers[tab]] } }));
  }
  schemaReadyAt = Date.now();
}

async function readTab(tab: string): Promise<string[][]> {
  await ensureSchema();
  const response = await retry(() => sheetsClient().spreadsheets.values.get({ spreadsheetId: spreadsheetId(), range: `${tab}!A:Z` }));
  return (response.data.values || []) as string[][];
}

function rowToObject(row: string[], tabHeaders: string[]): Record<string, string> {
  return Object.fromEntries(tabHeaders.map((key, index) => [key, row[index] || '']));
}

function reviewRow(review: any): string[] {
  const generated = db.prepare('SELECT content FROM generated_replies WHERE review_id=? ORDER BY id DESC LIMIT 1').get(review.id) as { content?: string } | undefined;
  return [
    String(review.google_review_id || ''),
    String(review.google_account_id || ''),
    String(review.google_location_name || ''),
    String(review.reviewer_name || ''),
    String(review.reviewer_photo_url || ''),
    String(review.star_rating || ''),
    String(review.review_text || ''),
    String(review.review_created_at || ''),
    String(review.review_updated_at || ''),
    String(review.owner_reply_text || ''),
    String(review.reply_status || 'unanswered'),
    String(generated?.content || ''),
    String(review.updated_at || now()),
    String(review.owner_reply_updated_at || ''),
    String(review.error_message || '')
  ];
}

export async function upsertReviewsToSheets(reviews: any[]): Promise<void> {
  if (!sheetsConfigured() || !reviews.length) return;
  await ensureSchema();
  const rows = await readTab(tabs.reviews);
  const indexes = new Map<string, number>();
  rows.slice(1).forEach((row, index) => { if (row[0]) indexes.set(row[0], index + 2); });
  const updates: Array<{ range: string; values: string[][] }> = [];
  const inserts: string[][] = [];
  for (const review of reviews) {
    const values = reviewRow(review);
    const rowNumber = indexes.get(values[0]);
    if (rowNumber) updates.push({ range: `${tabs.reviews}!A${rowNumber}:O${rowNumber}`, values: [values] });
    else inserts.push(values);
  }
  const client = sheetsClient();
  if (updates.length) await retry(() => client.spreadsheets.values.batchUpdate({ spreadsheetId: spreadsheetId(), requestBody: { valueInputOption: 'RAW', data: updates } }));
  if (inserts.length) await retry(() => client.spreadsheets.values.append({ spreadsheetId: spreadsheetId(), range: `${tabs.reviews}!A:O`, valueInputOption: 'RAW', insertDataOption: 'INSERT_ROWS', requestBody: { values: inserts } }));
}

export async function appendReplyHistory(entry: { reviewId: string; previousReply?: string | null; newReply: string; actionType: string; actionStatus: string; performedBy?: string; errorMessage?: string | null }): Promise<void> {
  if (!sheetsConfigured()) return;
  await ensureSchema();
  await retry(() => sheetsClient().spreadsheets.values.append({ spreadsheetId: spreadsheetId(), range: `${tabs.history}!A:I`, valueInputOption: 'RAW', insertDataOption: 'INSERT_ROWS', requestBody: { values: [[cryptoId(), entry.reviewId, entry.previousReply || '', entry.newReply, entry.actionType, entry.actionStatus, entry.performedBy || 'admin', now(), entry.errorMessage || '']] } }));
}

export async function upsertSettingsToSheets(settings: Record<string, string>): Promise<void> {
  if (!sheetsConfigured()) return;
  await ensureSchema();
  const rows = await readTab(tabs.settings);
  const indexes = new Map<string, number>();
  rows.slice(1).forEach((row, index) => { if (row[0]) indexes.set(row[0], index + 2); });
  const updates: Array<{ range: string; values: string[][] }> = [];
  const inserts: string[][] = [];
  for (const [key, value] of Object.entries(settings)) {
    const line = [key, value, now()];
    const rowNumber = indexes.get(key);
    if (rowNumber) updates.push({ range: `${tabs.settings}!A${rowNumber}:C${rowNumber}`, values: [line] });
    else inserts.push(line);
  }
  const client = sheetsClient();
  if (updates.length) await retry(() => client.spreadsheets.values.batchUpdate({ spreadsheetId: spreadsheetId(), requestBody: { valueInputOption: 'RAW', data: updates } }));
  if (inserts.length) await retry(() => client.spreadsheets.values.append({ spreadsheetId: spreadsheetId(), range: `${tabs.settings}!A:C`, valueInputOption: 'RAW', insertDataOption: 'INSERT_ROWS', requestBody: { values: inserts } }));
}

export async function appendSyncLog(entry: { startedAt: string; completedAt?: string; found: number; updated: number; errors?: string; status: string }): Promise<void> {
  if (!sheetsConfigured()) return;
  await ensureSchema();
  await retry(() => sheetsClient().spreadsheets.values.append({ spreadsheetId: spreadsheetId(), range: `${tabs.logs}!A:G`, valueInputOption: 'RAW', insertDataOption: 'INSERT_ROWS', requestBody: { values: [[cryptoId(), entry.startedAt, entry.completedAt || now(), String(entry.found), String(entry.updated), entry.errors || '', entry.status]] } }));
}

export async function hydrateFromSheets(force = false): Promise<void> {
  if (!sheetsConfigured() || (!force && Date.now() - hydratedAt < 30_000)) return;
  await ensureSchema();
  const [reviewRows, settingRows] = await Promise.all([readTab(tabs.reviews), readTab(tabs.settings)]);
  db.prepare('DELETE FROM reviews WHERE is_fixture=1').run();
  const reviewInsert = db.prepare(`INSERT INTO reviews (google_review_id, google_location_name, reviewer_name, reviewer_photo_url, star_rating, review_text, review_created_at, review_updated_at, owner_reply_text, owner_reply_updated_at, owner_reply_state, sentiment, language, reply_status, is_fixture, imported_at, updated_at, error_message) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?, ?) ON CONFLICT(google_review_id) DO UPDATE SET google_location_name=excluded.google_location_name, reviewer_name=excluded.reviewer_name, reviewer_photo_url=excluded.reviewer_photo_url, star_rating=excluded.star_rating, review_text=excluded.review_text, review_created_at=excluded.review_created_at, review_updated_at=excluded.review_updated_at, owner_reply_text=excluded.owner_reply_text, owner_reply_updated_at=excluded.owner_reply_updated_at, sentiment=excluded.sentiment, language=excluded.language, reply_status=excluded.reply_status, updated_at=excluded.updated_at, error_message=excluded.error_message`);
  for (const row of reviewRows.slice(1)) {
    const item = rowToObject(row, headers[tabs.reviews]);
    if (!item.review_id) continue;
    const rating = Math.max(1, Math.min(5, Number(item.star_rating || 3)));
    const reply = item.owner_reply || null;
    reviewInsert.run(item.review_id, item.location_id || null, item.reviewer_name || null, item.reviewer_profile_photo || null, rating, item.review_text || '', item.review_create_time || now(), item.review_update_time || item.review_create_time || now(), reply, item.last_replied_at || null, reply ? 'APPROVED' : null, rating >= 4 ? 'positive' : rating <= 2 ? 'negative' : 'neutral', 'en', item.reply_status || (reply ? 'replied' : 'unanswered'), item.last_synced_at || now(), item.last_synced_at || now(), item.error_message || null);
    if (item.ai_generated_reply) {
      const localReview = db.prepare('SELECT id FROM reviews WHERE google_review_id=?').get(item.review_id) as { id?: number } | undefined;
      if (localReview?.id && !db.prepare('SELECT id FROM generated_replies WHERE review_id=? ORDER BY id DESC LIMIT 1').get(localReview.id)) {
        db.prepare('INSERT INTO generated_replies (review_id, content, model, word_count, status, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)').run(localReview.id, item.ai_generated_reply, 'sheets-hydrated', item.ai_generated_reply.trim().split(/\s+/).length, item.reply_status === 'approved' ? 'approved' : 'draft', item.last_synced_at || now(), item.last_synced_at || now());
      }
    }
  }
  for (const row of settingRows.slice(1)) {
    const item = rowToObject(row, headers[tabs.settings]);
    if (item.setting_key && item.setting_value !== undefined) db.prepare('INSERT INTO settings (key, value, updated_at) VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET value=excluded.value, updated_at=excluded.updated_at').run(item.setting_key, item.setting_value, item.updated_at || now());
  }
  if (process.env.GOOGLE_REFRESH_TOKEN && !db.prepare('SELECT id FROM google_accounts LIMIT 1').get()) {
    db.prepare('INSERT INTO google_accounts (google_account_name, email, scopes, status, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)').run('env:chapter-one-cafe', process.env.GOOGLE_ACCOUNT_EMAIL || null, 'https://www.googleapis.com/auth/business.manage', 'connected', now(), now());
  }
  const storedLocations = (() => { try { return JSON.parse((db.prepare('SELECT value FROM settings WHERE key=?').get('google_business_locations') as { value?: string } | undefined)?.value || '[]'); } catch { return []; } })() as Array<{ google_location_name: string; display_name: string; address?: string; is_selected?: number }>;
  if (storedLocations.length) {
    const account = db.prepare('SELECT id FROM google_accounts ORDER BY id LIMIT 1').get() as { id?: number } | undefined;
    const accountId = account?.id || 0;
    for (const location of storedLocations) {
      if (!accountId || !location.google_location_name) continue;
      db.prepare('INSERT INTO business_locations (google_account_id, google_location_name, display_name, address, is_selected, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?) ON CONFLICT(google_location_name) DO UPDATE SET display_name=excluded.display_name, address=excluded.address, is_selected=excluded.is_selected, updated_at=excluded.updated_at').run(accountId, location.google_location_name, location.display_name || location.google_location_name, location.address || null, location.is_selected ? 1 : 0, now(), now());
    }
  }
  hydratedAt = Date.now();
}

function cryptoId(): string {
  return `sheet-${Date.now()}-${Math.random().toString(36).slice(2, 9)}`;
}

export { tabs };
