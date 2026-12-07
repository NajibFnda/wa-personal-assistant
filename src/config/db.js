import crypto from 'node:crypto';
import Database from 'better-sqlite3';
import fs from 'node:fs';
import path from 'node:path';
import {
  PROJECT_ROOT,
  PRIMARY_DB_PATH,
  PRIMARY_UPLOADS_DIR,
  getUserDbPath,
  getUserUploadsDir,
} from './masterDb.js';
import { getCurrentUserId } from './userContext.js';
import {
  calculateAgeFromBirthDate,
  getDaysUntilMoment,
  getHariFromDateStr,
  getWibParts,
  normalizeDateStr,
  normalizeDeadline,
  normalizeHari,
  normalizeJam,
  parseFlexibleBirthDate,
  parseIndonesianNominal,
  shiftDateStr,
} from '../utils/time.js';

export { PROJECT_ROOT };
export const DB_PATH = PRIMARY_DB_PATH;
export const UPLOADS_DIR = PRIMARY_UPLOADS_DIR;
export const MEMORI_UPLOADS_DIR = path.join(UPLOADS_DIR, 'memori');
export const VAULT_UPLOADS_DIR = path.join(UPLOADS_DIR, 'vault');
export const OUTBOUND_UPLOADS_DIR = path.join(UPLOADS_DIR, 'outbound');
export const GENERATED_UPLOADS_DIR = path.join(UPLOADS_DIR, 'generated');
export const CONTACTS_UPLOADS_DIR = path.join(UPLOADS_DIR, 'contacts');

export function getActiveDbPath(userId = getCurrentUserId()) {
  return getUserDbPath(userId);
}

export function getActiveUploadsDir(sub = '', userId = getCurrentUserId()) {
  const base = getUserUploadsDir(userId);
  if (!sub) return base;
  const full = path.join(base, sub);
  fs.mkdirSync(full, { recursive: true });
  return full;
}

export function resolveUploadPath(relPath, userId = getCurrentUserId()) {
  if (!relPath) return null;
  const normalized = String(relPath).replace(/\\/g, '/').replace(/^\/+/, '');
  const baseUploads = path.resolve(getUserUploadsDir(userId));
  if (normalized.startsWith('uploads/')) {
    const resolved = path.resolve(baseUploads, normalized.slice('uploads/'.length));
    if (resolved !== baseUploads && !resolved.startsWith(baseUploads + path.sep)) {
      return null;
    }
    return resolved;
  }
  const resolved = path.resolve(PROJECT_ROOT, normalized);
  if (!resolved.startsWith(baseUploads + path.sep)) {
    return null;
  }
  return resolved;
}

// Ensure User #1 directories exist on boot
getUserUploadsDir(1);

function initializeUserDatabase(conn) {
  conn.pragma('journal_mode = WAL');
  conn.pragma('foreign_keys = ON');

  // Initialize PRD schema + internal persistent app_state table
  conn.exec(`
  CREATE TABLE IF NOT EXISTS jadwal (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    nama TEXT NOT NULL,
    hari TEXT,
    tanggal TEXT,
    jam TEXT NOT NULL,
    is_rutin INTEGER DEFAULT 1,
    aktif INTEGER DEFAULT 1
  );

  CREATE TABLE IF NOT EXISTS tugas (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    judul TEXT NOT NULL,
    matkul TEXT,
    deadline TEXT NOT NULL,
    selesai INTEGER DEFAULT 0,
    notif_h1 INTEGER DEFAULT 0,
    notif_h3jam INTEGER DEFAULT 0
  );

  CREATE TABLE IF NOT EXISTS memori_pacar (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    tanggal TEXT NOT NULL,
    hari TEXT NOT NULL,
    isi TEXT NOT NULL,
    media_path TEXT,
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP
  );

  CREATE TABLE IF NOT EXISTS momen_wishlist (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    tipe TEXT NOT NULL,
    judul TEXT NOT NULL,
    tanggal TEXT,
    catatan TEXT,
    terpenuhi INTEGER DEFAULT 0
  );

  CREATE TABLE IF NOT EXISTS vault (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    kata_kunci TEXT NOT NULL,
    konten TEXT NOT NULL,
    tipe TEXT DEFAULT 'LINK',
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP
  );

  CREATE TABLE IF NOT EXISTS pengeluaran (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    tanggal TEXT NOT NULL,
    item TEXT NOT NULL,
    nominal INTEGER NOT NULL,
    kategori TEXT DEFAULT 'Lainnya'
  );

  CREATE TABLE IF NOT EXISTS push_subscriptions (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    endpoint TEXT UNIQUE NOT NULL,
    keys_p256dh TEXT NOT NULL,
    keys_auth TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS app_state (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL,
    updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
  );

  CREATE TABLE IF NOT EXISTS access_logs (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    waktu TEXT NOT NULL,
    event TEXT NOT NULL,
    ip TEXT,
    lokasi TEXT DEFAULT 'Mencari lokasi...',
    device TEXT,
    device_type TEXT DEFAULT 'desktop',
    user_agent TEXT,
    path TEXT,
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP
  );

  CREATE TABLE IF NOT EXISTS quick_reminders (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    pesan TEXT NOT NULL,
    trigger_at TEXT NOT NULL,
    selesai INTEGER DEFAULT 0,
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP
  );

  CREATE TABLE IF NOT EXISTS habits (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    nama TEXT NOT NULL,
    target_harian TEXT DEFAULT '',
    aktif INTEGER DEFAULT 1,
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP
  );

  CREATE TABLE IF NOT EXISTS habit_logs (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    habit_id INTEGER NOT NULL,
    tanggal TEXT NOT NULL,
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    UNIQUE(habit_id, tanggal),
    FOREIGN KEY(habit_id) REFERENCES habits(id) ON DELETE CASCADE
  );

  CREATE TABLE IF NOT EXISTS focus_sessions (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    label TEXT NOT NULL,
    durasi_menit INTEGER NOT NULL,
    selesai_pada TEXT NOT NULL,
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP
  );

  CREATE TABLE IF NOT EXISTS catatan_kuliah (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    judul TEXT NOT NULL,
    kategori TEXT DEFAULT 'Umum',
    ringkasan TEXT NOT NULL,
    sumber_tipe TEXT DEFAULT 'TEXT',
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP
  );

  CREATE TABLE IF NOT EXISTS ai_logs (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    tanggal TEXT NOT NULL,
    provider TEXT NOT NULL,
    status TEXT NOT NULL,
    latency_ms INTEGER,
    model TEXT DEFAULT '',
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP
  );

  CREATE TABLE IF NOT EXISTS presensi_pending (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    jadwal_id INTEGER,
    nama TEXT NOT NULL,
    tanggal TEXT NOT NULL,
    jam_awal TEXT NOT NULL,
    interval_menit INTEGER DEFAULT 20,
    next_trigger_at TEXT NOT NULL,
    repeat_count INTEGER DEFAULT 1,
    acknowledged INTEGER DEFAULT 0,
    acknowledged_at TEXT,
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP
  );

  CREATE TABLE IF NOT EXISTS target_contacts (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    nama TEXT NOT NULL,
    nama_lengkap TEXT DEFAULT '',
    nomor TEXT DEFAULT NULL,
    nik TEXT DEFAULT '',
    tanggal_lahir TEXT DEFAULT '',
    umur INTEGER DEFAULT NULL,
    alamat TEXT DEFAULT '',
    foto_path TEXT DEFAULT '',
    relasi TEXT DEFAULT '',
    catatan TEXT DEFAULT '',
    can_use_bot INTEGER DEFAULT 0,
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP
  );

  CREATE TABLE IF NOT EXISTS outbound_alarms (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    target_nama TEXT NOT NULL,
    target_nomor TEXT NOT NULL,
    pesan TEXT NOT NULL,
    mode TEXT DEFAULT 'SEKALI',
    hari TEXT,
    tanggal TEXT,
    jam TEXT NOT NULL,
    repeat_until_ok INTEGER DEFAULT 1,
    interval_menit INTEGER DEFAULT 10,
    max_repeats INTEGER DEFAULT 20,
    aktif INTEGER DEFAULT 1,
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP
  );

  CREATE TABLE IF NOT EXISTS outbound_pending (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    alarm_id INTEGER,
    target_nama TEXT NOT NULL,
    target_nomor TEXT NOT NULL,
    pesan TEXT NOT NULL,
    tanggal TEXT NOT NULL,
    jam_awal TEXT NOT NULL,
    interval_menit INTEGER DEFAULT 10,
    max_repeats INTEGER DEFAULT 20,
    next_trigger_at TEXT NOT NULL,
    repeat_count INTEGER DEFAULT 1,
    acknowledged INTEGER DEFAULT 0,
    acknowledged_by TEXT DEFAULT '',
    acknowledged_at TEXT,
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP
  );

  CREATE TABLE IF NOT EXISTS chat_history (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    chat_key TEXT NOT NULL,
    role TEXT NOT NULL,
    content TEXT NOT NULL,
    created_at_ms INTEGER NOT NULL
  );

  CREATE INDEX IF NOT EXISTS idx_chat_history_key ON chat_history (chat_key, id DESC);
`);

  // Non-destructive column migrations for existing databases
  const ensureColumn = (table, column, definition) => {
    const cols = conn.prepare(`PRAGMA table_info(${table})`).all();
    if (!cols.some((c) => c.name === column)) {
      conn.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`);
    }
  };

  ensureColumn('jadwal', 'repeat_until_ok', 'INTEGER DEFAULT 1');
  ensureColumn('jadwal', 'repeat_interval_min', 'INTEGER DEFAULT 20');
  ensureColumn('jadwal', 'ring_loud', 'INTEGER DEFAULT 0');
  ensureColumn('jadwal', 'link', "TEXT DEFAULT ''");
  ensureColumn('quick_reminders', 'ring_loud', 'INTEGER DEFAULT 0');
  ensureColumn('presensi_pending', 'ring_loud', 'INTEGER DEFAULT 0');
  ensureColumn('outbound_alarms', 'media_path', "TEXT DEFAULT ''");
  ensureColumn('outbound_pending', 'media_path', "TEXT DEFAULT ''");
  ensureColumn('target_contacts', 'can_use_bot', 'INTEGER DEFAULT 0');
  ensureColumn('outbound_alarms', 'created_by', "TEXT DEFAULT 'OWNER'");
  ensureColumn('outbound_pending', 'created_by', "TEXT DEFAULT 'OWNER'");
  ensureColumn('memori_pacar', 'deskripsi', "TEXT DEFAULT ''");
  ensureColumn('momen_wishlist', 'notif_days', "TEXT DEFAULT ''");
  ensureColumn('momen_wishlist', 'notif_jam', "TEXT DEFAULT ''");
  ensureColumn('momen_wishlist', 'ulang', "TEXT DEFAULT 'TAHUNAN'");
  ensureColumn('momen_wishlist', 'contact_id', 'INTEGER DEFAULT NULL');
  ensureColumn('pengeluaran', 'tipe', "TEXT DEFAULT 'PENGELUARAN'");

  const contactCols = conn.prepare('PRAGMA table_info(target_contacts)').all();
  const nomorCol = contactCols.find((c) => c.name === 'nomor');
  if (nomorCol && Number(nomorCol.notnull) === 1) {
    const colNames = new Set(contactCols.map((c) => c.name));
    const sel = (name, fallbackSql) => (colNames.has(name) ? name : fallbackSql);
    const migrateContacts = conn.transaction(() => {
      conn.exec(`
        CREATE TABLE target_contacts_new (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          nama TEXT NOT NULL,
          nama_lengkap TEXT DEFAULT '',
          nomor TEXT DEFAULT NULL,
          nik TEXT DEFAULT '',
          tanggal_lahir TEXT DEFAULT '',
          umur INTEGER DEFAULT NULL,
          alamat TEXT DEFAULT '',
          foto_path TEXT DEFAULT '',
          relasi TEXT DEFAULT '',
          catatan TEXT DEFAULT '',
          can_use_bot INTEGER DEFAULT 0,
          created_at DATETIME DEFAULT CURRENT_TIMESTAMP
        );
        INSERT INTO target_contacts_new
          (id, nama, nama_lengkap, nomor, nik, tanggal_lahir, umur, alamat, foto_path, relasi, catatan, can_use_bot, created_at)
        SELECT
          id,
          nama,
          ${sel('nama_lengkap', "''")},
          NULLIF(trim(coalesce(nomor, '')), ''),
          ${sel('nik', "''")},
          ${sel('tanggal_lahir', "''")},
          ${sel('umur', 'NULL')},
          ${sel('alamat', "''")},
          ${sel('foto_path', "''")},
          ${sel('relasi', "''")},
          coalesce(catatan, ''),
          coalesce(${sel('can_use_bot', '0')}, 0),
          created_at
        FROM target_contacts;
        DROP TABLE target_contacts;
        ALTER TABLE target_contacts_new RENAME TO target_contacts;
      `);
    });
    migrateContacts();
  }

  ensureColumn('target_contacts', 'nama_lengkap', "TEXT DEFAULT ''");
  ensureColumn('target_contacts', 'nik', "TEXT DEFAULT ''");
  ensureColumn('target_contacts', 'tanggal_lahir', "TEXT DEFAULT ''");
  ensureColumn('target_contacts', 'umur', 'INTEGER DEFAULT NULL');
  ensureColumn('target_contacts', 'alamat', "TEXT DEFAULT ''");
  ensureColumn('target_contacts', 'foto_path', "TEXT DEFAULT ''");
  ensureColumn('target_contacts', 'relasi', "TEXT DEFAULT ''");

  conn.exec(`
    CREATE UNIQUE INDEX IF NOT EXISTS idx_target_contacts_nomor
      ON target_contacts (nomor) WHERE nomor IS NOT NULL AND nomor != '';
    CREATE INDEX IF NOT EXISTS idx_momen_wishlist_contact_id
      ON momen_wishlist (contact_id);
  `);
}

const userDbPool = new Map();

export function getDbForUser(userId = getCurrentUserId()) {
  const uid = Math.max(1, Math.round(Number(userId) || 1));
  let conn = userDbPool.get(uid);
  if (conn && conn.open) return conn;
  conn = new Database(getUserDbPath(uid));
  initializeUserDatabase(conn);
  userDbPool.set(uid, conn);
  return conn;
}

export function closeUserDb(userId) {
  const uid = Math.max(1, Math.round(Number(userId) || 1));
  const conn = userDbPool.get(uid);
  if (conn) {
    try {
      conn.close();
    } catch {
      // ignore
    }
    userDbPool.delete(uid);
  }
}

export function closeAllUserDbs() {
  for (const [uid, conn] of userDbPool.entries()) {
    try {
      conn.close();
    } catch {
      // ignore
    }
    userDbPool.delete(uid);
  }
}

// Initialize primary User #1 DB immediately on startup
getDbForUser(1);

// Dynamic per-user SQLite Proxy (automatically routes every repo query to active AsyncLocalStorage userId)
export const db = new Proxy(
  {},
  {
    get(_target, prop) {
      const conn = getDbForUser();
      const val = conn[prop];
      return typeof val === 'function' ? val.bind(conn) : val;
    },
  }
);

export function normalizeRecurrence(input) {
  const up = String(input || '').trim().toUpperCase();
  if (up === 'BULANAN' || up === 'MONTHLY') return 'BULANAN';
  if (up === 'SEKALI' || up === 'ONCE') return 'SEKALI';
  return 'TAHUNAN';
}

export const MACRODROID_RING_TAG = '[ALARM-RING]';
export const DEFAULT_NTFY_SERVER = 'https://ntfy.sh';

export function getOrCreateNtfyTopic() {
  if (getCurrentUserId() === 1) {
    const envTopic = String(process.env.NTFY_TOPIC || '')
      .trim()
      .replace(/[^a-zA-Z0-9_-]/g, '');
    if (envTopic.length >= 6) return envTopic;
  }

  const saved = stateRepo.get('ntfy_topic');
  if (saved && /^[a-zA-Z0-9_-]{6,64}$/.test(saved)) return saved;

  const generated = `pa-ring-${crypto.randomBytes(8).toString('hex')}`;
  stateRepo.set('ntfy_topic', generated);
  return generated;
}

export function inferRingLoud(text = '') {
  const str = String(text || '').trim();
  if (!str) return null;
  if (/\b(tanpa\s+(?:ring|dering|telpon|telepon)|jangan\s+(?:ring|dering|telpon|telepon|bunyi\s+keras)|no\s+ring|mode\s+silent|bisu)\b/i.test(str)) {
    return false;
  }
  if (/\b(ring|dering(?:\s+keras)?|telpon|telepon|call|panggil|alarm\s+keras|bunyi\s+keras|bangunin)\b/i.test(str)) {
    return true;
  }
  return null;
}

export const DEFAULT_NOTIFICATION_SETTINGS = {
  momentDefaultDays: [7, 3, 1],
  momentDefaultTime: '08:00',
  morningBriefingEnabled: true,
  morningBriefingTime: '06:00',
  taskFirstReminderHours: 24,
  taskSecondReminderHours: 3,
  weeklyBackupEnabled: true,
  weeklyBackupDay: 0, // 0 = Minggu ... 6 = Sabtu
  weeklyBackupTime: '23:00',
  ringEnabled: true,
  ringOnPresensi: true,
  ringOnNormalAlarm: false,
  ringOnQuickReminder: false,
  ringOnUrgentTask: true,
  ntfyEnabled: true,
  ntfyServer: DEFAULT_NTFY_SERVER,
};

export function parseNotifDays(input, fallback = []) {
  if (Array.isArray(input)) {
    const nums = [...new Set(input.map((n) => Number(n)).filter((n) => Number.isInteger(n) && n >= 0 && n <= 365))];
    return nums.sort((a, b) => b - a);
  }
  if (typeof input === 'string' && input.trim()) {
    const nums = [
      ...new Set(
        input
          .split(/[,\s]+/)
          .map((s) => Number(s.trim()))
          .filter((n) => Number.isInteger(n) && n >= 0 && n <= 365)
      ),
    ];
    return nums.length ? nums.sort((a, b) => b - a) : fallback;
  }
  return fallback;
}

export function formatNotifDaysCsv(input) {
  const arr = parseNotifDays(input, []);
  return arr.length ? arr.join(',') : '';
}

export const ALLOWED_CATEGORIES = [
  'Makan & Minum',
  'Transportasi',
  'Akademik',
  'Hiburan',
  'Lainnya',
];

export const INCOME_CATEGORIES = [
  'Uang Saku',
  'Gaji & Freelance',
  'Beasiswa',
  'Hadiah & Bonus',
  'Lainnya',
];

export function normalizeFinanceType(tipe) {
  const up = String(tipe || '').trim().toUpperCase();
  if (up === 'PEMASUKAN' || up === 'INCOME' || up === 'MASUK') return 'PEMASUKAN';
  return 'PENGELUARAN';
}

export function normalizeCategory(kategori) {
  if (!kategori || typeof kategori !== 'string') return 'Lainnya';
  const lower = kategori.trim().toLowerCase();
  if (lower.includes('makan') || lower.includes('minum') || lower.includes('food') || lower.includes('kopi')) {
    return 'Makan & Minum';
  }
  if (lower.includes('transport') || lower.includes('bensin') || lower.includes('ojek') || lower.includes('parkir') || lower.includes('grab') || lower.includes('gojek')) {
    return 'Transportasi';
  }
  if (lower.includes('akademik') || lower.includes('kuliah') || lower.includes('buku') || lower.includes('print') || lower.includes('fotokopi')) {
    return 'Akademik';
  }
  if (lower.includes('hibur') || lower.includes('game') || lower.includes('nonton') || lower.includes('jalan') || lower.includes('pacar') || lower.includes('date')) {
    return 'Hiburan';
  }
  const exact = ALLOWED_CATEGORIES.find((c) => c.toLowerCase() === lower);
  return exact || 'Lainnya';
}

export function normalizeIncomeCategory(kategori) {
  if (!kategori || typeof kategori !== 'string') return 'Lainnya';
  const lower = kategori.trim().toLowerCase();
  if (lower.includes('saku') || lower.includes('kiriman') || lower.includes('ortu') || lower.includes('orang tua') || lower.includes('jajan') || lower.includes('bulanan')) {
    return 'Uang Saku';
  }
  if (lower.includes('gaji') || lower.includes('freelance') || lower.includes('proyek') || lower.includes('project') || lower.includes('kerja') || lower.includes('honor') || lower.includes('upah') || lower.includes('jual')) {
    return 'Gaji & Freelance';
  }
  if (lower.includes('beasiswa') || lower.includes('kip') || lower.includes('bantuan') || lower.includes('hibah')) {
    return 'Beasiswa';
  }
  if (lower.includes('hadiah') || lower.includes('bonus') || lower.includes('thr') || lower.includes('cashback') || lower.includes('kado') || lower.includes('angpao') || lower.includes('menang')) {
    return 'Hadiah & Bonus';
  }
  const exact = INCOME_CATEGORIES.find((c) => c.toLowerCase() === lower);
  return exact || 'Lainnya';
}

/* ==================== APP STATE ==================== */
export const stateRepo = {
  get(key) {
    const row = db.prepare('SELECT value FROM app_state WHERE key = ?').get(key);
    return row ? row.value : null;
  },
  set(key, value) {
    db.prepare(`
      INSERT INTO app_state (key, value, updated_at)
      VALUES (?, ?, CURRENT_TIMESTAMP)
      ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = CURRENT_TIMESTAMP
    `).run(key, String(value));
  },
  getJson(key, fallback = null) {
    const raw = this.get(key);
    if (!raw) return fallback;
    try {
      return JSON.parse(raw);
    } catch {
      return fallback;
    }
  },
  setJson(key, obj) {
    this.set(key, JSON.stringify(obj));
  },
};

/* ==================== NOTIFICATION SETTINGS ==================== */
export const settingsRepo = {
  getNotificationSettings() {
    const saved = stateRepo.getJson('notification_settings', {}) || {};
    const momentDefaultDays = parseNotifDays(
      saved.momentDefaultDays,
      DEFAULT_NOTIFICATION_SETTINGS.momentDefaultDays
    );
    const momentDefaultTime =
      normalizeJam(saved.momentDefaultTime) || DEFAULT_NOTIFICATION_SETTINGS.momentDefaultTime;
    const morningBriefingTime =
      normalizeJam(saved.morningBriefingTime) || DEFAULT_NOTIFICATION_SETTINGS.morningBriefingTime;
    const weeklyBackupTime =
      normalizeJam(saved.weeklyBackupTime) || DEFAULT_NOTIFICATION_SETTINGS.weeklyBackupTime;

    const firstH = Number(saved.taskFirstReminderHours);
    const secondH = Number(saved.taskSecondReminderHours);
    const backupDay = Number(saved.weeklyBackupDay);

    return {
      momentDefaultDays: momentDefaultDays.length
        ? momentDefaultDays
        : [...DEFAULT_NOTIFICATION_SETTINGS.momentDefaultDays],
      momentDefaultTime,
      morningBriefingEnabled:
        saved.morningBriefingEnabled !== undefined
          ? Boolean(saved.morningBriefingEnabled)
          : DEFAULT_NOTIFICATION_SETTINGS.morningBriefingEnabled,
      morningBriefingTime,
      taskFirstReminderHours:
        Number.isFinite(firstH) && firstH >= 1 && firstH <= 168
          ? Math.round(firstH)
          : DEFAULT_NOTIFICATION_SETTINGS.taskFirstReminderHours,
      taskSecondReminderHours:
        Number.isFinite(secondH) && secondH >= 1 && secondH <= 72
          ? Math.round(secondH)
          : DEFAULT_NOTIFICATION_SETTINGS.taskSecondReminderHours,
      weeklyBackupEnabled:
        saved.weeklyBackupEnabled !== undefined
          ? Boolean(saved.weeklyBackupEnabled)
          : DEFAULT_NOTIFICATION_SETTINGS.weeklyBackupEnabled,
      weeklyBackupDay:
        Number.isInteger(backupDay) && backupDay >= 0 && backupDay <= 6
          ? backupDay
          : DEFAULT_NOTIFICATION_SETTINGS.weeklyBackupDay,
      weeklyBackupTime,
      ringTag: MACRODROID_RING_TAG,
      ringEnabled:
        saved.ringEnabled !== undefined
          ? Boolean(saved.ringEnabled)
          : DEFAULT_NOTIFICATION_SETTINGS.ringEnabled,
      ringOnPresensi:
        saved.ringOnPresensi !== undefined
          ? Boolean(saved.ringOnPresensi)
          : DEFAULT_NOTIFICATION_SETTINGS.ringOnPresensi,
      ringOnNormalAlarm:
        saved.ringOnNormalAlarm !== undefined
          ? Boolean(saved.ringOnNormalAlarm)
          : DEFAULT_NOTIFICATION_SETTINGS.ringOnNormalAlarm,
      ringOnQuickReminder:
        saved.ringOnQuickReminder !== undefined
          ? Boolean(saved.ringOnQuickReminder)
          : DEFAULT_NOTIFICATION_SETTINGS.ringOnQuickReminder,
      ringOnUrgentTask:
        saved.ringOnUrgentTask !== undefined
          ? Boolean(saved.ringOnUrgentTask)
          : DEFAULT_NOTIFICATION_SETTINGS.ringOnUrgentTask,
      ntfyEnabled:
        saved.ntfyEnabled !== undefined
          ? Boolean(saved.ntfyEnabled)
          : DEFAULT_NOTIFICATION_SETTINGS.ntfyEnabled,
      ntfyTopic:
        typeof saved.ntfyTopic === 'string' && /^[a-zA-Z0-9_-]{6,64}$/.test(saved.ntfyTopic.trim())
          ? saved.ntfyTopic.trim()
          : getOrCreateNtfyTopic(),
      ntfyServer:
        typeof saved.ntfyServer === 'string' && /^https?:\/\//i.test(saved.ntfyServer.trim())
          ? saved.ntfyServer.trim().replace(/\/+$/, '')
          : DEFAULT_NTFY_SERVER,
    };
  },

  updateNotificationSettings(patch = {}) {
    const current = this.getNotificationSettings();
    const next = { ...current };

    if (patch.momentDefaultDays !== undefined) {
      const parsed = parseNotifDays(patch.momentDefaultDays, []);
      if (!parsed.length) {
        throw new Error('Pilih minimal satu hari pengingat momen (misal H-7, H-3, H-1).');
      }
      next.momentDefaultDays = parsed;
    }
    if (patch.momentDefaultTime !== undefined) {
      const jam = normalizeJam(patch.momentDefaultTime);
      if (!jam) throw new Error('Format jam notifikasi momen tidak valid (HH:MM).');
      next.momentDefaultTime = jam;
    }
    if (patch.morningBriefingEnabled !== undefined) {
      next.morningBriefingEnabled = Boolean(patch.morningBriefingEnabled);
    }
    if (patch.morningBriefingTime !== undefined) {
      const jam = normalizeJam(patch.morningBriefingTime);
      if (!jam) throw new Error('Format jam Morning Briefing tidak valid (HH:MM).');
      next.morningBriefingTime = jam;
    }
    if (patch.taskFirstReminderHours !== undefined) {
      const h = Math.round(Number(patch.taskFirstReminderHours));
      if (!Number.isFinite(h) || h < 1 || h > 168) {
        throw new Error('Pengingat tugas pertama harus antara 1 sampai 168 jam.');
      }
      next.taskFirstReminderHours = h;
    }
    if (patch.taskSecondReminderHours !== undefined) {
      const h = Math.round(Number(patch.taskSecondReminderHours));
      if (!Number.isFinite(h) || h < 1 || h > 72) {
        throw new Error('Pengingat tugas kedua harus antara 1 sampai 72 jam.');
      }
      next.taskSecondReminderHours = h;
    }
    if (next.taskSecondReminderHours >= next.taskFirstReminderHours) {
      throw new Error('Jam pengingat tugas kedua (mendesak) harus lebih kecil dari pengingat pertama.');
    }
    if (patch.weeklyBackupEnabled !== undefined) {
      next.weeklyBackupEnabled = Boolean(patch.weeklyBackupEnabled);
    }
    if (patch.weeklyBackupDay !== undefined) {
      const d = Number(patch.weeklyBackupDay);
      if (!Number.isInteger(d) || d < 0 || d > 6) {
        throw new Error('Hari auto-backup harus antara 0 (Minggu) hingga 6 (Sabtu).');
      }
      next.weeklyBackupDay = d;
    }
    if (patch.weeklyBackupTime !== undefined) {
      const jam = normalizeJam(patch.weeklyBackupTime);
      if (!jam) throw new Error('Format jam auto-backup tidak valid (HH:MM).');
      next.weeklyBackupTime = jam;
    }
    if (patch.ringEnabled !== undefined) {
      next.ringEnabled = Boolean(patch.ringEnabled);
    }
    if (patch.ringOnPresensi !== undefined) {
      next.ringOnPresensi = Boolean(patch.ringOnPresensi);
    }
    if (patch.ringOnNormalAlarm !== undefined) {
      next.ringOnNormalAlarm = Boolean(patch.ringOnNormalAlarm);
    }
    if (patch.ringOnQuickReminder !== undefined) {
      next.ringOnQuickReminder = Boolean(patch.ringOnQuickReminder);
    }
    if (patch.ringOnUrgentTask !== undefined) {
      next.ringOnUrgentTask = Boolean(patch.ringOnUrgentTask);
    }
    if (patch.ntfyEnabled !== undefined) {
      next.ntfyEnabled = Boolean(patch.ntfyEnabled);
    }
    if (patch.ntfyTopic !== undefined) {
      const cleanTopic = String(patch.ntfyTopic || '').trim();
      if (!/^[a-zA-Z0-9_-]{6,64}$/.test(cleanTopic)) {
        throw new Error('Topik ntfy harus 6–64 karakter (huruf, angka, tanda - atau _).');
      }
      next.ntfyTopic = cleanTopic;
      stateRepo.set('ntfy_topic', cleanTopic);
    }
    if (patch.ntfyServer !== undefined) {
      const cleanSrv = String(patch.ntfyServer || '').trim().replace(/\/+$/, '');
      if (!/^https?:\/\/.+/.test(cleanSrv)) {
        throw new Error('URL server ntfy harus diawali http:// atau https://.');
      }
      next.ntfyServer = cleanSrv;
    }

    stateRepo.setJson('notification_settings', next);
    return next;
  },
};

/* ==================== MODUL 1: JADWAL ==================== */
export function inferIsPresensi({ nama = '', is_rutin = 0, rawText = '' } = {}) {
  const cleanNama = String(nama || '').trim();
  const combined = `${cleanNama} ${String(rawText || '')}`.trim();
  if (/\(snooze\)/i.test(cleanNama)) return false;

  // Explicit user opt-out for normal alarm
  if (/\b(alarm\s+biasa|bukan\s+presensi|tanpa\s+ulang|jangan\s+ulang|sekali\s+saja)\b/i.test(combined)) {
    return false;
  }

  // Explicit presensi / class attendance keywords -> always repeating presensi
  if (/\b(presensi|absen|absensi|kehadiran|kuliah|matkul|mata\s+kuliah|praktikum|kelas|krs)\b/i.test(combined)) {
    return true;
  }

  // One-shot alarms without presensi keywords are ordinary 1x alarms
  const rutinFlag = is_rutin === false || Number(is_rutin) === 0 ? 0 : 1;
  if (!rutinFlag) return false;

  // Routine schedules that clearly describe personal alarms/activities are ordinary alarms
  if (
    /\b(alarm|bangun|tidur|minum|obat|makan|olahraga|gym|lari|jogging|sholat|solat|sahur|buka\s+puasa|rapat|meeting|standup|bimbingan|bayar|tagihan|jemput|percobaan|eksperimen|training|run|backup|siram|kerja|ngoding|belajar)\b/i.test(
      combined
    )
  ) {
    return false;
  }

  // Routine weekly schedules (e.g., imported KRS subjects like "Kriptografi", "Sistem Informasi") default to presensi
  return true;
}

export function normalizeScheduleLink(input, { strict = false } = {}) {
  let raw = String(input ?? '').trim();
  if (!raw) return '';
  raw = raw.replace(/^<+|>+$/g, '').replace(/[),.;]+$/, '').trim();
  if (!raw) return '';
  if (!/^https?:\/\//i.test(raw) && /^(?:meet\.google\.com|[\w-]+\.zoom\.us|zoom\.us|teams\.microsoft\.com|teams\.live\.com|us\d+web\.zoom\.us|bit\.ly|s\.id|forms\.gle|classroom\.google\.com)\//i.test(raw)) {
    raw = `https://${raw}`;
  }
  try {
    const parsed = new URL(raw);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      if (strict) throw new Error('Link kelas harus diawali http:// atau https://.');
      return '';
    }
    return parsed.href.slice(0, 500);
  } catch {
    if (strict) throw new Error('Format link kelas tidak valid (gunakan URL https://...).');
    return '';
  }
}

const SCHEDULE_URL_IN_TEXT_RE =
  /(https?:\/\/[^\s<>]+|\b(?:meet\.google\.com|(?:[a-z0-9-]+\.)?zoom\.us|teams\.microsoft\.com|teams\.live\.com|classroom\.google\.com|forms\.gle|bit\.ly|s\.id)\/[^\s<>]+)/i;

export function extractScheduleUrl(text) {
  const raw = String(text || '');
  const m = raw.match(SCHEDULE_URL_IN_TEXT_RE);
  if (!m) return null;
  const matched = m[0];
  const url = normalizeScheduleLink(matched);
  if (!url) return null;
  return { url, matched };
}

export const jadwalRepo = {
  list({ aktif, is_rutin } = {}) {
    const conditions = [];
    const params = [];
    if (aktif !== undefined && aktif !== null && aktif !== '') {
      conditions.push('aktif = ?');
      params.push(Number(aktif) ? 1 : 0);
    }
    if (is_rutin !== undefined && is_rutin !== null && is_rutin !== '') {
      conditions.push('is_rutin = ?');
      params.push(Number(is_rutin) ? 1 : 0);
    }
    const where = conditions.length ? `WHERE ${conditions.join(' AND ')}` : '';
    return db
      .prepare(
        `SELECT * FROM jadwal ${where}
         ORDER BY aktif DESC, is_rutin DESC,
         CASE hari
           WHEN 'Senin' THEN 1 WHEN 'Selasa' THEN 2 WHEN 'Rabu' THEN 3
           WHEN 'Kamis' THEN 4 WHEN 'Jumat' THEN 5 WHEN 'Sabtu' THEN 6
           WHEN 'Minggu' THEN 7 ELSE 8 END,
         tanggal ASC, jam ASC`
      )
      .all(...params);
  },

  getById(id) {
    return db.prepare('SELECT * FROM jadwal WHERE id = ?').get(Number(id));
  },

  create({
    nama,
    hari = null,
    tanggal = null,
    jam,
    is_rutin = 1,
    aktif = 1,
    repeat_until_ok,
    repeat_interval_min = 20,
    ring_loud = 0,
    link = '',
  }) {
    const cleanNama = String(nama || '').trim();
    const cleanJam = normalizeJam(jam);
    if (!cleanNama) throw new Error('Nama jadwal wajib diisi.');
    if (!cleanJam) throw new Error('Format jam tidak valid (gunakan HH:MM).');
    const cleanLink = link ? normalizeScheduleLink(link, { strict: true }) : '';

    const rutinFlag = is_rutin === false || Number(is_rutin) === 0 ? 0 : 1;
    const isDailyHari = /^\s*(?:setiap\s+hari|tiap\s+hari|harian|daily)\s*$/i.test(String(hari || ''));
    let cleanHari = isDailyHari ? 'Setiap Hari' : normalizeHari(hari);
    let cleanTanggal = normalizeDateStr(tanggal);

    if (rutinFlag === 1) {
      if (!cleanHari) {
        cleanHari = cleanTanggal ? getHariFromDateStr(cleanTanggal) : getWibParts().hari;
      }
      cleanTanggal = null;
    } else {
      if (!cleanTanggal) {
        cleanTanggal = getWibParts().dateStr;
      }
      cleanHari = getHariFromDateStr(cleanTanggal);
    }

    const aktifFlag = aktif === false || Number(aktif) === 0 ? 0 : 1;
    const defaultRepeat = inferIsPresensi({ nama: cleanNama, is_rutin: rutinFlag }) ? 1 : 0;
    const repeatFlag =
      repeat_until_ok === undefined || repeat_until_ok === null
        ? defaultRepeat
        : repeat_until_ok === false || Number(repeat_until_ok) === 0
          ? 0
          : 1;
    const rawInterval = Number(repeat_interval_min);
    const intervalMin = Number.isFinite(rawInterval) && rawInterval >= 1 && rawInterval <= 180 ? Math.round(rawInterval) : 20;
    const ringFlag = ring_loud === true || Number(ring_loud) === 1 ? 1 : 0;

    const result = db
      .prepare(
        'INSERT INTO jadwal (nama, hari, tanggal, jam, is_rutin, aktif, repeat_until_ok, repeat_interval_min, ring_loud, link) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)'
      )
      .run(cleanNama, cleanHari, cleanTanggal, cleanJam, rutinFlag, aktifFlag, repeatFlag, intervalMin, ringFlag, cleanLink);
    return this.getById(result.lastInsertRowid);
  },

  update(id, fields) {
    const existing = this.getById(id);
    if (!existing) return null;

    const nama = fields.nama !== undefined ? String(fields.nama).trim() : existing.nama;
    const jam = fields.jam !== undefined ? normalizeJam(fields.jam) : existing.jam;
    if (!nama) throw new Error('Nama jadwal wajib diisi.');
    if (!jam) throw new Error('Format jam tidak valid (gunakan HH:MM).');

    const is_rutin =
      fields.is_rutin !== undefined
        ? fields.is_rutin === false || Number(fields.is_rutin) === 0
          ? 0
          : 1
        : existing.is_rutin;

    const aktif =
      fields.aktif !== undefined
        ? fields.aktif === false || Number(fields.aktif) === 0
          ? 0
          : 1
        : existing.aktif;

    const repeat_until_ok =
      fields.repeat_until_ok !== undefined
        ? fields.repeat_until_ok === false || Number(fields.repeat_until_ok) === 0
          ? 0
          : 1
        : existing.repeat_until_ok !== undefined && existing.repeat_until_ok !== null
          ? Number(existing.repeat_until_ok)
          : 1;

    const rawInt = fields.repeat_interval_min !== undefined ? Number(fields.repeat_interval_min) : Number(existing.repeat_interval_min);
    const repeat_interval_min = Number.isFinite(rawInt) && rawInt >= 1 && rawInt <= 180 ? Math.round(rawInt) : 20;

    const ring_loud =
      fields.ring_loud !== undefined
        ? fields.ring_loud === true || Number(fields.ring_loud) === 1
          ? 1
          : 0
        : Number(existing.ring_loud) === 1
          ? 1
          : 0;

    const isDailyField =
      fields.hari !== undefined &&
      /^\s*(?:setiap\s+hari|tiap\s+hari|harian|daily)\s*$/i.test(String(fields.hari || ''));
    let hari =
      fields.hari !== undefined
        ? isDailyField
          ? 'Setiap Hari'
          : normalizeHari(fields.hari)
        : existing.hari;
    let tanggal = fields.tanggal !== undefined ? normalizeDateStr(fields.tanggal) : existing.tanggal;

    if (is_rutin === 1) {
      if (!hari) hari = tanggal ? getHariFromDateStr(tanggal) : getWibParts().hari;
      tanggal = null;
    } else {
      if (!tanggal) tanggal = getWibParts().dateStr;
      hari = getHariFromDateStr(tanggal);
    }

    const link =
      fields.link !== undefined
        ? fields.link
          ? normalizeScheduleLink(fields.link, { strict: true })
          : ''
        : String(existing.link || '');

    db.prepare(
      'UPDATE jadwal SET nama = ?, hari = ?, tanggal = ?, jam = ?, is_rutin = ?, aktif = ?, repeat_until_ok = ?, repeat_interval_min = ?, ring_loud = ?, link = ? WHERE id = ?'
    ).run(nama, hari, tanggal, jam, is_rutin, aktif, repeat_until_ok, repeat_interval_min, ring_loud, link, Number(id));
    return this.getById(id);
  },

  deactivate(id) {
    db.prepare('UPDATE jadwal SET aktif = 0 WHERE id = ?').run(Number(id));
  },

  remove(id) {
    const res = db.prepare('DELETE FROM jadwal WHERE id = ?').run(Number(id));
    return res.changes > 0;
  },

  getDueSchedules(hari, tanggal, jam) {
    return db
      .prepare(
        `SELECT * FROM jadwal
         WHERE aktif = 1 AND jam = ?
         AND (
           (is_rutin = 1 AND (lower(hari) = lower(?) OR lower(hari) = 'setiap hari'))
           OR (is_rutin = 0 AND tanggal = ?)
         )`
      )
      .all(jam, hari, tanggal);
  },

  getTodaySchedules(hari, tanggal) {
    return db
      .prepare(
        `SELECT * FROM jadwal
         WHERE aktif = 1
         AND (
           (is_rutin = 1 AND (lower(hari) = lower(?) OR lower(hari) = 'setiap hari'))
           OR (is_rutin = 0 AND tanggal = ?)
         )
         ORDER BY jam ASC`
      )
      .all(hari, tanggal);
  },
};

/* ==================== PRESENSI BERULANG SAMPAI BALAS OK ==================== */
export const presensiPendingRepo = {
  listActive() {
    return db
      .prepare('SELECT * FROM presensi_pending WHERE acknowledged = 0 ORDER BY next_trigger_at ASC, id ASC')
      .all();
  },

  getById(id) {
    return db.prepare('SELECT * FROM presensi_pending WHERE id = ?').get(Number(id));
  },

  create({ jadwal_id = null, nama, tanggal, jam_awal, interval_menit = 20, next_trigger_at, ring_loud = 0 }) {
    const cleanNama = String(nama || '').trim();
    const cleanTanggal = normalizeDateStr(tanggal) || getWibParts().dateStr;
    const cleanJam = normalizeJam(jam_awal) || getWibParts().timeStr;
    const cleanNext = normalizeDeadline(next_trigger_at);
    const interval = Math.max(1, Math.min(180, Math.round(Number(interval_menit) || 20)));
    const ringFlag = ring_loud === true || Number(ring_loud) === 1 ? 1 : 0;
    if (!cleanNama || !cleanNext) throw new Error('Data pengingat presensi berulang tidak valid.');

    // Prevent duplicate active pending loop for the same schedule on the same day
    if (jadwal_id) {
      const existing = db
        .prepare('SELECT * FROM presensi_pending WHERE jadwal_id = ? AND tanggal = ? AND acknowledged = 0')
        .get(Number(jadwal_id), cleanTanggal);
      if (existing) return existing;
    }

    const res = db
      .prepare(
        `INSERT INTO presensi_pending (jadwal_id, nama, tanggal, jam_awal, interval_menit, next_trigger_at, repeat_count, acknowledged, ring_loud)
         VALUES (?, ?, ?, ?, ?, ?, 1, 0, ?)`
      )
      .run(jadwal_id ? Number(jadwal_id) : null, cleanNama, cleanTanggal, cleanJam, interval, cleanNext, ringFlag);
    return this.getById(res.lastInsertRowid);
  },

  getDue(nowDateTimeStr) {
    return db
      .prepare('SELECT * FROM presensi_pending WHERE acknowledged = 0 AND next_trigger_at <= ? ORDER BY next_trigger_at ASC, id ASC')
      .all(nowDateTimeStr);
  },

  bumpRepeat(id, nextTriggerAt, nextCount) {
    const cleanNext = normalizeDeadline(nextTriggerAt);
    if (!cleanNext) return null;
    db.prepare('UPDATE presensi_pending SET next_trigger_at = ?, repeat_count = ? WHERE id = ?').run(
      cleanNext,
      Math.max(1, Number(nextCount) || 1),
      Number(id)
    );
    return this.getById(id);
  },

  acknowledgeById(id, ackAt = getWibParts().dateTimeStr) {
    const existing = this.getById(id);
    if (!existing || existing.acknowledged) return null;
    db.prepare('UPDATE presensi_pending SET acknowledged = 1, acknowledged_at = ? WHERE id = ?').run(
      String(ackAt || ''),
      Number(id)
    );
    return this.getById(id);
  },

  acknowledgeByJadwalId(jadwalId, ackAt = getWibParts().dateTimeStr) {
    const id = Number(jadwalId);
    if (!Number.isFinite(id) || id <= 0) return [];
    const active = db
      .prepare('SELECT * FROM presensi_pending WHERE jadwal_id = ? AND acknowledged = 0 ORDER BY id ASC')
      .all(id);
    if (!active.length) return [];
    db.prepare(
      'UPDATE presensi_pending SET acknowledged = 1, acknowledged_at = ? WHERE jadwal_id = ? AND acknowledged = 0'
    ).run(String(ackAt || ''), id);
    return active;
  },

  acknowledgeAll(ackAt = getWibParts().dateTimeStr) {
    const active = this.listActive();
    if (!active.length) return [];
    db.prepare('UPDATE presensi_pending SET acknowledged = 1, acknowledged_at = ? WHERE acknowledged = 0').run(
      String(ackAt || '')
    );
    return active;
  },
};

/* ==================== MODUL 2: TUGAS ==================== */
export const tugasRepo = {
  list({ selesai } = {}) {
    if (selesai !== undefined && selesai !== null && selesai !== '') {
      const flag = Number(selesai) ? 1 : 0;
      return db
        .prepare('SELECT * FROM tugas WHERE selesai = ? ORDER BY deadline ASC, id DESC')
        .all(flag);
    }
    return db
      .prepare('SELECT * FROM tugas ORDER BY selesai ASC, deadline ASC, id DESC')
      .all();
  },

  getById(id) {
    return db.prepare('SELECT * FROM tugas WHERE id = ?').get(Number(id));
  },

  create({ judul, matkul = '', deadline }) {
    const cleanJudul = String(judul || '').trim();
    const cleanDeadline = normalizeDeadline(deadline);
    if (!cleanJudul) throw new Error('Judul tugas wajib diisi.');
    if (!cleanDeadline) throw new Error('Format deadline tidak valid (YYYY-MM-DD HH:MM).');

    const res = db
      .prepare('INSERT INTO tugas (judul, matkul, deadline) VALUES (?, ?, ?)')
      .run(cleanJudul, String(matkul || '').trim(), cleanDeadline);
    return this.getById(res.lastInsertRowid);
  },

  update(id, fields) {
    const existing = this.getById(id);
    if (!existing) return null;

    const judul = fields.judul !== undefined ? String(fields.judul).trim() : existing.judul;
    const matkul = fields.matkul !== undefined ? String(fields.matkul || '').trim() : existing.matkul;
    const deadline =
      fields.deadline !== undefined ? normalizeDeadline(fields.deadline) : existing.deadline;
    if (!judul) throw new Error('Judul tugas wajib diisi.');
    if (!deadline) throw new Error('Format deadline tidak valid.');

    const selesai =
      fields.selesai !== undefined
        ? fields.selesai === true || Number(fields.selesai) === 1
          ? 1
          : 0
        : existing.selesai;

    const notif_h1 =
      fields.deadline !== undefined && deadline !== existing.deadline
        ? 0
        : existing.notif_h1;
    const notif_h3jam =
      fields.deadline !== undefined && deadline !== existing.deadline
        ? 0
        : existing.notif_h3jam;

    db.prepare(
      'UPDATE tugas SET judul = ?, matkul = ?, deadline = ?, selesai = ?, notif_h1 = ?, notif_h3jam = ? WHERE id = ?'
    ).run(judul, matkul, deadline, selesai, notif_h1, notif_h3jam, Number(id));
    return this.getById(id);
  },

  markNotif(id, { notif_h1, notif_h3jam }) {
    const existing = this.getById(id);
    if (!existing) return;
    db.prepare('UPDATE tugas SET notif_h1 = ?, notif_h3jam = ? WHERE id = ?').run(
      notif_h1 !== undefined ? notif_h1 : existing.notif_h1,
      notif_h3jam !== undefined ? notif_h3jam : existing.notif_h3jam,
      Number(id)
    );
  },

  findActiveByKeywords(terms = []) {
    const active = this.list({ selesai: 0 });
    const cleaned = terms
      .filter(Boolean)
      .flatMap((t) => String(t).toLowerCase().split(/\s+/))
      .filter((w) => w.length >= 2 && !['tugas', 'yang', 'udah', 'sudah', 'kelar', 'selesai', 'matkul'].includes(w));

    if (!cleaned.length) return active;

    const scored = active
      .map((t) => {
        const hay = `${t.judul} ${t.matkul || ''}`.toLowerCase();
        let score = 0;
        for (const token of cleaned) {
          if (hay.includes(token)) score += token.length;
        }
        return { task: t, score };
      })
      .filter((x) => x.score > 0)
      .sort((a, b) => b.score - a.score);

    return scored.map((x) => x.task);
  },

  remove(id) {
    const res = db.prepare('DELETE FROM tugas WHERE id = ?').run(Number(id));
    return res.changes > 0;
  },
};

/* ==================== MODUL 3A: MEMORI PACAR ==================== */
export const memoriRepo = {
  list({ tanggal, tanggal_mulai, tanggal_akhir, q, limit = 100 } = {}) {
    const conditions = [];
    const params = [];

    if (tanggal) {
      const norm = normalizeDateStr(tanggal);
      if (norm) {
        conditions.push('tanggal = ?');
        params.push(norm);
      }
    } else {
      if (tanggal_mulai) {
        const start = normalizeDateStr(tanggal_mulai);
        if (start) {
          conditions.push('tanggal >= ?');
          params.push(start);
        }
      }
      if (tanggal_akhir) {
        const end = normalizeDateStr(tanggal_akhir);
        if (end) {
          conditions.push('tanggal <= ?');
          params.push(end);
        }
      }
    }

    if (q && String(q).trim()) {
      const tokens = String(q)
        .trim()
        .split(/\s+/)
        .filter((w) => w.length >= 2);
      if (tokens.length) {
        const tokenSql = tokens
          .map(() => '(lower(isi) LIKE ? OR lower(coalesce(deskripsi, \'\')) LIKE ? OR lower(hari) LIKE ?)')
          .join(' OR ');
        conditions.push(`(${tokenSql})`);
        for (const tok of tokens) {
          const pattern = `%${tok.toLowerCase()}%`;
          params.push(pattern, pattern, pattern);
        }
      }
    }

    const where = conditions.length ? `WHERE ${conditions.join(' AND ')}` : '';
    params.push(Number(limit) || 100);

    return db
      .prepare(`SELECT * FROM memori_pacar ${where} ORDER BY tanggal DESC, id DESC LIMIT ?`)
      .all(...params);
  },

  getById(id) {
    return db.prepare('SELECT * FROM memori_pacar WHERE id = ?').get(Number(id));
  },

  create({ tanggal, hari, isi, deskripsi = '', media_path = null }) {
    const cleanIsi = String(isi || '').trim();
    if (!cleanIsi) throw new Error('Isi catatan memori wajib diisi.');

    const cleanTanggal = normalizeDateStr(tanggal) || getWibParts().dateStr;
    const cleanHari = normalizeHari(hari) || getHariFromDateStr(cleanTanggal);
    const cleanDeskripsi = String(deskripsi || '').trim();

    const res = db
      .prepare('INSERT INTO memori_pacar (tanggal, hari, isi, deskripsi, media_path) VALUES (?, ?, ?, ?, ?)')
      .run(cleanTanggal, cleanHari, cleanIsi, cleanDeskripsi, media_path || null);
    return this.getById(res.lastInsertRowid);
  },

  update(id, fields = {}) {
    const existing = this.getById(id);
    if (!existing) return null;

    const isi = fields.isi !== undefined ? String(fields.isi || '').trim() : existing.isi;
    if (!isi) throw new Error('Isi catatan memori wajib diisi.');

    const tanggal =
      fields.tanggal !== undefined
        ? normalizeDateStr(fields.tanggal) || existing.tanggal
        : existing.tanggal;
    const hari =
      fields.hari !== undefined
        ? normalizeHari(fields.hari) || getHariFromDateStr(tanggal)
        : getHariFromDateStr(tanggal);
    const deskripsi =
      fields.deskripsi !== undefined ? String(fields.deskripsi || '').trim() : existing.deskripsi || '';

    let media_path = existing.media_path;
    if (fields.media_path !== undefined) {
      if (existing.media_path && existing.media_path !== fields.media_path) {
        const oldAbs = resolveUploadPath(existing.media_path);
        if (oldAbs && fs.existsSync(oldAbs)) {
          try {
            fs.unlinkSync(oldAbs);
          } catch {
            // ignore
          }
        }
      }
      media_path = fields.media_path;
    }

    db.prepare(
      'UPDATE memori_pacar SET tanggal = ?, hari = ?, isi = ?, deskripsi = ?, media_path = ? WHERE id = ?'
    ).run(tanggal, hari, isi, deskripsi, media_path, Number(id));
    return this.getById(id);
  },

  remove(id) {
    const existing = this.getById(id);
    if (!existing) return false;
    const res = db.prepare('DELETE FROM memori_pacar WHERE id = ?').run(Number(id));
    if (res.changes > 0 && existing.media_path) {
      const absPath = resolveUploadPath(existing.media_path);
      if (absPath && fs.existsSync(absPath)) {
        try {
          fs.unlinkSync(absPath);
        } catch {
          // ignore cleanup failure
        }
      }
    }
    return res.changes > 0;
  },
};

/* ==================== MODUL 3B: MOMEN & WISHLIST ==================== */
function enrichWishlistRow(row, settings, nowDate = new Date()) {
  if (!row) return null;
  const effDays = parseNotifDays(row.notif_days, settings.momentDefaultDays);
  const effJam = normalizeJam(row.notif_jam) || settings.momentDefaultTime;
  const ulang = normalizeRecurrence(row.ulang);

  if (row.tipe === 'MOMEN' && row.tanggal) {
    const calc = getDaysUntilMoment(row.tanggal, nowDate, ulang);
    return {
      ...row,
      ulang,
      next_date: calc?.nextDate || row.tanggal,
      days_until: calc?.daysUntil ?? null,
      milestone_count: calc?.milestoneCount ?? null,
      effective_notif_days: effDays,
      effective_notif_jam: effJam,
    };
  }
  return {
    ...row,
    ulang,
    next_date: null,
    days_until: null,
    milestone_count: null,
    effective_notif_days: effDays,
    effective_notif_jam: effJam,
  };
}

export const wishlistRepo = {
  list({ tipe } = {}, nowDate = new Date()) {
    const rows =
      tipe && ['WISHLIST', 'MOMEN'].includes(String(tipe).toUpperCase())
        ? db
            .prepare('SELECT * FROM momen_wishlist WHERE tipe = ? ORDER BY terpenuhi ASC, id DESC')
            .all(String(tipe).toUpperCase())
        : db
            .prepare('SELECT * FROM momen_wishlist ORDER BY tipe ASC, terpenuhi ASC, id DESC')
            .all();

    const settings = settingsRepo.getNotificationSettings();
    const enriched = rows.map((row) => enrichWishlistRow(row, settings, nowDate));

    // Sort MOMEN by closest upcoming date first (days_until ASC: H-0, H-1, H-7..., past/null & done at bottom)
    enriched.sort((a, b) => {
      if (a.tipe !== b.tipe) return a.tipe.localeCompare(b.tipe);
      const aDone = Number(a.terpenuhi) ? 1 : 0;
      const bDone = Number(b.terpenuhi) ? 1 : 0;
      if (aDone !== bDone) return aDone - bDone;

      if (a.tipe === 'MOMEN') {
        const aDays =
          typeof a.days_until === 'number' && Number.isFinite(a.days_until) ? a.days_until : Number.POSITIVE_INFINITY;
        const bDays =
          typeof b.days_until === 'number' && Number.isFinite(b.days_until) ? b.days_until : Number.POSITIVE_INFINITY;
        if (aDays !== bDays) return aDays - bDays;
        const titleCmp = String(a.judul || '').localeCompare(String(b.judul || ''), 'id');
        if (titleCmp !== 0) return titleCmp;
      }
      return b.id - a.id;
    });

    return enriched;
  },

  getById(id) {
    const row = db.prepare('SELECT * FROM momen_wishlist WHERE id = ?').get(Number(id));
    if (!row) return null;
    return enrichWishlistRow(row, settingsRepo.getNotificationSettings());
  },

  create({
    tipe = 'WISHLIST',
    judul,
    tanggal = null,
    catatan = '',
    terpenuhi = 0,
    notif_days = '',
    notif_jam = '',
    ulang = 'TAHUNAN',
  }) {
    const cleanTipe = String(tipe || 'WISHLIST').toUpperCase() === 'MOMEN' ? 'MOMEN' : 'WISHLIST';
    const cleanJudul = String(judul || '').trim();
    if (!cleanJudul) throw new Error('Judul wishlist/momen wajib diisi.');

    const cleanTanggal = tanggal ? normalizeDateStr(tanggal) || String(tanggal).trim() : null;
    const flag = terpenuhi === true || Number(terpenuhi) === 1 ? 1 : 0;
    const cleanNotifDays = cleanTipe === 'MOMEN' ? formatNotifDaysCsv(notif_days) : '';
    const cleanNotifJam = cleanTipe === 'MOMEN' ? normalizeJam(notif_jam) || '' : '';
    const cleanUlang = cleanTipe === 'MOMEN' ? normalizeRecurrence(ulang) : 'TAHUNAN';

    const res = db
      .prepare(
        'INSERT INTO momen_wishlist (tipe, judul, tanggal, catatan, terpenuhi, notif_days, notif_jam, ulang) VALUES (?, ?, ?, ?, ?, ?, ?, ?)'
      )
      .run(
        cleanTipe,
        cleanJudul,
        cleanTanggal,
        String(catatan || '').trim(),
        flag,
        cleanNotifDays,
        cleanNotifJam,
        cleanUlang
      );
    return this.getById(res.lastInsertRowid);
  },

  update(id, fields) {
    const existing = db.prepare('SELECT * FROM momen_wishlist WHERE id = ?').get(Number(id));
    if (!existing) return null;

    const tipe =
      fields.tipe !== undefined
        ? String(fields.tipe).toUpperCase() === 'MOMEN'
          ? 'MOMEN'
          : 'WISHLIST'
        : existing.tipe;
    const judul = fields.judul !== undefined ? String(fields.judul).trim() : existing.judul;
    if (!judul) throw new Error('Judul wajib diisi.');
    const tanggal =
      fields.tanggal !== undefined
        ? fields.tanggal
          ? normalizeDateStr(fields.tanggal) || String(fields.tanggal).trim()
          : null
        : existing.tanggal;
    const catatan =
      fields.catatan !== undefined ? String(fields.catatan || '').trim() : existing.catatan;
    const terpenuhi =
      fields.terpenuhi !== undefined
        ? fields.terpenuhi === true || Number(fields.terpenuhi) === 1
          ? 1
          : 0
        : existing.terpenuhi;

    const notif_days =
      fields.notif_days !== undefined
        ? tipe === 'MOMEN'
          ? formatNotifDaysCsv(fields.notif_days)
          : ''
        : existing.notif_days || '';
    const notif_jam =
      fields.notif_jam !== undefined
        ? tipe === 'MOMEN'
          ? normalizeJam(fields.notif_jam) || ''
          : ''
        : existing.notif_jam || '';
    const ulang =
      fields.ulang !== undefined
        ? tipe === 'MOMEN'
          ? normalizeRecurrence(fields.ulang)
          : 'TAHUNAN'
        : normalizeRecurrence(existing.ulang);

    db.prepare(
      'UPDATE momen_wishlist SET tipe = ?, judul = ?, tanggal = ?, catatan = ?, terpenuhi = ?, notif_days = ?, notif_jam = ?, ulang = ? WHERE id = ?'
    ).run(tipe, judul, tanggal, catatan, terpenuhi, notif_days, notif_jam, ulang, Number(id));
    return this.getById(id);
  },

  remove(id) {
    const res = db.prepare('DELETE FROM momen_wishlist WHERE id = ?').run(Number(id));
    return res.changes > 0;
  },

  getUpcomingMoments(maxDays = 7, nowDate = new Date()) {
    const moments = db
      .prepare("SELECT * FROM momen_wishlist WHERE tipe = 'MOMEN' AND terpenuhi = 0 AND tanggal IS NOT NULL")
      .all();
    const settings = settingsRepo.getNotificationSettings();

    return moments
      .map((m) => {
        const ulang = normalizeRecurrence(m.ulang);
        const calc = getDaysUntilMoment(m.tanggal, nowDate, ulang);
        if (!calc) return null;
        return {
          ...m,
          ulang,
          next_date: calc.nextDate,
          days_until: calc.daysUntil,
          milestone_count: calc.milestoneCount ?? null,
          effective_notif_days: parseNotifDays(m.notif_days, settings.momentDefaultDays),
          effective_notif_jam: normalizeJam(m.notif_jam) || settings.momentDefaultTime,
        };
      })
      .filter((m) => m && m.days_until >= 0 && m.days_until <= maxDays)
      .sort((a, b) => a.days_until - b.days_until);
  },
};

/* ==================== MODUL 5: QUICK VAULT ==================== */
export const vaultRepo = {
  list({ tipe, q } = {}) {
    const conditions = [];
    const params = [];
    if (tipe && ['LINK', 'FILE'].includes(String(tipe).toUpperCase())) {
      conditions.push('tipe = ?');
      params.push(String(tipe).toUpperCase());
    }
    if (q && String(q).trim()) {
      const pattern = `%${String(q).trim().toLowerCase()}%`;
      conditions.push('(lower(kata_kunci) LIKE ? OR lower(konten) LIKE ?)');
      params.push(pattern, pattern);
    }
    const where = conditions.length ? `WHERE ${conditions.join(' AND ')}` : '';
    return db.prepare(`SELECT * FROM vault ${where} ORDER BY created_at DESC, id DESC`).all(...params);
  },

  getById(id) {
    return db.prepare('SELECT * FROM vault WHERE id = ?').get(Number(id));
  },

  getLatest() {
    return db.prepare('SELECT * FROM vault ORDER BY id DESC LIMIT 1').get();
  },

  create({ kata_kunci, konten, tipe = 'LINK' }) {
    const cleanKey = String(kata_kunci || '').trim();
    const cleanKonten = String(konten || '').trim();
    const cleanTipe = String(tipe || 'LINK').toUpperCase() === 'FILE' ? 'FILE' : 'LINK';
    if (!cleanKey) throw new Error('Kata kunci vault wajib diisi.');
    if (!cleanKonten) throw new Error('Konten/file vault wajib diisi.');

    const res = db
      .prepare('INSERT INTO vault (kata_kunci, konten, tipe) VALUES (?, ?, ?)')
      .run(cleanKey, cleanKonten, cleanTipe);
    return this.getById(res.lastInsertRowid);
  },

  update(id, fields = {}) {
    const existing = this.getById(id);
    if (!existing) return null;

    const kata_kunci =
      fields.kata_kunci !== undefined ? String(fields.kata_kunci || '').trim() : existing.kata_kunci;
    if (!kata_kunci) throw new Error('Kata kunci vault wajib diisi.');

    const konten =
      fields.konten !== undefined && existing.tipe === 'LINK'
        ? String(fields.konten || '').trim() || existing.konten
        : existing.konten;

    db.prepare('UPDATE vault SET kata_kunci = ?, konten = ? WHERE id = ?').run(
      kata_kunci,
      konten,
      Number(id)
    );
    return this.getById(id);
  },

  search(query) {
    const all = db.prepare('SELECT * FROM vault ORDER BY id DESC').all();
    const q = String(query || '').trim().toLowerCase();
    if (!q) return all;

    const tokens = q
      .split(/\s+/)
      .filter((w) => w.length >= 2 && !['minta', 'cari', 'tolong', 'link', 'file', 'dokumen', 'yang', 'dong'].includes(w));

    const effectiveTokens = tokens.length ? tokens : [q];

    return all
      .map((item) => {
        const keyLower = item.kata_kunci.toLowerCase();
        const contentLower = item.konten.toLowerCase();
        let score = 0;
        if (keyLower === q) score += 100;
        if (keyLower.includes(q)) score += 40;
        for (const tok of effectiveTokens) {
          if (keyLower.includes(tok)) score += 10 + tok.length;
          else if (contentLower.includes(tok)) score += 4;
        }
        return { item, score };
      })
      .filter((x) => x.score > 0)
      .sort((a, b) => b.score - a.score)
      .map((x) => x.item);
  },

  remove(id) {
    const existing = this.getById(id);
    if (!existing) return false;
    const res = db.prepare('DELETE FROM vault WHERE id = ?').run(Number(id));
    if (res.changes > 0 && existing.tipe === 'FILE' && existing.konten) {
      const absPath = resolveUploadPath(existing.konten);
      if (absPath && fs.existsSync(absPath)) {
        try {
          fs.unlinkSync(absPath);
        } catch {
          // ignore cleanup failure
        }
      }
    }
    return res.changes > 0;
  },
};

/* ==================== MODUL 6: KEUANGAN (PENGELUARAN & PEMASUKAN) ==================== */
export const pengeluaranRepo = {
  list({ tanggal_mulai, tanggal_akhir, month, kategori, tipe } = {}) {
    const conditions = [];
    const params = [];

    if (month && /^\d{4}-\d{2}$/.test(month)) {
      conditions.push("substr(tanggal, 1, 7) = ?");
      params.push(month);
    } else {
      if (tanggal_mulai) {
        const start = normalizeDateStr(tanggal_mulai);
        if (start) {
          conditions.push('tanggal >= ?');
          params.push(start);
        }
      }
      if (tanggal_akhir) {
        const end = normalizeDateStr(tanggal_akhir);
        if (end) {
          conditions.push('tanggal <= ?');
          params.push(end);
        }
      }
    }

    if (tipe && ['PENGELUARAN', 'PEMASUKAN'].includes(String(tipe).toUpperCase())) {
      const cleanTipe = String(tipe).toUpperCase();
      if (cleanTipe === 'PEMASUKAN') {
        conditions.push("tipe = 'PEMASUKAN'");
      } else {
        conditions.push("(tipe IS NULL OR tipe != 'PEMASUKAN')");
      }
    }

    if (kategori && String(kategori).trim()) {
      conditions.push('kategori = ?');
      params.push(String(kategori).trim());
    }

    const where = conditions.length ? `WHERE ${conditions.join(' AND ')}` : '';
    return db
      .prepare(`SELECT * FROM pengeluaran ${where} ORDER BY tanggal DESC, id DESC`)
      .all(...params)
      .map((row) => ({
        ...row,
        tipe: normalizeFinanceType(row.tipe),
      }));
  },

  getById(id) {
    const row = db.prepare('SELECT * FROM pengeluaran WHERE id = ?').get(Number(id));
    if (!row) return null;
    return { ...row, tipe: normalizeFinanceType(row.tipe) };
  },

  getLatest({ tipe } = {}) {
    let row;
    const cleanTipe = tipe ? String(tipe).toUpperCase() : '';
    if (cleanTipe === 'PEMASUKAN') {
      row = db.prepare("SELECT * FROM pengeluaran WHERE tipe = 'PEMASUKAN' ORDER BY id DESC LIMIT 1").get();
    } else if (cleanTipe === 'PENGELUARAN') {
      row = db
        .prepare("SELECT * FROM pengeluaran WHERE (tipe IS NULL OR tipe != 'PEMASUKAN') ORDER BY id DESC LIMIT 1")
        .get();
    } else {
      row = db.prepare('SELECT * FROM pengeluaran ORDER BY id DESC LIMIT 1').get();
    }
    if (!row) return null;
    return { ...row, tipe: normalizeFinanceType(row.tipe) };
  },

  findRecentByQuery(query = '', { tipe } = {}) {
    const raw = String(query || '').trim();
    const cleanTipe =
      tipe && ['PEMASUKAN', 'PENGELUARAN'].includes(String(tipe).toUpperCase())
        ? String(tipe).toUpperCase()
        : null;

    if (!raw || /^(?:terakhir|barusan|tadi|terbaru|last|latest|itu|ini)$/i.test(raw)) {
      const latest = this.getLatest(cleanTipe ? { tipe: cleanTipe } : {});
      return latest ? [latest] : [];
    }

    const explicitIdMatch = raw.match(/^#(\d+)$/);
    if (explicitIdMatch) {
      const byId = this.getById(Number(explicitIdMatch[1]));
      if (byId && (!cleanTipe || byId.tipe === cleanTipe)) return [byId];
      return [];
    }

    const bareIdMatch = raw.match(/^(\d{1,4})$/);
    if (bareIdMatch) {
      const byId = this.getById(Number(bareIdMatch[1]));
      if (byId && (!cleanTipe || byId.tipe === cleanTipe)) return [byId];
    }

    let recent = db
      .prepare('SELECT * FROM pengeluaran ORDER BY id DESC LIMIT 50')
      .all()
      .map((row) => ({ ...row, tipe: normalizeFinanceType(row.tipe) }));
    if (cleanTipe) {
      recent = recent.filter((r) => r.tipe === cleanTipe);
    }

    const nomOnly = raw.match(/^[+-]?\s*(?:rp\.?\s*)?(\d+(?:[.,]\d+)*)\s*(rb|ribu|k|jt|juta)?$/i);
    if (nomOnly) {
      const targetNom = parseIndonesianNominal(nomOnly[1], nomOnly[2]);
      if (targetNom > 0) {
        const exactNom = recent.filter((r) => Number(r.nominal) === targetNom);
        if (exactNom.length) return exactNom;
      }
    }

    const low = raw.toLowerCase();
    const direct = recent.filter((r) => {
      const hay = `${r.item} ${r.kategori} ${r.nominal} ${r.tanggal} ${r.tipe}`.toLowerCase();
      return hay.includes(low);
    });
    if (direct.length) return direct;

    // Token-based match supporting mixed item + Indonesian nominal (e.g. "kopi 20k", "pengeluaran 50k")
    const tokens = raw.split(/\s+/).filter(Boolean);
    if (tokens.length > 1) {
      return recent.filter((r) => {
        const hay = `${r.item} ${r.kategori} ${r.nominal} ${r.tanggal} ${r.tipe}`.toLowerCase();
        return tokens.every((tok) => {
          const m = tok.match(/^[+-]?\s*(?:rp\.?\s*)?(\d+(?:[.,]\d+)*)\s*(rb|ribu|k|jt|juta)?$/i);
          if (m) {
            const n = parseIndonesianNominal(m[1], m[2]);
            if (n > 0 && Number(r.nominal) === n) return true;
          }
          return hay.includes(tok.toLowerCase());
        });
      });
    }
    return [];
  },

  update(id, fields = {}) {
    const existing = this.getById(id);
    if (!existing) return null;

    const nextTipe = fields.tipe !== undefined ? normalizeFinanceType(fields.tipe) : existing.tipe;
    let nextItem = fields.item !== undefined ? String(fields.item || '').trim() : existing.item;
    if (!nextItem) nextItem = nextTipe === 'PEMASUKAN' ? 'Uang Masuk' : 'Pengeluaran';

    // When flipping between Pengeluaran <-> Pemasukan without custom item rename, swap generic label cleanly
    if (fields.tipe !== undefined && fields.item === undefined) {
      if (nextTipe === 'PEMASUKAN' && /^pengeluaran$/i.test(nextItem)) {
        nextItem = 'Uang Masuk';
      } else if (nextTipe === 'PENGELUARAN' && /^uang\s+masuk$|^pemasukan$/i.test(nextItem)) {
        nextItem = 'Pengeluaran';
      }
    }

    const nextNominal =
      fields.nominal !== undefined && fields.nominal !== null && fields.nominal !== ''
        ? Math.round(Number(fields.nominal))
        : existing.nominal;
    if (!Number.isFinite(nextNominal) || nextNominal <= 0) {
      throw new Error('Nominal harus berupa angka positif.');
    }

    const nextTanggal =
      fields.tanggal !== undefined && fields.tanggal
        ? normalizeDateStr(fields.tanggal) || existing.tanggal
        : existing.tanggal;

    const itemChanged =
      fields.item !== undefined && nextItem.toLowerCase() !== String(existing.item || '').toLowerCase();
    const tipeChanged = fields.tipe !== undefined && nextTipe !== existing.tipe;
    const rawKat =
      fields.kategori !== undefined
        ? fields.kategori
        : tipeChanged || itemChanged
          ? nextItem
          : existing.kategori;
    const nextKategori =
      nextTipe === 'PEMASUKAN' ? normalizeIncomeCategory(rawKat || nextItem) : normalizeCategory(rawKat || nextItem);

    db.prepare(
      'UPDATE pengeluaran SET tanggal = ?, item = ?, nominal = ?, kategori = ?, tipe = ? WHERE id = ?'
    ).run(nextTanggal, nextItem, nextNominal, nextKategori, nextTipe, Number(id));
    return this.getById(id);
  },

  create({ tanggal, item, nominal, kategori = 'Lainnya', tipe = 'PENGELUARAN' }) {
    const cleanTipe = normalizeFinanceType(tipe);
    const cleanItem = String(item || '').trim();
    const cleanNominal = Math.round(Number(nominal));
    if (!cleanItem) throw new Error(`Nama item ${cleanTipe === 'PEMASUKAN' ? 'pemasukan' : 'pengeluaran'} wajib diisi.`);
    if (!Number.isFinite(cleanNominal) || cleanNominal <= 0) {
      throw new Error('Nominal harus berupa angka positif.');
    }

    const cleanTanggal = normalizeDateStr(tanggal) || getWibParts().dateStr;
    const cleanKategori =
      cleanTipe === 'PEMASUKAN' ? normalizeIncomeCategory(kategori || cleanItem) : normalizeCategory(kategori || cleanItem);

    const res = db
      .prepare('INSERT INTO pengeluaran (tanggal, item, nominal, kategori, tipe) VALUES (?, ?, ?, ?, ?)')
      .run(cleanTanggal, cleanItem, cleanNominal, cleanKategori, cleanTipe);
    return this.getById(res.lastInsertRowid);
  },

  createMany(items, defaultTanggal, defaultTipe = 'PENGELUARAN') {
    const cleanDefaultTanggal = normalizeDateStr(defaultTanggal) || getWibParts().dateStr;
    const cleanDefaultTipe = normalizeFinanceType(defaultTipe);
    const insert = db.prepare(
      'INSERT INTO pengeluaran (tanggal, item, nominal, kategori, tipe) VALUES (?, ?, ?, ?, ?)'
    );
    const created = [];
    const tx = db.transaction((list) => {
      for (const entry of list) {
        const cleanItem = String(entry.item || '').trim();
        const cleanNominal = Math.round(Number(entry.nominal));
        if (!cleanItem || !Number.isFinite(cleanNominal) || cleanNominal <= 0) continue;
        const tgl = normalizeDateStr(entry.tanggal) || cleanDefaultTanggal;
        const tipe = entry.tipe ? normalizeFinanceType(entry.tipe) : cleanDefaultTipe;
        const kat =
          tipe === 'PEMASUKAN'
            ? normalizeIncomeCategory(entry.kategori || cleanItem)
            : normalizeCategory(entry.kategori || cleanItem);
        const res = insert.run(tgl, cleanItem, cleanNominal, kat, tipe);
        created.push(this.getById(res.lastInsertRowid));
      }
    });
    tx(items);
    return created;
  },

  getSummary({ tanggal_mulai, tanggal_akhir, month } = {}) {
    const rows = this.list({ tanggal_mulai, tanggal_akhir, month });
    let totalExpense = 0;
    let totalIncome = 0;
    let expenseCount = 0;
    let incomeCount = 0;

    const byCategory = {};
    for (const cat of ALLOWED_CATEGORIES) byCategory[cat] = 0;
    const incomeByCategory = {};
    for (const cat of INCOME_CATEGORIES) incomeByCategory[cat] = 0;

    for (const row of rows) {
      const val = Number(row.nominal) || 0;
      if (row.tipe === 'PEMASUKAN') {
        totalIncome += val;
        incomeCount += 1;
        const cat = incomeByCategory[row.kategori] !== undefined ? row.kategori : 'Lainnya';
        incomeByCategory[cat] += val;
      } else {
        totalExpense += val;
        expenseCount += 1;
        const cat = byCategory[row.kategori] !== undefined ? row.kategori : 'Lainnya';
        byCategory[cat] += val;
      }
    }

    return {
      total: totalExpense, // kept for backward compatibility
      totalExpense,
      totalIncome,
      balance: totalIncome - totalExpense,
      count: rows.length,
      expenseCount,
      incomeCount,
      byCategory,
      incomeByCategory,
      items: rows,
    };
  },

  getAllTimeTotals() {
    const row = db
      .prepare(
        `SELECT
           COALESCE(SUM(CASE WHEN tipe = 'PEMASUKAN' THEN nominal ELSE 0 END), 0) AS totalIncome,
           COALESCE(SUM(CASE WHEN tipe IS NULL OR tipe != 'PEMASUKAN' THEN nominal ELSE 0 END), 0) AS totalExpense,
           COUNT(*) AS count
         FROM pengeluaran`
      )
      .get();
    const totalIncome = Number(row?.totalIncome) || 0;
    const totalExpense = Number(row?.totalExpense) || 0;
    return {
      totalIncome,
      totalExpense,
      balance: totalIncome - totalExpense,
      count: Number(row?.count) || 0,
    };
  },

  remove(id) {
    const res = db.prepare('DELETE FROM pengeluaran WHERE id = ?').run(Number(id));
    return res.changes > 0;
  },
};

/* ==================== BUDGET BULANAN ==================== */
export const DEFAULT_BUDGET_CONFIG = {
  monthlyLimit: 0,
  byCategory: {
    'Makan & Minum': 0,
    Transportasi: 0,
    Akademik: 0,
    Hiburan: 0,
    Lainnya: 0,
  },
};

export const budgetRepo = {
  get() {
    const saved = stateRepo.getJson('finance_budgets', {}) || {};
    const byCategory = {};
    for (const cat of ALLOWED_CATEGORIES) {
      byCategory[cat] = Math.max(0, Math.round(Number(saved?.byCategory?.[cat]) || 0));
    }
    return {
      monthlyLimit: Math.max(0, Math.round(Number(saved?.monthlyLimit) || 0)),
      byCategory,
    };
  },

  update(patch = {}) {
    const current = this.get();
    const monthlyLimit =
      patch.monthlyLimit !== undefined
        ? Math.max(0, Math.round(Number(patch.monthlyLimit) || 0))
        : current.monthlyLimit;
    const byCategory = { ...current.byCategory };
    if (patch.byCategory && typeof patch.byCategory === 'object') {
      for (const cat of ALLOWED_CATEGORIES) {
        if (patch.byCategory[cat] !== undefined) {
          byCategory[cat] = Math.max(0, Math.round(Number(patch.byCategory[cat]) || 0));
        }
      }
    }
    const next = { monthlyLimit, byCategory };
    stateRepo.setJson('finance_budgets', next);
    return next;
  },
};

/* ==================== QUICK REMINDERS (/r) ==================== */
export const reminderRepo = {
  list({ selesai } = {}) {
    if (selesai !== undefined && selesai !== null && selesai !== '') {
      return db
        .prepare('SELECT * FROM quick_reminders WHERE selesai = ? ORDER BY trigger_at ASC, id ASC')
        .all(Number(selesai) ? 1 : 0);
    }
    return db
      .prepare('SELECT * FROM quick_reminders ORDER BY selesai ASC, trigger_at ASC, id DESC LIMIT 100')
      .all();
  },

  getById(id) {
    return db.prepare('SELECT * FROM quick_reminders WHERE id = ?').get(Number(id));
  },

  create({ pesan, trigger_at, ring_loud = 0 }) {
    const cleanPesan = String(pesan || '').trim();
    const cleanTrigger = normalizeDeadline(trigger_at);
    if (!cleanPesan) throw new Error('Pesan pengingat wajib diisi.');
    if (!cleanTrigger) throw new Error('Waktu pengingat tidak valid.');
    const ringFlag = ring_loud === true || Number(ring_loud) === 1 ? 1 : 0;
    const res = db
      .prepare('INSERT INTO quick_reminders (pesan, trigger_at, selesai, ring_loud) VALUES (?, ?, 0, ?)')
      .run(cleanPesan, cleanTrigger, ringFlag);
    return this.getById(res.lastInsertRowid);
  },

  getDue(nowDateTimeStr) {
    return db
      .prepare('SELECT * FROM quick_reminders WHERE selesai = 0 AND trigger_at <= ? ORDER BY trigger_at ASC')
      .all(nowDateTimeStr);
  },

  markDone(id) {
    db.prepare('UPDATE quick_reminders SET selesai = 1 WHERE id = ?').run(Number(id));
    return this.getById(id);
  },

  update(id, fields = {}) {
    const existing = this.getById(id);
    if (!existing) return null;

    const pesan = fields.pesan !== undefined ? String(fields.pesan || '').trim() : existing.pesan;
    if (!pesan) throw new Error('Pesan pengingat wajib diisi.');

    const trigger_at =
      fields.trigger_at !== undefined ? normalizeDeadline(fields.trigger_at) : existing.trigger_at;
    if (!trigger_at) throw new Error('Waktu pengingat tidak valid.');

    const ring_loud =
      fields.ring_loud !== undefined
        ? fields.ring_loud === true || Number(fields.ring_loud) === 1
          ? 1
          : 0
        : Number(existing.ring_loud) === 1
          ? 1
          : 0;

    const selesai =
      fields.selesai !== undefined
        ? fields.selesai === true || Number(fields.selesai) === 1
          ? 1
          : 0
        : Number(existing.selesai) === 1
          ? 1
          : 0;

    db.prepare(
      'UPDATE quick_reminders SET pesan = ?, trigger_at = ?, ring_loud = ?, selesai = ? WHERE id = ?'
    ).run(pesan, trigger_at, ring_loud, selesai, Number(id));
    return this.getById(id);
  },

  remove(id) {
    const res = db.prepare('DELETE FROM quick_reminders WHERE id = ?').run(Number(id));
    return res.changes > 0;
  },
};

/* ==================== HABIT TRACKER & STREAK GRID ==================== */
export const habitRepo = {
  list({ aktif = 1 } = {}) {
    if (aktif === 'all' || aktif === undefined || aktif === null) {
      return db.prepare('SELECT * FROM habits ORDER BY id ASC').all();
    }
    return db.prepare('SELECT * FROM habits WHERE aktif = ? ORDER BY id ASC').all(Number(aktif) ? 1 : 0);
  },

  getById(id) {
    return db.prepare('SELECT * FROM habits WHERE id = ?').get(Number(id));
  },

  create({ nama, target_harian = '' }) {
    const cleanNama = String(nama || '').trim();
    if (!cleanNama) throw new Error('Nama habit wajib diisi.');
    const res = db
      .prepare('INSERT INTO habits (nama, target_harian, aktif) VALUES (?, ?, 1)')
      .run(cleanNama, String(target_harian || '').trim());
    return this.getById(res.lastInsertRowid);
  },

  toggleDate(id, tanggal, forceState = null) {
    const habit = this.getById(id);
    if (!habit) return null;
    const cleanDate = normalizeDateStr(tanggal) || getWibParts().dateStr;
    const existing = db
      .prepare('SELECT id FROM habit_logs WHERE habit_id = ? AND tanggal = ?')
      .get(Number(id), cleanDate);

    let done = false;
    if (forceState === true) {
      if (!existing) {
        db.prepare('INSERT OR IGNORE INTO habit_logs (habit_id, tanggal) VALUES (?, ?)').run(Number(id), cleanDate);
      }
      done = true;
    } else if (forceState === false) {
      if (existing) {
        db.prepare('DELETE FROM habit_logs WHERE id = ?').run(existing.id);
      }
      done = false;
    } else if (existing) {
      db.prepare('DELETE FROM habit_logs WHERE id = ?').run(existing.id);
      done = false;
    } else {
      db.prepare('INSERT OR IGNORE INTO habit_logs (habit_id, tanggal) VALUES (?, ?)').run(Number(id), cleanDate);
      done = true;
    }
    return { habit, tanggal: cleanDate, done };
  },

  findByKeyword(keyword) {
    const q = String(keyword || '').trim().toLowerCase();
    if (!q) return null;
    const all = this.list({ aktif: 1 });
    return (
      all.find((h) => h.nama.toLowerCase() === q) ||
      all.find((h) => h.nama.toLowerCase().includes(q)) ||
      all.find((h) => q.includes(h.nama.toLowerCase())) ||
      null
    );
  },

  remove(id) {
    const res = db.prepare('DELETE FROM habits WHERE id = ?').run(Number(id));
    return res.changes > 0;
  },

  getDashboardData(days = 56, now = new Date()) {
    const todayStr = getWibParts(now).dateStr;
    const startStr = shiftDateStr(todayStr, -(days - 1));
    const habits = this.list({ aktif: 1 });
    const logs = db
      .prepare('SELECT habit_id, tanggal FROM habit_logs WHERE tanggal >= ? ORDER BY tanggal ASC')
      .all(shiftDateStr(todayStr, -365));

    const logsByHabit = new Map();
    const dailyTotals = new Map();
    for (const row of logs) {
      if (!logsByHabit.has(row.habit_id)) logsByHabit.set(row.habit_id, new Set());
      logsByHabit.get(row.habit_id).add(row.tanggal);
      if (row.tanggal >= startStr && row.tanggal <= todayStr) {
        dailyTotals.set(row.tanggal, (dailyTotals.get(row.tanggal) || 0) + 1);
      }
    }

    const enrichedHabits = habits.map((h) => {
      const set = logsByHabit.get(h.id) || new Set();
      const doneToday = set.has(todayStr);

      // Compute current streak (counting back from today if done today, else from yesterday)
      let streak = 0;
      let cursor = doneToday ? todayStr : shiftDateStr(todayStr, -1);
      while (set.has(cursor)) {
        streak += 1;
        cursor = shiftDateStr(cursor, -1);
      }

      // Compute 7-day mini history
      const last7 = [];
      for (let i = 6; i >= 0; i -= 1) {
        const d = shiftDateStr(todayStr, -i);
        last7.push({ tanggal: d, done: set.has(d) });
      }

      return {
        ...h,
        doneToday,
        streak,
        totalCheckins: set.size,
        last7,
      };
    });

    // Build 56-day monochrome contribution grid
    const totalHabits = habits.length;
    const grid = [];
    for (let i = days - 1; i >= 0; i -= 1) {
      const d = shiftDateStr(todayStr, -i);
      const count = dailyTotals.get(d) || 0;
      let level = 0;
      if (count > 0 && totalHabits > 0) {
        const ratio = count / totalHabits;
        if (ratio >= 0.99) level = 4;
        else if (ratio >= 0.66) level = 3;
        else if (ratio >= 0.33) level = 2;
        else level = 1;
      }
      grid.push({ tanggal: d, count, total: totalHabits, level });
    }

    const doneTodayCount = enrichedHabits.filter((h) => h.doneToday).length;
    const bestStreak = enrichedHabits.reduce((max, h) => Math.max(max, h.streak), 0);

    return {
      today: todayStr,
      habits: enrichedHabits,
      grid,
      summary: {
        totalHabits,
        doneTodayCount,
        bestStreak,
      },
    };
  },
};

/* ==================== FOCUS / POMODORO SESSIONS ==================== */
export const focusRepo = {
  getActive() {
    const active = stateRepo.getJson('active_focus_session', null);
    if (!active || !active.active) return null;
    return active;
  },

  start({ label = 'Sesi Fokus', durationMinutes = 25, now = new Date() }) {
    const dur = Math.max(1, Math.min(240, Math.round(Number(durationMinutes) || 25)));
    const cleanLabel = String(label || 'Sesi Fokus').trim() || 'Sesi Fokus';
    const endsAt = new Date(now.getTime() + dur * 60 * 1000);
    const session = {
      id: `focus-${Date.now()}`,
      label: cleanLabel,
      durationMinutes: dur,
      startedAtIso: now.toISOString(),
      endsAtIso: endsAt.toISOString(),
      endsAtDisplay: getWibParts(endsAt).timeStr,
      active: true,
    };
    stateRepo.setJson('active_focus_session', session);
    return session;
  },

  stop() {
    const prev = this.getActive();
    stateRepo.setJson('active_focus_session', { active: false });
    return prev;
  },

  completeActive(now = new Date()) {
    const active = this.getActive();
    if (!active) return null;
    const parts = getWibParts(now);
    db.prepare('INSERT INTO focus_sessions (label, durasi_menit, selesai_pada) VALUES (?, ?, ?)').run(
      active.label,
      active.durationMinutes,
      parts.dateTimeStr
    );
    stateRepo.setJson('active_focus_session', { active: false });
    return active;
  },

  getTodayStats(now = new Date()) {
    const todayStr = getWibParts(now).dateStr;
    const row = db
      .prepare(
        "SELECT COUNT(*) AS sessions, COALESCE(SUM(durasi_menit), 0) AS totalMinutes FROM focus_sessions WHERE substr(selesai_pada, 1, 10) = ?"
      )
      .get(todayStr);
    const recent = db.prepare('SELECT * FROM focus_sessions ORDER BY id DESC LIMIT 10').all();
    return {
      todaySessions: Number(row?.sessions) || 0,
      todayMinutes: Number(row?.totalMinutes) || 0,
      recent,
    };
  },
};

/* ==================== FITUR 1: CATATAN KULIAH & IDE (VOICE-TO-NOTES) ==================== */
const ALLOWED_NOTE_SOURCES = new Set(['TEXT', 'VOICE', 'IMAGE']);

export const catatanRepo = {
  list({ kategori, q } = {}) {
    const conditions = [];
    const params = [];

    if (kategori && kategori !== 'all' && String(kategori).trim()) {
      conditions.push('lower(kategori) = lower(?)');
      params.push(String(kategori).trim());
    }
    if (q && String(q).trim()) {
      const pat = `%${String(q).trim().toLowerCase()}%`;
      conditions.push('(lower(judul) LIKE ? OR lower(kategori) LIKE ? OR lower(ringkasan) LIKE ?)');
      params.push(pat, pat, pat);
    }

    const where = conditions.length ? `WHERE ${conditions.join(' AND ')}` : '';
    return db.prepare(`SELECT * FROM catatan_kuliah ${where} ORDER BY created_at DESC, id DESC`).all(...params);
  },

  getCategories() {
    const rows = db
      .prepare("SELECT DISTINCT kategori FROM catatan_kuliah WHERE trim(coalesce(kategori, '')) != '' ORDER BY kategori ASC")
      .all();
    return rows.map((r) => r.kategori);
  },

  getById(id) {
    return db.prepare('SELECT * FROM catatan_kuliah WHERE id = ?').get(Number(id));
  },

  create({ judul, kategori = 'Umum', ringkasan, sumber_tipe = 'TEXT' }) {
    const cleanJudul = String(judul || '').trim();
    const cleanRingkasan = String(ringkasan || '').trim();
    const cleanKategori = String(kategori || 'Umum').trim() || 'Umum';
    const upSource = String(sumber_tipe || 'TEXT').trim().toUpperCase();
    const cleanSource = ALLOWED_NOTE_SOURCES.has(upSource) ? upSource : 'TEXT';

    if (!cleanJudul) throw new Error('Judul catatan wajib diisi.');
    if (!cleanRingkasan) throw new Error('Isi ringkasan catatan wajib diisi.');

    const res = db
      .prepare('INSERT INTO catatan_kuliah (judul, kategori, ringkasan, sumber_tipe) VALUES (?, ?, ?, ?)')
      .run(cleanJudul, cleanKategori, cleanRingkasan, cleanSource);
    return this.getById(res.lastInsertRowid);
  },

  update(id, fields = {}) {
    const existing = this.getById(id);
    if (!existing) return null;

    const judul = fields.judul !== undefined ? String(fields.judul || '').trim() : existing.judul;
    const kategori = fields.kategori !== undefined ? String(fields.kategori || 'Umum').trim() || 'Umum' : existing.kategori;
    const ringkasan = fields.ringkasan !== undefined ? String(fields.ringkasan || '').trim() : existing.ringkasan;
    const upSource =
      fields.sumber_tipe !== undefined ? String(fields.sumber_tipe || 'TEXT').trim().toUpperCase() : existing.sumber_tipe;
    const sumber_tipe = ALLOWED_NOTE_SOURCES.has(upSource) ? upSource : existing.sumber_tipe;

    if (!judul) throw new Error('Judul catatan wajib diisi.');
    if (!ringkasan) throw new Error('Isi ringkasan catatan wajib diisi.');

    db.prepare('UPDATE catatan_kuliah SET judul = ?, kategori = ?, ringkasan = ?, sumber_tipe = ? WHERE id = ?').run(
      judul,
      kategori,
      ringkasan,
      sumber_tipe,
      Number(id)
    );
    return this.getById(id);
  },

  search(query) {
    const all = db.prepare('SELECT * FROM catatan_kuliah ORDER BY id DESC').all();
    const q = String(query || '').trim().toLowerCase();
    if (!q || q === 'semua' || q === 'all') return all;

    const stopWords = new Set(['cari', 'lihat', 'liat', 'cek', 'catatan', 'kuliah', 'materi', 'tentang', 'soal', 'yang', 'dong', 'tolong', 'minta']);
    const tokens = q.split(/\s+/).filter((w) => w.length >= 2 && !stopWords.has(w));
    const effectiveTokens = tokens.length ? tokens : [q];

    return all
      .map((item) => {
        const jLow = item.judul.toLowerCase();
        const kLow = (item.kategori || '').toLowerCase();
        const rLow = item.ringkasan.toLowerCase();
        let score = 0;
        if (jLow.includes(q)) score += 60;
        if (kLow.includes(q)) score += 45;
        if (rLow.includes(q)) score += 20;
        for (const tok of effectiveTokens) {
          if (kLow.includes(tok)) score += 18;
          if (jLow.includes(tok)) score += 15;
          if (rLow.includes(tok)) score += 6;
        }
        return { item, score };
      })
      .filter((x) => x.score > 0)
      .sort((a, b) => b.score - a.score)
      .map((x) => x.item);
  },

  remove(id) {
    const res = db.prepare('DELETE FROM catatan_kuliah WHERE id = ?').run(Number(id));
    return res.changes > 0;
  },
};

/* ==================== FITUR 2: AI TELEMETRY LOGS ==================== */
const GEMINI_DAILY_QUOTA = Number(process.env.GEMINI_DAILY_QUOTA) || 1500;
const GROQ_DAILY_QUOTA = Number(process.env.GROQ_DAILY_QUOTA) || 1000;

export const aiLogRepo = {
  record({ provider, status, latency_ms = 0, model = '', tanggal = null }) {
    const cleanDate = normalizeDateStr(tanggal) || getWibParts().dateStr;
    const cleanProvider = String(provider || 'GEMINI').toUpperCase() === 'GROQ' ? 'GROQ' : 'GEMINI';
    const rawStatus = String(status || 'SUCCESS').toUpperCase();
    const cleanStatus = ['SUCCESS', 'FALLBACK', 'ERROR'].includes(rawStatus) ? rawStatus : 'SUCCESS';
    const cleanLatency = Math.max(0, Math.round(Number(latency_ms) || 0));

    const res = db
      .prepare('INSERT INTO ai_logs (tanggal, provider, status, latency_ms, model) VALUES (?, ?, ?, ?, ?)')
      .run(cleanDate, cleanProvider, cleanStatus, cleanLatency, String(model || '').slice(0, 80));

    // Keep table bounded to latest 2000 rows
    db.prepare('DELETE FROM ai_logs WHERE id NOT IN (SELECT id FROM ai_logs ORDER BY id DESC LIMIT 2000)').run();
    return db.prepare('SELECT * FROM ai_logs WHERE id = ?').get(res.lastInsertRowid);
  },

  getTodayTelemetry(now = new Date()) {
    const today = getWibParts(now).dateStr;
    const rows = db.prepare('SELECT * FROM ai_logs WHERE tanggal = ? ORDER BY id DESC').all(today);

    const agg = (prov, quota) => {
      const list = rows.filter((r) => r.provider === prov);
      const ok = list.filter((r) => r.status !== 'ERROR');
      const errors = list.filter((r) => r.status === 'ERROR').length;
      const fallbacks = list.filter((r) => r.status === 'FALLBACK').length;
      const avgLatencyMs = ok.length
        ? Math.round(ok.reduce((sum, r) => sum + (Number(r.latency_ms) || 0), 0) / ok.length)
        : 0;
      const pct = quota > 0 ? Math.min(100, Math.round((list.length / quota) * 1000) / 10) : 0;
      return {
        todayRequests: list.length,
        successCount: ok.length,
        fallbackCount: fallbacks,
        errorCount: errors,
        dailyQuota: quota,
        pct,
        avgLatencyMs,
      };
    };

    const lastFallback =
      db.prepare("SELECT * FROM ai_logs WHERE status = 'FALLBACK' ORDER BY id DESC LIMIT 1").get() || null;
    const lastError =
      db.prepare("SELECT * FROM ai_logs WHERE status = 'ERROR' ORDER BY id DESC LIMIT 1").get() || null;
    const recentLogs = db.prepare('SELECT * FROM ai_logs ORDER BY id DESC LIMIT 12').all();

    return {
      tanggal: today,
      gemini: agg('GEMINI', GEMINI_DAILY_QUOTA),
      groq: agg('GROQ', GROQ_DAILY_QUOTA),
      lastFallback,
      lastError,
      recentLogs,
    };
  },
};

/* ==================== FITUR 4: CALENDAR FEED TOKEN ==================== */
export function getCalendarFeedToken() {
  if (getCurrentUserId() === 1) {
    const envTok = (process.env.CALENDAR_TOKEN || '').trim();
    if (envTok) return envTok;
  }
  let stored = stateRepo.get('calendar_feed_token');
  if (!stored) {
    stored = crypto.randomBytes(12).toString('hex');
    stateRepo.set('calendar_feed_token', stored);
  }
  return stored;
}

/* ==================== GLOBAL SPOTLIGHT SEARCH ==================== */
export function globalSearch(query, limitPerGroup = 5) {
  const q = String(query || '').trim().toLowerCase();
  if (!q) {
    return {
      jadwal: [],
      tugas: [],
      memori: [],
      wishlist: [],
      vault: [],
      keuangan: [],
      habits: [],
      reminders: [],
      catatan: [],
      contacts: [],
      total: 0,
    };
  }
  const pat = `%${q}%`;
  const lim = Math.max(1, Math.min(15, Number(limitPerGroup) || 5));

  const jadwal = db
    .prepare("SELECT * FROM jadwal WHERE lower(nama) LIKE ? OR lower(coalesce(hari, '')) LIKE ? ORDER BY aktif DESC, id DESC LIMIT ?")
    .all(pat, pat, lim);
  const tugas = db
    .prepare("SELECT * FROM tugas WHERE lower(judul) LIKE ? OR lower(coalesce(matkul, '')) LIKE ? ORDER BY selesai ASC, deadline ASC LIMIT ?")
    .all(pat, pat, lim);
  const memori = db
    .prepare("SELECT * FROM memori_pacar WHERE lower(isi) LIKE ? OR lower(coalesce(deskripsi, '')) LIKE ? OR tanggal LIKE ? ORDER BY tanggal DESC, id DESC LIMIT ?")
    .all(pat, pat, pat, lim);
  const wishlist = db
    .prepare("SELECT * FROM momen_wishlist WHERE lower(judul) LIKE ? OR lower(coalesce(catatan, '')) LIKE ? OR coalesce(tanggal, '') LIKE ? ORDER BY id DESC LIMIT ?")
    .all(pat, pat, pat, lim);
  const vault = db
    .prepare('SELECT * FROM vault WHERE lower(kata_kunci) LIKE ? OR lower(konten) LIKE ? ORDER BY id DESC LIMIT ?')
    .all(pat, pat, lim);
  const keuangan = db
    .prepare('SELECT * FROM pengeluaran WHERE lower(item) LIKE ? OR lower(kategori) LIKE ? OR tanggal LIKE ? ORDER BY tanggal DESC, id DESC LIMIT ?')
    .all(pat, pat, pat, lim)
    .map((r) => ({ ...r, tipe: normalizeFinanceType(r.tipe) }));
  const habits = db
    .prepare("SELECT * FROM habits WHERE aktif = 1 AND (lower(nama) LIKE ? OR lower(coalesce(target_harian, '')) LIKE ?) ORDER BY id DESC LIMIT ?")
    .all(pat, pat, lim);
  const reminders = db
    .prepare('SELECT * FROM quick_reminders WHERE lower(pesan) LIKE ? ORDER BY selesai ASC, trigger_at ASC LIMIT ?')
    .all(pat, lim);
  const catatan = db
    .prepare("SELECT * FROM catatan_kuliah WHERE lower(judul) LIKE ? OR lower(coalesce(kategori, '')) LIKE ? OR lower(ringkasan) LIKE ? ORDER BY id DESC LIMIT ?")
    .all(pat, pat, pat, lim);
  const contacts = db
    .prepare(
      `SELECT * FROM target_contacts
       WHERE lower(nama) LIKE ?
          OR lower(coalesce(nama_lengkap, '')) LIKE ?
          OR lower(coalesce(nik, '')) LIKE ?
          OR lower(coalesce(nomor, '')) LIKE ?
          OR lower(coalesce(alamat, '')) LIKE ?
          OR lower(coalesce(relasi, '')) LIKE ?
          OR lower(coalesce(catatan, '')) LIKE ?
       ORDER BY lower(coalesce(nullif(nama_lengkap, ''), nama)) ASC, id ASC LIMIT ?`
    )
    .all(pat, pat, pat, pat, pat, pat, pat, lim)
    .map((r) => enrichContactRow(r));

  const total =
    jadwal.length +
    tugas.length +
    memori.length +
    wishlist.length +
    vault.length +
    keuangan.length +
    habits.length +
    reminders.length +
    catatan.length +
    contacts.length;

  return { jadwal, tugas, memori, wishlist, vault, keuangan, habits, reminders, catatan, contacts, total };
}

/* ==================== SECURITY & ACCESS AUDIT LOGS ==================== */
export const auditRepo = {
  create({ waktu, event, ip = '', lokasi = 'Tidak diketahui', device = '', device_type = 'desktop', user_agent = '', path: reqPath = '' }) {
    const res = db
      .prepare(
        `INSERT INTO access_logs (waktu, event, ip, lokasi, device, device_type, user_agent, path)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        String(waktu || ''),
        String(event || 'AKSES'),
        String(ip || ''),
        String(lokasi || 'Tidak diketahui'),
        String(device || 'Perangkat tidak dikenal'),
        String(device_type || 'desktop'),
        String(user_agent || '').slice(0, 400),
        String(reqPath || '').slice(0, 200)
      );

    // Keep table bounded to latest 500 rows
    db.prepare(
      'DELETE FROM access_logs WHERE id NOT IN (SELECT id FROM access_logs ORDER BY id DESC LIMIT 500)'
    ).run();

    return db.prepare('SELECT * FROM access_logs WHERE id = ?').get(res.lastInsertRowid);
  },

  updateLocation(id, lokasi) {
    db.prepare('UPDATE access_logs SET lokasi = ? WHERE id = ?').run(String(lokasi || 'Tidak diketahui'), Number(id));
    return db.prepare('SELECT * FROM access_logs WHERE id = ?').get(Number(id));
  },

  list({ event, limit = 100 } = {}) {
    const safeLimit = Math.max(1, Math.min(300, Number(limit) || 100));
    if (event && event !== 'all') {
      return db
        .prepare('SELECT * FROM access_logs WHERE event = ? ORDER BY id DESC LIMIT ?')
        .all(String(event).toUpperCase(), safeLimit);
    }
    return db.prepare('SELECT * FROM access_logs ORDER BY id DESC LIMIT ?').all(safeLimit);
  },

  getStats() {
    const row = db
      .prepare(
        `SELECT
          COUNT(*) AS total,
          SUM(CASE WHEN event = 'LOGIN_BERHASIL' THEN 1 ELSE 0 END) AS successCount,
          SUM(CASE WHEN event = 'PIN_SALAH' THEN 1 ELSE 0 END) AS failedCount,
          SUM(CASE WHEN event = 'AKSES_DITOLAK' THEN 1 ELSE 0 END) AS blockedCount,
          COUNT(DISTINCT ip) AS uniqueIps
         FROM access_logs`
      )
      .get();
    return {
      total: Number(row?.total) || 0,
      successCount: Number(row?.successCount) || 0,
      failedCount: Number(row?.failedCount) || 0,
      blockedCount: Number(row?.blockedCount) || 0,
      uniqueIps: Number(row?.uniqueIps) || 0,
    };
  },

  clear() {
    db.prepare('DELETE FROM access_logs').run();
    return true;
  },
};

/* ==================== OUTBOUND ALARMS (KIRIM KE NOMOR LAIN) ==================== */
export function normalizeWaPhone(input) {
  let digits = String(input || '').replace(/\D/g, '');
  if (!digits) return null;
  if (digits.startsWith('00')) digits = digits.slice(2);
  if (digits.startsWith('0')) digits = `62${digits.slice(1)}`;
  else if (digits.startsWith('8')) digits = `62${digits}`;
  if (digits.length < 9 || digits.length > 15) return null;
  return digits;
}

export function normalizeOutboundMode(mode) {
  const up = String(mode || '').trim().toUpperCase();
  if (up === 'HARIAN' || up === 'DAILY' || up === 'SETIAP_HARI') return 'HARIAN';
  if (up === 'MINGGUAN' || up === 'WEEKLY' || up === 'RUTIN') return 'MINGGUAN';
  return 'SEKALI';
}

function deleteUploadFileSafe(relPath) {
  if (!relPath) return;
  const absPath = resolveUploadPath(relPath);
  if (absPath && fs.existsSync(absPath)) {
    try {
      fs.unlinkSync(absPath);
    } catch {
      // ignore cleanup failure
    }
  }
}

function sanitizeContactName(input) {
  let s = String(input ?? '').trim();
  if (!s) return '';
  s = s.replace(/^(?:nama(?:\s+lengkap|\s+panggilan)?|panggilan|alias)\b[\s.:=|\-]*/i, '');
  s = s.replace(/^[\s.:;=|\-–—•*\/,]+/, '');
  s = s.replace(/^(?:\d{1,2}\s*[.)]\s*)+/, '');
  s = s.replace(/^[\s.:;=|\-–—•*\/,]+/, '');
  s = s.replace(/[\s:;=|\-–—•*\/,]+$/, '');
  return s.replace(/\s+/g, ' ').trim();
}

function sanitizeContactField(input, labelPrefixRe = null) {
  let s = String(input ?? '').trim();
  if (!s) return '';
  if (labelPrefixRe) s = s.replace(labelPrefixRe, '');
  s = s.replace(/^[\s.:;=|\-–—•*\/,]+/, '').replace(/[\s:;=|\-–—•*\/,]+$/, '');
  return s.replace(/\s+/g, ' ').trim();
}

function normalizeNik(input) {
  const raw = String(input ?? '').trim();
  if (!raw) return '';
  const stripped = raw
    .replace(/^(?:nik|no\.?\s*ktp|no\.?\s*nik|nomor\s+induk(?:\s+kependudukan)?)\b[\s.:=|\-]*/i, '')
    .replace(/^[\s.:;=|\-–—•*\/,]+/, '')
    .replace(/[\s.:;=|\-–—•*\/,]+$/, '');
  if (!stripped) return '';
  const digitsOnly = stripped.replace(/\D/g, '');
  const nonSepLen = stripped.replace(/[\s.:;=|\-–—\/,]+/g, '').length;
  if (digitsOnly.length >= 4 && digitsOnly.length <= 32 && digitsOnly.length >= nonSepLen) {
    return digitsOnly;
  }
  return stripped.slice(0, 40);
}

function parseOptionalUmur(input) {
  if (input === undefined || input === null || String(input).trim() === '') return null;
  const n = Number(String(input).replace(/[^\d]/g, ''));
  if (!Number.isFinite(n) || n < 0 || n > 150) return null;
  return Math.round(n);
}

function enrichContactRow(row, nowDate = new Date()) {
  if (!row) return null;
  const birthDate = parseFlexibleBirthDate(row.tanggal_lahir || '') || '';
  const umurHitung = birthDate ? calculateAgeFromBirthDate(birthDate, nowDate) : null;
  const storedUmur = row.umur !== undefined && row.umur !== null && row.umur !== '' ? Number(row.umur) : null;
  const umurEfektif = umurHitung !== null ? umurHitung : storedUmur;
  const bdayCalc = birthDate ? getDaysUntilMoment(birthDate, nowDate, 'TAHUNAN') : null;
  const displayName = String(row.nama_lengkap || row.nama || '').trim();
  return {
    ...row,
    nama_lengkap: String(row.nama_lengkap || ''),
    nomor: row.nomor ? String(row.nomor) : '',
    nik: String(row.nik || ''),
    tanggal_lahir: birthDate,
    umur: umurEfektif,
    umur_manual: storedUmur,
    umur_hitung: umurHitung,
    alamat: String(row.alamat || ''),
    foto_path: String(row.foto_path || ''),
    relasi: String(row.relasi || ''),
    catatan: String(row.catatan || ''),
    can_use_bot: row.nomor ? (Number(row.can_use_bot) === 1 ? 1 : 0) : 0,
    display_name: displayName,
    birthday_next_date: bdayCalc?.nextDate || null,
    birthday_days_until: bdayCalc?.daysUntil ?? null,
    birthday_turning_age: bdayCalc?.milestoneCount ?? null,
  };
}

function syncContactBirthdayMoment(contactRow) {
  if (!contactRow || !contactRow.id) return null;
  const birthDate = parseFlexibleBirthDate(contactRow.tanggal_lahir || '');
  const existing = db
    .prepare('SELECT * FROM momen_wishlist WHERE contact_id = ? LIMIT 1')
    .get(Number(contactRow.id));

  if (!birthDate) {
    if (existing) {
      db.prepare('DELETE FROM momen_wishlist WHERE contact_id = ?').run(Number(contactRow.id));
    }
    return null;
  }

  const displayName = String(contactRow.nama_lengkap || contactRow.nama || '').trim();
  const momentTitle = `Ulang Tahun ${displayName}`;
  const noteParts = [];
  if (contactRow.relasi) noteParts.push(`Relasi: ${contactRow.relasi}`);
  if (
    contactRow.nama_lengkap &&
    contactRow.nama &&
    contactRow.nama_lengkap.trim().toLowerCase() !== contactRow.nama.trim().toLowerCase()
  ) {
    noteParts.push(`Panggilan: ${contactRow.nama.trim()}`);
  }
  const autoNote = noteParts.length
    ? `${noteParts.join(' | ')} (Otomatis dari Kontak)`
    : 'Otomatis dari Data Kontak';

  if (existing) {
    db.prepare(
      `UPDATE momen_wishlist
       SET tipe = 'MOMEN', judul = ?, tanggal = ?, catatan = ?, ulang = 'TAHUNAN'
       WHERE id = ?`
    ).run(momentTitle, birthDate, autoNote, existing.id);
    return wishlistRepo.getById(existing.id);
  }

  const duplicateManual = db
    .prepare(
      `SELECT * FROM momen_wishlist
       WHERE tipe = 'MOMEN' AND contact_id IS NULL AND lower(judul) = lower(?) AND tanggal = ?
       LIMIT 1`
    )
    .get(momentTitle, birthDate);
  if (duplicateManual) {
    db.prepare('UPDATE momen_wishlist SET contact_id = ?, ulang = ? WHERE id = ?').run(
      Number(contactRow.id),
      'TAHUNAN',
      duplicateManual.id
    );
    return wishlistRepo.getById(duplicateManual.id);
  }

  const res = db
    .prepare(
      `INSERT INTO momen_wishlist (tipe, judul, tanggal, catatan, terpenuhi, notif_days, notif_jam, ulang, contact_id)
       VALUES ('MOMEN', ?, ?, ?, 0, '', '', 'TAHUNAN', ?)`
    )
    .run(momentTitle, birthDate, autoNote, Number(contactRow.id));
  return wishlistRepo.getById(res.lastInsertRowid);
}

export const contactRepo = {
  list({ q, relasi } = {}, nowDate = new Date()) {
    const conditions = [];
    const params = [];
    const cleanQ = String(q || '').trim().toLowerCase();
    const cleanRel = String(relasi || '').trim().toLowerCase();

    if (cleanQ) {
      const pat = `%${cleanQ}%`;
      conditions.push(
        `(lower(nama) LIKE ? OR lower(coalesce(nama_lengkap, '')) LIKE ? OR lower(coalesce(nik, '')) LIKE ? OR lower(coalesce(nomor, '')) LIKE ? OR lower(coalesce(alamat, '')) LIKE ? OR lower(coalesce(relasi, '')) LIKE ? OR lower(coalesce(catatan, '')) LIKE ?)`
      );
      params.push(pat, pat, pat, pat, pat, pat, pat);
    }
    if (cleanRel && cleanRel !== 'all') {
      conditions.push("lower(coalesce(relasi, '')) = ?");
      params.push(cleanRel);
    }

    const where = conditions.length ? `WHERE ${conditions.join(' AND ')}` : '';
    const rows = db
      .prepare(
        `SELECT * FROM target_contacts ${where}
         ORDER BY lower(coalesce(nullif(nama_lengkap, ''), nama)) ASC, id ASC`
      )
      .all(...params);
    return rows.map((r) => enrichContactRow(r, nowDate));
  },

  getById(id, nowDate = new Date()) {
    const row = db.prepare('SELECT * FROM target_contacts WHERE id = ?').get(Number(id));
    return enrichContactRow(row, nowDate);
  },

  search(query, nowDate = new Date()) {
    const raw = String(query || '').trim();
    if (!raw) return this.list({}, nowDate);
    const lower = raw.toLowerCase();
    const stripped = lower.replace(/(?:ku|nya)$/i, '').trim();
    const candidates = [...new Set([lower, stripped].filter((s) => s.length >= 2))];
    const asPhone = normalizeWaPhone(raw);
    const cleanNik = normalizeNik(raw);
    const all = this.list({}, nowDate);

    const scored = [];
    for (const c of all) {
      let score = 0;
      const nLower = c.nama.toLowerCase();
      const fullLower = (c.nama_lengkap || '').toLowerCase();
      const nikLower = (c.nik || '').toLowerCase();
      const addrLower = (c.alamat || '').toLowerCase();
      const relLower = (c.relasi || '').toLowerCase();
      const noteLower = (c.catatan || '').toLowerCase();

      if (asPhone && c.nomor && c.nomor === asPhone) score = Math.max(score, 100);
      if (cleanNik && cleanNik.length >= 4 && nikLower && nikLower === cleanNik.toLowerCase()) score = Math.max(score, 100);

      for (const q of candidates) {
        if (nLower === q || (fullLower && fullLower === q)) score = Math.max(score, 95);
        else if (nLower.startsWith(q) || (fullLower && fullLower.startsWith(q))) score = Math.max(score, 85);
        else if (nLower.includes(q) || (fullLower && fullLower.includes(q))) score = Math.max(score, 75);
        else if (q.includes(nLower) && nLower.length >= 3) score = Math.max(score, 65);
        else if (fullLower && q.includes(fullLower) && fullLower.length >= 3) score = Math.max(score, 65);
        else if (nikLower && nikLower.includes(q)) score = Math.max(score, 60);
        else if (relLower && relLower.includes(q)) score = Math.max(score, 45);
        else if (addrLower && addrLower.includes(q)) score = Math.max(score, 40);
        else if (noteLower && noteLower.includes(q)) score = Math.max(score, 35);
      }

      if (score > 0) scored.push({ contact: c, score });
    }

    scored.sort((a, b) => b.score - a.score || a.contact.id - b.contact.id);
    return scored.map((s) => s.contact);
  },

  findByNameOrNumber(query, nowDate = new Date()) {
    const raw = String(query || '').trim();
    if (!raw) return null;
    const matches = this.search(raw, nowDate);
    return matches[0] || null;
  },

  create(fields = {}, nowDate = new Date()) {
    const rawNama = sanitizeContactName(fields.nama);
    const rawNamaLengkap = sanitizeContactName(fields.nama_lengkap);
    const cleanNama = rawNama || rawNamaLengkap;
    const cleanNamaLengkap = rawNamaLengkap || '';
    if (!cleanNama) throw new Error('Nama atau nama lengkap kontak wajib diisi.');

    const rawNomor = String(fields.nomor ?? '').trim();
    let cleanNomor = null;
    if (rawNomor) {
      cleanNomor = normalizeWaPhone(rawNomor);
      if (!cleanNomor) {
        throw new Error('Nomor WhatsApp tidak valid (gunakan format 08... atau 628...).');
      }
      const dup = db.prepare('SELECT id, nama FROM target_contacts WHERE nomor = ?').get(cleanNomor);
      if (dup) {
        throw new Error(`Nomor WhatsApp ${cleanNomor} sudah terdaftar pada kontak "${dup.nama}".`);
      }
    }

    const rawBirth = String(fields.tanggal_lahir ?? '').trim();
    let cleanBirth = '';
    if (rawBirth) {
      const parsedBirth = parseFlexibleBirthDate(rawBirth);
      if (!parsedBirth) {
        throw new Error('Format tanggal lahir tidak valid (gunakan YYYY-MM-DD atau DD/MM/YYYY).');
      }
      cleanBirth = parsedBirth;
    }

    const manualUmur = cleanBirth ? null : parseOptionalUmur(fields.umur);
    const cleanNik = normalizeNik(fields.nik);
    const cleanAlamat = sanitizeContactField(fields.alamat, /^(?:alamat|domisili)\b[\s.:=|\-]*/i);
    const cleanFoto = String(fields.foto_path ?? '').trim();
    const cleanRelasi = sanitizeContactField(fields.relasi, /^(?:relasi|hubungan)\b[\s.:=|\-]*/i);
    const cleanCatatan = sanitizeContactField(fields.catatan, /^(?:catatan|keterangan)\b[\s.:=|\-]*/i);
    const vipFlag =
      cleanNomor && (fields.can_use_bot === true || Number(fields.can_use_bot) === 1) ? 1 : 0;

    const res = db
      .prepare(
        `INSERT INTO target_contacts
          (nama, nama_lengkap, nomor, nik, tanggal_lahir, umur, alamat, foto_path, relasi, catatan, can_use_bot)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        cleanNama,
        cleanNamaLengkap,
        cleanNomor,
        cleanNik,
        cleanBirth,
        manualUmur,
        cleanAlamat,
        cleanFoto,
        cleanRelasi,
        cleanCatatan,
        vipFlag
      );

    const createdRow = db.prepare('SELECT * FROM target_contacts WHERE id = ?').get(res.lastInsertRowid);
    const syncedMoment = syncContactBirthdayMoment(createdRow);
    const enriched = enrichContactRow(createdRow, nowDate);
    if (syncedMoment) enriched.synced_moment_id = syncedMoment.id;
    return enriched;
  },

  update(id, fields = {}, nowDate = new Date()) {
    const existing = db.prepare('SELECT * FROM target_contacts WHERE id = ?').get(Number(id));
    if (!existing) return null;

    const nextNamaLengkap =
      fields.nama_lengkap !== undefined
        ? sanitizeContactName(fields.nama_lengkap)
        : sanitizeContactName(existing.nama_lengkap);
    const nextNamaRaw =
      fields.nama !== undefined ? sanitizeContactName(fields.nama) : sanitizeContactName(existing.nama);
    const nextNama = nextNamaRaw || nextNamaLengkap;
    if (!nextNama) throw new Error('Nama atau nama lengkap kontak wajib diisi.');

    let nextNomor = existing.nomor || null;
    if (fields.nomor !== undefined) {
      const rawNomor = String(fields.nomor ?? '').trim();
      if (!rawNomor) {
        nextNomor = null;
      } else {
        const cleanNomor = normalizeWaPhone(rawNomor);
        if (!cleanNomor) {
          throw new Error('Nomor WhatsApp tidak valid (gunakan format 08... atau 628...).');
        }
        const dup = db
          .prepare('SELECT id, nama FROM target_contacts WHERE nomor = ? AND id != ?')
          .get(cleanNomor, Number(id));
        if (dup) {
          throw new Error(`Nomor WhatsApp ${cleanNomor} sudah terdaftar pada kontak "${dup.nama}".`);
        }
        nextNomor = cleanNomor;
      }
    }

    let nextBirth = String(existing.tanggal_lahir || '');
    if (fields.tanggal_lahir !== undefined) {
      const rawBirth = String(fields.tanggal_lahir ?? '').trim();
      if (!rawBirth) {
        nextBirth = '';
      } else {
        const parsedBirth = parseFlexibleBirthDate(rawBirth);
        if (!parsedBirth) {
          throw new Error('Format tanggal lahir tidak valid (gunakan YYYY-MM-DD atau DD/MM/YYYY).');
        }
        nextBirth = parsedBirth;
      }
    }

    let nextUmur = existing.umur ?? null;
    if (nextBirth) {
      nextUmur = null;
    } else if (fields.umur !== undefined) {
      nextUmur = parseOptionalUmur(fields.umur);
    }

    const nextNik = fields.nik !== undefined ? normalizeNik(fields.nik) : normalizeNik(existing.nik);
    const nextAlamat =
      fields.alamat !== undefined
        ? sanitizeContactField(fields.alamat, /^(?:alamat|domisili)\b[\s.:=|\-]*/i)
        : String(existing.alamat || '');
    const nextRelasi =
      fields.relasi !== undefined
        ? sanitizeContactField(fields.relasi, /^(?:relasi|hubungan)\b[\s.:=|\-]*/i)
        : String(existing.relasi || '');
    const nextCatatan =
      fields.catatan !== undefined
        ? sanitizeContactField(fields.catatan, /^(?:catatan|keterangan)\b[\s.:=|\-]*/i)
        : String(existing.catatan || '');

    let nextFoto = String(existing.foto_path || '');
    const removeFoto = fields.remove_foto === true || String(fields.remove_foto) === 'true' || String(fields.remove_foto) === '1';
    if (removeFoto) {
      if (existing.foto_path) deleteUploadFileSafe(existing.foto_path);
      nextFoto = '';
    } else if (fields.foto_path !== undefined) {
      const incomingFoto = String(fields.foto_path ?? '').trim();
      if (existing.foto_path && existing.foto_path !== incomingFoto) {
        deleteUploadFileSafe(existing.foto_path);
      }
      nextFoto = incomingFoto;
    }

    let nextVip = existing.can_use_bot ? 1 : 0;
    if (fields.can_use_bot !== undefined && fields.can_use_bot !== null && fields.can_use_bot !== '') {
      nextVip = fields.can_use_bot === true || String(fields.can_use_bot) === 'true' || Number(fields.can_use_bot) === 1 ? 1 : 0;
    }
    if (!nextNomor) nextVip = 0;

    db.prepare(
      `UPDATE target_contacts
       SET nama = ?, nama_lengkap = ?, nomor = ?, nik = ?, tanggal_lahir = ?, umur = ?,
           alamat = ?, foto_path = ?, relasi = ?, catatan = ?, can_use_bot = ?
       WHERE id = ?`
    ).run(
      nextNama,
      nextNamaLengkap,
      nextNomor,
      nextNik,
      nextBirth,
      nextUmur,
      nextAlamat,
      nextFoto,
      nextRelasi,
      nextCatatan,
      nextVip,
      Number(id)
    );

    const updatedRow = db.prepare('SELECT * FROM target_contacts WHERE id = ?').get(Number(id));
    const syncedMoment = syncContactBirthdayMoment(updatedRow);
    const enriched = enrichContactRow(updatedRow, nowDate);
    if (syncedMoment) enriched.synced_moment_id = syncedMoment.id;
    return enriched;
  },

  findDuplicate(fields = {}, nowDate = new Date()) {
    const normTxt = (s) => String(s || '').trim().toLowerCase().replace(/\s+/g, ' ');
    const cleanNik = normalizeNik(fields.nik);
    const cleanNomor = fields.nomor ? normalizeWaPhone(fields.nomor) : '';
    const cleanBirth = fields.tanggal_lahir ? parseFlexibleBirthDate(fields.tanggal_lahir) : '';
    const incomingNames = [
      ...new Set([normTxt(sanitizeContactName(fields.nama)), normTxt(sanitizeContactName(fields.nama_lengkap))].filter(Boolean)),
    ];

    const allRows = db.prepare('SELECT * FROM target_contacts ORDER BY id ASC').all();

    // 1. Strongest identifier: NIK (at least 6 digits)
    if (cleanNik && cleanNik.length >= 6) {
      const byNik = allRows.find((r) => {
        const rNik = normalizeNik(r.nik);
        return rNik && rNik === cleanNik;
      });
      if (byNik) return enrichContactRow(byNik, nowDate);
    }

    // 2. WhatsApp phone number (unique per contact)
    if (cleanNomor) {
      const byPhone = allRows.find((r) => r.nomor && r.nomor === cleanNomor);
      if (byPhone) {
        const rNik = normalizeNik(byPhone.nik);
        if (!(cleanNik && rNik && rNik !== cleanNik)) {
          return enrichContactRow(byPhone, nowDate);
        }
      }
    }

    // 3. Exact case-insensitive name / full-name match (unless conflicting NIK or DOB proves different people)
    if (incomingNames.length) {
      const byName = allRows.find((r) => {
        const rNames = [normTxt(sanitizeContactName(r.nama)), normTxt(sanitizeContactName(r.nama_lengkap))].filter(Boolean);
        if (!incomingNames.some((n) => rNames.includes(n))) return false;
        const rNik = normalizeNik(r.nik);
        if (cleanNik && rNik && rNik !== cleanNik) return false;
        const rBirth = String(r.tanggal_lahir || '').trim();
        if (cleanBirth && rBirth && rBirth !== cleanBirth) return false;
        return true;
      });
      if (byName) return enrichContactRow(byName, nowDate);
    }

    return null;
  },

  saveWithDedupe(fields = {}, nowDate = new Date()) {
    const normTxt = (s) => String(s || '').trim().toLowerCase().replace(/\s+/g, ' ');

    if (fields.id) {
      const updated = this.update(fields.id, fields, nowDate);
      if (updated) return { contact: updated, action: 'updated' };
    }

    const rawNama = sanitizeContactName(fields.nama);
    const rawNamaLengkap = sanitizeContactName(fields.nama_lengkap);
    const cleanNama = rawNama || rawNamaLengkap;
    if (!cleanNama) throw new Error('Nama atau nama lengkap kontak wajib diisi.');

    const rawNomor = String(fields.nomor ?? '').trim();
    let cleanNomor = '';
    if (rawNomor) {
      cleanNomor = normalizeWaPhone(rawNomor);
      if (!cleanNomor) {
        throw new Error('Nomor WhatsApp tidak valid (gunakan format 08... atau 628...).');
      }
    }

    const rawBirth = String(fields.tanggal_lahir ?? '').trim();
    let cleanBirth = '';
    if (rawBirth) {
      const parsedBirth = parseFlexibleBirthDate(rawBirth);
      if (!parsedBirth) {
        throw new Error('Format tanggal lahir tidak valid (gunakan YYYY-MM-DD atau DD/MM/YYYY).');
      }
      cleanBirth = parsedBirth;
    }

    const existing = this.findDuplicate(
      {
        ...fields,
        nama: cleanNama,
        nama_lengkap: rawNamaLengkap,
        nomor: cleanNomor || undefined,
        tanggal_lahir: cleanBirth || undefined,
      },
      nowDate
    );

    if (!existing) {
      const created = this.create(fields, nowDate);
      return { contact: created, action: 'created' };
    }

    const patch = {};
    if (rawNamaLengkap && normTxt(rawNamaLengkap) !== normTxt(existing.nama_lengkap)) {
      patch.nama_lengkap = rawNamaLengkap;
    }

    // Preserve distinct short alias when incoming batch only mirrors existing nama_lengkap
    const existingCleanFull = sanitizeContactName(existing.nama_lengkap);
    const incomingAliasDistinct =
      rawNama &&
      normTxt(rawNama) !== normTxt(existing.nama) &&
      !(
        existingCleanFull &&
        normTxt(rawNama) === normTxt(existingCleanFull) &&
        (!rawNamaLengkap || normTxt(rawNama) === normTxt(rawNamaLengkap)) &&
        normTxt(existing.nama) === normTxt(sanitizeContactName(existing.nama))
      );
    if (incomingAliasDistinct) {
      patch.nama = rawNama;
    }

    if (cleanNomor && cleanNomor !== String(existing.nomor || '')) {
      patch.nomor = cleanNomor;
    }

    const cleanNik = normalizeNik(fields.nik);
    if (cleanNik && cleanNik !== String(existing.nik || '').trim()) {
      patch.nik = cleanNik;
    }

    if (cleanBirth && cleanBirth !== String(existing.tanggal_lahir || '')) {
      patch.tanggal_lahir = cleanBirth;
    }

    if (!cleanBirth && !existing.tanggal_lahir && fields.umur !== undefined && fields.umur !== null && fields.umur !== '') {
      const parsedUmur = parseOptionalUmur(fields.umur);
      if (parsedUmur !== null && parsedUmur !== existing.umur) {
        patch.umur = parsedUmur;
      }
    }

    const cleanAlamat = sanitizeContactField(fields.alamat, /^(?:alamat|domisili)\b[\s.:=|\-]*/i);
    if (cleanAlamat && normTxt(cleanAlamat) !== normTxt(existing.alamat)) {
      patch.alamat = cleanAlamat;
    }

    const cleanRelasi = sanitizeContactField(fields.relasi, /^(?:relasi|hubungan)\b[\s.:=|\-]*/i);
    if (cleanRelasi && normTxt(cleanRelasi) !== normTxt(existing.relasi)) {
      patch.relasi = cleanRelasi;
    }

    const cleanCatatan = sanitizeContactField(fields.catatan, /^(?:catatan|keterangan)\b[\s.:=|\-]*/i);
    if (cleanCatatan && normTxt(cleanCatatan) !== normTxt(existing.catatan)) {
      patch.catatan = cleanCatatan;
    }

    const cleanFoto = String(fields.foto_path ?? '').trim();
    if (cleanFoto && cleanFoto !== String(existing.foto_path || '')) {
      patch.foto_path = cleanFoto;
    }

    if (fields.can_use_bot !== undefined && fields.can_use_bot !== null && fields.can_use_bot !== '') {
      const wantVip =
        fields.can_use_bot === true || String(fields.can_use_bot) === 'true' || Number(fields.can_use_bot) === 1 ? 1 : 0;
      const effectiveNomor = patch.nomor || existing.nomor;
      const effectiveVip = effectiveNomor ? wantVip : 0;
      if (effectiveVip !== (existing.can_use_bot ? 1 : 0)) {
        patch.can_use_bot = effectiveVip;
      }
    }

    if (Object.keys(patch).length === 0) {
      return { contact: existing, action: 'unchanged' };
    }

    const updated = this.update(existing.id, patch, nowDate);
    return { contact: updated, action: 'updated' };
  },

  upsert(fields = {}, nowDate = new Date()) {
    return this.saveWithDedupe(fields, nowDate).contact;
  },

  setVipAccess(idOrQuery, enabled) {
    const asNum = Number(idOrQuery);
    const target =
      Number.isInteger(asNum) && asNum > 0 && String(idOrQuery).trim() === String(asNum)
        ? this.getById(asNum)
        : this.findByNameOrNumber(idOrQuery);
    if (!target) return null;
    const flag = enabled === true || String(enabled) === 'true' || Number(enabled) === 1 ? 1 : 0;
    if (flag === 1 && !target.nomor) {
      throw new Error('Kontak ini belum memiliki nomor WhatsApp sehingga belum bisa diberi akses Bot VIP.');
    }
    db.prepare('UPDATE target_contacts SET can_use_bot = ? WHERE id = ?').run(flag, target.id);
    return this.getById(target.id);
  },

  listVip() {
    return db
      .prepare(
        "SELECT * FROM target_contacts WHERE can_use_bot = 1 AND nomor IS NOT NULL AND nomor != '' ORDER BY lower(nama) ASC, id ASC"
      )
      .all()
      .map((r) => enrichContactRow(r));
  },

  findVipByPhone(nomor) {
    const clean = normalizeWaPhone(nomor);
    if (!clean) return null;
    const row = db
      .prepare('SELECT * FROM target_contacts WHERE nomor = ? AND can_use_bot = 1')
      .get(clean);
    return enrichContactRow(row) || null;
  },

  remove(id) {
    const existing = db.prepare('SELECT * FROM target_contacts WHERE id = ?').get(Number(id));
    if (!existing) return false;
    db.prepare('DELETE FROM momen_wishlist WHERE contact_id = ?').run(Number(id));
    const res = db.prepare('DELETE FROM target_contacts WHERE id = ?').run(Number(id));
    if (res.changes > 0 && existing.foto_path) {
      deleteUploadFileSafe(existing.foto_path);
    }
    return res.changes > 0;
  },
};

export const outboundAlarmRepo = {
  list({ aktif } = {}) {
    if (aktif !== undefined && aktif !== null && aktif !== '') {
      return db
        .prepare('SELECT * FROM outbound_alarms WHERE aktif = ? ORDER BY jam ASC, id DESC')
        .all(Number(aktif) ? 1 : 0);
    }
    return db.prepare('SELECT * FROM outbound_alarms ORDER BY aktif DESC, jam ASC, id DESC').all();
  },

  getById(id) {
    return db.prepare('SELECT * FROM outbound_alarms WHERE id = ?').get(Number(id));
  },

  create({
    target_nama = '',
    target_nomor,
    pesan,
    mode = 'SEKALI',
    hari = null,
    tanggal = null,
    jam,
    repeat_until_ok = 1,
    interval_menit = 10,
    max_repeats = 20,
    aktif = 1,
    media_path = '',
    created_by = 'OWNER',
  }) {
    const cleanNomor = normalizeWaPhone(target_nomor);
    const cleanPesan = String(pesan || '').trim();
    const cleanJam = normalizeJam(jam);
    if (!cleanNomor) throw new Error('Nomor tujuan tidak valid (contoh: 08123456789 atau 628123456789).');
    if (!cleanPesan) throw new Error('Pesan alarm wajib diisi.');
    if (!cleanJam) throw new Error('Format jam tidak valid (gunakan HH:MM).');

    const contact = contactRepo.findByNameOrNumber(cleanNomor);
    const cleanNama = String(target_nama || contact?.nama || cleanNomor).trim();
    const cleanMode = normalizeOutboundMode(mode);

    let cleanHari = null;
    let cleanTanggal = null;
    if (cleanMode === 'HARIAN') {
      cleanHari = 'Setiap Hari';
      cleanTanggal = null;
    } else if (cleanMode === 'MINGGUAN') {
      const days = String(hari || '')
        .split(/[,;\s]+/)
        .map((d) => normalizeHari(d))
        .filter(Boolean);
      cleanHari = days.length ? [...new Set(days)].join(', ') : getWibParts().hari;
      cleanTanggal = null;
    } else {
      cleanTanggal = normalizeDateStr(tanggal) || getWibParts().dateStr;
      cleanHari = getHariFromDateStr(cleanTanggal);
    }

    const repeatFlag = repeat_until_ok === false || Number(repeat_until_ok) === 0 ? 0 : 1;
    const rawInt = Number(interval_menit);
    const interval = Number.isFinite(rawInt) ? Math.max(2, Math.min(180, Math.round(rawInt))) : 10;
    const rawMax = Number(max_repeats);
    const maxRep = Number.isFinite(rawMax) ? Math.max(1, Math.min(60, Math.round(rawMax))) : 20;
    const aktifFlag = aktif === false || Number(aktif) === 0 ? 0 : 1;
    const cleanMedia = String(media_path || '').trim();
    const cleanCreator = String(created_by || 'OWNER').trim() || 'OWNER';

    const res = db
      .prepare(
        `INSERT INTO outbound_alarms
          (target_nama, target_nomor, pesan, mode, hari, tanggal, jam, repeat_until_ok, interval_menit, max_repeats, aktif, media_path, created_by)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        cleanNama,
        cleanNomor,
        cleanPesan,
        cleanMode,
        cleanHari,
        cleanTanggal,
        cleanJam,
        repeatFlag,
        interval,
        maxRep,
        aktifFlag,
        cleanMedia,
        cleanCreator
      );
    return this.getById(res.lastInsertRowid);
  },

  update(id, fields = {}) {
    const existing = this.getById(id);
    if (!existing) return null;

    const target_nomor =
      fields.target_nomor !== undefined ? normalizeWaPhone(fields.target_nomor) : existing.target_nomor;
    if (!target_nomor) throw new Error('Nomor tujuan tidak valid.');
    const target_nama =
      fields.target_nama !== undefined
        ? String(fields.target_nama || target_nomor).trim()
        : existing.target_nama;
    const pesan = fields.pesan !== undefined ? String(fields.pesan || '').trim() : existing.pesan;
    if (!pesan) throw new Error('Pesan alarm wajib diisi.');
    const jam = fields.jam !== undefined ? normalizeJam(fields.jam) : existing.jam;
    if (!jam) throw new Error('Format jam tidak valid (HH:MM).');

    const mode = fields.mode !== undefined ? normalizeOutboundMode(fields.mode) : existing.mode;
    let hari = fields.hari !== undefined ? fields.hari : existing.hari;
    let tanggal = fields.tanggal !== undefined ? fields.tanggal : existing.tanggal;
    if (mode === 'HARIAN') {
      hari = 'Setiap Hari';
      tanggal = null;
    } else if (mode === 'MINGGUAN') {
      const days = String(hari || '')
        .split(/[,;\s]+/)
        .map((d) => normalizeHari(d))
        .filter(Boolean);
      hari = days.length ? [...new Set(days)].join(', ') : getWibParts().hari;
      tanggal = null;
    } else {
      tanggal = normalizeDateStr(tanggal) || getWibParts().dateStr;
      hari = getHariFromDateStr(tanggal);
    }

    const repeat_until_ok =
      fields.repeat_until_ok !== undefined
        ? fields.repeat_until_ok === false || Number(fields.repeat_until_ok) === 0
          ? 0
          : 1
        : existing.repeat_until_ok;
    const rawInt = fields.interval_menit !== undefined ? Number(fields.interval_menit) : Number(existing.interval_menit);
    const interval_menit = Number.isFinite(rawInt) ? Math.max(2, Math.min(180, Math.round(rawInt))) : 10;
    const rawMax = fields.max_repeats !== undefined ? Number(fields.max_repeats) : Number(existing.max_repeats);
    const max_repeats = Number.isFinite(rawMax) ? Math.max(1, Math.min(60, Math.round(rawMax))) : 20;
    const aktif =
      fields.aktif !== undefined
        ? fields.aktif === false || Number(fields.aktif) === 0
          ? 0
          : 1
        : existing.aktif;
    const media_path =
      fields.media_path !== undefined ? String(fields.media_path || '').trim() : String(existing.media_path || '');

    db.prepare(
      `UPDATE outbound_alarms
       SET target_nama = ?, target_nomor = ?, pesan = ?, mode = ?, hari = ?, tanggal = ?, jam = ?,
           repeat_until_ok = ?, interval_menit = ?, max_repeats = ?, aktif = ?, media_path = ?
       WHERE id = ?`
    ).run(
      target_nama,
      target_nomor,
      pesan,
      mode,
      hari,
      tanggal,
      jam,
      repeat_until_ok,
      interval_menit,
      max_repeats,
      aktif,
      media_path,
      Number(id)
    );
    return this.getById(id);
  },

  deactivate(id) {
    db.prepare('UPDATE outbound_alarms SET aktif = 0 WHERE id = ?').run(Number(id));
  },

  remove(id) {
    const res = db.prepare('DELETE FROM outbound_alarms WHERE id = ?').run(Number(id));
    return res.changes > 0;
  },

  listForVip(vipPhone) {
    const clean = normalizeWaPhone(vipPhone);
    if (!clean) return [];
    return db
      .prepare(
        'SELECT * FROM outbound_alarms WHERE aktif = 1 AND (target_nomor = ? OR created_by = ?) ORDER BY jam ASC, id DESC'
      )
      .all(clean, clean);
  },

  removeByVip(id, vipPhone) {
    const clean = normalizeWaPhone(vipPhone);
    if (!clean) return false;
    const res = db
      .prepare('DELETE FROM outbound_alarms WHERE id = ? AND created_by = ?')
      .run(Number(id), clean);
    return res.changes > 0;
  },

  getDueAlarms(hari, tanggal, jam) {
    const rows = db
      .prepare('SELECT * FROM outbound_alarms WHERE aktif = 1 AND jam = ? ORDER BY id ASC')
      .all(jam);
    const targetDayLower = String(hari || '').toLowerCase();
    return rows.filter((r) => {
      if (r.mode === 'HARIAN') return true;
      if (r.mode === 'MINGGUAN') {
        const list = String(r.hari || '')
          .split(/[,;]+/)
          .map((d) => d.trim().toLowerCase());
        return list.includes(targetDayLower);
      }
      return r.tanggal === tanggal;
    });
  },
};

export const outboundPendingRepo = {
  listActive() {
    return db
      .prepare('SELECT * FROM outbound_pending WHERE acknowledged = 0 ORDER BY next_trigger_at ASC, id ASC')
      .all();
  },

  listActiveByPhone(nomor) {
    const clean = normalizeWaPhone(nomor);
    if (!clean) return [];
    return db
      .prepare('SELECT * FROM outbound_pending WHERE acknowledged = 0 AND target_nomor = ? ORDER BY id ASC')
      .all(clean);
  },

  listActiveForVip(vipPhone) {
    const clean = normalizeWaPhone(vipPhone);
    if (!clean) return [];
    return db
      .prepare(
        'SELECT * FROM outbound_pending WHERE acknowledged = 0 AND (target_nomor = ? OR created_by = ?) ORDER BY id ASC'
      )
      .all(clean, clean);
  },

  getById(id) {
    return db.prepare('SELECT * FROM outbound_pending WHERE id = ?').get(Number(id));
  },

  create({
    alarm_id = null,
    target_nama,
    target_nomor,
    pesan,
    tanggal,
    jam_awal,
    interval_menit = 10,
    max_repeats = 20,
    next_trigger_at,
    media_path = '',
    created_by = 'OWNER',
  }) {
    const cleanNomor = normalizeWaPhone(target_nomor);
    const cleanPesan = String(pesan || '').trim();
    const cleanTanggal = normalizeDateStr(tanggal) || getWibParts().dateStr;
    const cleanJam = normalizeJam(jam_awal) || getWibParts().timeStr;
    const cleanNext = normalizeDeadline(next_trigger_at);
    const interval = Math.max(2, Math.min(180, Math.round(Number(interval_menit) || 10)));
    const maxRep = Math.max(1, Math.min(60, Math.round(Number(max_repeats) || 20)));
    const cleanCreator = String(created_by || 'OWNER').trim() || 'OWNER';
    if (!cleanNomor || !cleanPesan || !cleanNext) {
      throw new Error('Data antrean alarm nomor lain tidak valid.');
    }

    if (alarm_id) {
      const existing = db
        .prepare('SELECT * FROM outbound_pending WHERE alarm_id = ? AND tanggal = ? AND acknowledged = 0')
        .get(Number(alarm_id), cleanTanggal);
      if (existing) return existing;
    }

    const res = db
      .prepare(
        `INSERT INTO outbound_pending
          (alarm_id, target_nama, target_nomor, pesan, tanggal, jam_awal, interval_menit, max_repeats, next_trigger_at, repeat_count, acknowledged, media_path, created_by)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 1, 0, ?, ?)`
      )
      .run(
        alarm_id ? Number(alarm_id) : null,
        String(target_nama || cleanNomor).trim(),
        cleanNomor,
        cleanPesan,
        cleanTanggal,
        cleanJam,
        interval,
        maxRep,
        cleanNext,
        String(media_path || '').trim(),
        cleanCreator
      );
    return this.getById(res.lastInsertRowid);
  },

  getDue(nowDateTimeStr) {
    return db
      .prepare('SELECT * FROM outbound_pending WHERE acknowledged = 0 AND next_trigger_at <= ? ORDER BY next_trigger_at ASC, id ASC')
      .all(nowDateTimeStr);
  },

  bumpRepeat(id, nextTriggerAt, nextCount) {
    const cleanNext = normalizeDeadline(nextTriggerAt);
    if (!cleanNext) return null;
    db.prepare('UPDATE outbound_pending SET next_trigger_at = ?, repeat_count = ? WHERE id = ?').run(
      cleanNext,
      Math.max(1, Number(nextCount) || 1),
      Number(id)
    );
    return this.getById(id);
  },

  acknowledgeById(id, ackAt = getWibParts().dateTimeStr, ackBy = 'OWNER') {
    const existing = this.getById(id);
    if (!existing || existing.acknowledged) return null;
    db.prepare('UPDATE outbound_pending SET acknowledged = 1, acknowledged_by = ?, acknowledged_at = ? WHERE id = ?').run(
      String(ackBy || 'OWNER'),
      String(ackAt || ''),
      Number(id)
    );
    return this.getById(id);
  },

  acknowledgeByAlarmId(alarmId, ackAt = getWibParts().dateTimeStr, ackBy = 'OWNER') {
    const id = Number(alarmId);
    if (!Number.isFinite(id) || id <= 0) return [];
    const active = db
      .prepare('SELECT * FROM outbound_pending WHERE alarm_id = ? AND acknowledged = 0 ORDER BY id ASC')
      .all(id);
    if (!active.length) return [];
    db.prepare(
      'UPDATE outbound_pending SET acknowledged = 1, acknowledged_by = ?, acknowledged_at = ? WHERE alarm_id = ? AND acknowledged = 0'
    ).run(String(ackBy || 'OWNER'), String(ackAt || ''), id);
    return active;
  },

  acknowledgeByPhone(nomor, ackAt = getWibParts().dateTimeStr, ackBy = 'TARGET') {
    const active = this.listActiveByPhone(nomor);
    if (!active.length) return [];
    const clean = normalizeWaPhone(nomor);
    db.prepare(
      'UPDATE outbound_pending SET acknowledged = 1, acknowledged_by = ?, acknowledged_at = ? WHERE acknowledged = 0 AND target_nomor = ?'
    ).run(String(ackBy || 'TARGET'), String(ackAt || ''), clean);
    return active;
  },

  acknowledgeForVip(vipPhone, ackAt = getWibParts().dateTimeStr, ackBy = 'VIP') {
    const active = this.listActiveForVip(vipPhone);
    if (!active.length) return [];
    const clean = normalizeWaPhone(vipPhone);
    db.prepare(
      'UPDATE outbound_pending SET acknowledged = 1, acknowledged_by = ?, acknowledged_at = ? WHERE acknowledged = 0 AND (target_nomor = ? OR created_by = ?)'
    ).run(String(ackBy || 'VIP'), String(ackAt || ''), clean, clean);
    return active;
  },

  acknowledgeAll(ackAt = getWibParts().dateTimeStr, ackBy = 'OWNER') {
    const active = this.listActive();
    if (!active.length) return [];
    db.prepare(
      'UPDATE outbound_pending SET acknowledged = 1, acknowledged_by = ?, acknowledged_at = ? WHERE acknowledged = 0'
    ).run(String(ackBy || 'OWNER'), String(ackAt || ''));
    return active;
  },
};

/* ==================== PUSH SUBSCRIPTIONS ==================== */
export const pushRepo = {
  list() {
    return db.prepare('SELECT * FROM push_subscriptions ORDER BY id ASC').all();
  },

  upsert({ endpoint, keys }) {
    if (!endpoint || !keys?.p256dh || !keys?.auth) {
      throw new Error('Objek PushSubscription tidak lengkap.');
    }
    db.prepare(`
      INSERT INTO push_subscriptions (endpoint, keys_p256dh, keys_auth)
      VALUES (?, ?, ?)
      ON CONFLICT(endpoint) DO UPDATE SET
        keys_p256dh = excluded.keys_p256dh,
        keys_auth = excluded.keys_auth
    `).run(endpoint, keys.p256dh, keys.auth);
    return db.prepare('SELECT * FROM push_subscriptions WHERE endpoint = ?').get(endpoint);
  },

  removeByEndpoint(endpoint) {
    db.prepare('DELETE FROM push_subscriptions WHERE endpoint = ?').run(endpoint);
  },
};

/* ==================== ISOLATED CONVERSATION HISTORY (PER USER) ==================== */
export const chatHistoryRepo = {
  append(chatKey, role, content, { maxKeep = 20, nowMs = Date.now() } = {}) {
    const cleanKey = String(chatKey || '').trim();
    const cleanRole = role === 'assistant' ? 'assistant' : 'user';
    const cleanContent = String(content || '').trim().slice(0, 700);
    if (!cleanKey || !cleanContent) return null;

    const res = db
      .prepare('INSERT INTO chat_history (chat_key, role, content, created_at_ms) VALUES (?, ?, ?, ?)')
      .run(cleanKey, cleanRole, cleanContent, Number(nowMs) || Date.now());

    // Prune older turns strictly within this chat_key
    db.prepare(
      `DELETE FROM chat_history
       WHERE chat_key = ?
         AND id NOT IN (
           SELECT id FROM chat_history WHERE chat_key = ? ORDER BY id DESC LIMIT ?
         )`
    ).run(cleanKey, cleanKey, Math.max(4, Math.min(50, Number(maxKeep) || 20)));

    return db.prepare('SELECT * FROM chat_history WHERE id = ?').get(res.lastInsertRowid);
  },

  getRecent(chatKey, { limit = 12, maxAgeMs = 12 * 60 * 60 * 1000, nowMs = Date.now() } = {}) {
    const cleanKey = String(chatKey || '').trim();
    if (!cleanKey) return [];
    const cutoff = (Number(nowMs) || Date.now()) - Math.max(60 * 1000, Number(maxAgeMs) || 12 * 60 * 60 * 1000);
    const rows = db
      .prepare(
        `SELECT role, content, created_at_ms
         FROM chat_history
         WHERE chat_key = ? AND created_at_ms >= ?
         ORDER BY id DESC
         LIMIT ?`
      )
      .all(cleanKey, cutoff, Math.max(1, Math.min(30, Number(limit) || 12)));
    return rows.reverse();
  },

  clear(chatKey) {
    const cleanKey = String(chatKey || '').trim();
    if (!cleanKey) return 0;
    const res = db.prepare('DELETE FROM chat_history WHERE chat_key = ?').run(cleanKey);
    return res.changes;
  },
};

/* ==================== STATS & BACKUP ==================== */
export function getDatabaseStats() {
  const counts = {
    jadwal: db.prepare('SELECT COUNT(*) AS c FROM jadwal').get().c,
    jadwal_aktif: db.prepare('SELECT COUNT(*) AS c FROM jadwal WHERE aktif = 1').get().c,
    tugas: db.prepare('SELECT COUNT(*) AS c FROM tugas').get().c,
    tugas_aktif: db.prepare('SELECT COUNT(*) AS c FROM tugas WHERE selesai = 0').get().c,
    memori_pacar: db.prepare('SELECT COUNT(*) AS c FROM memori_pacar').get().c,
    momen_wishlist: db.prepare('SELECT COUNT(*) AS c FROM momen_wishlist').get().c,
    vault: db.prepare('SELECT COUNT(*) AS c FROM vault').get().c,
    catatan_kuliah: db.prepare('SELECT COUNT(*) AS c FROM catatan_kuliah').get().c,
    pengeluaran: db.prepare('SELECT COUNT(*) AS c FROM pengeluaran').get().c,
    contacts: db.prepare('SELECT COUNT(*) AS c FROM target_contacts').get().c,
    push_subscriptions: db.prepare('SELECT COUNT(*) AS c FROM push_subscriptions').get().c,
  };
  counts.total_records =
    counts.jadwal +
    counts.tugas +
    counts.memori_pacar +
    counts.momen_wishlist +
    counts.vault +
    counts.catatan_kuliah +
    counts.pengeluaran +
    counts.contacts;
  return counts;
}

export async function createConsistentBackup(destPath) {
  await db.backup(destPath);
  return destPath;
}
