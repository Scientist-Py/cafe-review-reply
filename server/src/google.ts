import crypto from 'node:crypto';
import { google } from 'googleapis';
import { db, getSetting, logAutomation, now } from './db.js';
import { appendReplyHistory, appendSyncLog, sheetsConfigured, upsertReviewsToSheets, upsertSettingsToSheets } from './sheets.js';

const scope = 'https://www.googleapis.com/auth/business.manage';

type GoogleReview = {
  name?: string;
  reviewId?: string;
  reviewer?: { displayName?: string; profilePhotoUri?: string };
  starRating?: string | number;
  comment?: string;
  createTime?: string;
  updateTime?: string;
  reviewReply?: { comment?: string; updateTime?: string; reviewReplyState?: string; policyViolation?: string };
};

function encryptionKey(): Buffer {
  return crypto.createHash('sha256').update(process.env.SESSION_SECRET || 'local-development-secret-change-me').digest();
}

function encrypt(value: string): string {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', encryptionKey(), iv);
  const encrypted = Buffer.concat([cipher.update(value, 'utf8'), cipher.final()]);
  return `${iv.toString('base64')}.${cipher.getAuthTag().toString('base64')}.${encrypted.toString('base64')}`;
}

function decrypt(value: string): string {
  const [iv, tag, encrypted] = value.split('.').map((part) => Buffer.from(part, 'base64'));
  const decipher = crypto.createDecipheriv('aes-256-gcm', encryptionKey(), iv);
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(encrypted), decipher.final()]).toString('utf8');
}

function oauthClient() {
  if (!process.env.GOOGLE_CLIENT_ID || !process.env.GOOGLE_CLIENT_SECRET || !process.env.GOOGLE_REDIRECT_URI) {
    throw new Error('Google OAuth is not configured. Add GOOGLE_CLIENT_ID, GOOGLE_CLIENT_SECRET and GOOGLE_REDIRECT_URI.');
  }
  return new google.auth.OAuth2(process.env.GOOGLE_CLIENT_ID, process.env.GOOGLE_CLIENT_SECRET, process.env.GOOGLE_REDIRECT_URI);
}

function apiBase(): string { return process.env.GOOGLE_REVIEWS_API_BASE_URL || 'https://businessprofilereviews.googleapis.com/v1alpha'; }

export function googleConfigured(): boolean {
  return Boolean(process.env.GOOGLE_CLIENT_ID && process.env.GOOGLE_CLIENT_SECRET && process.env.GOOGLE_REDIRECT_URI);
}

export function buildGoogleAuthUrl(state: string): string {
  const client = oauthClient();
  return client.generateAuthUrl({ access_type: 'offline', prompt: 'consent', scope: [scope, 'https://www.googleapis.com/auth/userinfo.email'], state });
}

export function sealGoogleCookiePayload(refreshToken: string, email: string | null): string {
  return encrypt(JSON.stringify({ refreshToken, email }));
}

export function restoreGoogleAccountFromCookie(cookieValue: string | undefined): void {
  if (!cookieValue || process.env.GOOGLE_REFRESH_TOKEN) return;
  const existing = db.prepare('SELECT id, refresh_token_encrypted FROM google_accounts ORDER BY updated_at DESC LIMIT 1').get() as { id: number; refresh_token_encrypted?: string } | undefined;
  if (existing?.refresh_token_encrypted) return;
  try {
    const parsed = JSON.parse(decrypt(cookieValue)) as { refreshToken?: string; email?: string | null };
    if (!parsed?.refreshToken) return;
    const timestamp = now();
    if (existing?.id) {
      db.prepare('UPDATE google_accounts SET email=COALESCE(?, email), refresh_token_encrypted=?, status=?, updated_at=? WHERE id=?').run(parsed.email || null, encrypt(parsed.refreshToken), 'connected', timestamp, existing.id);
    } else {
      db.prepare('INSERT INTO google_accounts (google_account_name, email, refresh_token_encrypted, scopes, status, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)').run(`oauth:${parsed.email || 'connected'}`, parsed.email || null, encrypt(parsed.refreshToken), scope, 'connected', timestamp, timestamp);
    }
  } catch { /* Ignore invalid or expired cookie payloads. */ }
}

export async function finishGoogleOAuth(code: string): Promise<{ refreshToken: string | null; email: string | null; discoveryError?: string }> {
  const client = oauthClient();
  const { tokens } = await client.getToken(code);
  client.setCredentials(tokens);
  let profileId = '';
  let profileEmail: string | null = null;
  try {
    const oauth2 = google.oauth2({ version: 'v2', auth: client });
    const profile = await oauth2.userinfo.get();
    profileId = profile.data.id || '';
    profileEmail = profile.data.email || null;
  } catch { /* Proceed even if userinfo scope was omitted or unavailable. */ }
  const accountName = `oauth:${profileId || profileEmail || 'connected'}`;
  const timestamp = now();
  const existing = db.prepare('SELECT id, refresh_token_encrypted FROM google_accounts WHERE google_account_name = ?').get(accountName) as { id: number; refresh_token_encrypted?: string } | undefined;
  let accountId = existing?.id;
  if (accountId) {
    db.prepare('UPDATE google_accounts SET email=COALESCE(?, email), access_token_encrypted=?, refresh_token_encrypted=COALESCE(?, refresh_token_encrypted), token_expiry=?, scopes=?, status=?, updated_at=? WHERE id=?').run(profileEmail, tokens.access_token ? encrypt(tokens.access_token) : null, tokens.refresh_token ? encrypt(tokens.refresh_token) : null, tokens.expiry_date ? new Date(tokens.expiry_date).toISOString() : null, (tokens.scope || scope), 'connected', timestamp, accountId);
  } else {
    const result = db.prepare('INSERT INTO google_accounts (google_account_name, email, access_token_encrypted, refresh_token_encrypted, token_expiry, scopes, status, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)').run(accountName, profileEmail, tokens.access_token ? encrypt(tokens.access_token) : null, tokens.refresh_token ? encrypt(tokens.refresh_token) : null, tokens.expiry_date ? new Date(tokens.expiry_date).toISOString() : null, (tokens.scope || scope), 'connected', timestamp, timestamp);
    accountId = Number(result.lastInsertRowid);
  }
  const effectiveRefreshToken = tokens.refresh_token || (existing?.refresh_token_encrypted ? decrypt(existing.refresh_token_encrypted) : null);
  let discoveryError: string | undefined;
  try {
    await discoverLocations(accountId);
  } catch (error) {
    discoveryError = error instanceof Error ? error.message : 'Unable to discover Business Profile locations.';
  }
  return { refreshToken: effectiveRefreshToken, email: profileEmail, discoveryError };
}

export function ensureConfiguredAccount(): any {
  let account = db.prepare('SELECT * FROM google_accounts ORDER BY updated_at DESC LIMIT 1').get() as any;
  if (!account && process.env.GOOGLE_REFRESH_TOKEN) {
    const timestamp = now();
    const result = db.prepare('INSERT INTO google_accounts (google_account_name, email, refresh_token_encrypted, scopes, status, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)').run('env:chapter-one-cafe', process.env.GOOGLE_ACCOUNT_EMAIL || null, encrypt(process.env.GOOGLE_REFRESH_TOKEN), scope, 'connected', timestamp, timestamp);
    account = db.prepare('SELECT * FROM google_accounts WHERE id=?').get(result.lastInsertRowid) as any;
  }
  if (!account) throw new Error('Connect a Google account before using Business Profile features.');
  return account;
}

async function getAccount(): Promise<any> { return ensureConfiguredAccount(); }

async function accessToken(account: any): Promise<string> {
  let token = account.access_token_encrypted ? decrypt(account.access_token_encrypted) : '';
  const expired = !account.token_expiry || new Date(account.token_expiry).getTime() <= Date.now() + 60_000;
  const configuredRefreshToken = process.env.GOOGLE_REFRESH_TOKEN || (account.refresh_token_encrypted ? decrypt(account.refresh_token_encrypted) : '');
  if (expired && configuredRefreshToken) {
    const client = oauthClient();
    client.setCredentials({ refresh_token: configuredRefreshToken });
    const response = await client.getAccessToken();
    token = response.token || token;
    const expiry = client.credentials.expiry_date ? new Date(client.credentials.expiry_date).toISOString() : account.token_expiry;
    db.prepare('UPDATE google_accounts SET access_token_encrypted=?, token_expiry=?, status=?, updated_at=? WHERE id=?').run(token ? encrypt(token) : null, expiry, 'connected', now(), account.id);
  }
  if (!token) throw new Error('Google access token is unavailable. Reconnect Google.');
  return token;
}

async function googleFetch(url: string, init: RequestInit = {}, retry = true): Promise<any> {
  const account = await getAccount();
  const token = await accessToken(account);
  const response = await fetch(url, { ...init, headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json', ...(init.headers || {}) } });
  if (response.status === 401 && retry && (account.refresh_token_encrypted || process.env.GOOGLE_REFRESH_TOKEN)) {
    db.prepare('UPDATE google_accounts SET token_expiry=? WHERE id=?').run(new Date(0).toISOString(), account.id);
    return googleFetch(url, init, false);
  }
  const text = await response.text();
  let body: any = {};
  try { body = text ? JSON.parse(text) : {}; } catch { body = { raw: text }; }
  if (!response.ok) {
    const detail = body?.error?.message || body?.error?.status || response.statusText || 'Google API request failed';
    throw new Error(`Google API ${response.status}: ${detail}`);
  }
  return body;
}

export async function discoverLocations(accountId: number): Promise<void> {
  const account = db.prepare('SELECT * FROM google_accounts WHERE id=?').get(accountId) as any;
  const token = await accessToken(account);
  const accountResponse = await fetch('https://mybusinessaccountmanagement.googleapis.com/v1/accounts', { headers: { Authorization: `Bearer ${token}` } });
  const accountBody = await accountResponse.json() as any;
  if (!accountResponse.ok) throw new Error(`Google account discovery failed: ${accountBody?.error?.message || accountResponse.statusText}`);
  const accounts = accountBody.accounts || [];
  const discovered: Array<{ google_location_name: string; display_name: string; address: string | null; is_selected: number }> = [];
  const insert = db.prepare('INSERT INTO business_locations (google_account_id, google_location_name, display_name, address, is_selected, created_at, updated_at) VALUES (?, ?, ?, ?, 0, ?, ?) ON CONFLICT(google_location_name) DO UPDATE SET display_name=excluded.display_name, address=excluded.address, updated_at=excluded.updated_at');
  for (const businessAccount of accounts) {
    const locationsUrl = `https://mybusinessbusinessinformation.googleapis.com/v1/${businessAccount.name}/locations?readMask=name,title,storefrontAddress&pageSize=100`;
    const response = await fetch(locationsUrl, { headers: { Authorization: `Bearer ${token}` } });
    const body = await response.json() as any;
    if (!response.ok) throw new Error(`Google location discovery failed: ${body?.error?.message || response.statusText}`);
    for (const location of body.locations || []) {
      const address = location.storefrontAddress?.addressLines?.join(', ') || location.storefrontAddress?.locality || null;
      insert.run(accountId, location.name, location.title || location.name, address, now(), now());
      discovered.push({ google_location_name: location.name, display_name: location.title || location.name, address, is_selected: 0 });
    }
  }
  if (discovered.length && sheetsConfigured()) {
    db.prepare('INSERT INTO settings (key, value, updated_at) VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET value=excluded.value, updated_at=excluded.updated_at').run('google_business_locations', JSON.stringify(discovered), now());
    await upsertSettingsToSheets({ google_business_locations: JSON.stringify(discovered) });
  }
}

function ratingNumber(value: string | number | undefined): number {
  if (typeof value === 'number') return value;
  return ({ ONE: 1, TWO: 2, THREE: 3, FOUR: 4, FIVE: 5 } as Record<string, number>)[value || ''] || 3;
}

function sentimentFor(rating: number): string { return rating >= 4 ? 'positive' : rating <= 2 ? 'negative' : 'neutral'; }

function upsertReview(review: GoogleReview, locationName: string): void {
  const googleId = review.reviewId || review.name?.split('/').pop();
  if (!googleId) return;
  const rating = ratingNumber(review.starRating);
  const ownerReply = review.reviewReply?.comment || null;
  const state = review.reviewReply?.reviewReplyState || null;
  const timestamp = now();
  db.prepare(`INSERT INTO reviews (google_review_id, google_location_name, reviewer_name, reviewer_photo_url, star_rating, review_text, review_created_at, review_updated_at, owner_reply_text, owner_reply_updated_at, owner_reply_state, sentiment, language, reply_status, is_fixture, imported_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?)
    ON CONFLICT(google_review_id) DO UPDATE SET google_location_name=excluded.google_location_name, reviewer_name=excluded.reviewer_name, reviewer_photo_url=excluded.reviewer_photo_url, star_rating=excluded.star_rating, review_text=excluded.review_text, review_created_at=excluded.review_created_at, review_updated_at=excluded.review_updated_at, owner_reply_text=excluded.owner_reply_text, owner_reply_updated_at=excluded.owner_reply_updated_at, owner_reply_state=excluded.owner_reply_state, sentiment=excluded.sentiment, language=excluded.language, reply_status=excluded.reply_status, updated_at=excluded.updated_at`).run(
      googleId, locationName, review.reviewer?.displayName || null, review.reviewer?.profilePhotoUri || null, rating, review.comment || '', review.createTime || timestamp, review.updateTime || review.createTime || timestamp, ownerReply, review.reviewReply?.updateTime || null, state, sentimentFor(rating), 'en', ownerReply ? (state === 'PENDING' ? 'pending' : state === 'REJECTED' ? 'failed' : 'replied') : 'unanswered', timestamp, timestamp
    );
}

export async function syncReviews(): Promise<{ count: number; total: number }> {
  const location = db.prepare('SELECT * FROM business_locations WHERE is_selected=1 LIMIT 1').get() as any;
  if (!location) throw new Error('Select a Business Profile location before syncing reviews.');
  const job = db.prepare('INSERT INTO review_sync_jobs (job_type, status, started_at) VALUES (?, ?, ?)').run('historical', 'running', now());
  let pageToken = '';
  let count = 0;
  let total = 0;
  const startedAt = now();
  try {
    do {
      const params = new URLSearchParams({ pageSize: '50', orderBy: 'updateTime desc' });
      if (pageToken) params.set('pageToken', pageToken);
      const body = await googleFetch(`${apiBase()}/${location.google_location_name}/reviews?${params.toString()}`);
      total = Number(body.totalSize || total);
      for (const review of (body.reviews || []) as GoogleReview[]) { upsertReview(review, location.google_location_name); count += 1; }
      pageToken = body.nextPageToken || '';
      db.prepare('UPDATE review_sync_jobs SET page_token=?, processed_count=?, total_count=? WHERE id=?').run(pageToken || null, count, total, job.lastInsertRowid);
    } while (pageToken);
    db.prepare('UPDATE review_sync_jobs SET status=?, finished_at=?, processed_count=?, total_count=? WHERE id=?').run('completed', now(), count, total, job.lastInsertRowid);
    const syncedRows = db.prepare('SELECT * FROM reviews WHERE is_fixture=0 ORDER BY review_created_at DESC').all() as any[];
    if (sheetsConfigured()) {
      await upsertReviewsToSheets(syncedRows);
      await appendSyncLog({ startedAt, completedAt: now(), found: total, updated: count, status: 'completed' });
    }
    logAutomation('review_sync', 'success', `Synchronized ${count} reviews from Google`, undefined, { total });
    return { count, total };
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Google synchronization failed';
    db.prepare('UPDATE review_sync_jobs SET status=?, finished_at=?, error_message=? WHERE id=?').run('failed', now(), message, job.lastInsertRowid);
    if (sheetsConfigured()) await appendSyncLog({ startedAt, completedAt: now(), found: total, updated: count, errors: message, status: 'failed' }).catch(() => undefined);
    logAutomation('review_sync', 'failed', message);
    throw error;
  }
}

export async function publishReply(review: any, content: string, generatedReplyId?: number): Promise<{ state: string; message: string }> {
  if (review.is_fixture) throw new Error('Test fixtures are local only and cannot be published to Google.');
  if (!review.google_location_name) throw new Error('This review has no Google location resource.');
  const endpoint = `${apiBase()}/${review.google_location_name}/reviews/${review.google_review_id}/reply`;
  const attemptedAt = now();
  const previousReply = review.owner_reply_text || '';
  const inserted = db.prepare('INSERT INTO published_replies (review_id, generated_reply_id, google_reply_text, verification_state, attempted_at) VALUES (?, ?, ?, ?, ?)').run(review.id, generatedReplyId || null, content, 'pending', attemptedAt);
  try {
    await googleFetch(endpoint, { method: 'PATCH', body: JSON.stringify({ comment: content }) });
    const verified = await googleFetch(endpoint.replace('/reply', ''));
    const reply = verified.reviewReply;
    const state = reply?.reviewReplyState || 'PENDING';
    const normalized = state === 'APPROVED' ? 'approved' : state === 'REJECTED' ? 'rejected' : 'pending';
    db.prepare('UPDATE published_replies SET verification_state=?, google_state=?, verified_at=?, error_message=? WHERE id=?').run(normalized, state, now(), state === 'REJECTED' ? (reply?.policyViolation || 'Google moderation rejected this reply.') : null, inserted.lastInsertRowid);
    db.prepare('UPDATE reviews SET owner_reply_text=?, owner_reply_updated_at=?, owner_reply_state=?, reply_status=?, updated_at=? WHERE id=?').run(reply?.comment || content, reply?.updateTime || now(), state, normalized === 'approved' ? 'replied' : normalized === 'rejected' ? 'failed' : 'pending', now(), review.id);
    let projectionWarning = '';
    if (sheetsConfigured()) {
      try {
        await upsertReviewsToSheets([db.prepare('SELECT * FROM reviews WHERE id=?').get(review.id)]);
        await appendReplyHistory({ reviewId: review.google_review_id, previousReply, newReply: content, actionType: previousReply ? 'update_reply' : 'publish_reply', actionStatus: normalized, performedBy: 'admin' });
      } catch (sheetError) {
        projectionWarning = ` Google is ${normalized}, but Sheets projection needs a retry: ${sheetError instanceof Error ? sheetError.message : 'unknown Sheets error'}`;
        logAutomation('sheets_projection', 'failed', projectionWarning, review.id);
      }
    }
    logAutomation('publish_reply', normalized, `Google reply verification state: ${state}`, review.id);
    return { state: normalized, message: `Reply submitted and verified as ${state}.${projectionWarning}` };
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Reply publication failed';
    db.prepare('UPDATE published_replies SET verification_state=?, error_message=? WHERE id=?').run('failed', message, inserted.lastInsertRowid);
    db.prepare('UPDATE reviews SET reply_status=?, error_message=?, updated_at=? WHERE id=?').run('failed', message, now(), review.id);
    if (sheetsConfigured()) await upsertReviewsToSheets([db.prepare('SELECT * FROM reviews WHERE id=?').get(review.id)]).catch(() => undefined);
    logAutomation('publish_reply', 'failed', message, review.id);
    throw error;
  }
}

export function getGoogleStatus(): any {
  const account = db.prepare('SELECT id, email, status, scopes, token_expiry, updated_at FROM google_accounts ORDER BY updated_at DESC LIMIT 1').get() as any;
  const location = db.prepare('SELECT id, google_location_name, display_name, address, is_selected FROM business_locations WHERE is_selected=1 LIMIT 1').get() as any;
  return {
    configured: googleConfigured(),
    connected: Boolean((account && account.status === 'connected') || process.env.GOOGLE_REFRESH_TOKEN),
    account: account || null,
    selectedLocation: location || null,
    apiAccess: googleConfigured() ? 'not_verified' : 'not_configured',
    scope
  };
}

export function listLocations(): any[] { return db.prepare('SELECT id, google_location_name, display_name, address, is_selected FROM business_locations ORDER BY display_name').all() as any[]; }

export function selectLocation(id: number): void {
  const transaction = db.transaction(() => {
    db.prepare('UPDATE business_locations SET is_selected=0, updated_at=?').run(now());
    db.prepare('UPDATE business_locations SET is_selected=1, updated_at=? WHERE id=?').run(now(), id);
  });
  transaction();
}

export function disconnectGoogle(): void {
  db.transaction(() => {
    db.prepare('DELETE FROM business_locations').run();
    db.prepare('DELETE FROM google_accounts').run();
  })();
}

export function placesConfigured(): boolean {
  return Boolean(process.env.GOOGLE_PLACES_API_KEY);
}

type PlacesReview = {
  name?: string;
  rating?: number;
  text?: { text?: string; languageCode?: string };
  originalText?: { text?: string; languageCode?: string };
  authorAttribution?: { displayName?: string; photoUri?: string };
  publishTime?: string;
};

export async function syncPlacesReviews(customQuery?: string): Promise<{ count: number; placeName: string; placeId: string }> {
  const apiKey = process.env.GOOGLE_PLACES_API_KEY;
  if (!apiKey) throw new Error('GOOGLE_PLACES_API_KEY is not configured. Add a Google Places API (New) key or use "+ Add review" to import reviews manually.');
  const storedPlaceId = (getSetting('google_place_id') || process.env.GOOGLE_PLACE_ID || '').trim();
  const query = (customQuery || getSetting('google_places_query') || 'Chapter One Cafe, Baghpat, Uttar Pradesh').trim();
  const startedAt = now();
  let place: { id?: string; displayName?: { text?: string }; formattedAddress?: string; reviews?: PlacesReview[] } | undefined;

  if (storedPlaceId && !customQuery) {
    const response = await fetch(`https://places.googleapis.com/v1/places/${encodeURIComponent(storedPlaceId)}`, {
      headers: { 'X-Goog-Api-Key': apiKey, 'X-Goog-FieldMask': 'id,displayName,formattedAddress,reviews' }
    });
    const body = await response.json().catch(() => ({})) as any;
    if (!response.ok) throw new Error(`Google Places API ${response.status}: ${body?.error?.message || response.statusText}`);
    place = body;
  } else {
    const response = await fetch('https://places.googleapis.com/v1/places:searchText', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Goog-Api-Key': apiKey,
        'X-Goog-FieldMask': 'places.id,places.displayName,places.formattedAddress,places.reviews'
      },
      body: JSON.stringify({ textQuery: query, maxResultCount: 1 })
    });
    const body = await response.json().catch(() => ({})) as any;
    if (!response.ok) throw new Error(`Google Places API ${response.status}: ${body?.error?.message || response.statusText}`);
    place = body?.places?.[0];
  }

  if (!place?.id) throw new Error(`No Google Place found for "${query}". Try entering the exact Place ID in Settings.`);
  const placeName = place.displayName?.text || query;
  const reviews = Array.isArray(place.reviews) ? place.reviews : [];
  const timestamp = now();
  const upsert = db.prepare(`INSERT INTO reviews (google_review_id, google_location_name, reviewer_name, reviewer_photo_url, star_rating, review_text, review_created_at, review_updated_at, sentiment, language, reply_status, is_fixture, imported_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'unanswered', 0, ?, ?)
    ON CONFLICT(google_review_id) DO UPDATE SET reviewer_name=excluded.reviewer_name, reviewer_photo_url=excluded.reviewer_photo_url, star_rating=excluded.star_rating, review_text=excluded.review_text, review_created_at=excluded.review_created_at, sentiment=excluded.sentiment, language=excluded.language, updated_at=excluded.updated_at`);

  for (const item of reviews) {
    const rating = Math.max(1, Math.min(5, Math.round(Number(item.rating || 5))));
    const reviewer = item.authorAttribution?.displayName || 'Google user';
    const text = item.originalText?.text || item.text?.text || '';
    const lang = item.originalText?.languageCode || item.text?.languageCode || 'en';
    const createdAt = item.publishTime || timestamp;
    const rawSuffix = item.name?.split('/').pop() || crypto.createHash('sha1').update(`${reviewer}|${createdAt}|${rating}|${text}`).digest('hex').slice(0, 16);
    upsert.run(`places:${rawSuffix}`, `places:${place.id}`, reviewer, item.authorAttribution?.photoUri || null, rating, text, createdAt, createdAt, sentimentFor(rating), lang, timestamp, timestamp);
  }

  db.prepare('INSERT INTO settings (key, value, updated_at) VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET value=excluded.value, updated_at=excluded.updated_at').run('google_place_id', place.id, timestamp);
  db.prepare('INSERT INTO settings (key, value, updated_at) VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET value=excluded.value, updated_at=excluded.updated_at').run('google_places_query', query, timestamp);
  if (sheetsConfigured()) {
    const syncedRows = db.prepare('SELECT * FROM reviews WHERE is_fixture=0 ORDER BY review_created_at DESC').all() as any[];
    await upsertReviewsToSheets(syncedRows);
    await upsertSettingsToSheets({ google_place_id: place.id, google_places_query: query });
    await appendSyncLog({ startedAt, completedAt: now(), found: reviews.length, updated: reviews.length, status: 'completed' });
  }
  logAutomation('places_sync', 'success', `Synced ${reviews.length} latest reviews for ${placeName} via Places API.`);
  return { count: reviews.length, placeName, placeId: place.id };
}
