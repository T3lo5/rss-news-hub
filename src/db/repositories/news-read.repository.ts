import { and, eq, sql } from 'drizzle-orm';
import { getDb, schema } from '../index.js';

/**
 * Estado de leitura por usuário (`news_reads`).
 *
 * A ausência de linha significa "não lida", então desmarcar apaga a linha em
 * vez de gravar NULL. Marcar de novo mantém o `read_at` original para que a
 * ordenação/auditoria não mude a cada clique.
 */
export class NewsReadRepository {
  private get db() {
    return getDb();
  }

  async findAllForUser(userId: string): Promise<Map<string, Date>> {
    const rows = await this.db
      .select()
      .from(schema.newsReads)
      .where(eq(schema.newsReads.userId, userId));

    return new Map(rows.map((row) => [row.newsId, row.readAt]));
  }

  /** Marca tudo como lido para o usuário. Idempotente; preserva read_at existente. */
  async markAllRead(userId: string): Promise<number> {
    const result = await this.db.run(sql`
      INSERT INTO news_reads (user_id, news_id)
      SELECT ${userId}, id FROM news_items
      WHERE id NOT IN (SELECT news_id FROM news_reads WHERE user_id = ${userId})
    `);
    return result.changes ?? 0;
  }

  /** Desmarca tudo (apaga estado de leitura do usuário). */
  async markAllUnread(userId: string): Promise<number> {
    const result = await this.db
      .delete(schema.newsReads)
      .where(eq(schema.newsReads.userId, userId));
    return result.changes ?? 0;
  }

  /** Idempotente: devolve o `read_at` efetivo, ou null quando desmarcada. */
  async setRead(userId: string, newsId: string, read: boolean): Promise<Date | null> {
    if (!read) {
      await this.db
        .delete(schema.newsReads)
        .where(and(eq(schema.newsReads.userId, userId), eq(schema.newsReads.newsId, newsId)));
      return null;
    }

    await this.db.insert(schema.newsReads).values({ userId, newsId }).onConflictDoNothing();

    const rows = await this.db
      .select()
      .from(schema.newsReads)
      .where(and(eq(schema.newsReads.userId, userId), eq(schema.newsReads.newsId, newsId)))
      .limit(1);

    return rows[0]?.readAt ?? null;
  }
}

export const newsReadRepository = new NewsReadRepository();
