const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { db, DATA_DIR } = require('./db');
const TABLES = ['companies','supervisors','view_permissions','executive_goals','payment_settings','bot_sessions','sales'];
function snapshot() {
  return { format: 'fenix-backup-v1', exportedAt: new Date().toISOString(), tables: Object.fromEntries(TABLES.map(table => [table, db.prepare(`SELECT * FROM ${table}`).all()])) };
}
// Rotación automática de copias previas a cambios: conserva solo las más recientes para no llenar el volumen de Railway.
const BACKUPS_DIR = path.join(DATA_DIR, 'backups');
const MAX_AUTO_BACKUPS = Math.max(3, Number(process.env.FENIX_MAX_BACKUPS || 3));
const AUTO_BACKUP_RE = /^fenix-\d+-[0-9a-f]{6}\.db$/;

function listAutoBackups() {
  if (!fs.existsSync(BACKUPS_DIR)) return [];
  return fs.readdirSync(BACKUPS_DIR)
    .filter(name => AUTO_BACKUP_RE.test(name))
    .map(name => {
      const full = path.join(BACKUPS_DIR, name);
      const st = fs.statSync(full);
      return { name, mtime: st.mtimeMs, size: st.size };
    })
    .sort((a, b) => b.mtime - a.mtime);
}

function pruneAutoBackups() {
  const list = listAutoBackups();
  let removed = 0;
  for (const old of list.slice(MAX_AUTO_BACKUPS)) {
    try {
      fs.unlinkSync(path.join(BACKUPS_DIR, old.name));
      removed++;
    } catch (e) {
      console.warn('[backups] No se pudo borrar', old.name, e.message);
    }
  }
  return removed;
}

function backupBeforeChange() {
  fs.mkdirSync(BACKUPS_DIR, { recursive: true });
  const file = path.join(BACKUPS_DIR, `fenix-${Date.now()}-${crypto.randomBytes(3).toString('hex')}.db`);
  db.prepare('VACUUM INTO ?').run(file);
  pruneAutoBackups();
  return path.basename(file);
}

function dirUsage(dirPath) {
  if (!fs.existsSync(dirPath)) return { files: 0, bytes: 0 };
  let files = 0;
  let bytes = 0;
  for (const name of fs.readdirSync(dirPath)) {
    try {
      const st = fs.statSync(path.join(dirPath, name));
      if (st.isFile()) { files++; bytes += st.size; }
    } catch {}
  }
  return { files, bytes };
}

function storageStats() {
  const dbFiles = ['fenix.db', 'fenix.db-wal', 'fenix.db-shm'];
  let dbBytes = 0;
  for (const f of dbFiles) {
    try { dbBytes += fs.statSync(path.join(DATA_DIR, f)).size; } catch {}
  }
  const backups = dirUsage(BACKUPS_DIR);
  const uploads = dirUsage(path.join(DATA_DIR, 'uploads'));
  const totalBytes = dbBytes + backups.bytes + uploads.bytes;
  const toMB = b => Math.round((b / (1024 * 1024)) * 100) / 100;
  return {
    totalMB: toMB(totalBytes),
    dbMB: toMB(dbBytes),
    backups: { files: backups.files, mb: toMB(backups.bytes), maxKept: MAX_AUTO_BACKUPS },
    uploads: { files: uploads.files, mb: toMB(uploads.bytes) },
  };
}

try {
  const removed = pruneAutoBackups();
  if (removed) console.log(`[backups] Limpieza automática al iniciar: ${removed} copias antiguas eliminadas (quedan máx. ${MAX_AUTO_BACKUPS}).`);
  db.exec('PRAGMA wal_checkpoint(TRUNCATE);');
} catch (e) {
  console.warn('[backups] Limpieza inicial omitida:', e.message);
}
function restoreSnapshot(data) {
  if (data?.format !== 'fenix-backup-v1' || !data.tables || !TABLES.every(t => Array.isArray(data.tables[t]))) throw new Error('Respaldo Fenix inválido o incompleto.');
  const backup = backupBeforeChange();
  db.exec('BEGIN IMMEDIATE');
  try {
    db.exec('DELETE FROM sales');
    for (const table of TABLES.filter(t => t !== 'sales')) db.exec(`DELETE FROM ${table}`);
    for (const table of TABLES) {
      const allowed = new Set(db.prepare(`PRAGMA table_info(${table})`).all().map(c => c.name));
      for (const row of data.tables[table]) {
        const keys = Object.keys(row).filter(k => allowed.has(k));
        if (!keys.length) throw new Error('Fila de respaldo inválida.');
        db.prepare(`INSERT INTO ${table} (${keys.join(',')}) VALUES (${keys.map(() => '?').join(',')})`).run(...keys.map(k => row[k]));
      }
    }
    if (db.prepare('PRAGMA foreign_key_check').all().length) throw new Error('El respaldo tiene ventas sin compañía.');
    db.exec('COMMIT');
    return { ok: true, backup, total: data.tables.sales.length };
  } catch (error) { db.exec('ROLLBACK'); throw error; }
}
module.exports = { snapshot, backupBeforeChange, restoreSnapshot, pruneAutoBackups, storageStats };
