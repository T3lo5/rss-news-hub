import {
  feedCacheRepository,
  newsHashRepository,
  newsRepository,
} from '../src/db/repositories/index.js';
import { ensureDefaultFeeds, readFeedsConfig } from './config.service.js';
import { linkHash, titleHash } from './deduplication.js';
import { isTransientNetworkError, withRetry } from './net.js';
import { recordFeedResult, recordFetchResult, recordFetchStart } from './stats.service.js';

const USER_AGENT =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36';

// Wrapper CDATA do RSS: compilado no módulo, não a cada item parseado.
const CDATA_WRAPPER = /^<!\[CDATA\[([\s\S]*?)\]\]>$/;

async function fetchFeed(feed, options = {}) {
  const { bypassCache = false, timeoutMs = 15000 } = options;
  const feedName = feed.name || feed;
  const url = feed.url || feed;

  const cached = await feedCacheRepository.get(feed.id);
  const headers = {
    'User-Agent': USER_AGENT,
    Accept: 'application/rss+xml, application/xml, text/xml, */*',
  };
  if (!bypassCache && cached) {
    if (cached.etag) headers['If-None-Match'] = cached.etag;
    if (cached.lastModified) headers['If-Modified-Since'] = cached.lastModified;
  }

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), timeoutMs);

  let res;
  try {
    // Retry transient DNS/connect failures (EAI_AGAIN, connect timeout, ...)
    // before giving up on the feed.
    res = await withRetry(() => fetch(url, { headers, signal: controller.signal }), {
      retries: 2,
      signal: controller.signal,
    });
    clearTimeout(timeout);

    // 304: feed unchanged. Reuse cached body; do not burn CPU parsing/bandwidth.
    if (res.status === 304) {
      return { xml: '', notModified: true, cachedItems: parseCachedItems(cached) };
    }

    if (!res.ok) throw new Error(`HTTP ${res.status} for ${feedName}`);
  } catch (err) {
    clearTimeout(timeout);
    if (err.name === 'AbortError') {
      throw new Error(`Fetch timeout (${timeoutMs}ms) for ${feedName}`);
    }
    throw err;
  }

  const etag = res.headers.get('etag');
  const lastModified = res.headers.get('last-modified');
  if ((etag || lastModified) && !bypassCache) {
    await feedCacheRepository.set(feed.id, etag, lastModified);
  }

  return { xml: await res.text(), notModified: false, cachedItems: [] };
}

function parseCachedItems(cached) {
  if (!cached || !cached.contentHash) return [];
  // contentHash stores a small JSON array of last parsed items for 304 reuse.
  if (typeof cached.contentHash !== 'string' || !cached.contentHash.startsWith('[')) return [];
  try {
    const parsed = JSON.parse(cached.contentHash);
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

async function rememberFeedItems(feedId, items) {
  // Keep a tiny replay payload for 304 responses (bounded).
  const slim = items.slice(0, 30).map((i) => ({
    title: i.title,
    link: i.link,
    description: i.description,
    date: i.date,
    source: i.source,
    category: i.category,
  }));
  try {
    // Reuse contentHash column as compact payload carrier; no schema change needed.
    const db = (await import('../src/db/index.js')).getDb();
    const { schema } = await import('../src/db/index.js');
    const { eq } = await import('drizzle-orm');
    await db
      .update(schema.feedCache)
      .set({ contentHash: JSON.stringify(slim), updatedAt: Date.now() })
      .where(eq(schema.feedCache.feedId, feedId));
  } catch {
    // best effort: cache metadata (etag/lastModified) already saved
  }
}

async function fetchFeedByUrl(url, options = {}) {
  const { bypassCache = true } = options;
  const feedName = `test-${new URL(url).hostname}`;
  return fetchFeed({ name: feedName, url, id: feedName }, { ...options, bypassCache });
}

function extractTag(xml, tag) {
  const re = new RegExp(`<${tag}[^>]*>([\\s\\S]*?)<\\/${tag}>`, 'i');
  const m = xml.match(re);
  if (!m) return '';
  let content = m[1].trim();
  content = content.replace(CDATA_WRAPPER, '$1');
  return content;
}

function extractAttr(xml, tag, attr) {
  const re = new RegExp(`<${tag}[^>]*${attr}=["']([^"']+)["'][^>]*>`, 'i');
  const m = xml.match(re);
  return m ? m[1].trim() : '';
}

function stripHtml(html) {
  return html
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/gs, '$1')
    .replace(/<[^>]*>/g, '')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&apos;/g, "'")
    .replace(/\s+/g, ' ')
    .trim();
}

function decodeEntities(str) {
  return str
    .replace(/&#8216;/g, "'")
    .replace(/&#8217;/g, "'")
    .replace(/&#8220;/g, '"')
    .replace(/&#8221;/g, '"')
    .replace(/&#8230;/g, '...')
    .replace(/&#8211;/g, '–')
    .replace(/&#8212;/g, '—')
    .replace(/&#38;/g, '&')
    .replace(/&#60;/g, '<')
    .replace(/&#62;/g, '>')
    .replace(/&#34;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'");
}

function parseRSS(xml, source) {
  const items = [];
  const itemRegex = /<(?:item|entry)[^>]*>([\s\S]*?)<\/(?:item|entry)>/gi;
  let match;
  let count = 0;

  while ((match = itemRegex.exec(xml)) !== null && count < 30) {
    const raw = match[1];
    const title = decodeEntities(extractTag(raw, 'title'));
    const link = extractTag(raw, 'link') || extractAttr(raw, 'link', 'href');
    const pubDate = extractTag(raw, 'pubDate') || extractTag(raw, 'published') || extractTag(raw, 'updated');
    const description = decodeEntities(stripHtml(extractTag(raw, 'description') || extractTag(raw, 'summary') || extractTag(raw, 'content')));
    const sourceField = extractTag(raw, 'source') || source.name;

    if (title && (link || title)) {
      items.push({
        title: title.substring(0, 500),
        link: link || '',
        description: description.substring(0, 2000),
        date: pubDate ? new Date(pubDate).toISOString() : new Date().toISOString(),
        source: sourceField,
        category: source.category || 'General',
      });
      count++;
    }
  }
  return items;
}

async function fetchAllFeeds() {
  recordFetchStart();
  await newsHashRepository.loadHashIndex();

  const allNews = [];
  const results = [];
  let totalItems = 0;
  let totalErrors = 0;

  // Fresh installs have no `feeds` rows yet; create them before the cache and
  // news inserts, which have FKs to feeds.id (see ensureDefaultFeeds).
  await ensureDefaultFeeds();

  const configuredFeeds = await readFeedsConfig();
  const feeds = configuredFeeds.filter((f) => f.enabled !== false);

  for (const feed of feeds) {
    const feedStartTime = Date.now();
    try {
      const fetched = await withRetry(() => fetchFeed(feed), { retries: 2 });
      const latencyMs = Date.now() - feedStartTime;
      const is304 = fetched.notModified;
      const items = is304 ? (fetched.cachedItems || []) : parseRSS(fetched.xml, feed);
      if (!is304) await rememberFeedItems(feed.id, items);

      let itemsNew = 0;
      let itemsDuplicate = 0;
      const filteredItems = [];
      const titleHashesSeen = new Set();

      // Batch precheck hashes to avoid per-item DB lookups on obvious repeats.
      const candidates = [];
      for (const item of items) {
        const contentHash = titleHash(item.title, feed.name);
        const urlHash = linkHash(item.link);
        candidates.push({ item, contentHash, urlHash });
      }
      const knownUrl = await newsHashRepository.hasAny(
        candidates.map((c) => c.urlHash).filter(Boolean)
      );
      const knownTitle = await newsHashRepository.hasAny(
        candidates.map((c) => c.contentHash).filter(Boolean)
      );

      for (const { item, contentHash, urlHash } of candidates) {
        if ((urlHash && knownUrl.has(urlHash)) || knownTitle.has(contentHash) || titleHashesSeen.has(contentHash)) {
          itemsDuplicate++;
          continue;
        }
        itemsNew++;
        titleHashesSeen.add(contentHash);
        filteredItems.push(item);
      }

      results.push({ source: feed.name, count: filteredItems.length, error: null, notModified: is304 });
      allNews.push(...filteredItems);
      totalItems += filteredItems.length;
      recordFeedResult(feed.name, {
        success: true,
        items: filteredItems.length,
        itemsNew,
        itemsDuplicate,
        etagHit: is304,
        latencyMs,
      });
    } catch (err) {
      const latencyMs = Date.now() - feedStartTime;
      if (isTransientNetworkError(err)) {
        console.warn(`Fetch error for ${feed.name}: ${err.message} (transient)`);
      } else {
        console.error(`Fetch error for ${feed.name}:`, err.message);
      }
      results.push({ source: feed.name, count: 0, error: err.message });
      totalErrors++;
      recordFeedResult(feed.name, { success: false, error: err.message, latencyMs });
    }
  }

  // Save new articles to DB
  if (allNews.length > 0) {
    const newsItems = allNews.map((item) => ({
      id: Buffer.from(item.link || item.title).toString('base64url').substring(0, 32),
      title: item.title,
      link: item.link,
      summary: item.description,
      pubDate: new Date(item.date),
      source: item.source,
      category: item.category,
      relevanceScore: null,
      fetchedAt: new Date(),
    }));
    await newsRepository.upsertMany(newsItems);
  }

  recordFetchResult({ total: totalItems, errors: totalErrors });
  return { total: allNews.length, results };
}

export { fetchAllFeeds, fetchFeed, fetchFeedByUrl, parseRSS };
