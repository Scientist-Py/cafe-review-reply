import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import initSqlJs, { type Database as SqlJsDatabase } from 'sql.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const projectRoot = path.resolve(here, '..', '..');
const configuredPath = process.env.DATABASE_PATH || '.data/chapter-one.db';
const databasePath = path.isAbsolute(configuredPath) ? configuredPath : path.resolve(projectRoot, configuredPath);
const filesystemPersistence = process.env.VERCEL !== '1';

if (filesystemPersistence) fs.mkdirSync(path.dirname(databasePath), { recursive: true });

class SqliteStore {
  private database: SqlJsDatabase;
  private transactionDepth = 0;

  constructor(database: SqlJsDatabase) { this.database = database; }

  private persist(): void {
    if (this.transactionDepth > 0 || !filesystemPersistence) return;
    fs.writeFileSync(databasePath, Buffer.from(this.database.export()));
  }

  exec(sql: string): void { this.database.run(sql); this.persist(); }
  pragma(_sql: string): void { /* SQL.js is a file-backed SQLite build; pragma tuning is not required here. */ }

  prepare(sql: string) {
    const store = this;
    return {
      run(...params: any[]) {
        const statement = store.database.prepare(sql);
        statement.bind(params);
        statement.step();
        const changes = store.database.getRowsModified();
        statement.free();
        const lastInsertRowid = Number((store.database.exec('SELECT last_insert_rowid() AS id')[0]?.values[0]?.[0]) || 0);
        store.persist();
        return { changes, lastInsertRowid };
      },
      get(...params: any[]) {
        const statement = store.database.prepare(sql);
        statement.bind(params);
        const row = statement.step() ? statement.getAsObject() : undefined;
        statement.free();
        return row;
      },
      all(...params: any[]) {
        const statement = store.database.prepare(sql);
        statement.bind(params);
        const rows: Record<string, unknown>[] = [];
        while (statement.step()) rows.push(statement.getAsObject());
        statement.free();
        return rows;
      }
    };
  }

  transaction<T>(callback: () => T): () => T {
    const store = this;
    return () => {
      store.transactionDepth += 1;
      store.database.run('BEGIN');
      try {
        const result = callback();
        store.database.run('COMMIT');
        store.transactionDepth -= 1;
        store.persist();
        return result;
      } catch (error) {
        store.database.run('ROLLBACK');
        store.transactionDepth -= 1;
        throw error;
      }
    };
  }
}

const SQL = await initSqlJs({ locateFile: (file) => {
  const candidates = [path.resolve(process.cwd(), 'node_modules', 'sql.js', 'dist', file), path.resolve(projectRoot, 'node_modules', 'sql.js', 'dist', file)];
  return candidates.find((candidate) => fs.existsSync(candidate)) || candidates[0];
} });
const fileBytes = filesystemPersistence && fs.existsSync(databasePath) ? new Uint8Array(fs.readFileSync(databasePath)) : undefined;
export const db = new SqliteStore(new SQL.Database(fileBytes));
db.pragma('foreign_keys = ON');

db.exec(`
  CREATE TABLE IF NOT EXISTS schema_migrations (
    version INTEGER PRIMARY KEY,
    applied_at TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS settings (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS google_accounts (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    google_account_name TEXT UNIQUE NOT NULL,
    email TEXT,
    access_token_encrypted TEXT,
    refresh_token_encrypted TEXT,
    token_expiry TEXT,
    scopes TEXT,
    status TEXT NOT NULL DEFAULT 'disconnected',
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS business_locations (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    google_account_id INTEGER NOT NULL REFERENCES google_accounts(id) ON DELETE CASCADE,
    google_location_name TEXT UNIQUE NOT NULL,
    display_name TEXT NOT NULL,
    address TEXT,
    is_selected INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS review_sync_jobs (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    job_type TEXT NOT NULL,
    status TEXT NOT NULL,
    page_token TEXT,
    processed_count INTEGER NOT NULL DEFAULT 0,
    total_count INTEGER,
    error_message TEXT,
    started_at TEXT NOT NULL,
    finished_at TEXT
  );

  CREATE TABLE IF NOT EXISTS reviews (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    google_review_id TEXT UNIQUE NOT NULL,
    google_location_name TEXT,
    reviewer_name TEXT,
    reviewer_photo_url TEXT,
    star_rating INTEGER NOT NULL CHECK (star_rating BETWEEN 1 AND 5),
    review_text TEXT NOT NULL DEFAULT '',
    review_created_at TEXT NOT NULL,
    review_updated_at TEXT,
    owner_reply_text TEXT,
    owner_reply_updated_at TEXT,
    owner_reply_state TEXT,
    sentiment TEXT NOT NULL DEFAULT 'neutral',
    language TEXT,
    reply_status TEXT NOT NULL DEFAULT 'unanswered',
    error_message TEXT,
    is_fixture INTEGER NOT NULL DEFAULT 0,
    imported_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS generated_replies (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    review_id INTEGER NOT NULL REFERENCES reviews(id) ON DELETE CASCADE,
    content TEXT NOT NULL,
    model TEXT,
    word_count INTEGER NOT NULL DEFAULT 0,
    status TEXT NOT NULL DEFAULT 'draft',
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS published_replies (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    review_id INTEGER NOT NULL REFERENCES reviews(id) ON DELETE CASCADE,
    generated_reply_id INTEGER REFERENCES generated_replies(id) ON DELETE SET NULL,
    google_reply_text TEXT NOT NULL,
    verification_state TEXT NOT NULL DEFAULT 'pending',
    google_state TEXT,
    attempted_at TEXT NOT NULL,
    verified_at TEXT,
    error_message TEXT
  );

  CREATE TABLE IF NOT EXISTS automation_logs (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    action TEXT NOT NULL,
    review_id INTEGER REFERENCES reviews(id) ON DELETE SET NULL,
    status TEXT NOT NULL,
    message TEXT NOT NULL,
    metadata_json TEXT,
    created_at TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS api_usage (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    provider TEXT NOT NULL,
    model TEXT,
    input_tokens INTEGER NOT NULL DEFAULT 0,
    output_tokens INTEGER NOT NULL DEFAULT 0,
    total_tokens INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS audit_logs (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    action TEXT NOT NULL,
    actor TEXT NOT NULL,
    target_type TEXT,
    target_id TEXT,
    metadata_json TEXT,
    created_at TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS sessions (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    token_hash TEXT UNIQUE NOT NULL,
    expires_at TEXT NOT NULL,
    created_at TEXT NOT NULL
  );
`);

try { db.exec('ALTER TABLE reviews ADD COLUMN error_message TEXT'); } catch { /* Existing local database already has the column. */ }

const now = () => new Date().toISOString();

const defaultSettings: Record<string, string> = {
  brand_description: 'Chapter One Cafe is a premium, warm and welcoming cafe in Baghpat, Uttar Pradesh.',
  tone: 'Warm, polished and genuinely personal',
  languages: 'English, Hinglish',
  reply_length: 'balanced',
  use_reviewer_name: 'true',
  automation_enabled: 'false',
  automation_paused: 'false',
  polling_interval_minutes: '30',
  auto_publish_positive: 'false',
  auto_publish_neutral: 'false',
  negative_requires_approval: 'true',
  batch_size: '10',
  test_mode: 'true',
  groq_model: process.env.GROQ_MODEL || 'openai/gpt-oss-20b',
  groq_temperature: '0.7',
  groq_max_tokens: '240',
  google_place_id: process.env.GOOGLE_PLACE_ID || '',
  google_places_query: 'Chapter One Cafe, Baghpat, Uttar Pradesh'
};

const insertSetting = db.prepare('INSERT OR IGNORE INTO settings (key, value, updated_at) VALUES (?, ?, ?)');
for (const [key, value] of Object.entries(defaultSettings)) insertSetting.run(key, value, now());

function seedDemoData() {
  if (!filesystemPersistence || process.env.SEED_DEMO_DATA === 'false') return;
  const existing = db.prepare('SELECT COUNT(*) as count FROM reviews WHERE is_fixture = 1').get() as { count: number };
  if (existing.count > 0) return;

  const fixtures = [
    { id: 'fixture-001', name: 'Ananya Sharma', rating: 5, text: 'The cold coffee was excellent and the staff made our evening feel special. Such a calm ambience for a catch-up.', date: '2026-12-08T12:30:00.000Z', sentiment: 'positive', language: 'en' },
    { id: 'fixture-002', name: 'Rohit Verma', rating: 4, text: 'Lovely cafe with good pasta and very polite service. Parking was a little difficult, but we enjoyed the visit.', date: '2026-12-07T09:10:00.000Z', sentiment: 'positive', language: 'en' },
    { id: 'fixture-003', name: 'Mehak', rating: 3, text: 'Food was okay. The ambience is nice, but the wait time could be improved.', date: '2026-12-05T15:00:00.000Z', sentiment: 'neutral', language: 'en' },
    { id: 'fixture-004', name: 'Google user', rating: 2, text: 'We waited a long time for our order and the table was not clean when we arrived. Disappointing experience.', date: '2026-12-03T17:20:00.000Z', sentiment: 'negative', language: 'en' },
    { id: 'fixture-005', name: 'Priya Singh', rating: 5, text: 'Great place! Will come again.', date: '2026-12-01T11:45:00.000Z', sentiment: 'positive', language: 'en', reply: 'Thank you for visiting Chapter One Cafe, Priya! We are so glad you had a great time. We will be happy to welcome you back whenever you are in the mood for another relaxed visit.' },
    { id: 'fixture-006', name: 'Aman', rating: 5, text: '', date: '2026-11-29T10:05:00.000Z', sentiment: 'positive', language: 'unknown' }
  ];
  const insert = db.prepare(`INSERT INTO reviews (google_review_id, google_location_name, reviewer_name, star_rating, review_text, review_created_at, sentiment, language, owner_reply_text, owner_reply_updated_at, owner_reply_state, reply_status, is_fixture, imported_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?)`);
  const transaction = db.transaction(() => {
    for (const item of fixtures) {
      const hasReply = Boolean(item.reply);
      insert.run(item.id, null, item.name, item.rating, item.text, item.date, item.sentiment, item.language, item.reply || null, hasReply ? item.date : null, hasReply ? 'APPROVED' : null, hasReply ? 'replied' : 'unanswered', now(), now());
    }
    db.prepare(`INSERT INTO automation_logs (action, status, message, metadata_json, created_at) VALUES ('fixture_seed', 'info', 'Loaded clearly labeled local test fixtures', ?, ?)`).run(JSON.stringify({ count: fixtures.length }), now());
  });
  transaction();
}

seedDemoData();

export function getSetting(key: string): string | undefined {
  const row = db.prepare('SELECT value FROM settings WHERE key = ?').get(key) as { value?: string } | undefined;
  return row?.value;
}

export function setSetting(key: string, value: string): void {
  db.prepare('INSERT INTO settings (key, value, updated_at) VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET value=excluded.value, updated_at=excluded.updated_at').run(key, value, now());
}

export function getSettings(): Record<string, string> {
  const rows = db.prepare('SELECT key, value FROM settings').all() as Array<{ key: string; value: string }>;
  return Object.fromEntries(rows.map((row) => [row.key, row.value]));
}

export function logAutomation(action: string, status: string, message: string, reviewId?: number, metadata?: unknown): void {
  db.prepare('INSERT INTO automation_logs (action, review_id, status, message, metadata_json, created_at) VALUES (?, ?, ?, ?, ?, ?)').run(action, reviewId ?? null, status, message, metadata ? JSON.stringify(metadata) : null, now());
}

export function audit(action: string, actor: string, targetType?: string, targetId?: string, metadata?: unknown): void {
  db.prepare('INSERT INTO audit_logs (action, actor, target_type, target_id, metadata_json, created_at) VALUES (?, ?, ?, ?, ?, ?)').run(action, actor, targetType ?? null, targetId ?? null, metadata ? JSON.stringify(metadata) : null, now());
}

export { now, databasePath };
