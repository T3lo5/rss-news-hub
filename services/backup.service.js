// Daily SQLite backup with rotation. Low-cost safety net for Always Free VM.
import { existsSync, mkdirSync, readdirSync, statSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';
import { getDb } from '../src/db/index.js';
import { sql } from 'drizzle-orm';

const DAY = 24 * 60 * 60 * 1000;
let timer = null;
let cfg = { enabled: false, dir: 'data/backups', keep: 7, intervalHours: 24 };

function stamp() {
  const d = new Date();
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}${p(d.getMonth()+1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
}

function rotate(dir, keep) {
  if (!existsSync(dir)) return;
  const files = readdirSync(dir)
    .filter((f) => f.startsWith('news-') && f.endsWith('.db'))
    .map((f) => ({ f, t: statSync(join(dir, f)).mtimeMs }))
    .sort((a, b) => b.t - a.t);
  for (const old of files.slice(keep)) {
    try { unlinkSync(join(dir, old.f)); } catch { /* ignore */ }
  }
}

export async function runBackup() {
  if (!cfg.enabled) return { ok: false, reason: 'disabled' };
  mkdirSync(cfg.dir, { recursive: true });
  const file = join(cfg.dir, `news-${stamp()}.db`);
  const db = getDb();
  // VACUUM INTO creates a consistent compact copy without locking writers long.
  const safe = file.replace(/'/g, "''");
  await db.run(sql.raw(`VACUUM INTO '${safe}'`));
  rotate(cfg.dir, cfg.keep);
  console.log(`[backup] wrote ${file}`);
  return { ok: true, file };
}

export function getBackupStatus() {
  return { ...cfg, running: Boolean(timer) };
}

export function startBackup(config = {}) {
  cfg = {
    enabled: config.enabled ?? (process.env.BACKUP_ENABLED === 'true'),
    dir: config.dir || process.env.BACKUP_DIR || 'data/backups',
    keep: Math.max(1, Number(config.keep || process.env.BACKUP_KEEP || 7)),
    intervalHours: Math.max(1, Number(config.intervalHours || process.env.BACKUP_INTERVAL_HOURS || 24)),
  };
  if (timer) { clearInterval(timer); timer = null; }
  if (!cfg.enabled) { console.log('[backup] disabled'); return; }
  const ms = cfg.intervalHours * 60 * 60 * 1000;
  timer = setInterval(() => { runBackup().catch((e) => console.warn('[backup] failed:', e.message)); }, ms);
  timer.unref?.();
  console.log(`[backup] active: every ${cfg.intervalHours}h keep=${cfg.keep} dir=${cfg.dir}`);
}
