import { eq, sql } from 'drizzle-orm';
import { getDb, schema } from '../index.js';

export class FeedCacheRepository {
  private get db() {
    return getDb();
  }

  async get(feedId: string): Promise<schema.FeedCache | undefined> {
    const result = await this.db
      .select()
      .from(schema.feedCache)
      .where(eq(schema.feedCache.feedId, feedId))
      .limit(1);
    return result[0];
  }

  async set(
    feedId: string,
    etag: string | null,
    lastModified: string | null,
    contentHash?: string | null
  ): Promise<void> {
    const patch: any = {
      etag,
      lastModified,
      updatedAt: sql`(strftime('%s', 'now') * 1000)`,
    };
    if (contentHash !== undefined) patch.contentHash = contentHash;
    const existing = await this.get(feedId);
    if (existing) {
      await this.db.update(schema.feedCache).set(patch).where(eq(schema.feedCache.feedId, feedId));
      return;
    }
    await this.db.insert(schema.feedCache).values({ feedId, etag, lastModified, contentHash: contentHash ?? null });
  }

  async clear(feedId: string): Promise<void> {
    await this.db.delete(schema.feedCache).where(eq(schema.feedCache.feedId, feedId));
  }

  async clearAll(): Promise<void> {
    await this.db.delete(schema.feedCache);
  }
}

export const feedCacheRepository = new FeedCacheRepository();
