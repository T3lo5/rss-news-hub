-- pub_date drives feed ordering; relevance_score drives ranking filter.
CREATE INDEX IF NOT EXISTS news_items_pub_date_idx ON news_items(pub_date);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS news_items_relevance_score_idx ON news_items(relevance_score);
