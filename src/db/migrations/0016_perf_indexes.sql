-- Performance indexes for common filters / retention pruning.
CREATE INDEX IF NOT EXISTS news_items_source_idx ON news_items(source);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS news_items_created_at_idx ON news_items(created_at);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS news_hashes_news_id_idx ON news_hashes(news_id);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS news_hashes_created_at_idx ON news_hashes(created_at);
