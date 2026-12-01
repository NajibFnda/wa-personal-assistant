import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

let cachedKey = null;

function resolveMasterKey(keyDir) {
  if (cachedKey) return cachedKey;

  const envKey = String(process.env.APP_ENCRYPTION_KEY || '').trim();
  if (envKey) {
    cachedKey = crypto.createHash('sha256').update(`pa-enc-v1::${envKey}`).digest();
    return cachedKey;
  }

  const keyFile = path.join(keyDir, '.master_key');
  try {
    if (fs.existsSync(keyFile)) {
      const raw = fs.readFileSync(keyFile, 'utf8').trim();
      if (raw.length >= 32) {
        cachedKey = crypto.createHash('sha256').update(`pa-file-v1::${raw}`).digest();
        return cachedKey;
      }
    }
  } catch {
    // regenerate below if unreadable
  }

  fs.mkdirSync(keyDir, { recursive: true });
  const generated = crypto.randomBytes(32).toString('hex');
  try {
    fs.writeFileSync(keyFile, generated, { encoding: 'utf8', mode: 0o600 });
  } catch {
    fs.writeFileSync(keyFile, generated, 'utf8');
  }
  cachedKey = crypto.createHash('sha256').update(`pa-file-v1::${generated}`).digest();
  return cachedKey;
}

export function encryptSecret(plaintext, keyDir) {
  const clean = String(plaintext || '').trim();
  if (!clean) return '';
  const key = resolveMasterKey(keyDir);
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  const encrypted = Buffer.concat([cipher.update(clean, 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return `enc:v1:${iv.toString('hex')}:${tag.toString('hex')}:${encrypted.toString('hex')}`;
}

export function decryptSecret(stored, keyDir) {
  const raw = String(stored || '').trim();
  if (!raw) return '';
  if (!raw.startsWith('enc:v1:')) return raw;
  const parts = raw.split(':');
  if (parts.length !== 5) return '';
  try {
    const key = resolveMasterKey(keyDir);
    const iv = Buffer.from(parts[2], 'hex');
    const tag = Buffer.from(parts[3], 'hex');
    const data = Buffer.from(parts[4], 'hex');
    const decipher = crypto.createDecipheriv('aes-256-gcm', key, iv);
    decipher.setAuthTag(tag);
    return Buffer.concat([decipher.update(data), decipher.final()]).toString('utf8');
  } catch {
    return '';
  }
}

export function maskSecret(plaintext) {
  const clean = String(plaintext || '').trim();
  if (!clean) return '';
  if (clean.length <= 8) return `${clean.slice(0, 2)}****`;
  return `${clean.slice(0, 4)}****${clean.slice(-4)}`;
}

export function hashPassword(password) {
  const clean = String(password || '');
  if (clean.length < 6) {
    throw new Error('Password minimal 6 karakter.');
  }
  const salt = crypto.randomBytes(16).toString('hex');
  const derived = crypto.scryptSync(clean, salt, 64).toString('hex');
  return `scrypt:${salt}:${derived}`;
}

export function verifyPassword(password, storedHash) {
  const raw = String(storedHash || '');
  if (!raw.startsWith('scrypt:')) return false;
  const parts = raw.split(':');
  if (parts.length !== 3) return false;
  try {
    const [, salt, expectedHex] = parts;
    const derived = crypto.scryptSync(String(password || ''), salt, 64);
    const expected = Buffer.from(expectedHex, 'hex');
    if (derived.length !== expected.length) return false;
    return crypto.timingSafeEqual(derived, expected);
  } catch {
    return false;
  }
}

export function generateSessionToken() {
  return crypto.randomBytes(32).toString('base64url');
}

export function hashToken(rawToken) {
  return crypto.createHash('sha256').update(String(rawToken || '')).digest('hex');
}

export function generateInviteCode() {
  const seg = () => crypto.randomBytes(2).toString('hex').toUpperCase();
  return `INV-${seg()}-${seg()}`;
}
