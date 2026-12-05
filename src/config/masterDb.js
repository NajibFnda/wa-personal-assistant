import Database from 'better-sqlite3';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  decryptSecret,
  encryptSecret,
  generateInviteCode,
  generateSessionToken,
  hashPassword,
  hashToken,
  maskSecret,
  verifyPassword,
} from '../services/crypto.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

export const PROJECT_ROOT = path.resolve(__dirname, '../..');
export const PRIMARY_DB_PATH = process.env.DB_PATH
  ? path.resolve(process.env.DB_PATH)
  : path.join(PROJECT_ROOT, 'assistant.db');
export const PRIMARY_UPLOADS_DIR = process.env.UPLOADS_DIR
  ? path.resolve(process.env.UPLOADS_DIR)
  : path.join(PROJECT_ROOT, 'uploads');

export const MASTER_DATA_DIR = process.env.MASTER_DATA_DIR
  ? path.resolve(process.env.MASTER_DATA_DIR)
  : process.env.DB_PATH
    ? path.join(path.dirname(PRIMARY_DB_PATH), 'master_data')
    : path.join(PROJECT_ROOT, 'data');

export const MASTER_DB_PATH = process.env.MASTER_DB_PATH
  ? path.resolve(process.env.MASTER_DB_PATH)
  : path.join(MASTER_DATA_DIR, 'master.db');

export const USERS_ROOT_DIR = path.join(MASTER_DATA_DIR, 'users');

fs.mkdirSync(MASTER_DATA_DIR, { recursive: true });
fs.mkdirSync(USERS_ROOT_DIR, { recursive: true });

export const masterDb = new Database(MASTER_DB_PATH);
masterDb.pragma('journal_mode = WAL');
masterDb.pragma('foreign_keys = ON');

masterDb.exec(`
  CREATE TABLE IF NOT EXISTS users (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    username TEXT NOT NULL UNIQUE,
    display_name TEXT NOT NULL,
    password_hash TEXT DEFAULT '',
    role TEXT NOT NULL DEFAULT 'USER',
    nomor_utama TEXT DEFAULT '',
    is_active INTEGER NOT NULL DEFAULT 1,
    max_storage_mb INTEGER NOT NULL DEFAULT 50,
    gemini_key_enc TEXT DEFAULT '',
    groq_key_enc TEXT DEFAULT '',
    gemini_model TEXT DEFAULT '',
    cf_account_enc TEXT DEFAULT '',
    cf_token_enc TEXT DEFAULT '',
    hf_token_enc TEXT DEFAULT '',
    pollinations_key_enc TEXT DEFAULT '',
    wa_mode TEXT NOT NULL DEFAULT 'OWN',
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP
  );

  CREATE TABLE IF NOT EXISTS user_sessions (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    token_hash TEXT NOT NULL UNIQUE,
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    user_agent TEXT DEFAULT '',
    ip TEXT DEFAULT '',
    expires_at INTEGER NOT NULL,
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP
  );

  CREATE INDEX IF NOT EXISTS idx_user_sessions_user ON user_sessions (user_id);

  CREATE TABLE IF NOT EXISTS invite_codes (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    code TEXT NOT NULL UNIQUE,
    label TEXT DEFAULT '',
    created_by INTEGER DEFAULT 1,
    max_uses INTEGER NOT NULL DEFAULT 1,
    used_count INTEGER NOT NULL DEFAULT 0,
    aktif INTEGER NOT NULL DEFAULT 1,
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP
  );
`);

function ensureMasterColumn(table, column, definition) {
  const cols = masterDb.prepare(`PRAGMA table_info(${table})`).all();
  if (!cols.some((c) => c.name === column)) {
    masterDb.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`);
  }
}
ensureMasterColumn('users', 'wa_mode', "TEXT NOT NULL DEFAULT 'OWN'");

export const VALID_WA_MODES = ['OWN', 'SHARED_PENDING', 'SHARED_APPROVED', 'SHARED_REJECTED'];

function normalizeWaMode(raw) {
  const up = String(raw || 'OWN').trim().toUpperCase();
  return VALID_WA_MODES.includes(up) ? up : 'OWN';
}

function normalizePhoneDigits(raw) {
  let digits = String(raw || '').replace(/\D/g, '');
  if (!digits) return '';
  if (digits.startsWith('0')) digits = `62${digits.slice(1)}`;
  else if (digits.startsWith('8')) digits = `62${digits}`;
  if (digits.length < 9 || digits.length > 16) return '';
  return digits;
}

function normalizeUsername(raw) {
  return String(raw || '')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9._-]/g, '');
}

// Seed primary Admin account (id = 1) representing the existing single-user owner
function ensurePrimaryAdmin() {
  const existing = masterDb.prepare('SELECT * FROM users WHERE id = 1').get();
  if (!existing) {
    masterDb
      .prepare(
        `INSERT INTO users (id, username, display_name, password_hash, role, nomor_utama, is_active, max_storage_mb)
         VALUES (1, 'admin', 'Pemilik Utama', '', 'ADMIN', '', 1, 500)`
      )
      .run();
  }
}
ensurePrimaryAdmin();

export function getMaxUsersLimit() {
  const raw = process.env.MAX_USERS;
  if (raw === undefined || raw === '') return 10;
  const n = Number(raw);
  if (!Number.isFinite(n) || n < 0) return 10;
  return Math.round(n); // 0 = unlimited
}

export function isInviteCodeRequired() {
  return String(process.env.REQUIRE_INVITE_CODE || 'true').trim().toLowerCase() !== 'false';
}

export function getUserDbPath(userId = 1) {
  const uid = Math.max(1, Math.round(Number(userId) || 1));
  if (uid === 1) return PRIMARY_DB_PATH;
  const dir = path.join(USERS_ROOT_DIR, `user_${uid}`);
  fs.mkdirSync(dir, { recursive: true });
  return path.join(dir, 'assistant.db');
}

export function getUserUploadsDir(userId = 1) {
  const uid = Math.max(1, Math.round(Number(userId) || 1));
  const base = uid === 1 ? PRIMARY_UPLOADS_DIR : path.join(USERS_ROOT_DIR, `user_${uid}`, 'uploads');
  for (const sub of ['', 'memori', 'vault', 'outbound', 'generated']) {
    fs.mkdirSync(sub ? path.join(base, sub) : base, { recursive: true });
  }
  return base;
}

export function getUserAuthDir(userId = 1) {
  const uid = Math.max(1, Math.round(Number(userId) || 1));
  const dir =
    uid === 1
      ? path.join(PROJECT_ROOT, 'auth_info_baileys')
      : path.join(USERS_ROOT_DIR, `user_${uid}`, 'auth_info_baileys');
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

export function getDirectorySizeBytes(dirPath) {
  try {
    if (!fs.existsSync(dirPath)) return 0;
    let total = 0;
    for (const entry of fs.readdirSync(dirPath, { withFileTypes: true })) {
      const full = path.join(dirPath, entry.name);
      if (entry.isDirectory()) {
        total += getDirectorySizeBytes(full);
      } else if (entry.isFile()) {
        try {
          total += fs.statSync(full).size;
        } catch {
          // ignore
        }
      }
    }
    return total;
  } catch {
    return 0;
  }
}

export function checkUserStorageQuota(userId = 1, incomingBytes = 0) {
  const uid = Math.max(1, Math.round(Number(userId) || 1));
  const user = userRepo.getById(uid);
  const limitMb = Math.max(10, Number(user?.max_storage_mb) || (uid === 1 ? 500 : 50));
  const usedBytes = getDirectorySizeBytes(getUserUploadsDir(uid));
  const maxBytes = limitMb * 1024 * 1024;
  return {
    allowed: usedBytes + Math.max(0, Number(incomingBytes) || 0) <= maxBytes,
    usedBytes,
    maxBytes,
    limitMb,
  };
}

function isRealEnvSecret(raw) {
  const val = String(raw || '').trim();
  if (!val) return false;
  if (/^(your_|changeme|example|placeholder)/i.test(val)) return false;
  return true;
}

export const inviteRepo = {
  list() {
    return masterDb.prepare('SELECT * FROM invite_codes ORDER BY id DESC').all();
  },

  create({ label = '', maxUses = 1, createdBy = 1 } = {}) {
    const code = generateInviteCode();
    const maxU = Math.max(1, Math.min(100, Math.round(Number(maxUses) || 1)));
    const res = masterDb
      .prepare('INSERT INTO invite_codes (code, label, created_by, max_uses, used_count, aktif) VALUES (?, ?, ?, ?, 0, 1)')
      .run(code, String(label || '').trim().slice(0, 80), Number(createdBy) || 1, maxU);
    return masterDb.prepare('SELECT * FROM invite_codes WHERE id = ?').get(res.lastInsertRowid);
  },

  findUsable(rawCode) {
    const clean = String(rawCode || '').trim().toUpperCase();
    if (!clean) return null;
    const row = masterDb.prepare('SELECT * FROM invite_codes WHERE upper(code) = ? AND aktif = 1').get(clean);
    if (!row) return null;
    if (Number(row.used_count) >= Number(row.max_uses)) return null;
    return row;
  },

  consume(rawCode) {
    const usable = this.findUsable(rawCode);
    if (!usable) return null;
    const nextCount = Number(usable.used_count) + 1;
    const nextAktif = nextCount >= Number(usable.max_uses) ? 0 : 1;
    masterDb
      .prepare('UPDATE invite_codes SET used_count = ?, aktif = ? WHERE id = ?')
      .run(nextCount, nextAktif, usable.id);
    return masterDb.prepare('SELECT * FROM invite_codes WHERE id = ?').get(usable.id);
  },

  deactivate(id) {
    const res = masterDb.prepare('UPDATE invite_codes SET aktif = 0 WHERE id = ?').run(Number(id));
    return res.changes > 0;
  },

  remove(id) {
    const res = masterDb.prepare('DELETE FROM invite_codes WHERE id = ?').run(Number(id));
    return res.changes > 0;
  },
};

export const userRepo = {
  list() {
    return masterDb.prepare('SELECT * FROM users ORDER BY id ASC').all();
  },

  listActive() {
    return masterDb.prepare('SELECT * FROM users WHERE is_active = 1 ORDER BY id ASC').all();
  },

  countAll() {
    return masterDb.prepare('SELECT COUNT(*) AS c FROM users').get().c;
  },

  getById(id) {
    return masterDb.prepare('SELECT * FROM users WHERE id = ?').get(Number(id)) || null;
  },

  getByUsername(username) {
    const clean = normalizeUsername(username);
    if (!clean) return null;
    return masterDb.prepare('SELECT * FROM users WHERE lower(username) = ?').get(clean) || null;
  },

  getDecryptedAiKeys(userId = 1) {
    const uid = Math.max(1, Math.round(Number(userId) || 1));
    const u = this.getById(uid);
    const dec = (val) => decryptSecret(val, MASTER_DATA_DIR);

    const savedGemini = dec(u?.gemini_key_enc);
    const savedGroq = dec(u?.groq_key_enc);
    const savedCfAcc = dec(u?.cf_account_enc);
    const savedCfTok = dec(u?.cf_token_enc);
    const savedHf = dec(u?.hf_token_enc);
    const savedPoll = dec(u?.pollinations_key_enc);
    const savedModel = String(u?.gemini_model || '').trim();

    if (uid === 1) {
      // Admin (User #1) uses own saved keys if configured, otherwise seamlessly falls back to .env
      return {
        geminiApiKey: savedGemini || (isRealEnvSecret(process.env.GEMINI_API_KEY) ? process.env.GEMINI_API_KEY.trim() : ''),
        groqApiKey: savedGroq || (isRealEnvSecret(process.env.GROQ_API_KEY) ? process.env.GROQ_API_KEY.trim() : ''),
        geminiModel: savedModel || String(process.env.GEMINI_MODEL || '').trim(),
        cloudflareAccountId:
          savedCfAcc || (isRealEnvSecret(process.env.CLOUDFLARE_ACCOUNT_ID) ? process.env.CLOUDFLARE_ACCOUNT_ID.trim() : ''),
        cloudflareApiToken:
          savedCfTok || (isRealEnvSecret(process.env.CLOUDFLARE_API_TOKEN) ? process.env.CLOUDFLARE_API_TOKEN.trim() : ''),
        hfToken:
          savedHf ||
          (isRealEnvSecret(process.env.HF_TOKEN || process.env.HUGGINGFACE_API_KEY)
            ? String(process.env.HF_TOKEN || process.env.HUGGINGFACE_API_KEY).trim()
            : ''),
        pollinationsApiKey:
          savedPoll || (isRealEnvSecret(process.env.POLLINATIONS_API_KEY) ? process.env.POLLINATIONS_API_KEY.trim() : ''),
        isAdminFallback: true,
      };
    }

    // Strict BYOK for all non-admin accounts (NEVER falls back to Admin .env keys!)
    return {
      geminiApiKey: savedGemini,
      groqApiKey: savedGroq,
      geminiModel: savedModel,
      cloudflareAccountId: savedCfAcc,
      cloudflareApiToken: savedCfTok,
      hfToken: savedHf,
      pollinationsApiKey: savedPoll,
      isAdminFallback: false,
    };
  },

  getOwnerPhoneForUser(userId = 1) {
    const uid = Math.max(1, Math.round(Number(userId) || 1));
    const u = this.getById(uid);
    const fromDb = normalizePhoneDigits(u?.nomor_utama || '');
    if (fromDb) return fromDb;
    if (uid === 1) return normalizePhoneDigits(process.env.NOMOR_UTAMA || '');
    return '';
  },

  getWaMode(userId = 1) {
    const uid = Math.max(1, Math.round(Number(userId) || 1));
    if (uid === 1) return 'OWN';
    const u = this.getById(uid);
    if (!u) return 'OWN';
    return normalizeWaMode(u.wa_mode);
  },

  isSharedWaApproved(userId = 1) {
    const uid = Math.max(1, Math.round(Number(userId) || 1));
    if (uid === 1) return false;
    const u = this.getById(uid);
    if (!u || !u.is_active) return false;
    if (normalizeWaMode(u.wa_mode) !== 'SHARED_APPROVED') return false;
    return Boolean(normalizePhoneDigits(u.nomor_utama || ''));
  },

  listSharedWaApproved() {
    return masterDb
      .prepare("SELECT * FROM users WHERE id > 1 AND is_active = 1 AND wa_mode = 'SHARED_APPROVED' ORDER BY id ASC")
      .all()
      .filter((u) => Boolean(normalizePhoneDigits(u.nomor_utama || '')));
  },

  listSharedWaPending() {
    return masterDb
      .prepare("SELECT * FROM users WHERE id > 1 AND is_active = 1 AND wa_mode = 'SHARED_PENDING' ORDER BY id ASC")
      .all();
  },

  findSharedWaOwnerByPhone(phone) {
    const clean = normalizePhoneDigits(phone);
    if (!clean) return null;
    const approved = this.listSharedWaApproved();
    return approved.find((u) => normalizePhoneDigits(u.nomor_utama || '') === clean) || null;
  },

  assertSharedPhoneAvailable(phone, excludeUserId = 0) {
    const clean = normalizePhoneDigits(phone);
    if (!clean) {
      throw new Error('Nomor WhatsApp Utama wajib diisi untuk menggunakan Bot WA Utama Admin.');
    }
    const adminPhone = this.getOwnerPhoneForUser(1);
    if (adminPhone && clean === adminPhone) {
      throw new Error('Nomor WhatsApp ini sudah digunakan oleh akun Admin utama.');
    }
    const others = masterDb
      .prepare(
        "SELECT id, username, nomor_utama, wa_mode FROM users WHERE id > 1 AND id != ? AND is_active = 1 AND wa_mode IN ('SHARED_PENDING', 'SHARED_APPROVED')"
      )
      .all(Number(excludeUserId) || 0);
    const conflict = others.find((u) => normalizePhoneDigits(u.nomor_utama || '') === clean);
    if (conflict) {
      throw new Error('Nomor WhatsApp ini sudah terdaftar di akun lain pada Bot WA Utama.');
    }
    return clean;
  },

  requestSharedWa(userId) {
    const uid = Math.max(1, Math.round(Number(userId) || 1));
    if (uid === 1) throw new Error('Akun Admin utama sudah menggunakan sesi Bot WA Utama.');
    const u = this.getById(uid);
    if (!u || !u.is_active) throw new Error('Akun tidak ditemukan atau tidak aktif.');
    const cleanPhone = this.assertSharedPhoneAvailable(u.nomor_utama, uid);
    const currentMode = normalizeWaMode(u.wa_mode);
    if (currentMode === 'SHARED_APPROVED') {
      return this.getMaskedProfile(uid);
    }
    masterDb.prepare("UPDATE users SET nomor_utama = ?, wa_mode = 'SHARED_PENDING' WHERE id = ?").run(cleanPhone, uid);
    return this.getMaskedProfile(uid);
  },

  switchToOwnWa(userId) {
    const uid = Math.max(1, Math.round(Number(userId) || 1));
    if (uid === 1) return this.getMaskedProfile(1);
    const u = this.getById(uid);
    if (!u) throw new Error('Akun tidak ditemukan.');
    masterDb.prepare("UPDATE users SET wa_mode = 'OWN' WHERE id = ?").run(uid);
    return this.getMaskedProfile(uid);
  },

  setWaModeByAdmin(userId, nextMode) {
    const uid = Number(userId);
    if (uid === 1) throw new Error('Mode WhatsApp akun Admin utama tidak dapat diubah.');
    const u = this.getById(uid);
    if (!u) throw new Error('Akun tidak ditemukan.');
    const normalized = normalizeWaMode(nextMode);
    if (normalized === 'SHARED_APPROVED') {
      if (!u.is_active) throw new Error('Aktifkan akun terlebih dahulu sebelum menyetujui akses Bot WA Utama.');
      this.assertSharedPhoneAvailable(u.nomor_utama, uid);
    }
    masterDb.prepare('UPDATE users SET wa_mode = ? WHERE id = ?').run(normalized, uid);
    return this.getMaskedProfile(uid);
  },

  getMaskedProfile(userId = 1) {
    const uid = Math.max(1, Math.round(Number(userId) || 1));
    const u = this.getById(uid);
    if (!u) return null;
    const keys = this.getDecryptedAiKeys(uid);
    const storage = checkUserStorageQuota(uid, 0);
    return {
      id: u.id,
      username: u.username,
      display_name: u.display_name,
      role: u.role,
      nomor_utama: this.getOwnerPhoneForUser(uid),
      wa_mode: this.getWaMode(uid),
      is_active: Boolean(u.is_active),
      has_password: Boolean(u.password_hash),
      max_storage_mb: storage.limitMb,
      used_storage_bytes: storage.usedBytes,
      gemini_model: keys.geminiModel || 'gemini-3.8-flash',
      keys: {
        groqConfigured: Boolean(keys.groqApiKey),
        groqMasked: maskSecret(keys.groqApiKey),
        geminiConfigured: Boolean(keys.geminiApiKey),
        geminiMasked: maskSecret(keys.geminiApiKey),
        cloudflareConfigured: Boolean(keys.cloudflareAccountId && keys.cloudflareApiToken),
        cloudflareAccountMasked: maskSecret(keys.cloudflareAccountId),
        cloudflareTokenMasked: maskSecret(keys.cloudflareApiToken),
        hfConfigured: Boolean(keys.hfToken),
        hfMasked: maskSecret(keys.hfToken),
        pollinationsConfigured: Boolean(keys.pollinationsApiKey),
      },
      created_at: u.created_at,
    };
  },

  register({ username, displayName = '', password, nomorUtama = '', inviteCode = '', requestSharedWa = false }) {
    const cleanUser = normalizeUsername(username);
    if (!cleanUser || cleanUser.length < 3 || cleanUser.length > 32) {
      throw new Error('Username harus 3-32 karakter (huruf, angka, titik, underscore, atau strip).');
    }
    if (this.getByUsername(cleanUser)) {
      throw new Error('Username sudah terdaftar. Pilih username lain.');
    }

    const maxUsers = getMaxUsersLimit();
    if (maxUsers > 0 && this.countAll() >= maxUsers) {
      throw new Error(`Kuota akun server sudah penuh (maksimal ${maxUsers} akun). Hubungi admin.`);
    }

    if (isInviteCodeRequired()) {
      const usable = inviteRepo.findUsable(inviteCode);
      if (!usable) {
        throw new Error('Kode undangan tidak valid atau sudah habis dipakai.');
      }
    }

    const cleanPhone = nomorUtama ? normalizePhoneDigits(nomorUtama) : '';
    if (nomorUtama && !cleanPhone) {
      throw new Error('Format Nomor WhatsApp Utama tidak valid (contoh: 0812xxxxxxxx atau 62812xxxxxxxx).');
    }

    let initialWaMode = 'OWN';
    if (requestSharedWa) {
      this.assertSharedPhoneAvailable(cleanPhone, 0);
      initialWaMode = 'SHARED_PENDING';
    }

    const pwHash = hashPassword(password);
    const cleanDisplay = String(displayName || cleanUser).trim().slice(0, 60) || cleanUser;

    const res = masterDb
      .prepare(
        `INSERT INTO users (username, display_name, password_hash, role, nomor_utama, wa_mode, is_active, max_storage_mb)
         VALUES (?, ?, ?, 'USER', ?, ?, 1, 50)`
      )
      .run(cleanUser, cleanDisplay, pwHash, cleanPhone, initialWaMode);

    if (isInviteCodeRequired()) {
      inviteRepo.consume(inviteCode);
    }

    const created = this.getById(res.lastInsertRowid);
    // Pre-create isolated folders
    getUserUploadsDir(created.id);
    getUserAuthDir(created.id);
    return created;
  },

  authenticate(username, password) {
    const user = this.getByUsername(username);
    if (!user || !user.is_active) return null;
    if (!user.password_hash) return null;
    if (!verifyPassword(password, user.password_hash)) return null;
    return user;
  },

  updateProfile(userId, fields = {}) {
    const uid = Math.max(1, Math.round(Number(userId) || 1));
    const existing = this.getById(uid);
    if (!existing) throw new Error('Akun tidak ditemukan.');

    const updates = [];
    const params = [];

    if (fields.display_name !== undefined) {
      const dn = String(fields.display_name || '').trim().slice(0, 60);
      if (!dn) throw new Error('Nama tampilan tidak boleh kosong.');
      updates.push('display_name = ?');
      params.push(dn);
    }

    if (fields.nomor_utama !== undefined) {
      const rawPhone = String(fields.nomor_utama || '').trim();
      const cleanPhone = rawPhone ? normalizePhoneDigits(rawPhone) : '';
      if (rawPhone && !cleanPhone) {
        throw new Error('Format Nomor WhatsApp Utama tidak valid (contoh: 0812xxxxxxxx atau 62812xxxxxxxx).');
      }
      const prevPhone = normalizePhoneDigits(existing.nomor_utama || '');
      const prevMode = normalizeWaMode(existing.wa_mode);
      if (uid > 1 && cleanPhone !== prevPhone && (prevMode === 'SHARED_APPROVED' || prevMode === 'SHARED_PENDING')) {
        if (!cleanPhone) {
          updates.push("wa_mode = 'OWN'");
        } else {
          this.assertSharedPhoneAvailable(cleanPhone, uid);
          // Security: changing phone number on an approved shared-WA account requires Admin re-approval
          updates.push("wa_mode = 'SHARED_PENDING'");
        }
      }
      updates.push('nomor_utama = ?');
      params.push(cleanPhone);
    }

    if (fields.gemini_model !== undefined) {
      updates.push('gemini_model = ?');
      params.push(String(fields.gemini_model || '').trim().slice(0, 60));
    }

    const secretFieldMap = [
      ['groq_api_key', 'groq_key_enc'],
      ['gemini_api_key', 'gemini_key_enc'],
      ['cloudflare_account_id', 'cf_account_enc'],
      ['cloudflare_api_token', 'cf_token_enc'],
      ['hf_token', 'hf_token_enc'],
      ['pollinations_api_key', 'pollinations_key_enc'],
    ];

    for (const [inputKey, colName] of secretFieldMap) {
      if (fields[inputKey] !== undefined) {
        const val = String(fields[inputKey] || '').trim();
        // Empty string explicitly clears the stored key; non-empty encrypts it
        updates.push(`${colName} = ?`);
        params.push(val ? encryptSecret(val, MASTER_DATA_DIR) : '');
      }
    }

    if (fields.new_password !== undefined && String(fields.new_password).length > 0) {
      updates.push('password_hash = ?');
      params.push(hashPassword(fields.new_password));
    }

    if (fields.max_storage_mb !== undefined && uid !== 1) {
      const mb = Math.max(10, Math.min(2000, Math.round(Number(fields.max_storage_mb) || 50)));
      updates.push('max_storage_mb = ?');
      params.push(mb);
    }

    if (updates.length) {
      params.push(uid);
      masterDb.prepare(`UPDATE users SET ${updates.join(', ')} WHERE id = ?`).run(...params);
    }

    return this.getMaskedProfile(uid);
  },

  setActive(userId, active) {
    const uid = Number(userId);
    if (uid === 1) throw new Error('Akun Admin utama tidak dapat dinonaktifkan.');
    const flag = active ? 1 : 0;
    const res = masterDb.prepare('UPDATE users SET is_active = ? WHERE id = ?').run(flag, uid);
    if (!flag) {
      sessionRepo.revokeAllForUser(uid);
    }
    return res.changes > 0;
  },

  removeUser(userId) {
    const uid = Number(userId);
    if (uid === 1) throw new Error('Akun Admin utama tidak dapat dihapus.');
    sessionRepo.revokeAllForUser(uid);
    const res = masterDb.prepare('DELETE FROM users WHERE id = ?').run(uid);
    if (res.changes > 0) {
      const userDir = path.join(USERS_ROOT_DIR, `user_${uid}`);
      try {
        fs.rmSync(userDir, { recursive: true, force: true });
      } catch {
        // ignore
      }
    }
    return res.changes > 0;
  },
};

export const sessionRepo = {
  create(userId, { ip = '', userAgent = '', ttlMs = 30 * 24 * 60 * 60 * 1000 } = {}) {
    const rawToken = generateSessionToken();
    const tokenHash = hashToken(rawToken);
    const expiresAt = Date.now() + ttlMs;
    masterDb
      .prepare('INSERT INTO user_sessions (token_hash, user_id, user_agent, ip, expires_at) VALUES (?, ?, ?, ?, ?)')
      .run(tokenHash, Number(userId), String(userAgent || '').slice(0, 200), String(ip || '').slice(0, 80), expiresAt);
    // Prune expired sessions lazily
    masterDb.prepare('DELETE FROM user_sessions WHERE expires_at < ?').run(Date.now());
    return { token: rawToken, expiresAt };
  },

  findValidByToken(rawToken) {
    if (!rawToken) return null;
    const tokenHash = hashToken(rawToken);
    const row = masterDb
      .prepare(
        `SELECT s.*, u.username, u.display_name, u.role, u.is_active
         FROM user_sessions s
         JOIN users u ON u.id = s.user_id
         WHERE s.token_hash = ? AND s.expires_at > ? AND u.is_active = 1`
      )
      .get(tokenHash, Date.now());
    return row || null;
  },

  revokeByToken(rawToken) {
    if (!rawToken) return;
    masterDb.prepare('DELETE FROM user_sessions WHERE token_hash = ?').run(hashToken(rawToken));
  },

  revokeAllForUser(userId) {
    masterDb.prepare('DELETE FROM user_sessions WHERE user_id = ?').run(Number(userId));
  },
};
