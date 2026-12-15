// Automatic pruning of old news items + auxiliary tables.
// Runs at boot and every 24h. retentionDays = 0 disables age pruning.

import { sql } from 'drizzle-orm';
import { copyFileSync, existsSync, mkdirSync, readdirSync, statSync, unlinkSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { getDb, getDbPath } from '../src/db/index.js';

const retention = { retentionDays: 0, lowScoreThreshold: 2.0, lowScoreDays: 7 };
const DAY = 24 * 60 * 60 * 1000;
let timer = null;
let backupTimer = null;
let backupCfg = { enabled: false, intervalHours: 24, keep: 7, dir: '' };

function normalizeDays(value, fallback = 0) {
  const n = Number(value);
  if (!Number.isFinite(n) || n < 0) return fallback;
  return Math.floor(n);
}
function normalizeThreshold(value, fallback = 2.0) {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(0, Math.min(5, n));
}
function stamp(d = new Date()) {
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
}

function defaultBackupDir() {
  return join(dirname(getDbPath()), 'backups');
}

async function prune() {
  const now = Date.now();
  let removedAge = 0;
  let removedLow = 0;
  let removedAux = 0;
  const db = getDb();

  if (retention.retentionDays > 0) {
    const cutoff = now - retention.retentionDays * DAY;
    const r = await db.run(sql`
      DELETE FROM news_items
      WHERE COALESCE(pub_date, fetched_at, created_at, ${now}) < ${cutoff}
        AND id NOT IN (SELECT news_item_id FROM bookmarks)
    `);
    removedAge = r.changes ?? 0;
  }

  if (retention.lowScoreThreshold > 0 && retention.lowScoreDays > 0) {
    const cutoff = now - retention.lowScoreDays * DAY;
    const r = await db.run(sql`
      DELETE FROM news_items
      WHERE relevance_score IS NOT NULL
        AND relevance_score < ${retention.lowScoreThreshold}
        AND COALESCE(pub_date, fetched_at, created_at, ${now}) < ${cutoff}
        AND id NOT IN (SELECT news_item_id FROM bookmarks)
    `);
    removedLow = r.changes ?? 0;
  }

  // aux: orphan hashes, old generated content, old sent/failed telegram queue
  const gcCutoff = now - 7 * DAY;
  const qCutoff = now - 7 * DAY;
  const aux = [
    db.run(sql`DELETE FROM news_hashes WHERE news_id NOT IN (SELECT id FROM news_items)`),
    db.run(sql`DELETE FROM telegram_queue WHERE status IN ('sent','failed') AND COALESCE(sent_at, scheduled_at) < ${qCutoff}`),
  ];
  for (const p of aux) {
    try { removedAux += (await p).changes ?? 0; } catch { /* table may not exist on old db */ }
  }

  const removed = removedAge + removedLow + removedAux;
  if (removed > 0) {
    try { await db.run(sql`PRAGMA wal_checkpoint(TRUNCATE)`); } catch { /* best effort */ }
    console.log(`[retention] removed age=${removedAge} low=${removedLow} aux=${removedAux} (days=${retention.retentionDays}, low<${retention.lowScoreThreshold} after ${retention.lowScoreDays}d)`);
  }
  return { removedAge, removedLow, removedAux };
}

export function getRetentionStatus() {
  return {
    retentionDays: retention.retentionDays,
    lowScoreThreshold: retention.lowScoreThreshold,
    lowScoreDays: retention.lowScoreDays,
    running: Boolean(timer),
  };
}

export async function initRetention({ retentionDays, lowScoreThreshold, lowScoreDays }) {
  retention.retentionDays = normalizeDays(retentionDays, 0);
  retention.lowScoreThreshold = normalizeThreshold(lowScoreThreshold, 2.0);
  retention.lowScoreDays = normalizeDays(lowScoreDays, 7);
  if (timer) { clearInterval(timer); timer = null; }
  await prune().catch((err) => console.warn('[retention] prune failed:', err.message));
  timer = setInterval(() => {
    prune().catch((err) => console.warn('[retention] prune failed:', err.message));
  }, DAY);
  timer.unref?.();
  console.log(`[retention] active: ${retention.retentionDays || 'off'}d, low<${retention.lowScoreThreshold} after ${retention.lowScoreDays}d`);
}

export async function applyRetentionSettings({ retentionDays, lowScoreThreshold, lowScoreDays }) {
  return initRetention({ retentionDays, lowScoreThreshold, lowScoreDays });
}

// Compat names used by server/routes.
export async function runRetentionCleanup(retentionDays) {
  if (typeof retentionDays === 'number') {
    retention.retentionDays = normalizeDays(retentionDays, retention.retentionDays);
  }
  return prune();
}

export function startRetentionJob() {
  if (timer) return;
  timer = setInterval(() => { void prune(); }, DAY);
  timer.unref?.();
}


// --- SQLite backup (safe for WAL: uses VACUUM INTO / online backup API via better-sqlite3) ---
async function pruneBackups(dir, keep) {
  try {
    const files = readdirSync(dir)
      .filter((f) => f.startsWith('rss-news-') && f.endsWith('.db'))
      .map((f) => ({ f, t: statSync(join(dir, f)).mtimeMs }))
      .sort((a, b) => b.t - a.t);
    for (const old of files.slice(keep)) {
      try { unlinkSync(join(dir, old.f)); } catch { /* ignore */ }
    }
  } catch { /* ignore */ }
}

export async function runBackup() {
  const dir = backupCfg.dir || defaultBackupDir();
  mkdirSync(dir, { recursive: true });
  const file = join(dir, `rss-news-${stamp()}.db`);
  const db = getDb();
  // better-sqlite3 exposes .backup(dest) (promise in newer, sync-ish; handle both)
  const src = db.$client; // underlying better-sqlite3 Database
  if (src && typeof src.backup === 'function') {
    await src.backup(file);
  } else {
    // fallback: VACUUM INTO (safe, consistent snapshot)
    await db.run(sql.raw(`VACUUM INTO '${file.replace(/'/g, "''")}'`));
  }
  await pruneBackups(dir, backupCfg.keep);
  console.log(`[backup] saved ${file}`);
  return { file };
}

export function getBackupStatus() {
  return { ...backupCfg, dir: backupCfg.dir || defaultBackupDir(), running: Boolean(backupTimer) };
}

export function initBackup({ enabled, intervalHours, keep, dir } = {}) {
  backupCfg = {
    enabled: Boolean(enabled),
    intervalHours: Math.max(1, Number(intervalHours) || 24),
    keep: Math.max(1, Number(keep) || 7),
    dir: dir || '',
  };
  if (backupTimer) { clearInterval(backupTimer); backupTimer = null; }
  if (!backupCfg.enabled) {
    console.log('[backup] disabled');
    return;
  }
  const ms = backupCfg.intervalHours * 60 * 60 * 1000;
  backupTimer = setInterval(() => { runBackup().catch((e) => console.warn('[backup] failed:', e.message)); }, ms);
  backupTimer.unref?.();
  console.log(`[backup] active: every ${backupCfg.intervalHours}h, keep ${backupCfg.keep} in ${backupCfg.dir || defaultBackupDir()}`);
}

export function startBackupJob() {
  if (backupCfg.enabled) {
    runBackup().catch((e) => console.warn('[backup] failed:', e.message));
  }
}
