import { db, getSetting, logAutomation, now } from './db.js';
import { generateReply, isSensitiveComplaint } from './ai.js';
import { publishReply, syncReviews } from './google.js';

let timer: NodeJS.Timeout | undefined;
let running = false;

async function processAutomation(): Promise<void> {
  if (running || getSetting('automation_enabled') !== 'true' || getSetting('automation_paused') === 'true') return;
  running = true;
  try {
    const result = await syncReviews();
    const candidates = db.prepare(`SELECT * FROM reviews WHERE reply_status='unanswered' AND is_fixture=0 ORDER BY review_created_at DESC LIMIT ?`).all(Number(getSetting('batch_size') || 10)) as any[];
    for (const review of candidates) {
      if (isSensitiveComplaint(review.review_text) || (review.star_rating <= 2 && getSetting('negative_requires_approval') !== 'false')) {
        logAutomation('automation_review', 'approval_required', 'Negative or sensitive review held for approval.', review.id);
        continue;
      }
      const shouldPublish = review.star_rating >= 4 ? getSetting('auto_publish_positive') === 'true' : getSetting('auto_publish_neutral') === 'true';
      if (!shouldPublish) continue;
      const generated = await generateReply(review);
      const inserted = db.prepare('INSERT INTO generated_replies (review_id, content, model, word_count, status, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)').run(review.id, generated.content, generated.model, generated.content.trim().split(/\s+/).length, 'approved', now(), now());
      await publishReply(review, generated.content, Number(inserted.lastInsertRowid));
    }
    logAutomation('automation_cycle', 'success', `Automation checked ${result.count} synchronized reviews.`);
  } catch (error) {
    logAutomation('automation_cycle', 'failed', error instanceof Error ? error.message : 'Automation cycle failed');
  } finally {
    running = false;
  }
}

export function startScheduler(): void {
  const interval = Math.max(5, Number(getSetting('polling_interval_minutes') || 30)) * 60 * 1000;
  timer = setInterval(() => void processAutomation(), interval);
  timer.unref();
}

export function stopScheduler(): void { if (timer) clearInterval(timer); }
export function triggerAutomation(): Promise<void> { return processAutomation(); }
