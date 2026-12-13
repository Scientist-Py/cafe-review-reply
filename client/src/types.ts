export type Settings = Record<string, string>;

export type Review = {
  id: number;
  google_review_id: string;
  reviewer_name: string | null;
  reviewer_photo_url: string | null;
  star_rating: number;
  review_text: string;
  review_created_at: string;
  owner_reply_text: string | null;
  owner_reply_state: string | null;
  sentiment: 'positive' | 'neutral' | 'negative';
  reply_status: 'unanswered' | 'replied' | 'pending' | 'failed';
  is_fixture: boolean;
  latest_reply?: string | null;
  latest_reply_status?: string | null;
  sensitive?: boolean;
  has_owner_reply?: boolean;
};

export type GeneratedReply = { id: number; review_id: number; content: string; model: string | null; word_count: number; status: string; created_at: string; updated_at: string };
export type GoogleStatus = { configured: boolean; connected: boolean; account: { email?: string; status?: string } | null; selectedLocation: { id: number; display_name: string; address?: string } | null; apiAccess: string; scope?: string };
export type Dashboard = {
  stats: { total: number; average: number; unanswered: number; replied: number; pending: number; failed: number; generated: number; published: number; coverage: number };
  distribution: Array<{ rating: number; count: number }>;
  trend: Array<{ date: string; reviews: number; rating: number }>;
  recent: Review[];
  activity: Array<{ id: number; action: string; status: string; message: string; created_at: string; review_id?: number }>;
  google: GoogleStatus;
  settings: Settings;
};
