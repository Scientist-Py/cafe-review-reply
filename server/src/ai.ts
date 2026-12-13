import Groq from 'groq-sdk';
import { db, getSetting, now } from './db.js';

export type ReviewForAI = {
  id: number;
  reviewer_name?: string | null;
  star_rating: number;
  review_text: string;
  sentiment?: string;
  language?: string | null;
};

type GenerationResult = {
  content: string;
  model: string;
  inputTokens: number;
  outputTokens: number;
  source: 'groq' | 'local-preview';
};

function wordCount(value: string): number {
  return value.trim() ? value.trim().split(/\s+/).length : 0;
}

function localPreview(review: ReviewForAI, instruction?: string): string {
  const name = review.reviewer_name && !/^google user|anonymous$/i.test(review.reviewer_name) ? ` ${review.reviewer_name}` : '';
  if (instruction === 'shorten') return review.star_rating <= 2 ? 'We are sorry your experience fell short. Please reach out so we can understand what happened and improve.' : 'Thank you for visiting Chapter One Cafe. We are glad you enjoyed your time with us and hope to welcome you back soon.';
  if (review.star_rating >= 4) {
    const detail = review.review_text.trim() ? ' We especially appreciate you sharing what stood out in your visit.' : '';
    return `Thank you for the lovely review${name}. We are so glad Chapter One Cafe was part of a good moment for you.${detail} Your support means a great deal to our team, and we would be delighted to welcome you back for another relaxed visit soon.`;
  }
  if (review.star_rating === 3) return `Thank you for sharing your feedback${name}. We appreciate you giving Chapter One Cafe a try and have noted your comments. Your experience helps us see where we can improve, and we hope to welcome you back for a smoother, more enjoyable visit next time.`;
  return `We are sorry that your visit did not meet expectations${name}. Thank you for telling us about your experience. We would value the chance to understand what happened and improve, so please contact the cafe through our approved channel when convenient. We hope we can earn the opportunity to serve you better in the future.`;
}

function buildSystemPrompt(): string {
  return `You write owner replies for Chapter One Cafe, a premium but warm cafe in Baghpat, Uttar Pradesh, India. The brand tagline is "Where a new chapter begins." Sound human, specific and professional. Analyze the review's star rating, words, sentiment, language, and details about food, ambience, service, staff, price or cleanliness. Match English or natural Hinglish when appropriate. Use a reviewer's name only when it is present and non-anonymous. Never invent details, argue, blame, make excuses, promise unauthorized compensation, claim an issue is fixed without evidence, or ask the customer to change/remove a review. For negative reviews, acknowledge, apologize, address the issue, invite contact through an approved channel without inventing contact details, and remain respectful. Return only the final reply text, without quotation marks, headings, or analysis.`;
}

function buildUserPrompt(review: ReviewForAI, instruction?: string): string {
  const target = review.star_rating >= 4 ? '60-90 words' : review.star_rating <= 2 ? '70-110 words' : '50-80 words';
  return JSON.stringify({
    task: instruction ? `Revise the reply with this instruction: ${instruction}.` : 'Write a fresh owner reply.',
    targetLength: target,
    reviewerName: review.reviewer_name || null,
    starRating: review.star_rating,
    sentiment: review.sentiment || 'unknown',
    language: review.language || 'unknown',
    reviewText: review.review_text || '(No written text. Thank the customer based only on the rating and do not invent an experience.)'
  });
}

export async function generateReply(review: ReviewForAI, instruction?: string): Promise<GenerationResult> {
  const apiKey = process.env.GROQ_API_KEY;
  const model = getSetting('groq_model') || process.env.GROQ_MODEL || 'openai/gpt-oss-20b';
  if (!apiKey) {
    return { content: localPreview(review, instruction), model: 'local-preview', inputTokens: 0, outputTokens: 0, source: 'local-preview' };
  }

  const groq = new Groq({ apiKey });
  const response = await groq.chat.completions.create({
    model,
    temperature: Number(getSetting('groq_temperature') || 0.7),
    max_tokens: Number(getSetting('groq_max_tokens') || 240),
    messages: [
      { role: 'system', content: buildSystemPrompt() },
      { role: 'user', content: buildUserPrompt(review, instruction) }
    ]
  });
  const content = response.choices[0]?.message?.content?.trim();
  if (!content) throw new Error('Groq returned an empty response.');
  const inputTokens = response.usage?.prompt_tokens || 0;
  const outputTokens = response.usage?.completion_tokens || 0;
  db.prepare('INSERT INTO api_usage (provider, model, input_tokens, output_tokens, total_tokens, created_at) VALUES (?, ?, ?, ?, ?, ?)').run('groq', model, inputTokens, outputTokens, inputTokens + outputTokens, now());
  return { content, model, inputTokens, outputTokens, source: 'groq' };
}

export function countWords(value: string): number { return wordCount(value); }

export function isSensitiveComplaint(reviewText: string): boolean {
  return /(allerg|food poison|unsafe|harass|racist|fraud|scam|police|legal|lawyer|injur|sick|refund|stolen)/i.test(reviewText);
}

export async function testGroqConnection(): Promise<{ ok: boolean; message: string; model: string }> {
  if (!process.env.GROQ_API_KEY) return { ok: false, message: 'GROQ_API_KEY is not configured. Local preview generation remains available for fixtures.', model: getSetting('groq_model') || 'openai/gpt-oss-20b' };
  const model = getSetting('groq_model') || process.env.GROQ_MODEL || 'openai/gpt-oss-20b';
  const groq = new Groq({ apiKey: process.env.GROQ_API_KEY });
  await groq.chat.completions.create({ model, max_tokens: 8, messages: [{ role: 'user', content: 'Reply with the word OK.' }] });
  return { ok: true, message: 'Groq connection verified.', model };
}
