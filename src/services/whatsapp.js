import makeWASocket, {
  Browsers,
  DisconnectReason,
  downloadMediaMessage,
  fetchLatestBaileysVersion,
  fetchLatestWaWebVersion,
  useMultiFileAuthState,
} from '@whiskeysockets/baileys';
import fs from 'node:fs';
import path from 'node:path';
import pino from 'pino';
import QRCode from 'qrcode';
import {
  PROJECT_ROOT,
  catatanRepo,
  chatHistoryRepo,
  contactRepo,
  focusRepo,
  getActiveUploadsDir,
  habitRepo,
  inferIsPresensi,
  inferRingLoud,
  jadwalRepo,
  memoriRepo,
  normalizeOutboundMode,
  normalizeWaPhone,
  outboundAlarmRepo,
  outboundPendingRepo,
  pengeluaranRepo,
  presensiPendingRepo,
  reminderRepo,
  resolveUploadPath,
  tugasRepo,
  vaultRepo,
  wishlistRepo,
} from '../config/db.js';
import { getUserAuthDir, userRepo } from '../config/masterDb.js';
import { getCurrentUserId, runWithUserContext } from '../config/userContext.js';
import {
  HARI_ID,
  addMinutesWib,
  extractFlexibleJamFromText,
  extractPreReminderOffsetsFromText,
  formatCountdown,
  formatRupiah,
  getHariFromDateStr,
  getWibParts,
  normalizeDateStr,
  normalizeDeadline,
  normalizeHari,
  normalizeJam,
  parseIndonesianNominal,
  parsePreReminderOffsets,
  shiftDateStr,
  subtractMinutesWib,
} from '../utils/time.js';
import { checkBudgetThresholds } from './budget.js';
import {
  alignBatchContactsNikByDob,
  analyzeMessage,
  analyzeVipMessage,
  generateAiImage,
  generateMonthlyPartnerRecap,
  generatePartnerIdeas,
  generatePartnerRecommendation,
  synthesizeMemoryAnswer,
} from './gemini.js';
import { deleteOwnerAlarms, editOwnerAlarms, formatContactCard, handleSlashCommand } from './commands.js';
import { emitDataChange } from './events.js';
import {
  getLastReminder,
  registerTargetWhatsAppImageSender,
  registerTargetWhatsAppSender,
  registerWhatsAppSender,
  sendDualNotification,
  sendWhatsAppImageToTarget,
  sendWhatsAppToTarget,
} from './notifier.js';

const baileysLogger = pino({ level: 'silent' });
const sessions = new Map(); // userId -> { sock, reconnectTimer, reconnectAttempts, isInitializing, waState }

function getSession(userId = getCurrentUserId()) {
  const uid = Math.max(1, Math.round(Number(userId) || 1));
  let s = sessions.get(uid);
  if (!s) {
    s = {
      userId: uid,
      sock: null,
      reconnectTimer: null,
      reconnectAttempts: 0,
      isInitializing: false,
      waState: {
        status: 'disconnected', // 'disconnected' | 'connecting' | 'qr' | 'connected'
        qrCodeDataUrl: null,
        connectedPhone: null,
        lastConnectedAt: null,
        lastError: null,
      },
    };
    sessions.set(uid, s);
  }
  return s;
}

function getEffectiveSocketSession(userId = getCurrentUserId()) {
  const uid = Math.max(1, Math.round(Number(userId) || 1));
  if (uid > 1 && userRepo.isSharedWaApproved(uid)) {
    return { session: getSession(1), transportUserId: 1, shared: true };
  }
  return { session: getSession(uid), transportUserId: uid, shared: false };
}

/**
 * Prevent VIP phone collisions across tenants sharing Admin's WhatsApp bot (#1).
 * Throws a user-friendly Error if the phone number is already claimed by another shared tenant or Admin.
 */
export function checkSharedVipPhoneConflict(requestingUserId, rawPhone) {
  const uid = Math.max(1, Math.round(Number(requestingUserId) || 1));
  const cleanPhone = normalizeWaPhone(rawPhone);
  if (!cleanPhone) return;

  const reqMode = userRepo.getWaMode(uid);
  if (uid > 1 && reqMode !== 'SHARED_APPROVED' && reqMode !== 'SHARED_PENDING') {
    return;
  }

  if (uid > 1) {
    const adminPhone = userRepo.getOwnerPhoneForUser(1);
    if (adminPhone && cleanPhone === adminPhone) {
      throw new Error('Nomor tersebut tidak dapat dijadikan VIP karena terdaftar sebagai akun Admin pada Bot WA bersama.');
    }

    const otherSharedOwner = userRepo.findSharedWaOwnerByPhone(cleanPhone);
    if (otherSharedOwner && otherSharedOwner.id !== uid) {
      throw new Error('Nomor tersebut sudah terdaftar sebagai akun utama lain pada Bot WA bersama.');
    }

    const isAdminVip = runWithUserContext(1, () => {
      if (contactRepo.findVipByPhone(cleanPhone)) return true;
      return getVipNumbersFromEnv().includes(cleanPhone);
    });
    if (isAdminVip) {
      throw new Error('Nomor tersebut sudah aktif sebagai VIP pada akun lain di Bot WA bersama.');
    }

    for (const su of userRepo.listSharedWaApproved()) {
      if (su.id === uid) continue;
      const isOtherVip = runWithUserContext(su.id, () => Boolean(contactRepo.findVipByPhone(cleanPhone)));
      if (isOtherVip) {
        throw new Error('Nomor tersebut sudah aktif sebagai VIP pada akun lain di Bot WA bersama.');
      }
    }
  }
}

export async function notifyAdminSharedWaRequest(user) {
  if (!user || user.id === 1) return false;
  try {
    await runWithUserContext(1, async () => {
      const msg =
        `🔔 *Permintaan Akses Bot WA Utama*\n` +
        `• Akun: *${user.display_name || user.username}* (\`@${user.username}\`, \`#${user.id}\`)\n` +
        `• Nomor WA: \`${user.nomor_utama || '-'}\`\n` +
        `• Database: Terpisah (\`user_${user.id}\`)\n\n` +
        `Setujui: \`/acc ${user.username}\`\n` +
        `Tolak: \`/tolak ${user.username}\`\n` +
        `_(Atau kelola di Web Dashboard → Panel Admin)_`;
      await sendTextToOwner(msg);
    });
    return true;
  } catch {
    return false;
  }
}

export async function notifyUserSharedWaApproved(user) {
  if (!user || user.id === 1 || !user.nomor_utama) return false;
  try {
    await runWithUserContext(1, async () => {
      const msg =
        `✅ *Akses Bot WA Utama Disetujui Admin!*\n` +
        `Halo *${user.display_name || user.username}* (\`@${user.username}\`), permintaanmu untuk memakai Bot WA ini telah disetujui.\n\n` +
        `• Database, jadwal, tugas, keuangan, vault, VIP, dan alarm keluar milikmu 100% terpisah dari akun lain.\n` +
        `• Ketik \`/help\` untuk melihat daftar perintah cepat atau langsung chat seperti biasa.`;
      await sendTextToNumber(user.nomor_utama, msg);
    });
    return true;
  } catch {
    return false;
  }
}

export function getOwnerNumber(userId = getCurrentUserId()) {
  return userRepo.getOwnerPhoneForUser(userId);
}

export function getOwnerJid(userId = getCurrentUserId()) {
  const num = getOwnerNumber(userId);
  return num ? `${num}@s.whatsapp.net` : null;
}

/**
 * PRD Section 2.2 Strict Single-User Whitelist & Silent Drop check.
 * Rejects all non-owner private chats, groups, broadcasts, newsletters, and fromMe messages.
 */
export function isAllowedSender(msgKey, nomorUtama = getOwnerNumber()) {
  const cleanNomor = String(nomorUtama || '').replace(/\D/g, '');
  if (!cleanNomor) return false;
  if (!msgKey || msgKey.fromMe !== false) return false;

  const allowedJid = `${cleanNomor}@s.whatsapp.net`;
  const remoteJid = msgKey.remoteJid || '';
  const remoteJidAlt = msgKey.remoteJidAlt || '';

  if (
    !remoteJid ||
    remoteJid.endsWith('@g.us') ||
    remoteJid === 'status@broadcast' ||
    remoteJid.endsWith('@newsletter')
  ) {
    return false;
  }

  if (remoteJid === allowedJid) return true;
  if (remoteJid.endsWith('@lid') && remoteJidAlt === allowedJid) return true;

  return false;
}

export function getWhatsAppStatus(userId = getCurrentUserId()) {
  const uid = Math.max(1, Math.round(Number(userId) || 1));
  const ownerNum = getOwnerNumber(uid);
  const waMode = userRepo.getWaMode(uid);
  const ownerConfigured = Boolean(ownerNum);
  const ownerMasked = ownerNum ? `${ownerNum.slice(0, 4)}****${ownerNum.slice(-3)}` : null;

  if (uid > 1 && waMode === 'SHARED_APPROVED') {
    const adminSess = getSession(1);
    const adminStatus = adminSess.waState.status;
    return {
      status: adminStatus === 'qr' ? 'disconnected' : adminStatus,
      qrCodeDataUrl: null, // Never expose Admin's QR code to shared tenants
      connectedPhone: adminSess.waState.connectedPhone,
      lastConnectedAt: adminSess.waState.lastConnectedAt,
      lastError:
        adminStatus === 'connected'
          ? null
          : 'Bot WA Utama Admin sedang offline. Tunggu Admin menghubungkan ulang.',
      waMode,
      sharedViaAdmin: true,
      ownerConfigured,
      ownerMasked,
    };
  }

  if (uid > 1 && waMode === 'SHARED_PENDING') {
    return {
      status: 'pending_approval',
      qrCodeDataUrl: null,
      connectedPhone: null,
      lastConnectedAt: null,
      lastError: null,
      waMode,
      sharedViaAdmin: true,
      ownerConfigured,
      ownerMasked,
    };
  }

  const s = getSession(uid);
  return {
    ...s.waState,
    lastError:
      uid > 1 && waMode === 'SHARED_REJECTED' && s.waState.status === 'disconnected'
        ? 'Permintaan Bot WA Utama ditolak/dicabut Admin. Ajukan ulang di Pengaturan Akun atau hubungkan WA sendiri.'
        : s.waState.lastError,
    waMode,
    sharedViaAdmin: false,
    ownerConfigured,
    ownerMasked,
  };
}

export async function sendTextToOwner(text) {
  const uid = getCurrentUserId();
  const { session: s } = getEffectiveSocketSession(uid);
  const jid = getOwnerJid(uid);
  if (!jid) throw new Error('NOMOR_UTAMA belum dikonfigurasi pada akun ini.');
  if (!s.sock || s.waState.status !== 'connected') {
    throw new Error('WhatsApp belum terhubung.');
  }
  const res = await s.sock.sendMessage(jid, { text });
  try {
    chatHistoryRepo.append('owner', 'assistant', text);
  } catch {
    // ignore history error
  }
  return res;
}

export async function sendTextToNumber(phoneNumber, text) {
  const uid = getCurrentUserId();
  const { session: s } = getEffectiveSocketSession(uid);
  const clean = normalizeWaPhone(phoneNumber);
  if (!clean) throw new Error('Nomor WhatsApp tujuan tidak valid.');
  if (!s.sock || s.waState.status !== 'connected') {
    throw new Error('WhatsApp belum terhubung.');
  }
  const res = await s.sock.sendMessage(`${clean}@s.whatsapp.net`, { text });
  try {
    const ownerNum = getOwnerNumber(uid);
    const key = ownerNum && clean === ownerNum ? 'owner' : `vip:${clean}`;
    chatHistoryRepo.append(key, 'assistant', text);
  } catch {
    // ignore history error
  }
  return res;
}

export async function sendImageToNumber(phoneNumber, imagePathOrBuffer, caption = '') {
  const uid = getCurrentUserId();
  const { session: s } = getEffectiveSocketSession(uid);
  const clean = normalizeWaPhone(phoneNumber);
  if (!clean) throw new Error('Nomor WhatsApp tujuan tidak valid.');
  if (!s.sock || s.waState.status !== 'connected') {
    throw new Error('WhatsApp belum terhubung.');
  }
  const imageBuf = Buffer.isBuffer(imagePathOrBuffer)
    ? imagePathOrBuffer
    : fs.readFileSync(String(imagePathOrBuffer));
  const cleanCaption = String(caption || '');
  const res = await s.sock.sendMessage(`${clean}@s.whatsapp.net`, {
    image: imageBuf,
    caption: cleanCaption,
  });
  try {
    const ownerNum = getOwnerNumber(uid);
    const key = ownerNum && clean === ownerNum ? 'owner' : `vip:${clean}`;
    const histLine = cleanCaption
      ? `[Gambar yang dikirim bot]: ${cleanCaption}`
      : '[Bot baru mengirimkan sebuah gambar]';
    chatHistoryRepo.append(key, 'assistant', histLine);
  } catch {
    // ignore history error
  }
  return res;
}

export function resolveOutboundTarget(query) {
  const raw = String(query || '').trim();
  if (!raw) return null;
  const saved = contactRepo.findByNameOrNumber(raw);
  if (saved && saved.nomor) {
    return { target_nama: saved.nama, target_nomor: saved.nomor };
  }
  const phone = normalizeWaPhone(raw);
  if (phone) {
    return { target_nama: phone, target_nomor: phone };
  }
  return null;
}

export async function sendDocumentToOwner(filePath, fileName, caption = '', mimetype = 'application/octet-stream') {
  const uid = getCurrentUserId();
  const { session: s } = getEffectiveSocketSession(uid);
  const jid = getOwnerJid(uid);
  if (!jid) throw new Error('NOMOR_UTAMA belum dikonfigurasi pada akun ini.');
  if (!s.sock || s.waState.status !== 'connected') {
    throw new Error('WhatsApp belum terhubung.');
  }
  const buffer = fs.readFileSync(filePath);
  return s.sock.sendMessage(jid, {
    document: buffer,
    fileName,
    mimetype,
    caption,
  });
}

function unwrapMessageContent(message) {
  if (!message) return null;
  if (message.ephemeralMessage?.message) {
    return unwrapMessageContent(message.ephemeralMessage.message);
  }
  if (message.viewOnceMessage?.message) {
    return unwrapMessageContent(message.viewOnceMessage.message);
  }
  if (message.viewOnceMessageV2?.message) {
    return unwrapMessageContent(message.viewOnceMessageV2.message);
  }
  if (message.documentWithCaptionMessage?.message) {
    return unwrapMessageContent(message.documentWithCaptionMessage.message);
  }
  return message;
}

function extractQuotedMessageText(content) {
  if (!content) return '';
  const ctx =
    content.extendedTextMessage?.contextInfo ||
    content.imageMessage?.contextInfo ||
    content.documentMessage?.contextInfo ||
    content.audioMessage?.contextInfo ||
    content.videoMessage?.contextInfo;
  const quoted = unwrapMessageContent(ctx?.quotedMessage);
  if (!quoted) return '';
  if (quoted.conversation) return String(quoted.conversation).trim();
  if (quoted.extendedTextMessage?.text) return String(quoted.extendedTextMessage.text).trim();
  if (quoted.imageMessage) {
    const cap = String(quoted.imageMessage.caption || '').trim();
    return cap ? `[Foto] ${cap}` : '[Foto]';
  }
  if (quoted.videoMessage) {
    const cap = String(quoted.videoMessage.caption || '').trim();
    return cap ? `[Video] ${cap}` : '[Video]';
  }
  if (quoted.documentMessage) {
    const cap = String(quoted.documentMessage.caption || quoted.documentMessage.fileName || '').trim();
    return cap ? `[Dokumen] ${cap}` : '[Dokumen]';
  }
  return '';
}

export function extractMessagePayload(rawMsg) {
  const content = unwrapMessageContent(rawMsg.message);
  if (!content) return null;

  let text = '';
  let mediaType = null;
  let mimeType = null;
  let fileName = null;

  if (content.conversation) {
    text = content.conversation;
  } else if (content.extendedTextMessage?.text) {
    text = content.extendedTextMessage.text;
  } else if (content.imageMessage) {
    text = content.imageMessage.caption || '';
    mediaType = 'image';
    mimeType = content.imageMessage.mimetype || 'image/jpeg';
  } else if (content.documentMessage) {
    text = content.documentMessage.caption || '';
    mediaType = 'document';
    mimeType = content.documentMessage.mimetype || 'application/octet-stream';
    fileName = content.documentMessage.fileName || 'dokumen';
  } else if (content.audioMessage) {
    text = '';
    mediaType = 'audio';
    mimeType = content.audioMessage.mimetype || 'audio/ogg; codecs=opus';
    fileName = 'voice-note.ogg';
  } else {
    return null;
  }

  const quotedText = extractQuotedMessageText(content);
  return { content, text: text.trim(), quotedText, mediaType, mimeType, fileName };
}

function extensionFromMime(mimeType, fallbackFileName = '') {
  if (fallbackFileName && path.extname(fallbackFileName)) {
    return path.extname(fallbackFileName).toLowerCase().replace(/[^a-z0-9.]/g, '') || '.bin';
  }
  const clean = (mimeType || '').split(';')[0].trim().toLowerCase();
  const map = {
    'image/jpeg': '.jpg',
    'image/jpg': '.jpg',
    'image/png': '.png',
    'image/webp': '.webp',
    'image/gif': '.gif',
    'application/pdf': '.pdf',
    'audio/ogg': '.ogg',
    'audio/mpeg': '.mp3',
    'audio/mp4': '.m4a',
    'application/zip': '.zip',
    'application/vnd.openxmlformats-officedocument.wordprocessingml.document': '.docx',
    'application/msword': '.doc',
    'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet': '.xlsx',
    'text/plain': '.txt',
  };
  return map[clean] || '.bin';
}

function guessMimeFromFilename(filePath) {
  const ext = path.extname(filePath).toLowerCase();
  const map = {
    '.pdf': 'application/pdf',
    '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    '.doc': 'application/msword',
    '.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    '.pptx': 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
    '.zip': 'application/zip',
    '.jpg': 'image/jpeg',
    '.jpeg': 'image/jpeg',
    '.png': 'image/png',
    '.webp': 'image/webp',
    '.txt': 'text/plain',
    '.db': 'application/x-sqlite3',
  };
  return map[ext] || 'application/octet-stream';
}

function saveMediaBuffer(targetDir, relPrefix, buffer, mimeType, originalFileName = '') {
  const ext = extensionFromMime(mimeType, originalFileName);
  const baseName = originalFileName
    ? path
        .basename(originalFileName, path.extname(originalFileName))
        .replace(/[^a-zA-Z0-9_-]+/g, '_')
        .slice(0, 40)
    : 'media';
  const finalName = `${Date.now()}-${baseName || 'file'}${ext}`;
  const fullPath = path.join(targetDir, finalName);
  fs.writeFileSync(fullPath, buffer);
  return `${relPrefix}/${finalName}`;
}

function extractFirstUrl(text) {
  const match = String(text || '').match(/https?:\/\/[^\s]+/i);
  return match ? match[0] : null;
}

export function extractQuotedText(text) {
  const str = String(text || '');
  const doubleQuoted = str.match(/["“]([^"”]+)["”]/);
  if (doubleQuoted && doubleQuoted[1].trim()) return doubleQuoted[1].trim();
  const singleQuoted = str.match(/(?:^|\s)['‘]([^'’]{2,})['’](?:\s|$|[.,!?])/);
  if (singleQuoted && singleQuoted[1].trim()) return singleQuoted[1].trim();
  return null;
}

function toCleanTitle(str) {
  return String(str || '')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/\b\w/g, (c) => c.toUpperCase());
}

const GENERIC_VAULT_LABELS = new Set([
  '',
  'ini',
  'itu',
  'item vault',
  'vault',
  'file',
  'dokumen',
  'gambar',
  'foto',
  'link',
  'media',
  'catatan',
]);

export function resolveVaultKeyword(payload = {}, rawText = '', fileName = null) {
  const candidates = [payload.kata_kunci, payload.judul, payload.matkul];
  for (const cand of candidates) {
    const clean = String(cand || '')
      .replace(/^["“'‘]+|["”'’]+$/g, '')
      .trim();
    // Skip if Gemini accidentally echoed the raw command with quotes
    const looksLikeRawCmd = /^simpan\b/i.test(clean) || /["“][^"”]+["”]/.test(clean);
    if (clean && !looksLikeRawCmd && !GENERIC_VAULT_LABELS.has(clean.toLowerCase())) {
      return clean;
    }
  }

  // Fallback: extract meaningful keyword directly from user's caption/text (excluding quoted content & URLs)
  let fromText = String(rawText || '')
    .replace(/https?:\/\/[^\s]+/gi, ' ')
    .replace(/["“][^"”]+["”]/g, ' ')
    .replace(/(?:^|\s)['‘][^'’]{2,}['’](?:\s|$)/g, ' ')
    .replace(
      /^(?:tolong\s+)?(?:simpan(?:in|kan)?|save|masukin|masukkan|taruh|catat|simpen)(?:\s+(?:ini|itu|file|dokumen|gambar|foto|screenshot|ss|link))?(?:\s+(?:ke|di)\s+(?:quick\s+)?vault)?(?:\s+(?:sebagai|dengan\s+(?:nama|label|kata\s+kunci)|nama|label|kata\s+kunci))?[\s,.:;\-]*/i,
      ''
    )
    .replace(/\b(?:ini|itu)\b/gi, ' ')
    .replace(/[\s,.:;\-]+(?:ke|di)\s+(?:quick\s+)?vault$/i, '')
    .replace(/[:;,.\-]+$/g, '')
    .replace(/\s+/g, ' ')
    .trim();

  if (fromText && !GENERIC_VAULT_LABELS.has(fromText.toLowerCase())) {
    return toCleanTitle(fromText.slice(0, 80));
  }

  if (fileName) {
    const base = path.basename(fileName, path.extname(fileName)).trim();
    if (base && !GENERIC_VAULT_LABELS.has(base.toLowerCase())) {
      return base;
    }
  }

  const quoted = extractQuotedText(rawText);
  if (quoted) {
    return toCleanTitle(quoted.slice(0, 50));
  }

  const note = String(payload.isi_catatan || '')
    .replace(/https?:\/\/[^\s]+/gi, '')
    .replace(/^["“'‘]+|["”'’]+$/g, '')
    .trim();
  if (note && !GENERIC_VAULT_LABELS.has(note.toLowerCase())) {
    return note.slice(0, 60);
  }

  return 'Item Vault';
}

export function resolveVaultContent(payload = {}, rawText = '') {
  const url = extractFirstUrl(payload.isi_catatan) || extractFirstUrl(rawText);
  if (url) return url;

  // Always prefer exact text inside quotation marks if user wrapped the content in quotes
  const quotedFromRaw = extractQuotedText(rawText);
  if (quotedFromRaw) return quotedFromRaw;

  const quotedFromPayload = extractQuotedText(payload.isi_catatan);
  if (quotedFromPayload) return quotedFromPayload;

  const payloadContent = String(payload.isi_catatan || '')
    .replace(/^["“'‘]+|["”'’]+$/g, '')
    .trim();
  if (payloadContent && !/^(?:tolong\s+)?(?:simpan(?:in|kan)?|save|masukin|masukkan|catat)\b/i.test(payloadContent)) {
    return payloadContent;
  }

  const strippedRaw = String(rawText || '')
    .replace(
      /^(?:tolong\s+)?(?:simpan(?:in|kan)?|save|masukin|masukkan|taruh|catat|simpen)(?:\s+(?:ini|itu|link|catatan|teks))?(?:\s+(?:ke|di)\s+(?:quick\s+)?vault)?[\s,.:;\-]*/i,
      ''
    )
    .replace(/^["“'‘]+|["”'’]+$/g, '')
    .trim();

  return strippedRaw || String(rawText || '').trim();
}

function isImageFilePath(filePath) {
  const ext = path.extname(String(filePath || '')).toLowerCase();
  return ['.jpg', '.jpeg', '.png', '.webp', '.gif'].includes(ext);
}

/**
 * Execute the classified intent against SQLite and build outgoing WhatsApp message(s).
 * Separated cleanly so it can be called from Baileys listener AND automated tests.
 */
const OWNER_ONLY_WA_INTENTS = new Set([
  'SIMPAN_MEMORI',
  'CARI_MEMORI',
  'TAMBAH_WISHLIST_MOMEN',
  'CEK_WISHLIST_MOMEN',
  'REKOMENDASI_PACAR',
  'IDE_PACAR',
  'SIMPAN_KONTAK',
  'CARI_KONTAK',
  'HAPUS_KONTAK',
]);

function isCurrentUserOwnerAdmin() {
  const uid = getCurrentUserId();
  if (uid === 1) return true;
  const u = userRepo.getById(uid);
  return Boolean(u && u.role === 'ADMIN');
}

function resolveUpcomingDateForHari(hari, now = new Date(), targetJam = null) {
  const parts = getWibParts(now);
  const normHari = normalizeHari(hari);
  const todayIdx = HARI_ID.indexOf(parts.hari);
  const targetIdx = HARI_ID.indexOf(normHari);
  if (todayIdx === -1 || targetIdx === -1) return parts.dateStr;
  let delta = (targetIdx - todayIdx + 7) % 7;
  if (delta === 0 && targetJam && targetJam <= parts.timeStr) {
    delta = 7;
  }
  return shiftDateStr(parts.dateStr, delta);
}

function stripPreReminderText(rawText, extractedOffsets = []) {
  let clean = String(rawText || '');
  for (const off of extractedOffsets) {
    if (off?.matched) clean = clean.replace(off.matched, ' ');
  }
  return clean
    .replace(/\bh\s*[-–]\s*\d{1,3}(?:\s*(?:minggu|mgg|hari|jam|menit|mnt|w|d|h|j|m)\b)?/gi, ' ')
    .replace(/\b(?:\d{1,3}|se)\s*(?:minggu|mgg|hari|jam|menit|mnt)\s+(?:sebelum(?:nya)?|sblm)\b/gi, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function scheduleCustomPreReminders({
  title,
  targetDateStr,
  targetJam = '08:00',
  offsets = [],
  ringLoud = false,
  now = new Date(),
}) {
  const cleanDate = normalizeDateStr(targetDateStr);
  const cleanJam = normalizeJam(targetJam) || '08:00';
  if (!cleanDate || !Array.isArray(offsets) || !offsets.length) {
    return { created: [], skippedPast: [] };
  }

  const targetHari = getHariFromDateStr(cleanDate);
  const baseDateTime = `${cleanDate} ${cleanJam}`;
  const seenTriggers = new Set();
  const created = [];
  const skippedPast = [];

  for (const off of offsets) {
    if (!off || !Number.isFinite(off.minutes) || off.minutes <= 0) continue;
    const trig = subtractMinutesWib(baseDateTime, off.minutes);
    if (!trig) continue;
    if (seenTriggers.has(trig.dateTimeStr)) continue;
    seenTriggers.add(trig.dateTimeStr);

    if (trig.epochMs <= now.getTime()) {
      skippedPast.push({
        label: off.label,
        minutes: off.minutes,
        trigger_at: trig.dateTimeStr,
        hari: trig.hari,
      });
      continue;
    }

    const pesan = `[Pengingat ${off.label}] ${title} (target: ${targetHari}, ${cleanDate} ${cleanJam} WIB)`;
    const rec = reminderRepo.create({
      pesan,
      trigger_at: trig.dateTimeStr,
      ring_loud: ringLoud ? 1 : 0,
    });
    created.push({
      label: off.label,
      minutes: off.minutes,
      hari: trig.hari,
      rec,
    });
  }

  if (created.length > 0) {
    emitDataChange('reminder', 'whatsapp');
  }
  return { created, skippedPast };
}

function formatPreReminderBlock(preResult) {
  if (!preResult) return '';
  const { created = [], skippedPast = [] } = preResult;
  const parts = [];
  if (created.length > 0) {
    const lines = created.map((c) => `• *${c.label}* — ${c.hari}, ${c.rec.trigger_at} WIB`);
    parts.push(`🔔 *Pengingat Mundur Terjadwal (${created.length}):*\n${lines.join('\n')}`);
  }
  if (skippedPast.length > 0) {
    const pastList = skippedPast.map((s) => `${s.label} (${s.hari}, ${s.trigger_at} WIB)`).join(', ');
    parts.push(`_Catatan: ${pastList} sudah terlewat dari waktu sekarang sehingga tidak dijadwalkan._`);
  }
  return parts.length ? `\n\n${parts.join('\n')}` : '';
}

export async function executeIntent({
  result,
  rawText = '',
  mediaBuffer = null,
  mediaType = null,
  mimeType = null,
  fileName = null,
  now = new Date(),
}) {
  const { intent, reply_message, payload = {} } = result;
  const nowParts = getWibParts(now);

  if (OWNER_ONLY_WA_INTENTS.has(intent) && !isCurrentUserOwnerAdmin()) {
    return { text: 'Maaf, fitur ini tidak tersedia pada akunmu.' };
  }

  switch (intent) {
    case 'TAMBAH_JADWAL': {
      const items =
        Array.isArray(payload.schedules) && payload.schedules.length > 0
          ? payload.schedules
          : [
              {
                judul: payload.judul || payload.matkul || rawText,
                hari: payload.hari,
                tanggal: payload.tanggal,
                jam: payload.jam,
                is_rutin: payload.is_rutin,
                is_presensi: payload.is_presensi,
                ring_loud: payload.ring_loud,
                link: payload.link,
                pengingat_sebelum: payload.pengingat_sebelum,
              },
            ];

      const created = [];
      const allPreCreated = [];
      const allPreSkipped = [];
      const rawStr = String(rawText || '');
      const textPreOffsets = extractPreReminderOffsetsFromText(rawStr);
      const payloadPreOffsets = parsePreReminderOffsets(payload.pengingat_sebelum);
      const sharedPreOffsets = parsePreReminderOffsets([
        ...payloadPreOffsets.map((o) => o.label),
        ...textPreOffsets.map((o) => o.label),
      ]);
      const rawStrNoPre = stripPreReminderText(rawStr, textPreOffsets);
      const fallbackHariMatch = rawStrNoPre.match(/\b(senin|selasa|rabu|kamis|jum'?at|sabtu|minggu|ahad)\b/i);
      const fallbackJamRes =
        items.length === 1
          ? extractFlexibleJamFromText(rawStrNoPre, {
              now,
              hasDateHint: Boolean(payload.tanggal || payload.hari || fallbackHariMatch),
            })
          : null;
      const fallbackIsRutin = /\b(tiap|setiap|rutin)\b/i.test(rawStrNoPre);
      const explicitNoPresensi = /\b(alarm\s+biasa|bukan\s+presensi|tanpa\s+ulang|jangan\s+ulang|sekali\s+saja)\b/i.test(rawStr);
      const inferredRingFromRaw = inferRingLoud(rawStr);

      for (const item of items) {
        const itemPreOffsets = item.pengingat_sebelum
          ? parsePreReminderOffsets([
              ...parsePreReminderOffsets(item.pengingat_sebelum).map((o) => o.label),
              ...sharedPreOffsets.map((o) => o.label),
            ])
          : sharedPreOffsets;

        const hasDateOrDay = Boolean(item.tanggal || item.hari || (items.length === 1 && fallbackHariMatch));
        const cleanJam =
          normalizeJam(item.jam) ||
          (fallbackJamRes ? fallbackJamRes.jam : null) ||
          (itemPreOffsets.length > 0 && hasDateOrDay ? '08:00' : null);
        if (!cleanJam) continue;

        const isRutin =
          item.is_rutin !== undefined
            ? item.is_rutin !== false
            : fallbackIsRutin ||
              (!item.tanggal && itemPreOffsets.length === 0 && Boolean(item.hari || (items.length === 1 && fallbackHariMatch)));
        const resolvedHari =
          normalizeHari(item.hari) ||
          (items.length === 1 && fallbackHariMatch ? normalizeHari(fallbackHariMatch[1]) : null) ||
          (item.tanggal ? getHariFromDateStr(item.tanggal) : nowParts.hari);
        const resolvedTanggal = isRutin
          ? null
          : normalizeDateStr(item.tanggal) ||
            (normalizeHari(item.hari) || (items.length === 1 && fallbackHariMatch)
              ? resolveUpcomingDateForHari(resolvedHari, now, cleanJam)
              : nowParts.dateStr);
        const itemNama = item.judul || payload.matkul || 'Jadwal Baru';
        const explicitPresensi = /\b(presensi|absen|absensi)\b/i.test(`${itemNama} ${rawStr}`);

        let isPresensi;
        if (explicitNoPresensi) {
          isPresensi = false;
        } else if (explicitPresensi) {
          isPresensi = true;
        } else if (typeof item.is_presensi === 'boolean') {
          isPresensi = item.is_presensi;
        } else if (typeof payload.is_presensi === 'boolean') {
          isPresensi = payload.is_presensi;
        } else {
          isPresensi = inferIsPresensi({ nama: itemNama, is_rutin: isRutin, rawText: rawStr });
        }

        const ringLoud =
          inferredRingFromRaw !== null
            ? inferredRingFromRaw
            : typeof item.ring_loud === 'boolean'
              ? item.ring_loud
              : Boolean(payload.ring_loud);

        const itemLink = String(item.link || payload.link || '').trim();
        const rec = jadwalRepo.create({
          nama: itemNama,
          hari: resolvedHari,
          tanggal: resolvedTanggal,
          jam: cleanJam,
          is_rutin: isRutin ? 1 : 0,
          aktif: 1,
          repeat_until_ok: isPresensi ? 1 : 0,
          ring_loud: ringLoud ? 1 : 0,
          link: itemLink,
        });
        created.push(rec);

        if (itemPreOffsets.length > 0) {
          const preTargetDate = rec.tanggal || resolveUpcomingDateForHari(rec.hari, now, rec.jam);
          const preRes = scheduleCustomPreReminders({
            title: rec.nama,
            targetDateStr: preTargetDate,
            targetJam: rec.jam,
            offsets: itemPreOffsets,
            ringLoud,
            now,
          });
          allPreCreated.push(...preRes.created);
          allPreSkipped.push(...preRes.skippedPast);
        }
      }

      if (!created.length) {
        return {
          text: 'Maaf, aku belum menangkap jam jadwalnya (format HH:MM atau misal "jam 7 pagi"). Bisa sebutkan lagi jam pengingatnya?',
        };
      }

      const summary = created
        .map((j) => {
          const ringTagNote = Number(j.ring_loud) === 1 ? ' • Dering Keras [RING]' : '';
          const modeNote = j.repeat_until_ok
            ? ` _(Presensi • ulang tiap ${Number(j.repeat_interval_min) || 20}m sampai balas "ok"${ringTagNote})_`
            : ` _(Alarm Biasa • 1x pengingat${ringTagNote})_`;
          const linkNote = j.link ? `\n  🔗 ${j.link}` : '';
          return j.is_rutin
            ? `• *${j.nama}* — Rutin tiap ${j.hari} pukul ${j.jam} WIB${modeNote}${linkNote}`
            : `• *${j.nama}* — ${j.hari}, ${j.tanggal} pukul ${j.jam} WIB${modeNote}${linkNote}`;
        })
        .join('\n');

      const preBlock = formatPreReminderBlock({ created: allPreCreated, skippedPast: allPreSkipped });
      emitDataChange('jadwal', 'whatsapp');
      return {
        text: `${reply_message}\n\n📅 *Jadwal Tersimpan (${created.length}):*\n${summary}${preBlock}`,
      };
    }

    case 'SNOOZE_JADWAL': {
      const menit = Math.max(1, Math.min(720, Number(payload.menit_tunda) || 10));
      const target = addMinutesWib(menit, now);
      const last = getLastReminder();
      const namaKegiatan =
        payload.judul ||
        last?.activityName ||
        last?.title ||
        'Pengingat (Snooze)';

      const rec = jadwalRepo.create({
        nama: namaKegiatan.includes('(Snooze)') ? namaKegiatan : `${namaKegiatan} (Snooze)`,
        hari: target.hari,
        tanggal: target.dateStr,
        jam: target.timeStr,
        is_rutin: 0,
        aktif: 1,
        repeat_until_ok: 0,
      });

      emitDataChange('jadwal', 'whatsapp');
      return {
        text: `⏰ Siap! *${rec.nama}* ditunda *${menit} menit* dan akan diingatkan lagi pukul *${rec.jam} WIB* (${rec.tanggal}).`,
      };
    }

    case 'TAMBAH_TUGAS': {
      const items =
        Array.isArray(payload.tasks) && payload.tasks.length > 0
          ? payload.tasks
          : [
              {
                judul: payload.judul || rawText,
                matkul: payload.matkul || '',
                tanggal: payload.tanggal,
                hari: payload.hari,
                jam: payload.jam,
                pengingat_sebelum: payload.pengingat_sebelum,
              },
            ];

      const rawStr = String(rawText || '');
      const textPreOffsets = extractPreReminderOffsetsFromText(rawStr);
      const payloadPreOffsets = parsePreReminderOffsets(payload.pengingat_sebelum);
      const sharedPreOffsets = parsePreReminderOffsets([
        ...payloadPreOffsets.map((o) => o.label),
        ...textPreOffsets.map((o) => o.label),
      ]);
      const rawStrNoPre = stripPreReminderText(rawStr, textPreOffsets);
      const fallbackTaskJam =
        items.length === 1 ? extractFlexibleJamFromText(rawStrNoPre, { now, hasDateHint: true }) : null;
      const fallbackTaskHari =
        items.length === 1
          ? rawStrNoPre.match(/\b(senin|selasa|rabu|kamis|jum'?at|sabtu|minggu|ahad)\b/i)
          : null;

      const created = [];
      const allPreCreated = [];
      const allPreSkipped = [];
      for (const item of items) {
        const datePart =
          normalizeDateStr(item.tanggal) ||
          (item.hari
            ? resolveUpcomingDateForHari(item.hari, now)
            : fallbackTaskHari
              ? resolveUpcomingDateForHari(fallbackTaskHari[1], now)
              : null);
        if (!datePart) continue;
        const jamPart = normalizeJam(item.jam) || (fallbackTaskJam ? fallbackTaskJam.jam : null) || '23:59';
        const deadline = normalizeDeadline(`${datePart} ${jamPart}`);
        if (!deadline) continue;
        const rec = tugasRepo.create({
          judul: item.judul || 'Tugas Baru',
          matkul: item.matkul || payload.matkul || '',
          deadline,
        });
        created.push(rec);

        const itemPreOffsets = item.pengingat_sebelum
          ? parsePreReminderOffsets([
              ...parsePreReminderOffsets(item.pengingat_sebelum).map((o) => o.label),
              ...sharedPreOffsets.map((o) => o.label),
            ])
          : sharedPreOffsets;

        if (itemPreOffsets.length > 0) {
          const [dlDate, dlJam] = String(rec.deadline).split(' ');
          const preRes = scheduleCustomPreReminders({
            title: `Tugas ${rec.judul}${rec.matkul ? ` (${rec.matkul})` : ''}`,
            targetDateStr: dlDate,
            targetJam: dlJam || '23:59',
            offsets: itemPreOffsets,
            ringLoud: false,
            now,
          });
          allPreCreated.push(...preRes.created);
          allPreSkipped.push(...preRes.skippedPast);

          const scheduledMinutes = new Set(preRes.created.map((c) => c.minutes));
          const suppressPatch = {};
          if (scheduledMinutes.has(24 * 60)) suppressPatch.notif_h1 = 1;
          if (scheduledMinutes.has(3 * 60)) suppressPatch.notif_h3jam = 1;
          if (Object.keys(suppressPatch).length > 0) {
            tugasRepo.markNotif(rec.id, suppressPatch);
          }
        }
      }

      if (!created.length) {
        return {
          text: 'Maaf, tanggal deadline tugasnya belum terbaca jelas. Bisa sebutkan tanggal deadlinenya?',
        };
      }

      const lines = created
        .map((t) => `• *${t.judul}*${t.matkul ? ` (${t.matkul})` : ''}\n  ⏳ Deadline: ${t.deadline} WIB`)
        .join('\n');

      const preBlock = formatPreReminderBlock({ created: allPreCreated, skippedPast: allPreSkipped });
      const autoNote =
        allPreCreated.length > 0 || allPreSkipped.length > 0
          ? '_Pengingat bawaan H-24 jam & H-3 jam tetap aktif otomatis tanpa duplikat._'
          : '_Pengingat otomatis aktif pada H-24 jam & H-3 jam._';

      emitDataChange('tugas', 'whatsapp');
      return {
        text: `${reply_message}\n\n📝 *Tugas Tercatat (${created.length}):*\n${lines}${preBlock}\n\n${autoNote}`,
      };
    }

    case 'SELESAI_TUGAS': {
      const matches = tugasRepo.findActiveByKeywords([
        payload.judul,
        payload.matkul,
        payload.kata_kunci,
        rawText,
      ]);

      if (!matches.length) {
        return {
          text: 'Tidak ditemukan tugas aktif yang cocok dengan kata kunci tersebut. Ketik *"cek tugas"* untuk melihat daftar tugas aktif.',
        };
      }

      const target = matches[0];
      tugasRepo.update(target.id, { selesai: 1 });
      emitDataChange('tugas', 'whatsapp');
      return {
        text: `✅ Mantap! Tugas *${target.judul}*${target.matkul ? ` (${target.matkul})` : ''} ditandai *SELESAI*. Pengingat selanjutnya sudah dihentikan.`,
      };
    }

    case 'CEK_TUGAS': {
      const active = tugasRepo.list({ selesai: 0 });
      if (!active.length) {
        return { text: '🎉 Keren! Tidak ada tugas aktif saat ini. Semua sudah beres!' };
      }

      const lines = active.map((t, i) => {
        const cd = formatCountdown(t.deadline, now);
        const icon = cd.urgency === 'overdue' || cd.urgency === 'critical' ? '🔴' : cd.urgency === 'warning' ? '🟡' : '🟢';
        return `${i + 1}. ${icon} *${t.judul}*${t.matkul ? ` (${t.matkul})` : ''}\n    Deadline: ${t.deadline} WIB _(${cd.label})_`;
      });

      return {
        text: `📋 *Daftar Tugas Aktif (${active.length}):*\n\n${lines.join('\n\n')}`,
      };
    }

    case 'SIMPAN_MEMORI': {
      let mediaPath = null;
      if (mediaBuffer && mediaType === 'image') {
        mediaPath = saveMediaBuffer(getActiveUploadsDir('memori'), 'uploads/memori', mediaBuffer, mimeType, fileName || 'memori');
      }
      const tanggal = normalizeDateStr(payload.tanggal) || nowParts.dateStr;
      const hari = normalizeHari(payload.hari) || getHariFromDateStr(tanggal);
      const isi = payload.isi_catatan || rawText || 'Catatan foto kenangan';

      const saved = memoriRepo.create({
        tanggal,
        hari,
        isi,
        deskripsi: payload.deskripsi || '',
        media_path: mediaPath,
      });

      emitDataChange('memori', 'whatsapp');
      return {
        text: `${reply_message}\n\n💝 *Tersimpan di Brankas Memori*\n📅 ${saved.hari}, ${saved.tanggal}\n📝 ${saved.isi}${saved.media_path ? '\n🖼️ Foto ikut tersimpan di galeri dashboard.' : ''}`,
      };
    }

    case 'CEK_JADWAL': {
      const allActive = jadwalRepo.list({ aktif: 1 });
      if (!allActive.length) {
        return { text: '📅 Belum ada jadwal aktif yang tersimpan.' };
      }

      let filtered = allActive;
      let headerLabel = 'Semua Jadwal Aktif';
      if (payload.hari || payload.tanggal) {
        const targetHari = normalizeHari(payload.hari) || (payload.tanggal ? getHariFromDateStr(payload.tanggal) : null);
        const targetTanggal = normalizeDateStr(payload.tanggal);
        filtered = allActive.filter(
          (j) =>
            (j.is_rutin === 1 && targetHari && j.hari === targetHari) ||
            (j.is_rutin === 0 && targetTanggal && j.tanggal === targetTanggal)
        );
        headerLabel = targetTanggal
          ? `Jadwal ${targetHari || ''}, ${targetTanggal}`
          : `Jadwal Hari ${targetHari}`;
      }

      if (!filtered.length) {
        return {
          text: `📅 Tidak ada jadwal untuk *${headerLabel}*.\nKetik *"cek jadwal"* untuk melihat seluruh jadwal aktif (${allActive.length}).`,
        };
      }

      const lines = filtered.map((j, i) => {
        const linkNote = j.link ? `\n   🔗 ${j.link}` : '';
        return j.is_rutin
          ? `${i + 1}. \`#${j.id}\` *${j.nama}* — Tiap ${j.hari} pukul ${j.jam} WIB${linkNote}`
          : `${i + 1}. \`#${j.id}\` *${j.nama}* — ${j.hari}, ${j.tanggal} pukul ${j.jam} WIB${linkNote}`;
      });
      return {
        text: `📅 *${headerLabel} (${filtered.length}):*\n\n${lines.join('\n')}\n\n_Ubah: \`/uj #id | <hari/jam baru>\` • Hapus: \`/hj #id\` atau ketik "ubah/hapus jadwal <nama/jam>"._`,
      };
    }

    case 'UBAH_JADWAL': {
      const scopeRaw = String(payload.scope_alarm || 'ALL').toUpperCase();
      const queryStr = String(payload.kata_kunci || payload.judul || '').trim();
      const res = editOwnerAlarms({
        scope: scopeRaw,
        query: queryStr,
        filterJam: payload.jam || null,
        filterHari: payload.hari || null,
        filterTanggal: payload.tanggal || null,
        targetKontak: payload.target_kontak || '',
        changeSpec: payload.change_spec || '',
        newNama: payload.nama_baru || null,
        newJam: payload.jam_baru || null,
        newHari: payload.hari_baru || null,
        newTanggal: payload.tanggal_baru || null,
        newIsRutin: payload.is_rutin !== undefined ? payload.is_rutin : null,
        newRepeatUntilOk:
          payload.is_presensi !== undefined
            ? payload.is_presensi
            : payload.ulang_sampai_ok !== undefined
              ? payload.ulang_sampai_ok
              : null,
        newIntervalMin: payload.interval_menit !== undefined ? payload.interval_menit : null,
        newRingLoud: payload.ring_loud !== undefined ? payload.ring_loud : null,
        newLink: payload.link_baru || payload.link || null,
        clearLink: Boolean(payload.hapus_link),
        shiftMinutes: payload.geser_menit !== undefined ? payload.geser_menit : null,
        allowFallbackAll: scopeRaw === 'JADWAL',
        now,
      });
      return { text: res.text };
    }

    case 'HAPUS_ALARM': {
      const scopeRaw = String(payload.scope_alarm || 'ALL').toUpperCase();
      const queryStr = String(payload.kata_kunci || payload.judul || '').trim();
      const res = deleteOwnerAlarms({
        scope: scopeRaw,
        query: queryStr,
        jam: payload.jam || null,
        hari: payload.hari || null,
        tanggal: payload.tanggal || null,
        targetKontak: payload.target_kontak || '',
        deleteAll: Boolean(payload.hapus_semua),
        allowFallbackAll: scopeRaw === 'JADWAL' && !payload.hapus_semua,
        now,
      });
      return { text: res.text };
    }

    case 'CARI_MEMORI': {
      const rawKey = String(payload.kata_kunci || '').trim();
      const isGenericMemoryKey =
        !rawKey ||
        /^(semua|all|terbaru|list|daftar|pacar|dia|doi|aktivitas|kegiatan|memori|catatan|cerita|keseharian|riwayat|history|aktivitas\s+pacar|kegiatan\s+pacar|memori\s+pacar|catatan\s+pacar|cerita\s+pacar|brankas\s+memori)$/i.test(
          rawKey
        );
      const effectiveKeyword = isGenericMemoryKey ? undefined : rawKey;

      const searchParams = {
        tanggal: payload.tanggal || undefined,
        tanggal_mulai: payload.tanggal_mulai || undefined,
        tanggal_akhir: payload.tanggal_akhir || undefined,
        q: effectiveKeyword,
        limit: 25,
      };

      let rows = memoriRepo.list(searchParams);

      // Smart fallback if combined date + keyword is too narrow
      if (!rows.length && searchParams.q && (searchParams.tanggal || searchParams.tanggal_mulai)) {
        rows = memoriRepo.list({
          tanggal: searchParams.tanggal,
          tanggal_mulai: searchParams.tanggal_mulai,
          tanggal_akhir: searchParams.tanggal_akhir,
          limit: 25,
        });
      }
      if (!rows.length && searchParams.q) {
        rows = memoriRepo.list({ q: searchParams.q, limit: 25 });
      }

      // If user asked for general list of partner memories/activities (no specific date/topic), show clean structured list directly
      const isGeneralListRequest =
        !searchParams.tanggal && !searchParams.tanggal_mulai && !searchParams.tanggal_akhir && !searchParams.q;
      if (isGeneralListRequest) {
        if (!rows.length) {
          return {
            text: '💝 Belum ada catatan aktivitas pacar di Brankas Memori.\nContoh catat cepat: */p hari ini dia habis ujian praktikum* atau cerita langsung di chat.',
          };
        }
        const shown = rows.slice(0, 10);
        const lines = shown.map(
          (m, i) =>
            `${i + 1}. *[${m.hari}, ${m.tanggal}]* ${m.isi}${m.deskripsi ? `\n    _${m.deskripsi}_` : ''}${m.media_path ? ' 📷' : ''}`
        );
        const moreNote = rows.length > 10 ? `\n\n_Menampilkan 10 terbaru dari ${rows.length} catatan._` : '';
        return {
          text: `💝 *Aktivitas & Memori Pacar (${rows.length}):*\n\n${lines.join('\n\n')}${moreNote}`,
        };
      }

      const answer = await synthesizeMemoryAnswer(rawText || effectiveKeyword || 'catatan memori', rows, now);
      const withImage = rows.find((r) => {
        const p = resolveUploadPath(r.media_path);
        return p && fs.existsSync(p);
      });

      return {
        text: answer,
        imagePath: withImage ? resolveUploadPath(withImage.media_path) : null,
      };
    }

    case 'TAMBAH_WISHLIST_MOMEN': {
      const tipe = payload.tipe_item === 'MOMEN' || (!payload.tipe_item && payload.tanggal) ? 'MOMEN' : 'WISHLIST';
      const judul = payload.judul || payload.isi_catatan || rawText;
      if (!judul) {
        return { text: 'Apa nama wishlist atau momen spesial yang ingin disimpan?' };
      }

      const saved = wishlistRepo.create({
        tipe,
        judul,
        tanggal: payload.tanggal || null,
        catatan: payload.isi_catatan && payload.isi_catatan !== judul ? payload.isi_catatan : '',
        ulang: payload.ulang || 'TAHUNAN',
      });

      emitDataChange('wishlist', 'whatsapp');
      if (saved.tipe === 'MOMEN') {
        const daysLabel = (saved.effective_notif_days || [7, 3, 1])
          .map((d) => (d === 0 ? 'Hari H' : `H-${d}`))
          .join(', ');
        const ulangLabel =
          saved.ulang === 'BULANAN' ? 'Tiap Bulan' : saved.ulang === 'SEKALI' ? 'Sekali Saja' : 'Tiap Tahun';
        return {
          text: `${reply_message}\n\n🎉 *Momen Spesial Tersimpan:*\n• *${saved.judul}*\n• Tanggal: ${saved.tanggal || '-'} (${ulangLabel})${saved.catatan ? `\n• Deskripsi: ${saved.catatan}` : ''}\n_Pengingat otomatis aktif pada ${daysLabel} pukul ${saved.effective_notif_jam || '08:00'} WIB._`,
        };
      }
      return {
        text: `${reply_message}\n\n🎁 *Wishlist Tersimpan:*\n• *${saved.judul}*${saved.catatan ? `\n• Deskripsi: ${saved.catatan}` : ''}`,
      };
    }

    case 'CEK_WISHLIST_MOMEN': {
      const filterTipe =
        payload.tipe_item === 'WISHLIST' || payload.tipe_item === 'MOMEN'
          ? payload.tipe_item
          : undefined;
      const items = wishlistRepo.list({ tipe: filterTipe });
      if (!items.length) {
        return { text: 'Belum ada data wishlist atau momen spesial tersimpan.' };
      }

      const wishlists = items.filter((i) => i.tipe === 'WISHLIST');
      const moments = items.filter((i) => i.tipe === 'MOMEN');
      const sections = [];

      if (moments.length) {
        sections.push(
          '🎉 *Momen Spesial:*\n' +
            moments
              .map(
                (m) =>
                  `• *${m.judul}* (${m.tanggal || '-'})${
                    m.days_until !== null ? ` — *${m.days_until === 0 ? 'HARI INI!' : `H-${m.days_until}`}*` : ''
                  }${m.catatan ? ` _(${m.catatan})_` : ''}`
              )
              .join('\n')
        );
      }

      if (wishlists.length) {
        sections.push(
          '🎁 *Wishlist Pacar:*\n' +
            wishlists
              .map(
                (w) =>
                  `• ${w.terpenuhi ? '✅' : '⬜'} *${w.judul}*${w.catatan ? ` — ${w.catatan}` : ''}`
              )
              .join('\n')
        );
      }

      return { text: sections.join('\n\n') };
    }

    case 'SIMPAN_VAULT': {
      const kataKunci = resolveVaultKeyword(payload, rawText, fileName);

      if (mediaBuffer && (mediaType === 'document' || mediaType === 'image' || mediaType === 'audio')) {
        const relPath = saveMediaBuffer(getActiveUploadsDir('vault'), 'uploads/vault', mediaBuffer, mimeType, fileName || kataKunci);
        const saved = vaultRepo.create({
          kata_kunci: kataKunci,
          konten: relPath,
          tipe: 'FILE',
        });
        emitDataChange('vault', 'whatsapp');
        return {
          text: `${reply_message}\n\n🗂️ *File Tersimpan di Quick Vault:*\n• Kata Kunci: *${saved.kata_kunci}*\n• File: \`${path.basename(saved.konten)}\``,
        };
      }

      const konten = resolveVaultContent(payload, rawText);
      if (!konten) {
        return { text: 'Lampirkan URL, teks catatan, atau dokumen yang ingin disimpan ke Quick Vault.' };
      }

      const saved = vaultRepo.create({
        kata_kunci: kataKunci,
        konten,
        tipe: 'LINK',
      });

      emitDataChange('vault', 'whatsapp');
      return {
        text: `${reply_message}\n\n🔗 *Tersimpan di Quick Vault:*\n• Judul / Kata Kunci: *${saved.kata_kunci}*\n• Isi: ${saved.konten}`,
      };
    }

    case 'CARI_VAULT': {
      const rawQuery = String(payload.kata_kunci || payload.judul || rawText || '').trim();
      const wantsAll =
        /^semua$/i.test(rawQuery) ||
        /\b(semua|daftar|list|apa\s+aja|apa\s+saja)\b.*\bvault\b|\bvault\b.*\b(semua|apa\s+aja|apa\s+saja)\b/i.test(
          rawText || rawQuery
        );

      if (wantsAll) {
        const all = vaultRepo.list();
        if (!all.length) {
          return { text: 'Quick Vault masih kosong. Kirim link atau file dengan caption untuk menyimpannya.' };
        }
        const listText = all
          .map((item, idx) => `${idx + 1}. [${item.tipe}] *${item.kata_kunci}*`)
          .join('\n');
        return {
          text: `🗂️ *Daftar Isi Quick Vault (${all.length}):*\n\n${listText}\n\n_Ketik "minta <kata kunci>" untuk mengambil itemnya._`,
        };
      }

      const matches = vaultRepo.search(rawQuery);
      if (!matches.length) {
        return {
          text: `Maaf, tidak ditemukan link atau dokumen dengan kata kunci *"${rawQuery}"* di Quick Vault.`,
        };
      }

      const best = matches[0];
      const othersNote =
        matches.length > 1
          ? `\n\n_Item lain yang mirip: ${matches
              .slice(1, 5)
              .map((m) => m.kata_kunci)
              .join(', ')}_`
          : '';

      if (best.tipe === 'FILE') {
        const fullPath = resolveUploadPath(best.konten);
        if (fullPath && fs.existsSync(fullPath)) {
          if (isImageFilePath(fullPath)) {
            return {
              text: `🖼️ Ini gambar untuk *${best.kata_kunci}*:${othersNote}`,
              imagePath: fullPath,
            };
          }
          return {
            text: `📂 Ini dokumen untuk *${best.kata_kunci}*:${othersNote}`,
            documentPath: fullPath,
            documentName: path.basename(fullPath),
            documentMime: guessMimeFromFilename(fullPath),
          };
        }
        return {
          text: `Catatan *${best.kata_kunci}* ditemukan, tetapi file fisiknya tidak lagi tersedia di server.`,
        };
      }

      // If multiple LINK/note items match (e.g. multiple "Anime" entries), list ALL matching entries cleanly!
      const linkMatches = matches.filter((m) => m.tipe !== 'FILE').slice(0, 15);
      if (linkMatches.length > 1) {
        const lines = linkMatches
          .map((m, idx) => `${idx + 1}. *${m.kata_kunci}*\n    ${m.konten}`)
          .join('\n');
        return {
          text: `🔗 *Daftar Quick Vault untuk "${rawQuery}" (${linkMatches.length}):*\n\n${lines}`,
        };
      }

      return {
        text: `🔗 *${best.kata_kunci}*\n${best.konten}${othersNote}`,
      };
    }

    case 'UBAH_VAULT': {
      const oldQuery = String(payload.kata_kunci || '').trim();
      const newName = String(payload.nama_baru || payload.judul || '').trim();
      if (!newName) {
        return { text: 'Sebutkan nama baru yang diinginkan, contoh: *"ubah nama di vault ini menjadi deca"*.' };
      }

      let target = null;
      const refersLatest =
        !oldQuery || /^(ini|itu|terakhir|tadi|baru|terbaru|barusan)$/i.test(oldQuery);

      if (refersLatest) {
        // Check if an item is literally named oldQuery (e.g., 'ini') first, else use most recent item
        const exactMatch = oldQuery
          ? vaultRepo.list().find((v) => v.kata_kunci.toLowerCase() === oldQuery.toLowerCase())
          : null;
        target = exactMatch || vaultRepo.getLatest();
      } else {
        const matches = vaultRepo.search(oldQuery);
        target = matches[0] || null;
      }

      if (!target) {
        return {
          text: `Tidak ditemukan item Quick Vault yang cocok dengan *"${oldQuery || 'terakhir'}"*. Ketik *"lihat semua isi vault"* untuk melihat daftarnya.`,
        };
      }

      const oldName = target.kata_kunci;
      const updated = vaultRepo.update(target.id, { kata_kunci: newName });
      emitDataChange('vault', 'whatsapp');

      return {
        text: `✅ Nama item di Quick Vault berhasil diubah!\n• Sebelumnya: *${oldName}*\n• Sekarang: *${updated.kata_kunci}*`,
      };
    }

    case 'CATAT_PENGELUARAN': {
      const items = Array.isArray(payload.expenses) ? payload.expenses : [];
      if (!items.length) {
        return {
          text: 'Nominal pengeluaran belum terbaca. Contoh: *"Makan siang 18rb, bensin 25rb"* atau kirim foto struk.',
        };
      }

      const tanggal = normalizeDateStr(payload.tanggal) || nowParts.dateStr;
      const created = pengeluaranRepo.createMany(items, tanggal, 'PENGELUARAN');
      if (!created.length) {
        return {
          text: 'Tidak ada item pengeluaran valid yang berhasil dicatat.',
        };
      }

      const total = created.reduce((sum, x) => sum + x.nominal, 0);
      const lines = created
        .map((e) => `• ${e.item} — *-${formatRupiah(e.nominal)}* _(${e.kategori})_`)
        .join('\n');

      emitDataChange('pengeluaran', 'whatsapp');
      checkBudgetThresholds(tanggal.slice(0, 7)).catch(() => {});
      return {
        text: `${reply_message}\n\n💸 *Pengeluaran Tercatat (${tanggal}):*\n${lines}\n\n*Total Keluar:* ${formatRupiah(total)}`,
      };
    }

    case 'CATAT_PEMASUKAN': {
      const items = Array.isArray(payload.expenses) ? payload.expenses : [];
      if (!items.length) {
        return {
          text: 'Nominal pemasukan belum terbaca. Contoh: *"Dapat uang saku 500rb"* atau `/pm uang saku 500rb`.',
        };
      }

      const tanggal = normalizeDateStr(payload.tanggal) || nowParts.dateStr;
      const created = pengeluaranRepo.createMany(items, tanggal, 'PEMASUKAN');
      if (!created.length) {
        return {
          text: 'Tidak ada item pemasukan valid yang berhasil dicatat.',
        };
      }

      const total = created.reduce((sum, x) => sum + x.nominal, 0);
      const lines = created
        .map((e) => `• ${e.item} — *+${formatRupiah(e.nominal)}* _(${e.kategori})_`)
        .join('\n');

      emitDataChange('pengeluaran', 'whatsapp');
      return {
        text: `${reply_message}\n\n💰 *Pemasukan Tercatat (${tanggal}):*\n${lines}\n\n*Total Masuk:* ${formatRupiah(total)}`,
      };
    }

    case 'REKAP_PENGELUARAN': {
      const start = normalizeDateStr(payload.tanggal_mulai || payload.tanggal) || nowParts.dateStr;
      const end = normalizeDateStr(payload.tanggal_akhir || payload.tanggal) || nowParts.dateStr;
      const summary = pengeluaranRepo.getSummary({ tanggal_mulai: start, tanggal_akhir: end });

      const periodLabel = start === end ? start : `${start} s/d ${end}`;
      if (!summary.count) {
        return {
          text: `📊 Belum ada catatan keuangan pada periode *${periodLabel}*.`,
        };
      }

      const expCatLines = Object.entries(summary.byCategory)
        .filter(([, val]) => val > 0)
        .sort((a, b) => b[1] - a[1])
        .map(([cat, val]) => `• ${cat}: *${formatRupiah(val)}*`)
        .join('\n');

      const incCatLines = Object.entries(summary.incomeByCategory || {})
        .filter(([, val]) => val > 0)
        .sort((a, b) => b[1] - a[1])
        .map(([cat, val]) => `• ${cat}: *${formatRupiah(val)}*`)
        .join('\n');

      const saldoPrefix = summary.balance > 0 ? '+' : summary.balance < 0 ? '-' : '';
      const saldoStr = `${saldoPrefix}${formatRupiah(Math.abs(summary.balance))}`;
      const allTime = pengeluaranRepo.getAllTimeTotals();
      const totalPrefix = allTime.balance > 0 ? '+' : allTime.balance < 0 ? '-' : '';
      const totalSaldoStr = `${totalPrefix}${formatRupiah(Math.abs(allTime.balance))}`;

      const parts = [
        `📊 *Rekap Keuangan (${periodLabel})*`,
        `Total Transaksi: ${summary.count}`,
        `🟢 *Pemasukan:* ${formatRupiah(summary.totalIncome)}`,
        `🔴 *Pengeluaran:* ${formatRupiah(summary.totalExpense)}`,
        `📈 *Selisih Periode:* ${saldoStr}`,
        `💰 *Saldo Bersih Keseluruhan:* ${totalSaldoStr}`,
      ];
      if (incCatLines) parts.push(`\n*Rincian Pemasukan:*\n${incCatLines}`);
      if (expCatLines) parts.push(`\n*Rincian Pengeluaran:*\n${expCatLines}`);

      return { text: parts.join('\n') };
    }

    case 'UBAH_KEUANGAN': {
      const query = String(payload.kata_kunci || 'terakhir').trim() || 'terakhir';
      const filterTipe =
        payload.filter_tipe && ['PEMASUKAN', 'PENGELUARAN'].includes(String(payload.filter_tipe).toUpperCase())
          ? String(payload.filter_tipe).toUpperCase()
          : undefined;
      const matches = pengeluaranRepo.findRecentByQuery(query, filterTipe ? { tipe: filterTipe } : {});
      const target = matches[0] || null;
      if (!target) {
        return {
          text:
            `Tidak menemukan transaksi keuangan yang cocok dengan *"${query}"*.\n` +
            `_Ketik \`/ut\` untuk melihat 5 transaksi terbaru beserta ID-nya._`,
        };
      }

      const patch = {};
      if (
        payload.tipe_keuangan &&
        ['PEMASUKAN', 'PENGELUARAN'].includes(String(payload.tipe_keuangan).toUpperCase())
      ) {
        patch.tipe = String(payload.tipe_keuangan).toUpperCase();
      }
      const nextName = String(payload.nama_baru || payload.judul || '').trim();
      if (nextName) {
        patch.item = nextName;
      }
      if (payload.nominal !== undefined && payload.nominal !== null && payload.nominal !== '') {
        let parsedNom = Number(payload.nominal);
        if (!Number.isFinite(parsedNom) || parsedNom <= 0) {
          const nm = String(payload.nominal)
            .trim()
            .match(/^[+-]?\s*(?:rp\.?\s*)?(\d+(?:[.,]\d+)*)\s*(rb|ribu|k|jt|juta)?$/i);
          parsedNom = nm ? parseIndonesianNominal(nm[1], nm[2]) : 0;
        }
        if (Number.isFinite(parsedNom) && parsedNom > 0) {
          patch.nominal = Math.round(parsedNom);
        }
      }
      if (payload.tanggal) {
        const cleanTgl = normalizeDateStr(payload.tanggal);
        if (cleanTgl) patch.tanggal = cleanTgl;
      }
      if (payload.kategori) {
        patch.kategori = String(payload.kategori).trim();
      }

      if (!Object.keys(patch).length) {
        const sign = target.tipe === 'PEMASUKAN' ? '+' : '-';
        const flip = target.tipe === 'PEMASUKAN' ? 'pengeluaran' : 'pemasukan';
        return {
          text:
            `✏️ *Transaksi Ditemukan (\`#${target.id}\`):*\n` +
            `• ${target.item} — *${sign}${formatRupiah(target.nominal)}* _(${target.tipe === 'PEMASUKAN' ? 'Pemasukan' : 'Pengeluaran'} · ${target.kategori} · ${target.tanggal})_\n\n` +
            `Sebutkan perubahannya, contoh:\n` +
            `• *"harusnya ${flip}"* atau \`/ut ${flip}\`\n` +
            `• *"ubah transaksi terakhir jadi 75k"* atau \`/ut #${target.id} | ${flip} | 75k\``,
        };
      }

      let updated;
      try {
        updated = pengeluaranRepo.update(target.id, patch);
      } catch (err) {
        return { text: `⚠️ ${err.message}` };
      }

      emitDataChange('pengeluaran', 'whatsapp');
      if (updated.tipe === 'PENGELUARAN') {
        checkBudgetThresholds(updated.tanggal.slice(0, 7)).catch(() => {});
      }

      const oldSign = target.tipe === 'PEMASUKAN' ? '+' : '-';
      const newSign = updated.tipe === 'PEMASUKAN' ? '+' : '-';
      const oldLabel = target.tipe === 'PEMASUKAN' ? 'Pemasukan' : 'Pengeluaran';
      const newLabel = updated.tipe === 'PEMASUKAN' ? 'Pemasukan' : 'Pengeluaran';
      const allTime = pengeluaranRepo.getAllTimeTotals();
      const totalPrefix = allTime.balance > 0 ? '+' : allTime.balance < 0 ? '-' : '';
      const totalSaldoStr = `${totalPrefix}${formatRupiah(Math.abs(allTime.balance))}`;

      return {
        text:
          `✅ *Transaksi Keuangan Diperbarui (\`#${updated.id}\`)*\n` +
          `• Sebelumnya: ${oldLabel} — ${target.item} (*${oldSign}${formatRupiah(target.nominal)}*, _${target.kategori}_)\n` +
          `• Sekarang: *${newLabel}* — *${updated.item}* (*${newSign}${formatRupiah(updated.nominal)}*, _${updated.kategori}_)\n` +
          `• Tanggal: ${updated.tanggal}\n\n` +
          `💰 *Saldo Bersih Keseluruhan:* ${totalSaldoStr}`,
      };
    }

    case 'HAPUS_KEUANGAN': {
      const query = String(payload.kata_kunci || 'terakhir').trim() || 'terakhir';
      const filterTipe =
        payload.tipe_keuangan && ['PEMASUKAN', 'PENGELUARAN'].includes(String(payload.tipe_keuangan).toUpperCase())
          ? String(payload.tipe_keuangan).toUpperCase()
          : undefined;
      const matches = pengeluaranRepo.findRecentByQuery(query, filterTipe ? { tipe: filterTipe } : {});
      const target = matches[0] || null;
      if (!target) {
        return {
          text:
            `Tidak menemukan transaksi keuangan yang cocok dengan *"${query}"*.\n` +
            `_Ketik \`/ut\` untuk melihat 5 transaksi terbaru beserta ID-nya._`,
        };
      }

      pengeluaranRepo.remove(target.id);
      emitDataChange('pengeluaran', 'whatsapp');

      const sign = target.tipe === 'PEMASUKAN' ? '+' : '-';
      const label = target.tipe === 'PEMASUKAN' ? 'Pemasukan' : 'Pengeluaran';
      const allTime = pengeluaranRepo.getAllTimeTotals();
      const totalPrefix = allTime.balance > 0 ? '+' : allTime.balance < 0 ? '-' : '';
      const totalSaldoStr = `${totalPrefix}${formatRupiah(Math.abs(allTime.balance))}`;

      return {
        text:
          `🗑️ *Transaksi Keuangan Dihapus (\`#${target.id}\`)*\n` +
          `• ${label}: *${target.item}* — *${sign}${formatRupiah(target.nominal)}* _(${target.kategori}, ${target.tanggal})_\n\n` +
          `💰 *Saldo Bersih Keseluruhan:* ${totalSaldoStr}`,
      };
    }

    case 'TAMBAH_REMINDER': {
      const menit = Math.max(1, Math.min(1440, Math.round(Number(payload.menit_tunda) || 15)));
      const pesan = String(payload.judul || payload.isi_catatan || rawText || 'Pengingat').trim();
      const inferredRing = inferRingLoud(rawText);
      const ringLoud = inferredRing !== null ? inferredRing : Boolean(payload.ring_loud);
      const target = addMinutesWib(menit, now);
      const saved = reminderRepo.create({ pesan, trigger_at: target.dateTimeStr, ring_loud: ringLoud ? 1 : 0 });
      emitDataChange('reminder', 'whatsapp');
      const modeLine = saved.ring_loud ? '\n• Mode: _Dering Keras [RING] (MacroDroid)_' : '';
      return {
        text: `⏰ *Pengingat Cepat Dipasang!*\n• Pesan: *${saved.pesan}*\n• Akan berbunyi: *${target.timeStr} WIB* (${target.dateStr}, ${menit} menit lagi)${modeLine}`,
      };
    }

    case 'SIMPAN_KONTAK': {
      const rawBatch =
        Array.isArray(payload.contacts) && payload.contacts.length > 0 ? payload.contacts : [payload];
      const isMultiBatch = rawBatch.length > 1;
      const looksLikeDocScan = /\b(kartu\s+keluarga|\bkk\b|ktp|daftar|tabel|semua\s+orang|beberapa\s+orang)\b/i.test(
        String(rawText || '')
      );
      const shouldAttachAvatar = !isMultiBatch && !looksLikeDocScan && Boolean(mediaBuffer && mediaType === 'image');

      const buildContactFields = (item, allowFallbackKeys = false) => {
        const namaAlias = String(item?.target_kontak || item?.nama || item?.judul || '').trim();
        const namaLengkap = String(item?.nama_lengkap || '').trim();
        const nomorCand =
          String(item?.nomor_wa || item?.nomor || '').trim() ||
          (allowFallbackKeys
            ? normalizeWaPhone(String(item?.kata_kunci || '')) ||
              normalizeWaPhone(String(item?.isi_catatan || '')) ||
              ''
            : '');
        const cleanNomor = nomorCand ? normalizeWaPhone(nomorCand) : '';

        const fields = {};
        if (namaAlias) fields.nama = namaAlias;
        if (namaLengkap) fields.nama_lengkap = namaLengkap;
        if (!fields.nama && fields.nama_lengkap) fields.nama = fields.nama_lengkap;
        if (cleanNomor) fields.nomor = cleanNomor;
        if (item?.nik) fields.nik = String(item.nik).trim();
        if (item?.tanggal_lahir) fields.tanggal_lahir = String(item.tanggal_lahir).trim();
        if (item?.umur !== undefined && item?.umur !== null && item?.umur !== '') {
          fields.umur = item.umur;
        }
        if (item?.alamat) fields.alamat = String(item.alamat).trim();
        if (item?.relasi) fields.relasi = String(item.relasi).trim();
        const noteText = String(item?.isi_catatan || item?.catatan || '').trim();
        if (noteText && normalizeWaPhone(noteText) !== cleanNomor) {
          fields.catatan = noteText;
        }
        return fields;
      };

      const rawValidItems = rawBatch
        .map((item) => buildContactFields(item, !isMultiBatch))
        .filter((f) => Boolean(f.nama));
      const validItems = rawValidItems.length >= 2 ? alignBatchContactsNikByDob(rawValidItems) : rawValidItems;

      if (!validItems.length) {
        return {
          text:
            'Format simpan kontak belum lengkap.\n' +
            '• Simpan cepat WA: *"simpan kontak pacar 08123456789"*\n' +
            '• Simpan data diri lengkap: *"simpan data diri Rina Putri, NIK 3201..., lahir 14 Mei 2003, alamat Bandung, WA 0812..."*\n' +
            '• Simpan banyak orang sekaligus: kirim daftar bernomor / per baris atau foto Kartu Keluarga (KK).',
        };
      }

      if (shouldAttachAvatar && validItems.length === 1) {
        validItems[0].foto_path = saveMediaBuffer(
          getActiveUploadsDir('contacts'),
          'uploads/contacts',
          mediaBuffer,
          mimeType,
          fileName || validItems[0].nama
        );
      }

      const results = [];
      const errors = [];
      for (const fields of validItems) {
        try {
          const res = contactRepo.saveWithDedupe(fields, now);
          results.push(res);
        } catch (err) {
          errors.push(`• ${fields.nama_lengkap || fields.nama}: ${err.message}`);
        }
      }

      if (!results.length) {
        return { text: `⚠️ Gagal menyimpan kontak:\n${errors.join('\n')}` };
      }

      const changedCount = results.filter((r) => r.action !== 'unchanged').length;
      if (changedCount > 0) {
        emitDataChange('contacts', 'whatsapp');
        emitDataChange('outbound', 'whatsapp');
        emitDataChange('wishlist', 'whatsapp');
      }

      // Single contact response
      if (results.length === 1 && !errors.length) {
        const { contact: saved, action } = results[0];
        const heading =
          action === 'unchanged'
            ? 'ℹ️ *Kontak Sudah Ada (Data Sama, Tidak Diduplikasi)*'
            : action === 'updated'
              ? '✏️ *Profil Kontak Diperbarui (Tanpa Duplikat)*'
              : '✅ *Profil Kontak Tersimpan*';
        const syncNote =
          saved.tanggal_lahir && action !== 'unchanged'
            ? `\n\n🎉 _Otomatis tersinkron ke Momen Spesial: *Ulang Tahun ${saved.display_name || saved.nama}* (Tahunan)._`
            : saved.tanggal_lahir
              ? `\n\n🎉 _Momen Spesial *Ulang Tahun ${saved.display_name || saved.nama}* sudah aktif._`
              : '';
        return {
          text: `${formatContactCard(saved, { heading })}${syncNote}`,
        };
      }

      // Multi-person batch summary response
      const createdCount = results.filter((r) => r.action === 'created').length;
      const updatedCount = results.filter((r) => r.action === 'updated').length;
      const unchangedCount = results.filter((r) => r.action === 'unchanged').length;
      const syncedBirthCount = results.filter((r) => r.contact.tanggal_lahir).length;

      const summaryBits = [];
      if (createdCount) summaryBits.push(`✅ Baru: *${createdCount}*`);
      if (updatedCount) summaryBits.push(`✏️ Diperbarui: *${updatedCount}*`);
      if (unchangedCount) summaryBits.push(`ℹ️ Sudah sama (skip duplikat): *${unchangedCount}*`);

      const lines = results.map(({ contact: c, action }, idx) => {
        const tag =
          action === 'created' ? '[Baru]' : action === 'updated' ? '[Diperbarui]' : '[Sudah Ada]';
        const meta = [];
        if (c.nik) meta.push(`NIK \`${c.nik}\``);
        if (c.tanggal_lahir) {
          meta.push(`Lahir ${c.tanggal_lahir}${c.umur !== null && c.umur !== undefined ? ` (${c.umur} th)` : ''}`);
        } else if (c.umur !== null && c.umur !== undefined) {
          meta.push(`${c.umur} th`);
        }
        if (c.nomor) meta.push(`WA \`${c.nomor}\``);
        if (c.relasi) meta.push(c.relasi);
        const addrLine = c.alamat ? `\n    📍 ${c.alamat}` : '';
        return `${idx + 1}. *${c.display_name || c.nama}* _${tag}_${meta.length ? `\n    ${meta.join(' · ')}` : ''}${addrLine}`;
      });

      const birthdayNote =
        syncedBirthCount > 0
          ? `\n\n🎉 _${syncedBirthCount} profil bertanggal lahir otomatis tersinkron ke Momen Spesial ("Ulang Tahun <Nama>")._`
          : '';
      const errBlock = errors.length ? `\n\n⚠️ *Sebagian gagal diproses (${errors.length}):*\n${errors.join('\n')}` : '';

      return {
        text:
          `📇 *Hasil Simpan Profil Kontak (${results.length} Orang)*\n` +
          `${summaryBits.join(' • ')}\n\n` +
          `${lines.join('\n\n')}${birthdayNote}${errBlock}`,
      };
    }

    case 'CARI_KONTAK': {
      const rawKey = String(payload.kata_kunci || payload.target_kontak || '').trim();
      if (!rawKey || /^(?:semua|all|daftar|list)$/i.test(rawKey)) {
        const list = contactRepo.list({}, now);
        if (!list.length) {
          return {
            text: '📇 Belum ada kontak tersimpan. Tambah lewat Dashboard atau kirim *"simpan data diri <nama>, NIK ..., lahir ..., alamat ..."*.',
          };
        }
        const lines = list.map((c, i) => {
          const title =
            c.nama_lengkap && c.nama && c.nama_lengkap.toLowerCase() !== c.nama.toLowerCase()
              ? `*${c.nama_lengkap}* (${c.nama})`
              : `*${c.display_name || c.nama}*`;
          const meta = [];
          if (c.nomor) meta.push(`\`${c.nomor}\``);
          if (c.umur !== null && c.umur !== undefined) meta.push(`${c.umur} th`);
          if (c.tanggal_lahir) meta.push(`Lahir ${c.tanggal_lahir}`);
          if (c.nik) meta.push(`NIK ${c.nik}`);
          return `${i + 1}. ${title}${meta.length ? ` — ${meta.join(' · ')}` : ''}`;
        });
        return {
          text: `📇 *Daftar Kontak & Profil (${list.length}):*\n\n${lines.join('\n')}\n\n_Ketik "cek kontak <nama>" untuk melihat data diri lengkap._`,
        };
      }

      const matches = contactRepo.search(rawKey, now);
      if (!matches.length) {
        return {
          text: `Tidak menemukan kontak dengan kata kunci *"${rawKey}"*. Ketik *"daftar kontak"* untuk melihat seluruh kontak tersimpan.`,
        };
      }

      if (matches.length === 1) {
        const c = matches[0];
        const absFoto = c.foto_path ? resolveUploadPath(c.foto_path) : null;
        return {
          text: formatContactCard(c),
          imagePath: absFoto && fs.existsSync(absFoto) ? absFoto : null,
        };
      }

      const cards = matches
        .slice(0, 5)
        .map((c, i) => formatContactCard(c, { heading: `${i + 1}. *${c.display_name || c.nama}*` }));
      const firstPhoto = matches.find((c) => {
        const p = c.foto_path ? resolveUploadPath(c.foto_path) : null;
        return p && fs.existsSync(p);
      });
      return {
        text: `📇 *Hasil Pencarian Kontak "${rawKey}" (${matches.length}):*\n\n${cards.join('\n\n')}`,
        imagePath: firstPhoto ? resolveUploadPath(firstPhoto.foto_path) : null,
      };
    }

    case 'HAPUS_KONTAK': {
      const rawKey = String(payload.target_kontak || payload.kata_kunci || '').trim();
      if (!rawKey) {
        return { text: 'Sebutkan nama atau nomor kontak yang ingin dihapus, contoh: *"hapus kontak Budi"*.' };
      }
      const target = contactRepo.findByNameOrNumber(rawKey, now);
      if (!target) {
        return { text: `Kontak *"${rawKey}"* tidak ditemukan.` };
      }
      const hadBirthday = Boolean(target.tanggal_lahir);
      contactRepo.remove(target.id);
      emitDataChange('contacts', 'whatsapp');
      emitDataChange('outbound', 'whatsapp');
      emitDataChange('wishlist', 'whatsapp');
      return {
        text:
          `🗑️ *Kontak Dihapus:* *${target.display_name || target.nama}*` +
          (hadBirthday ? '\n_Momen ulang tahun otomatis yang terhubung juga ikut dihapus._' : ''),
      };
    }

    case 'KIRIM_ALARM_ORANG': {
      const rawTarget = String(payload.target_kontak || payload.kata_kunci || '').trim();
      if (/^(?:aku|saya|gw|gue|diriku|diri\s+sendiri|sendiri|sini|me|myself)$/i.test(rawTarget)) {
        return {
          text:
            `Untuk pengingat atau link kelas ke dirimu sendiri, tidak perlu disimpan sebagai kontak.\n` +
            `• Pasang link kelas ke jadwal: \`/uj <nama matkul> | <link Zoom/Meet>\`\n` +
            `• Tambah jadwal pribadi: \`/j <hari> <HH:MM> <nama> | <link>\``,
        };
      }
      const resolved = resolveOutboundTarget(rawTarget);
      if (!resolved) {
        return {
          text: isCurrentUserOwnerAdmin()
            ? `Kontak *"${rawTarget || '-'}"* belum terdaftar dan bukan nomor WA valid.\nSimpan dulu dengan \`/kontak ${rawTarget || 'pacar'} 0812xxxxxxxx\` atau sebutkan langsung nomor HP-nya!`
            : `Tujuan *"${rawTarget || '-'}"* bukan nomor WA valid.\nSebutkan langsung nomor WhatsApp tujuan (contoh: \`0812xxxxxxxx\`).`,
        };
      }

      const pesan = String(payload.isi_catatan || payload.judul || '').trim() || (mediaBuffer ? '' : 'Jangan lupa ya!');
      const modeRaw = String(payload.mode_jadwal || 'SEKALI').trim().toUpperCase();
      const alsoNotifyOwner = Boolean(payload.also_notify_owner);
      const ringLoud = payload.ring_loud === true || inferRingLoud(rawText) === true ? 1 : 0;
      const repeatUntilOk = payload.ulang_sampai_ok === false ? 0 : 1;
      const intervalMenit = Math.max(2, Math.min(180, Math.round(Number(payload.interval_menit) || 10)));
      const maxRepeats = Math.max(1, Math.min(60, Math.round(Number(payload.max_repeats) || 20)));

      let mediaPath = '';
      if (mediaBuffer && mediaType === 'image') {
        mediaPath = saveMediaBuffer(getActiveUploadsDir('outbound'), 'uploads/outbound', mediaBuffer, mimeType, fileName || 'outbound');
      }

      if (modeRaw === 'SEKARANG') {
        const { triggerOutboundAlarmNow } = await import('./scheduler.js');
        await triggerOutboundAlarmNow(
          {
            target_nama: resolved.target_nama,
            target_nomor: resolved.target_nomor,
            pesan: repeatUntilOk ? pesan || 'Foto untukmu' : pesan,
            repeat_until_ok: repeatUntilOk,
            interval_menit: intervalMenit,
            max_repeats: maxRepeats,
            media_path: mediaPath,
          },
          now
        );
        const modeInfo = repeatUntilOk
          ? `Ulang tiap *${intervalMenit} menit* sampai dia balas *"ok"* (maks ${maxRepeats}x)`
          : 'Kirim 1x saja';
        return {
          text:
            `📤 *${mediaPath ? 'Gambar & Pesan Terkirim Sekarang!' : 'Alarm Terkirim Sekarang!'}*\n` +
            (alsoNotifyOwner ? `• Penerima 1: *Kamu sendiri*\n` : '') +
            `• ${alsoNotifyOwner ? 'Penerima 2' : 'Tujuan'}: *${resolved.target_nama}* (\`${resolved.target_nomor}\`)\n` +
            (pesan ? `• Pesan: *${pesan}*\n` : '') +
            (mediaPath ? '• Lampiran: 🖼️ Gambar ikut dikirim\n' : '') +
            `• Mode: ${modeInfo}` +
            (repeatUntilOk ? '\n\n_Ketik `/stopkirim` kapan saja untuk menghentikan manual._' : ''),
        };
      }

      const cleanJam = normalizeJam(payload.jam);
      if (!cleanJam) {
        return {
          text: 'Jam mulai alarm ke nomor tujuan belum terbaca. Contoh: *"jam 06:00 pagi"* atau *"sekarang"*.',
        };
      }

      const dbMode = normalizeOutboundMode(modeRaw);
      const targetDate = dbMode === 'SEKALI' ? normalizeDateStr(payload.tanggal) || nowParts.dateStr : null;
      const saved = outboundAlarmRepo.create({
        target_nama: resolved.target_nama,
        target_nomor: resolved.target_nomor,
        pesan: pesan || 'Foto pengingat',
        mode: dbMode,
        hari: payload.hari || nowParts.hari,
        tanggal: targetDate,
        jam: cleanJam,
        repeat_until_ok: repeatUntilOk,
        interval_menit: intervalMenit,
        max_repeats: maxRepeats,
        aktif: 1,
        media_path: mediaPath,
      });

      let savedOwnerJadwal = null;
      if (alsoNotifyOwner) {
        savedOwnerJadwal = jadwalRepo.create({
          nama: pesan || 'Pengingat',
          hari: dbMode === 'HARIAN' ? 'Setiap Hari' : dbMode === 'MINGGUAN' ? saved.hari : saved.hari,
          tanggal: dbMode === 'SEKALI' ? targetDate : null,
          jam: cleanJam,
          is_rutin: dbMode === 'SEKALI' ? 0 : 1,
          aktif: 1,
          repeat_until_ok: 0,
          ring_loud: ringLoud,
        });
        emitDataChange('jadwal', 'whatsapp');
      }

      emitDataChange('outbound', 'whatsapp');
      const jadwalDesc =
        saved.mode === 'HARIAN'
          ? `Setiap Hari mulai pukul *${saved.jam} WIB*`
          : saved.mode === 'MINGGUAN'
            ? `Tiap ${saved.hari} mulai pukul *${saved.jam} WIB*`
            : `${saved.hari}, ${saved.tanggal} mulai pukul *${saved.jam} WIB*`;
      const repeatDesc = saved.repeat_until_ok
        ? `Ulang tiap *${saved.interval_menit} menit* sampai dia balas *"ok"* (maks ${saved.max_repeats}x)`
        : '1x kirim saja (tanpa ulang)';

      if (savedOwnerJadwal) {
        const ringNote = ringLoud ? ' • 🔊 Dering Keras [RING]' : '';
        return {
          text:
            `${reply_message}\n\n` +
            `📤 *Pengingat Ganda Tersimpan (Kamu & ${saved.target_nama}):*\n` +
            `• Penerima 1: *Kamu sendiri* (Jadwal & Notif Pribadi${ringNote})\n` +
            `• Penerima 2: *${saved.target_nama}* (\`${saved.target_nomor}\`)\n` +
            `• Pesan: *${saved.pesan}*\n` +
            (saved.media_path ? '• Lampiran: 🖼️ Foto ikut dikirim saat jadwal berbunyi\n' : '') +
            `• Jadwal: ${jadwalDesc}\n` +
            `• Pengulangan (${saved.target_nama}): ${repeatDesc}`,
        };
      }

      return {
        text:
          `${reply_message}\n\n` +
          `📤 *Alarm Nomor Lain Tersimpan:*\n` +
          `• Tujuan: *${saved.target_nama}* (\`${saved.target_nomor}\`)\n` +
          `• Pesan: *${saved.pesan}*\n` +
          (saved.media_path ? '• Lampiran: 🖼️ Foto ikut dikirim saat jadwal berbunyi\n' : '') +
          `• Jadwal: ${jadwalDesc}\n` +
          `• Pengulangan: ${repeatDesc}`,
      };
    }

    case 'GENERATE_GAMBAR': {
      const promptGambar = String(payload.prompt_gambar || payload.judul || rawText || '').trim();
      if (!promptGambar) {
        return { text: 'Tuliskan deskripsi gambar yang ingin dibuat, contoh: *"buatkan gambar kucing lucu pegang kopi"*.' };
      }

      const rawTarget = String(payload.target_kontak || '').trim();
      let resolvedTarget = null;
      if (rawTarget) {
        resolvedTarget = resolveOutboundTarget(rawTarget);
        if (!resolvedTarget) {
          return {
            text: isCurrentUserOwnerAdmin()
              ? `Kontak *"${rawTarget}"* belum terdaftar. Simpan dulu dengan \`/kontak ${rawTarget} 0812xxxxxxxx\` atau sebutkan langsung nomor WA-nya.`
              : `Tujuan *"${rawTarget}"* bukan nomor WA valid. Sebutkan langsung nomor WhatsApp-nya (contoh: \`0812xxxxxxxx\`).`,
          };
        }
      }

      const img = await generateAiImage(promptGambar);
      const captionToTarget = String(payload.isi_catatan || '').trim();

      if (resolvedTarget) {
        await sendWhatsAppImageToTarget(resolvedTarget.target_nomor, img.filePath, captionToTarget);
        return {
          text:
            `🎨 *Gambar AI Berhasil Dibuat & Dikirim!*\n` +
            `• Tujuan: *${resolvedTarget.target_nama}* (\`${resolvedTarget.target_nomor}\`)\n` +
            (captionToTarget ? `• Pesan: *${captionToTarget}*\n` : '') +
            `• Engine: _${img.provider}_\n\n_Berikut pratinjau gambar yang terkirim:_`,
          imagePath: img.filePath,
        };
      }

      return {
        text: `🎨 *Gambar AI Selesai!*\n• Prompt: _${promptGambar}_\n• Engine: _${img.provider}_`,
        imagePath: img.filePath,
      };
    }

    case 'STOP_ALARM_ORANG': {
      const rawTarget = String(payload.target_kontak || payload.kata_kunci || '').trim();
      const stopAll = !rawTarget || /^semua$/i.test(rawTarget);
      let stopped = [];
      if (stopAll) {
        stopped = outboundPendingRepo.acknowledgeAll(nowParts.dateTimeStr, 'OWNER');
      } else {
        const resolved = resolveOutboundTarget(rawTarget);
        if (resolved) {
          stopped = outboundPendingRepo.acknowledgeByPhone(resolved.target_nomor, nowParts.dateTimeStr, 'OWNER');
        } else {
          const allActive = outboundPendingRepo.listActive();
          const low = rawTarget.toLowerCase();
          for (const row of allActive) {
            if (row.target_nama.toLowerCase().includes(low) || row.pesan.toLowerCase().includes(low)) {
              const s = outboundPendingRepo.acknowledgeById(row.id, nowParts.dateTimeStr, 'OWNER');
              if (s) stopped.push(s);
            }
          }
        }
      }

      if (!stopped.length) {
        return {
          text: '✅ Tidak ada alarm nomor lain yang sedang berulang aktif saat ini.\n_Untuk menghapus jadwal alarm ke nomor lain secara permanen, gunakan `/hk <kontak/pesan>` atau ketik "hapus alarm ke <kontak>"._',
        };
      }
      emitDataChange('outbound', 'whatsapp');
      const lines = stopped.map((s) => `• *${s.target_nama}* (\`${s.target_nomor}\`) — ${s.pesan}`).join('\n');
      return {
        text: `🛑 *Alarm Nomor Lain Dihentikan (${stopped.length}):*\n${lines}`,
      };
    }

    case 'SIMPAN_CATATAN': {
      const sumberTipe =
        mediaType === 'audio' ? 'VOICE' : mediaType === 'image' ? 'IMAGE' : 'TEXT';
      const kategori = String(payload.kategori || payload.matkul || 'Umum').trim() || 'Umum';
      const judul =
        String(payload.judul || payload.kata_kunci || '').trim() ||
        (kategori !== 'Umum' ? `Ringkasan ${kategori}` : 'Catatan Baru');
      const ringkasan = String(payload.ringkasan || payload.isi_catatan || rawText || '').trim();
      if (!ringkasan) {
        return {
          text: 'Isi catatan atau materi yang ingin dirangkum belum terbaca. Kirim voice note, foto slide, atau teks materinya ya.',
        };
      }

      const saved = catatanRepo.create({
        judul,
        kategori,
        ringkasan,
        sumber_tipe: sumberTipe,
      });

      emitDataChange('catatan', 'whatsapp');
      return {
        text: `${reply_message}\n\n📚 *Catatan Kuliah / Ide Tersimpan*\n• Judul: *${saved.judul}*\n• Kategori: *${saved.kategori}* _(${saved.sumber_tipe})_\n\n*Ringkasan:*\n${saved.ringkasan}`,
      };
    }

    case 'CARI_CATATAN': {
      const rawQuery = String(payload.kata_kunci || payload.kategori || payload.matkul || payload.judul || '').trim();
      const wantsAll = !rawQuery || /^semua$/i.test(rawQuery);
      const matches = wantsAll ? catatanRepo.list() : catatanRepo.search(rawQuery);

      if (!matches.length) {
        return {
          text: wantsAll
            ? '📚 Belum ada catatan kuliah atau ide tersimpan.\nKirim voice note/teks dengan perintah *"Rangkumin jadi catatan kuliah Kriptografi"* atau pakai `/n`.'
            : `📚 Tidak ditemukan catatan yang cocok dengan *"${rawQuery}"*.\nKetik *"lihat catatan kuliah"* atau \`/n\` untuk melihat seluruh catatan.`,
        };
      }

      if (wantsAll && matches.length > 5) {
        const listLines = matches
          .slice(0, 12)
          .map((n, i) => `${i + 1}. *[${n.kategori}]* ${n.judul} _(${n.sumber_tipe})_`);
        return {
          text: `📚 *Daftar Catatan Kuliah & Ide (${matches.length}):*\n\n${listLines.join('\n')}\n\n_Ketik "cari catatan <topik/matkul>" untuk membaca detail ringkasannya._`,
        };
      }

      const shown = matches.slice(0, 4);
      const blocks = shown.map((n, i) => {
        const preview = n.ringkasan.length > 420 ? `${n.ringkasan.slice(0, 420)}...` : n.ringkasan;
        return `${i + 1}. *${n.judul}* _[${n.kategori} · ${n.sumber_tipe}]_\n${preview}`;
      });
      const header = wantsAll
        ? `📚 *Catatan Terbaru (${matches.length}):*`
        : `📚 *Hasil Pencarian Catatan "${rawQuery}" (${matches.length}):*`;

      return {
        text: `${header}\n\n${blocks.join('\n\n')}`,
      };
    }

    case 'REKOMENDASI_PACAR':
    case 'IDE_PACAR': {
      const key = String(payload.kata_kunci || '').trim();
      if (intent === 'IDE_PACAR' && key.toUpperCase() === 'REKAP') {
        const sinceDate = shiftDateStr(nowParts.dateStr, -30);
        const memories = memoriRepo.list({ tanggal_mulai: sinceDate, tanggal_akhir: nowParts.dateStr, limit: 35 });
        const recap = await generateMonthlyPartnerRecap(memories, `30 Hari Terakhir (${sinceDate} s/d ${nowParts.dateStr})`, now);
        return { text: `💝 *Rekap Memori Pacar (30 Hari Terakhir):*\n\n${recap}` };
      }
      const memories = memoriRepo.list({ limit: 15 });
      const unfulfilledAll = wishlistRepo.list().filter((item) => !item.terpenuhi);
      const wishlists = unfulfilledAll.filter((item) => item.tipe === 'WISHLIST');
      const moments = unfulfilledAll.filter((item) => item.tipe === 'MOMEN');
      const combinedQuery = rawText || key || 'rekomendasi kencan dan hadiah buat pacar';
      const isGift = /\b(kado|hadiah|gift|wishlist|beli(?:in|kan)?)\b/i.test(combinedQuery);
      const isDate = /\b(date|kencan|weekend|akhir\s+pekan|ngajak|ajak|ke\s*mana|jalan|nongkrong|makan)\b/i.test(combinedQuery);
      const mode = isGift && !isDate ? 'gift' : isDate && !isGift ? 'date' : 'auto';
      const budget = Number(payload.budget) > 0 ? Number(payload.budget) : null;

      const recommendation = await generatePartnerRecommendation(
        {
          prompt: combinedQuery,
          mode,
          budget,
          memories,
          wishlists,
          moments,
          noEmoji: false,
        },
        now
      );
      return { text: `💝 *Smart Date & Gift Assistant:*\n\n${recommendation}` };
    }

    case 'HABIT_CHECKIN': {
      const targetKey = String(payload.kata_kunci || payload.judul || rawText || '').trim();
      const found = habitRepo.findByKeyword(targetKey);
      if (!found) {
        return {
          text: `Habit *"${targetKey}"* belum ditemukan di daftarmu.\nTambah dulu dengan \`/h + ${targetKey}\` atau cek daftar habit dengan \`/h\`.`,
        };
      }
      habitRepo.toggleDate(found.id, nowParts.dateStr, true);
      emitDataChange('habits', 'whatsapp');
      const updated = habitRepo.getDashboardData(14, now).habits.find((x) => x.id === found.id);
      return {
        text: `✅ Mantap! Habit *${found.nama}* tercatat selesai hari ini!\n🔥 Streak: *${updated?.streak || 1} hari berturut-turut*.`,
      };
    }

    case 'MULAI_FOKUS': {
      const dur = Math.max(1, Math.min(240, Math.round(Number(payload.menit_tunda) || 25)));
      const label = String(payload.judul || 'Sesi Fokus').trim() || 'Sesi Fokus';
      const session = focusRepo.start({ label, durationMinutes: dur, now });
      emitDataChange('focus', 'whatsapp');
      return {
        text: `🍅 *Mode Fokus Dimulai (${session.durationMinutes} menit)!*\n• Topik: *${session.label}*\n• Selesai pukul: *${session.endsAtDisplay} WIB*\n\nFokus dulu ya, nanti aku kabari pas waktunya istirahat!`,
      };
    }

    default:
      return { text: reply_message || 'Halo! Ada yang bisa aku bantu hari ini?' };
  }
}

const PRESENSI_OK_RE =
  /^(?:ok|oke|okey|okay|sip|siap|udah|sudah|done|beres|aman|acc|(?:udah|sudah|ok|oke)\s+(?:presensi|absen))[.!\s👍✅👌]*$/i;

const TARGET_OK_RE =
  /^(?:ok|oke|okey|okay|sip|siap|udah|sudah|done|beres|aman|iya|ya|udah\s+bangun|sudah\s+bangun|ok\s+makasih|oke\s+makasih|makasih\s+ok|makasih\s+oke)[.!\s👍✅👌🙏]*$/i;

/**
 * Extract normalized WhatsApp phone number from a private non-owner incoming message key.
 * Rejects fromMe, groups, broadcasts, and newsletters.
 */
export function extractSenderPhone(msgKey) {
  if (!msgKey || msgKey.fromMe !== false) return null;
  const remoteJid = msgKey.remoteJid || '';
  const remoteJidAlt = msgKey.remoteJidAlt || '';
  if (
    !remoteJid ||
    remoteJid.endsWith('@g.us') ||
    remoteJid === 'status@broadcast' ||
    remoteJid.endsWith('@newsletter')
  ) {
    return null;
  }

  const candidate = remoteJid.endsWith('@s.whatsapp.net')
    ? remoteJid
    : remoteJidAlt.endsWith('@s.whatsapp.net')
      ? remoteJidAlt
      : '';
  if (!candidate) return null;

  const rawDigits = candidate.split('@')[0].split(':')[0];
  return normalizeWaPhone(rawDigits);
}

/**
 * Strict Zero-Leak handler for non-owner target numbers replying "ok" to an active outbound alarm.
 * Returns null (Silent Drop) if the sender has no active repeating outbound alarm OR message is not "ok".
 */
export function handleTargetOkReply(msgKey, text, now = new Date()) {
  const senderPhone = extractSenderPhone(msgKey);
  if (!senderPhone) return null;

  const ownerNum = getOwnerNumber();
  if (ownerNum && senderPhone === ownerNum) return null;

  const activeForPhone = outboundPendingRepo.listActiveByPhone(senderPhone);
  if (!activeForPhone.length) return null;

  const clean = String(text || '').trim();
  if (!clean || !TARGET_OK_RE.test(clean)) return null;

  const nowParts = getWibParts(now);
  const acked = outboundPendingRepo.acknowledgeByPhone(senderPhone, nowParts.dateTimeStr, 'TARGET');
  if (!acked.length) return null;

  emitDataChange('outbound', 'whatsapp');

  const first = acked[0];
  const msgSummary = acked.map((a) => `*"${a.pesan}"*`).join(', ');
  const notifyOwner = acked.some((a) => !a.created_by || a.created_by === 'OWNER');
  return {
    targetPhone: senderPhone,
    targetNama: first.target_nama,
    ackedCount: acked.length,
    notifyOwner,
    targetReply: '✅ Terima kasih sudah konfirmasi! Pengingat berulang sudah dihentikan.',
    ownerReport:
      `✅ *Alarm Nomor Lain Dikonfirmasi!*\n` +
      `• Penerima: *${first.target_nama}* (\`${senderPhone}\`)\n` +
      `• Pesan: ${msgSummary}\n` +
      `• Balasan: "${clean}" (${nowParts.timeStr} WIB)\n` +
      `Pengingat berulang sudah dihentikan otomatis.`,
  };
}

async function processTargetOkMessage(rawMsg) {
  const extracted = extractMessagePayload(rawMsg);
  if (!extracted || !extracted.text) return;

  const outcome = handleTargetOkReply(rawMsg.key, extracted.text);
  if (!outcome) return; // Strict Silent Drop

  try {
    const activeSock = getEffectiveSocketSession().session.sock;
    if (activeSock) {
      await activeSock.sendMessage(rawMsg.key.remoteJid, { text: outcome.targetReply }, { quoted: rawMsg });
    }
  } catch (err) {
    console.error('[WhatsApp] Failed replying target OK ack:', err?.message || err);
  }

  if (outcome.notifyOwner !== false) {
    try {
      await sendDualNotification(
        `✅ Konfirmasi Alarm: ${outcome.targetNama}`,
        outcome.ownerReport,
        '/#jadwal',
        { recordForSnooze: false, tag: `outbound-ack-${outcome.targetPhone}-${Date.now()}` }
      );
    } catch (err) {
      console.error('[WhatsApp] Failed sending owner ack report:', err?.message || err);
    }
  }
}

/* ==================== SANDBOXED VIP PARTNER MODE (ZERO-LEAK) ==================== */

export function getVipNumbersFromEnv() {
  if (getCurrentUserId() !== 1) return [];
  const raw = [process.env.NOMOR_PACAR, process.env.VIP_NUMBERS].filter(Boolean).join(',');
  if (!raw.trim()) return [];
  return [...new Set(raw.split(/[,;\s]+/).map((s) => normalizeWaPhone(s)).filter(Boolean))];
}

/**
 * Returns VIP profile if sender is an authorized VIP user (via contact.can_use_bot=1 or NOMOR_PACAR/VIP_NUMBERS),
 * strictly rejecting owner, fromMe, groups, broadcasts, newsletters, and unknown numbers.
 */
export function getVipProfile(msgKey) {
  const senderPhone = extractSenderPhone(msgKey);
  if (!senderPhone) return null;

  const ownerNum = getOwnerNumber();
  if (ownerNum && senderPhone === ownerNum) return null;

  const vipContact = contactRepo.findVipByPhone(senderPhone);
  if (vipContact) {
    return { phone: senderPhone, nama: vipContact.nama, source: 'contact' };
  }

  const envVips = getVipNumbersFromEnv();
  if (envVips.includes(senderPhone)) {
    const existing = contactRepo.findByNameOrNumber(senderPhone);
    return { phone: senderPhone, nama: existing?.nama || 'Pacar', source: 'env' };
  }

  return null;
}

export function isVipSender(msgKey) {
  return Boolean(getVipProfile(msgKey));
}

function buildVipHelpMessage(senderName = 'kamu') {
  return [
    `👋 *Halo ${senderName}! Berikut fitur yang bisa kamu pakai di bot ini:*`,
    '',
    '💬 *Chat & Asisten AI*',
    '• Kirim teks, **Voice Note**, **Foto**, atau **PDF** untuk tanya apa saja, bantu tugas, atau rangkum dokumen.',
    '',
    '🎨 *Generate Gambar AI*',
    '• *"Buatkan gambar kucing lucu pegang bunga"*',
    '• *"Buatkan gambar kucing lucu pegang bunga lalu kirim ke pacarku dengan pesan \'Semangat!\'"*',
    '• `/gambar <deskripsi>` atau `/gambar ke pacar | <deskripsi> | <pesan>`',
    '',
    '⏰ *Alarm & Pengingat*',
    '• Untuk dirimu sendiri: *"Ingetin aku 15 menit lagi minum vitamin"* atau *"Pasang alarm tiap pagi jam 06:00 bangun sampai dibalas ok"*',
    '• Kirim ke pasanganmu: *"Ingetin pacarku jam 20:00 makan malam"* atau *"Kirim foto ini ke pacarku dengan pesan \'Halo!\'"*',
    '• `/ingetin <harian|hari|YYYY-MM-DD|15m> [HH:MM] | <pesan>`',
    '• `/kirim <sekarang|harian|hari|YYYY-MM-DD|15m> [HH:MM] | <pesan>` _(kirim ke pasanganmu)_',
    '• `/alarm` — Lihat daftar alarm & pengingatmu',
    '• `/stop` _(atau balas `ok`)_ — Hentikan pengingat berulang yang sedang aktif',
  ].join('\n');
}

function parseVipSlashSchedule(whenToken, jamToken, now = new Date()) {
  const nowParts = getWibParts(now);
  const wLower = String(whenToken || 'sekarang').trim().toLowerCase();

  const delayM = wLower.match(/^(\d{1,3})(m|mnt|menit|j|jam|h)$/i);
  if (delayM) {
    const num = Number(delayM[1]);
    const mins = /^[jh]/i.test(delayM[2]) ? num * 60 : num;
    const target = addMinutesWib(Math.max(1, Math.min(1440, mins)), now);
    return { mode: 'SEKALI', hari: target.hari, tanggal: target.dateStr, jam: target.timeStr };
  }
  if (wLower === 'sekarang' || wLower === 'now') {
    return { mode: 'SEKARANG', hari: null, tanggal: null, jam: nowParts.timeStr };
  }
  if (wLower === 'harian' || wLower === 'daily') {
    const cleanJam = normalizeJam(jamToken);
    if (!cleanJam) return { error: 'Format jam belum valid. Contoh: `harian 06:00`' };
    return { mode: 'HARIAN', hari: 'Setiap Hari', tanggal: null, jam: cleanJam };
  }
  if (normalizeDateStr(wLower)) {
    const cleanJam = normalizeJam(jamToken);
    if (!cleanJam) return { error: 'Format jam belum valid. Contoh: `2026-12-01 08:00`' };
    const tanggal = normalizeDateStr(wLower);
    return { mode: 'SEKALI', hari: getHariFromDateStr(tanggal), tanggal, jam: cleanJam };
  }
  if (normalizeHari(wLower)) {
    const cleanJam = normalizeJam(jamToken);
    if (!cleanJam) return { error: 'Format jam belum valid. Contoh: `senin 07:30`' };
    return { mode: 'MINGGUAN', hari: normalizeHari(wLower), tanggal: null, jam: cleanJam };
  }
  if (normalizeJam(wLower)) {
    const cleanJam = normalizeJam(wLower);
    const tanggal = cleanJam <= nowParts.timeStr ? shiftDateStr(nowParts.dateStr, 1) : nowParts.dateStr;
    return { mode: 'SEKALI', hari: getHariFromDateStr(tanggal), tanggal, jam: cleanJam };
  }
  return { error: 'Waktu belum dikenali. Gunakan `sekarang`, `15m`, `harian HH:MM`, `senin HH:MM`, atau `YYYY-MM-DD HH:MM`.' };
}

export async function handleVipSlashCommand({
  text = '',
  senderPhone,
  senderName = 'Pacar',
  mediaBuffer = null,
  mediaType = null,
  mimeType = null,
  fileName = null,
  now = new Date(),
}) {
  const clean = String(text || '').trim();
  if (!clean.startsWith('/')) return null;

  const firstSpace = clean.search(/\s/);
  const cmd = (firstSpace === -1 ? clean.slice(1) : clean.slice(1, firstSpace)).toLowerCase();
  const args = firstSpace === -1 ? '' : clean.slice(firstSpace + 1).trim();
  const nowParts = getWibParts(now);

  switch (cmd) {
    case 'help':
    case 'menu':
    case 'start':
      return { text: buildVipHelpMessage(senderName) };

    case 'alarm': {
      const alarms = outboundAlarmRepo.listForVip(senderPhone);
      const pending = outboundPendingRepo.listActiveForVip(senderPhone);
      const blocks = [];
      if (pending.length) {
        blocks.push(
          `⏳ *Pengingat Berulang Aktif (${pending.length}):*\n` +
            pending
              .map((p, i) => {
                const tujuan = p.target_nomor === senderPhone ? 'Dirimu sendiri' : 'Pasanganmu';
                return `${i + 1}. Untuk *${tujuan}* — "${p.pesan}" (ulang ${p.next_trigger_at.slice(11, 16)} WIB, tiap ${p.interval_menit}m)`;
              })
              .join('\n')
        );
      }
      if (alarms.length) {
        blocks.push(
          `⏰ *Daftar Alarm Terjadwal (${alarms.length}):*\n` +
            alarms
              .map((a, i) => {
                const tujuan = a.target_nomor === senderPhone ? 'Dirimu sendiri' : 'Pasanganmu';
                const when =
                  a.mode === 'HARIAN'
                    ? `Setiap Hari ${a.jam}`
                    : a.mode === 'MINGGUAN'
                      ? `Tiap ${a.hari} ${a.jam}`
                      : `${a.tanggal} ${a.jam}`;
                const rep = a.repeat_until_ok ? `ulang tiap ${a.interval_menit}m s/d OK` : '1x';
                const tag = a.created_by === senderPhone ? '' : ' _(dari pasanganmu)_';
                return `${i + 1}. *${tujuan}* — ${when} WIB (${rep})${tag}\n    "${a.pesan}"`;
              })
              .join('\n')
        );
      }
      if (!blocks.length) {
        return {
          text: '⏰ Belum ada alarm aktif untukmu.\nCoba ketik: *"Ingetin aku 15 menit lagi minum air"* atau *"Ingetin aku tiap pagi jam 06:00 bangun"*.',
        };
      }
      return { text: blocks.join('\n\n') };
    }

    case 'stop':
    case 'ok': {
      const stopped = outboundPendingRepo.acknowledgeForVip(senderPhone, nowParts.dateTimeStr, 'VIP');
      if (!stopped.length) {
        return { text: '✅ Tidak ada pengingat berulang yang sedang aktif saat ini.' };
      }
      emitDataChange('outbound', 'whatsapp');
      return {
        text: `✅ *${stopped.length} pengingat berulang dihentikan!*`,
      };
    }

    case 'reset':
    case 'clear': {
      chatHistoryRepo.clear(`vip:${senderPhone}`);
      return { text: '🧹 Riwayat obrolanmu sudah dibersihkan. Yuk mulai topik baru!' };
    }

    case 'gambar':
    case 'img': {
      if (!args) {
        return {
          text:
            '🎨 *Generate Gambar AI*\n' +
            '• `/gambar <deskripsi>` — Buat gambar untukmu sendiri\n' +
            '• `/gambar ke pacar | <deskripsi> [| pesan]` — Buat gambar lalu kirim ke pasanganmu',
        };
      }
      const toOwnerMatch = args.match(/^ke\s+([^|\s]+)\s*\|\s*([\s\S]+)$/i);
      if (toOwnerMatch) {
        const ownerNum = getOwnerNumber();
        if (!ownerNum) return { text: '⚠️ Nomor pemilik bot belum dikonfigurasi.' };
        const [promptPart, captionPart] = toOwnerMatch[2].split('|').map((s) => s.trim());
        if (!promptPart) {
          return { text: 'Format: `/gambar ke pacar | <deskripsi gambar> [| pesan]`' };
        }
        const img = await generateAiImage(promptPart);
        const ownerCaption = captionPart
          ? `💌 *Dari ${senderName}:*\n${captionPart}`
          : `💌 *Gambar AI dari ${senderName}*`;
        await sendWhatsAppImageToTarget(ownerNum, img.filePath, ownerCaption);
        return {
          text:
            `🎨 *Gambar AI Berhasil Dibuat & Dikirim ke Pasanganmu!*\n` +
            `${captionPart ? `• Pesan: *${captionPart}*\n` : ''}` +
            `• Engine: _${img.provider}_\n\n` +
            `_Berikut pratinjau gambar yang terkirim:_`,
          imagePath: img.filePath,
        };
      }

      const img = await generateAiImage(args);
      return {
        text: `🎨 *Gambar AI Selesai!*\n• Prompt: _${args}_\n• Engine: _${img.provider}_`,
        imagePath: img.filePath,
      };
    }

    case 'ingetin':
    case 'kirim': {
      const toOwner = cmd === 'kirim';
      const parts = args.split('|').map((s) => s.trim());
      if (parts.length < 2 || !parts[0] || !parts[1]) {
        return {
          text: toOwner
            ? 'Format: `/kirim <sekarang|15m|harian|hari|YYYY-MM-DD> [HH:MM] | <pesan> [| interval_menit]`\nContoh: `/kirim sekarang | Jangan lupa makan ya!`'
            : 'Format: `/ingetin <15m|harian|hari|YYYY-MM-DD> [HH:MM] | <pesan> [| interval_menit]`\nContoh: `/ingetin harian 06:30 | Minum vitamin`',
        };
      }
      const tokens = parts[0].split(/\s+/).filter(Boolean);
      const parsed = parseVipSlashSchedule(tokens[0], tokens[1] || '', now);
      if (parsed.error) return { text: parsed.error };

      const rawPesan = parts[1];
      const interval = parts[2] ? Math.max(2, Math.min(180, Number(parts[2]) || 10)) : 10;
      const repeatFlag = Boolean(parts[2]);

      const ownerNum = getOwnerNumber();
      if (toOwner && !ownerNum) return { text: '⚠️ Nomor pemilik bot belum dikonfigurasi.' };

      const targetNomor = toOwner ? ownerNum : senderPhone;
      const targetNama = toOwner ? 'Pemilik' : senderName;
      const finalPesan = toOwner ? `💌 *Dari ${senderName}:*\n${rawPesan}` : rawPesan;

      let mediaPath = '';
      if (mediaBuffer && mediaType === 'image') {
        mediaPath = saveMediaBuffer(getActiveUploadsDir('outbound'), 'uploads/outbound', mediaBuffer, mimeType, fileName || 'vip');
      }

      if (parsed.mode === 'SEKARANG') {
        const { triggerOutboundAlarmNow } = await import('./scheduler.js');
        await triggerOutboundAlarmNow(
          {
            target_nama: targetNama,
            target_nomor: targetNomor,
            pesan: finalPesan,
            repeat_until_ok: repeatFlag ? 1 : 0,
            interval_menit: interval,
            max_repeats: 20,
            media_path: mediaPath,
            created_by: senderPhone,
          },
          now
        );
        return {
          text: toOwner
            ? `✅ *${mediaPath ? 'Gambar & ' : ''}Pesan Terkirim ke Pasanganmu!*\n• Pesan: "${rawPesan}"${repeatFlag ? `\n• Ulang tiap *${interval} menit* sampai dibalas *"ok"*.` : ''}`
            : `✅ *Pengingat Terkirim!*\n• Pesan: "${rawPesan}"`,
        };
      }

      const saved = outboundAlarmRepo.create({
        target_nama: targetNama,
        target_nomor: targetNomor,
        pesan: finalPesan,
        mode: parsed.mode,
        hari: parsed.hari,
        tanggal: parsed.tanggal,
        jam: parsed.jam,
        repeat_until_ok: repeatFlag ? 1 : 0,
        interval_menit: interval,
        max_repeats: 20,
        media_path: mediaPath,
        created_by: senderPhone,
      });
      emitDataChange('outbound', 'whatsapp');
      const whenLabel =
        saved.mode === 'HARIAN'
          ? `Setiap Hari pukul ${saved.jam} WIB`
          : saved.mode === 'MINGGUAN'
            ? `Setiap ${saved.hari} pukul ${saved.jam} WIB`
            : `${saved.tanggal} pukul ${saved.jam} WIB`;
      return {
        text:
          `✅ *Alarm ${toOwner ? 'ke Pasanganmu' : 'Untukmu'} Tersimpan!*\n` +
          `• Pesan: "${rawPesan}"\n` +
          `• Jadwal: ${whenLabel}\n` +
          `• Pengulangan: ${saved.repeat_until_ok ? `Tiap ${saved.interval_menit}m sampai dibalas "ok"` : '1x pengingat'}`,
      };
    }

    default:
      return {
        text: `🔒 Perintah \`/${cmd}\` khusus untuk pemilik bot.\n\nKetik \`/help\` untuk melihat daftar perintah yang bisa kamu gunakan (Chat AI, Generate Gambar, & Alarm/Pengingat).`,
      };
  }
}

export async function executeVipIntent({
  result,
  rawText = '',
  senderPhone,
  senderName = 'Pacar',
  mediaBuffer = null,
  mediaType = null,
  mimeType = null,
  fileName = null,
  now = new Date(),
}) {
  const intent = String(result?.intent || 'VIP_CHAT').toUpperCase();
  const payload = result?.payload || {};
  const nowParts = getWibParts(now);

  switch (intent) {
    case 'VIP_BLOCKED_PRIVATE':
      return {
        text:
          result?.reply ||
          '🔒 Maaf ya, data itu bersifat pribadi milik pemilik bot sehingga tidak bisa diakses. Aku bisa bantu kamu ngobrol/tanya AI, buat gambar AI, atau pasang alarm/pengingat!',
      };

    case 'VIP_CEK_ALARM': {
      return handleVipSlashCommand({ text: '/alarm', senderPhone, senderName, now });
    }

    case 'VIP_HAPUS_ALARM': {
      const keyword = String(payload.kata_kunci || '').trim().toLowerCase();
      const stoppedPending = outboundPendingRepo.acknowledgeForVip(senderPhone, nowParts.dateTimeStr, 'VIP');
      const allVipAlarms = outboundAlarmRepo.listForVip(senderPhone);

      let deletedCount = 0;
      let blockedOwnerAlarm = false;
      const deletedLabels = [];

      if (keyword && !/^(?:aktif|yang aktif|sekarang|berulang)$/.test(keyword)) {
        const matches = allVipAlarms.filter((a) => {
          const hay = `${a.pesan} ${a.jam} ${a.hari || ''} ${a.tanggal || ''}`.toLowerCase();
          return hay.includes(keyword);
        });
        for (const m of matches) {
          if (m.created_by === senderPhone) {
            if (outboundAlarmRepo.removeByVip(m.id, senderPhone)) {
              deletedCount += 1;
              deletedLabels.push(`"${m.pesan}" (${m.jam} WIB)`);
            }
          } else {
            blockedOwnerAlarm = true;
          }
        }
      }

      if (stoppedPending.length || deletedCount > 0) {
        emitDataChange('outbound', 'whatsapp');
        const parts = [];
        if (stoppedPending.length) parts.push(`• ${stoppedPending.length} pengingat berulang aktif dihentikan.`);
        if (deletedCount > 0) parts.push(`• Jadwal dihapus: ${deletedLabels.join(', ')}.`);
        if (blockedOwnerAlarm) {
          parts.push('• _(Catatan: alarm yang dipasang pasanganmu tidak bisa dihapus, cukup balas "ok" saat berbunyi.)_');
        }
        return { text: `✅ *Alarm Diperbarui:*\n${parts.join('\n')}` };
      }

      if (blockedOwnerAlarm) {
        return {
          text: '🔒 Alarm tersebut dipasang oleh pasanganmu sehingga tidak bisa dihapus. Kamu tetap bisa membalas *"ok"* saat alarmnya berbunyi untuk menghentikannya.',
        };
      }

      return {
        text: keyword
          ? `Tidak menemukan alarm buatanmu dengan kata kunci *"${keyword}"*. Ketik \`/alarm\` untuk melihat daftar alarmmu.`
          : '✅ Tidak ada pengingat berulang yang sedang aktif. Untuk menghapus jadwal buatanmu, sebutkan jam/pesannya (misal: *"hapus alarm minum vitamin"*).',
      };
    }

    case 'VIP_GENERATE_GAMBAR': {
      const promptGambar = String(payload.prompt_gambar || rawText || '').trim();
      if (!promptGambar) {
        return { text: 'Sebutkan gambar apa yang ingin dibuat ya, contoh: *"Buatkan gambar kucing lucu pegang bunga"*.' };
      }
      const img = await generateAiImage(promptGambar);
      if (payload.kirim_ke_owner) {
        const ownerNum = getOwnerNumber();
        if (!ownerNum) return { text: '⚠️ Nomor pemilik bot belum dikonfigurasi.' };
        const caption = String(payload.isi_catatan || '').trim();
        const ownerCaption = caption
          ? `💌 *Dari ${senderName}:*\n${caption}`
          : `💌 *Gambar AI dari ${senderName}*`;
        await sendWhatsAppImageToTarget(ownerNum, img.filePath, ownerCaption);
        return {
          text:
            `🎨 *Gambar AI Berhasil Dibuat & Dikirim ke Pasanganmu!*\n` +
            `${caption ? `• Pesan: *${caption}*\n` : ''}` +
            `• Engine: _${img.provider}_\n\n` +
            `_Berikut pratinjau gambar yang terkirim:_`,
          imagePath: img.filePath,
        };
      }
      return {
        text: `🎨 *Gambar AI Selesai!*\n• Deskripsi: _${promptGambar}_\n• Engine: _${img.provider}_`,
        imagePath: img.filePath,
      };
    }

    case 'VIP_ALARM_DIRI':
    case 'VIP_ALARM_OWNER': {
      const toOwner = intent === 'VIP_ALARM_OWNER';
      const ownerNum = getOwnerNumber();
      if (toOwner && !ownerNum) {
        return { text: '⚠️ Nomor pemilik bot belum dikonfigurasi.' };
      }

      const rawPesan = String(payload.pesan || '').trim() || (mediaType === 'image' ? 'Foto untukmu' : 'Pengingat');
      const finalPesan = toOwner ? `💌 *Dari ${senderName}:*\n${rawPesan}` : rawPesan;
      const targetNomor = toOwner ? ownerNum : senderPhone;
      const targetNama = toOwner ? 'Pemilik' : senderName;

      let mediaPath = '';
      if (mediaBuffer && mediaType === 'image') {
        mediaPath = saveMediaBuffer(getActiveUploadsDir('outbound'), 'uploads/outbound', mediaBuffer, mimeType, fileName || 'vip');
      }

      let mode = String(payload.mode_jadwal || '').trim().toUpperCase();
      let tanggal = normalizeDateStr(payload.tanggal);
      let hari = payload.hari ? normalizeHari(payload.hari) : null;
      let jam = normalizeJam(payload.jam);

      const menitTunda = Number(payload.menit_tunda);
      if (Number.isFinite(menitTunda) && menitTunda >= 1 && menitTunda <= 1440) {
        const target = addMinutesWib(Math.round(menitTunda), now);
        mode = 'SEKALI';
        tanggal = target.dateStr;
        hari = target.hari;
        jam = target.timeStr;
      }

      if (!['SEKARANG', 'SEKALI', 'HARIAN', 'MINGGUAN'].includes(mode)) {
        mode = jam ? 'SEKALI' : toOwner ? 'SEKARANG' : 'SEKALI';
      }

      const repeatFlag = payload.ulang_sampai_ok === true || Number(payload.ulang_sampai_ok) === 1 ? 1 : 0;
      const interval = Math.max(2, Math.min(180, Math.round(Number(payload.interval_menit) || 10)));
      const maxRep = Math.max(1, Math.min(60, Math.round(Number(payload.maks_ulang) || 20)));

      if (mode === 'SEKARANG') {
        if (mediaPath && !repeatFlag) {
          const resolved = resolveUploadPath(mediaPath);
          await sendWhatsAppImageToTarget(targetNomor, resolved, finalPesan);
          return {
            text: `✅ *Gambar & Pesan Terkirim ke Pasanganmu!*\n• Pesan: "${rawPesan}"`,
          };
        }
        const { triggerOutboundAlarmNow } = await import('./scheduler.js');
        await triggerOutboundAlarmNow(
          {
            target_nama: targetNama,
            target_nomor: targetNomor,
            pesan: finalPesan,
            repeat_until_ok: repeatFlag,
            interval_menit: interval,
            max_repeats: maxRep,
            media_path: mediaPath,
            created_by: senderPhone,
          },
          now
        );
        return {
          text:
            `✅ *${mediaPath ? 'Gambar & ' : ''}Pengingat Langsung Terkirim ${toOwner ? 'ke Pasanganmu' : ''}!*\n` +
            `• Pesan: "${rawPesan}"` +
            (repeatFlag ? `\n• Akan diulang tiap *${interval} menit* sampai dibalas *"ok"*.` : ''),
        };
      }

      if (!jam) {
        return {
          text: 'Jam pengingatnya belum jelas nih. Coba sebutkan waktunya ya, contoh: *"Ingetin aku 15 menit lagi..."* atau *"jam 07:00"*!',
        };
      }

      if (mode === 'SEKALI' && !tanggal) {
        tanggal = jam <= nowParts.timeStr ? shiftDateStr(nowParts.dateStr, 1) : nowParts.dateStr;
      }

      const saved = outboundAlarmRepo.create({
        target_nama: targetNama,
        target_nomor: targetNomor,
        pesan: finalPesan,
        mode,
        hari,
        tanggal,
        jam,
        repeat_until_ok: repeatFlag,
        interval_menit: interval,
        max_repeats: maxRep,
        media_path: mediaPath,
        created_by: senderPhone,
      });
      emitDataChange('outbound', 'whatsapp');

      const whenLabel =
        saved.mode === 'HARIAN'
          ? `Setiap Hari pukul ${saved.jam} WIB`
          : saved.mode === 'MINGGUAN'
            ? `Setiap ${saved.hari} pukul ${saved.jam} WIB`
            : `${saved.hari}, ${saved.tanggal} pukul ${saved.jam} WIB`;

      return {
        text:
          `✅ *Alarm ${toOwner ? 'untuk Pasanganmu' : 'Untukmu'} Dipasang!*\n` +
          `• Pesan: "${rawPesan}"\n` +
          `• Jadwal: ${whenLabel}\n` +
          `• Pengulangan: ${saved.repeat_until_ok ? `Tiap ${saved.interval_menit} menit sampai dibalas "ok"` : '1x pengingat'}` +
          (mediaPath ? '\n• Lampiran: Foto tersimpan' : ''),
      };
    }

    case 'VIP_CHAT':
    default: {
      const replyText =
        String(result?.reply || result?.reply_message || '').trim() ||
        'Halo! Ada yang bisa aku bantu? Ketik `/help` untuk lihat fitur ya.';
      return { text: replyText };
    }
  }
}

export async function handleVipMessageInput({
  msgKey,
  text = '',
  quotedText = '',
  mediaBuffer = null,
  mediaType = null,
  mimeType = null,
  fileName = null,
  now = new Date(),
}) {
  const vip = getVipProfile(msgKey);
  if (!vip) return null; // Strict Silent Drop

  const vipChatKey = `vip:${vip.phone}`;
  const nowMs = now.getTime();
  const recordVipTurn = (userText, assistantText) => {
    try {
      const uLine = quotedText
        ? `[Membalas: "${quotedText.slice(0, 180)}"] ${userText || '(media)'}`
        : userText || (mediaType ? `[${mediaType}]` : '');
      if (uLine.trim()) chatHistoryRepo.append(vipChatKey, 'user', uLine, { nowMs });
      if (assistantText && String(assistantText).trim()) {
        chatHistoryRepo.append(vipChatKey, 'assistant', assistantText, { nowMs: nowMs + 1 });
      }
    } catch {
      // ignore history errors
    }
  };

  // 1. Check active repeating alarm "ok" reply FIRST when no media attached
  if (!mediaType && text) {
    const okOutcome = handleTargetOkReply(msgKey, text, now);
    if (okOutcome) {
      recordVipTurn(text, okOutcome.targetReply);
      return {
        text: okOutcome.targetReply,
        notifyOwner: okOutcome.notifyOwner,
        ownerReport: okOutcome.ownerReport,
        targetNama: okOutcome.targetNama,
        targetPhone: okOutcome.targetPhone,
      };
    }
  }

  // 2. Sandboxed VIP slash commands (0ms)
  if (String(text || '').trim().startsWith('/')) {
    const slashOut = await handleVipSlashCommand({
      text,
      senderPhone: vip.phone,
      senderName: vip.nama,
      mediaBuffer,
      mediaType,
      mimeType,
      fileName,
      now,
    });
    if (slashOut?.text && !/^\/(?:reset|clear)\b/i.test(String(text).trim())) {
      recordVipTurn(text, slashOut.text);
    }
    return slashOut;
  }

  // 3. Sandboxed VIP fast-path + AI with isolated chat history & quoted context (Zero access to owner DB!)
  const chatHistory = chatHistoryRepo.getRecent(vipChatKey, { limit: 12, nowMs });
  const analysis = await analyzeVipMessage({
    text,
    mediaBuffer,
    mimeType,
    fileName,
    senderName: vip.nama,
    quotedText,
    chatHistory,
    now,
  });

  const outcome = await executeVipIntent({
    result: analysis,
    rawText: analysis.transcript || text,
    senderPhone: vip.phone,
    senderName: vip.nama,
    mediaBuffer,
    mediaType,
    mimeType,
    fileName,
    now,
  });
  recordVipTurn(analysis.transcript || text, outcome?.text || '');
  return outcome;
}

async function processVipMessage(rawMsg) {
  const extracted = extractMessagePayload(rawMsg);
  if (!extracted) return;

  const activeSock = getEffectiveSocketSession().session.sock;
  if (!activeSock) return;
  const replyJid = rawMsg.key.remoteJid;
  let mediaBuffer = null;

  try {
    if (extracted.mediaType) {
      const unwrappedForDownload = {
        ...rawMsg,
        message: extracted.content,
      };
      mediaBuffer = await downloadMediaMessage(
        unwrappedForDownload,
        'buffer',
        {},
        {
          logger: baileysLogger,
          reuploadRequest: activeSock.updateMediaMessage,
        }
      );
    }

    const outcome = await handleVipMessageInput({
      msgKey: rawMsg.key,
      text: extracted.text,
      quotedText: extracted.quotedText,
      mediaBuffer,
      mediaType: extracted.mediaType,
      mimeType: extracted.mimeType,
      fileName: extracted.fileName,
    });
    if (!outcome) return;

    if (outcome.imagePath) {
      const imgBuf = fs.readFileSync(outcome.imagePath);
      await activeSock.sendMessage(
        replyJid,
        { image: imgBuf, caption: outcome.text || '' },
        { quoted: rawMsg }
      );
    } else if (outcome.text) {
      await activeSock.sendMessage(replyJid, { text: outcome.text }, { quoted: rawMsg });
    }

    if (outcome.notifyOwner && outcome.ownerReport) {
      await sendDualNotification(
        `✅ Konfirmasi Alarm: ${outcome.targetNama || 'VIP'}`,
        outcome.ownerReport,
        '/#jadwal',
        { recordForSnooze: false, tag: `outbound-ack-${outcome.targetPhone || 'vip'}-${Date.now()}` }
      ).catch(() => {});
    }
  } catch (err) {
    console.error('[WhatsApp-VIP] Error handling VIP message:', err);
    try {
      await activeSock.sendMessage(
        replyJid,
        { text: `⚠️ Maaf ya, terjadi kendala saat memproses pesanmu: ${err?.message || 'Kesalahan internal'}` },
        { quoted: rawMsg }
      );
    } catch {
      // ignore
    }
  }
}

/**
 * 0ms instant acknowledgment for repeating presensi reminders when user replies "ok".
 * Only intercepts when at least one pending presensi loop is active.
 */
export function tryAcknowledgePendingPresensi(text, now = new Date()) {
  const clean = String(text || '').trim();
  if (!clean || !PRESENSI_OK_RE.test(clean)) return null;

  const active = presensiPendingRepo.listActive();
  if (!active.length) return null;

  const acked = presensiPendingRepo.acknowledgeAll(getWibParts(now).dateTimeStr);
  emitDataChange('jadwal', 'whatsapp');

  const names = acked.map((a) => `*${a.nama}* (${a.jam_awal} WIB)`).join(', ');
  return {
    text: `✅ *Presensi Dikonfirmasi!*\nPengingat berulang untuk ${names} sudah dihentikan. Semangat kuliahnya!`,
  };
}

/**
 * 0ms instant acknowledgment when the Owner replies "ok" to a repeating alarm sent TO the owner by a VIP partner.
 */
export function tryAcknowledgeOwnerOutboundPending(text, now = new Date()) {
  const clean = String(text || '').trim();
  if (!clean || (!PRESENSI_OK_RE.test(clean) && !TARGET_OK_RE.test(clean))) return null;

  const ownerNum = getOwnerNumber();
  if (!ownerNum) return null;

  const active = outboundPendingRepo.listActiveByPhone(ownerNum);
  if (!active.length) return null;

  const nowParts = getWibParts(now);
  const acked = outboundPendingRepo.acknowledgeByPhone(ownerNum, nowParts.dateTimeStr, 'OWNER');
  if (!acked.length) return null;

  emitDataChange('outbound', 'whatsapp');

  const byCreator = new Map();
  for (const row of acked) {
    if (row.created_by && row.created_by !== 'OWNER' && row.created_by !== ownerNum) {
      const list = byCreator.get(row.created_by) || [];
      list.push(row.pesan);
      byCreator.set(row.created_by, list);
    }
  }

  const notifyCreators = [...byCreator.entries()].map(([phone, msgs]) => ({
    phone,
    text:
      `✅ *Pasanganmu Sudah Membalas "ok"!*\n` +
      `Pengingat berulang (${msgs.map((m) => `"${m.replace(/^💌\s*\*Dari [^:*]+:\*\s*\n?/i, '').trim()}"`).join(', ')}) sudah dihentikan otomatis (${nowParts.timeStr} WIB).`,
  }));

  return {
    text: `✅ *Pengingat Dikonfirmasi!*\n${acked.length} pengingat berulang yang dikirim ke nomormu sudah dihentikan.`,
    notifyCreators,
  };
}

const LAST_OWNER_IMAGE_TTL_MS = 10 * 60 * 1000;
const lastOwnerImageByUser = new Map();

export function cacheRecentOwnerImage(userId, { buffer, mimeType, fileName }) {
  if (!buffer) return;
  const uid = Math.max(1, Math.round(Number(userId) || 1));
  lastOwnerImageByUser.set(uid, {
    buffer,
    mimeType: mimeType || 'image/jpeg',
    fileName: fileName || 'image.jpg',
    at: Date.now(),
  });
}

export function getRecentOwnerImage(userId = getCurrentUserId(), nowMs = Date.now()) {
  const uid = Math.max(1, Math.round(Number(userId) || 1));
  const entry = lastOwnerImageByUser.get(uid);
  if (!entry) return null;
  if (nowMs - entry.at > LAST_OWNER_IMAGE_TTL_MS) {
    lastOwnerImageByUser.delete(uid);
    return null;
  }
  return entry;
}

export function isShortMediaForwardText(text = '') {
  const clean = String(text || '').trim();
  if (!clean || clean.startsWith('/')) return false;
  if (/\b(alarm|pengingat|ingetin|ingatkan|bangunin|buatkan|bikin|generate)\b/i.test(clean)) return false;
  const m = clean.match(
    /^(?:tolong\s+)?(?:kirim(?:kan|in)?|teruskan|forward|send|kasih(?:in|kan)?)\s+(?:(?:foto|gambar|image|pic)\s+)?(?:(?:ini|itu|tadi|barusan|terakhir)\s+){0,2}(?:ke|untuk|buat)\s+([+\d][\d\-]{7,16}|[a-zA-Z][a-zA-Z0-9._-]{1,24})\b/i
  );
  if (!m) return false;
  const target = m[1].trim();
  return !/^(?:vault|quick|memori|catatan|kalender|dashboard|tugas|jadwal|keuangan|email|drive|wa|whatsapp|grup|group)$/i.test(
    target
  );
}

async function processAllowedMessage(rawMsg) {
  const extracted = extractMessagePayload(rawMsg);
  if (!extracted) return;

  const activeSock = getEffectiveSocketSession().session.sock;
  if (!activeSock) return;
  const replyJid = rawMsg.key.remoteJid;
  let mediaBuffer = null;
  let effectiveMediaType = extracted.mediaType;
  let effectiveMimeType = extracted.mimeType;
  let effectiveFileName = extracted.fileName;

  try {
    if (extracted.mediaType) {
      const unwrappedForDownload = {
        ...rawMsg,
        message: extracted.content,
      };
      mediaBuffer = await downloadMediaMessage(
        unwrappedForDownload,
        'buffer',
        {},
        {
          logger: baileysLogger,
          reuploadRequest: activeSock.updateMediaMessage,
        }
      );
      if (mediaBuffer && extracted.mediaType === 'image') {
        cacheRecentOwnerImage(getCurrentUserId(), {
          buffer: mediaBuffer,
          mimeType: extracted.mimeType,
          fileName: extracted.fileName,
        });
      }
    } else if (isShortMediaForwardText(extracted.text)) {
      const recentImg = getRecentOwnerImage(getCurrentUserId());
      if (recentImg) {
        mediaBuffer = recentImg.buffer;
        effectiveMediaType = 'image';
        effectiveMimeType = recentImg.mimeType;
        effectiveFileName = recentImg.fileName;
      }
    }

    // 0ms Slash Commands (bypass Gemini AI completely when message starts with `/`)
    let outcome = await handleSlashCommand({
      text: extracted.text,
      mediaBuffer,
      mediaType: effectiveMediaType,
      mimeType: effectiveMimeType,
      fileName: effectiveFileName,
    });

    if (outcome?.skipReply) {
      return;
    }

    // 0ms Instant "ok" acknowledgment for active repeating presensi reminders & VIP alarms targeting owner
    if (!outcome && !effectiveMediaType) {
      const presensiAck = tryAcknowledgePendingPresensi(extracted.text);
      const ownerOutAck = tryAcknowledgeOwnerOutboundPending(extracted.text);
      if (ownerOutAck?.notifyCreators?.length) {
        for (const c of ownerOutAck.notifyCreators) {
          sendWhatsAppToTarget(c.phone, c.text).catch((err) => {
            console.error('[WhatsApp] Failed notifying VIP creator of owner OK:', err?.message || err);
          });
        }
      }
      if (presensiAck && ownerOutAck) {
        outcome = { text: `${presensiAck.text}\n\n${ownerOutAck.text}` };
      } else if (presensiAck) {
        outcome = presensiAck;
      } else if (ownerOutAck) {
        outcome = { text: ownerOutAck.text };
      }
    }

    if (!outcome) {
      const ownerHistory = chatHistoryRepo.getRecent('owner', { limit: 12 });
      const analysis = await analyzeMessage({
        text: extracted.text,
        mediaBuffer,
        mimeType: effectiveMimeType,
        fileName: effectiveFileName,
        lastReminder: getLastReminder(),
        quotedText: extracted.quotedText,
        chatHistory: ownerHistory,
      });

      outcome = await executeIntent({
        result: analysis,
        rawText: extracted.text,
        mediaBuffer,
        mediaType: effectiveMediaType,
        mimeType: effectiveMimeType,
        fileName: effectiveFileName,
      });
    }

    try {
      const ownerInputLine = extracted.quotedText
        ? `[Membalas: "${extracted.quotedText.slice(0, 180)}"] ${extracted.text || '(media)'}`
        : extracted.text || (extracted.mediaType ? `[${extracted.mediaType}]` : '');
      if (ownerInputLine.trim()) chatHistoryRepo.append('owner', 'user', ownerInputLine);
      if (outcome?.text) chatHistoryRepo.append('owner', 'assistant', outcome.text);
    } catch {
      // ignore history errors
    }

    if (outcome.documentPath) {
      const docBuf = fs.readFileSync(outcome.documentPath);
      await activeSock.sendMessage(
        replyJid,
        {
          document: docBuf,
          fileName: outcome.documentName,
          mimetype: outcome.documentMime,
          caption: outcome.text,
        },
        { quoted: rawMsg }
      );
    } else if (outcome.imagePath) {
      const imgBuf = fs.readFileSync(outcome.imagePath);
      await activeSock.sendMessage(
        replyJid,
        {
          image: imgBuf,
          caption: outcome.text,
        },
        { quoted: rawMsg }
      );
    } else if (outcome.text) {
      await activeSock.sendMessage(replyJid, { text: outcome.text }, { quoted: rawMsg });
    }
  } catch (err) {
    console.error('[WhatsApp] Error handling message:', err);
    let readableError = err?.message || 'Kesalahan internal';
    try {
      const parsedErr = JSON.parse(readableError);
      if (parsedErr?.error?.message) readableError = parsedErr.error.message;
    } catch {
      // keep plain message
    }
    try {
      await activeSock.sendMessage(
        replyJid,
        {
          text: `⚠️ Maaf, terjadi kendala saat memproses pesanmu: ${readableError}`,
        },
        { quoted: rawMsg }
      );
    } catch {
      // ignore send failure
    }
  }
}

async function resolveLatestWaVersion() {
  try {
    const live = await fetchLatestWaWebVersion({});
    if (Array.isArray(live?.version) && live.version.length === 3 && live.isLatest !== false) {
      return live.version;
    }
  } catch (err) {
    console.warn('[WhatsApp] fetchLatestWaWebVersion gagal, mencoba fallback:', err?.message || err);
  }
  try {
    const fallback = await fetchLatestBaileysVersion();
    if (Array.isArray(fallback?.version) && fallback.version.length === 3) {
      return fallback.version;
    }
  } catch {
    // fallback to Baileys default
  }
  return undefined;
}

/**
 * Deterministic multi-tenant incoming message router.
 * On Admin session (#1), hosts Admin #1 plus all Admin-approved SHARED_APPROVED accounts
 * (including each shared user's own VIP guests and outbound "ok" targets) with strict physical DB isolation.
 */
export function resolveIncomingRouteOnSession(sessionUserId, msgKey, text = '') {
  const uid = Math.max(1, Math.round(Number(sessionUserId) || 1));
  if (!msgKey || msgKey.fromMe !== false) {
    return { role: 'DROP', targetUserId: null };
  }

  // Standalone non-admin session: strict single-tenant routing
  if (uid > 1) {
    if (runWithUserContext(uid, () => isAllowedSender(msgKey))) {
      return { role: 'OWNER', targetUserId: uid };
    }
    if (runWithUserContext(uid, () => isVipSender(msgKey))) {
      return { role: 'VIP', targetUserId: uid };
    }
    const senderPhone = extractSenderPhone(msgKey);
    if (
      senderPhone &&
      runWithUserContext(uid, () => outboundPendingRepo.listActiveByPhone(senderPhone).length > 0)
    ) {
      return { role: 'TARGET_OK', targetUserId: uid };
    }
    return { role: 'DROP', targetUserId: null };
  }

  // Admin primary session (#1)
  // Priority 1: Admin #1 Owner
  if (runWithUserContext(1, () => isAllowedSender(msgKey))) {
    return { role: 'OWNER', targetUserId: 1 };
  }

  const senderPhone = extractSenderPhone(msgKey);
  if (!senderPhone) {
    return { role: 'DROP', targetUserId: null };
  }

  // Priority 2: Approved Shared-WA Account Owner (isolated DB per user)
  const sharedOwner = userRepo.findSharedWaOwnerByPhone(senderPhone);
  if (sharedOwner) {
    const cleanText = String(text || '').trim();
    if (cleanText && TARGET_OK_RE.test(cleanText)) {
      const hasOwnPending = runWithUserContext(
        sharedOwner.id,
        () =>
          presensiPendingRepo.listActive().length > 0 ||
          outboundPendingRepo.listActiveByPhone(senderPhone).length > 0
      );
      if (!hasOwnPending) {
        if (runWithUserContext(1, () => outboundPendingRepo.listActiveByPhone(senderPhone).length > 0)) {
          return { role: 'TARGET_OK', targetUserId: 1 };
        }
        for (const other of userRepo.listSharedWaApproved()) {
          if (other.id === sharedOwner.id) continue;
          if (runWithUserContext(other.id, () => outboundPendingRepo.listActiveByPhone(senderPhone).length > 0)) {
            return { role: 'TARGET_OK', targetUserId: other.id };
          }
        }
      }
    }
    return { role: 'OWNER', targetUserId: sharedOwner.id };
  }

  // Priority 3: Admin #1's own VIP Guest
  if (runWithUserContext(1, () => isVipSender(msgKey))) {
    return { role: 'VIP', targetUserId: 1 };
  }

  const approvedSharedUsers = userRepo.listSharedWaApproved();

  // Priority 4: Approved Shared-WA Account's VIP Guest (isolated DB per shared owner)
  for (const su of approvedSharedUsers) {
    if (runWithUserContext(su.id, () => isVipSender(msgKey))) {
      return { role: 'VIP', targetUserId: su.id };
    }
  }

  // Priority 5: Active Outbound Alarm "ok" Target (Admin #1 first, then approved shared accounts)
  if (runWithUserContext(1, () => outboundPendingRepo.listActiveByPhone(senderPhone).length > 0)) {
    return { role: 'TARGET_OK', targetUserId: 1 };
  }
  for (const su of approvedSharedUsers) {
    if (runWithUserContext(su.id, () => outboundPendingRepo.listActiveByPhone(senderPhone).length > 0)) {
      return { role: 'TARGET_OK', targetUserId: su.id };
    }
  }

  return { role: 'DROP', targetUserId: null };
}

export async function initWhatsApp({ userId = getCurrentUserId(), resetBackoff = false } = {}) {
  const uid = Math.max(1, Math.round(Number(userId) || 1));
  const user = userRepo.getById(uid);
  if (!user || !user.is_active) return;

  // Shared-WA users never spawn a separate Baileys socket (they share Admin #1's socket once approved)
  const waMode = userRepo.getWaMode(uid);
  if (uid > 1 && (waMode === 'SHARED_APPROVED' || waMode === 'SHARED_PENDING')) {
    return;
  }

  const s = getSession(uid);
  if (s.isInitializing) return;
  s.isInitializing = true;

  if (resetBackoff) {
    s.reconnectAttempts = 0;
  }

  if (s.reconnectTimer) {
    clearTimeout(s.reconnectTimer);
    s.reconnectTimer = null;
  }

  // Safely close any previous socket instance for this user
  if (s.sock) {
    try {
      s.sock.end(undefined);
    } catch {
      // ignore
    }
    s.sock = null;
  }

  const authDir = getUserAuthDir(uid);

  try {
    s.waState.status = 'connecting';
    s.waState.lastError = null;
    fs.mkdirSync(authDir, { recursive: true });

    const { state, saveCreds } = await useMultiFileAuthState(authDir);
    const version = await resolveLatestWaVersion();
    if (version) {
      console.log(`[WhatsApp #${uid}] Menggunakan versi WA Web: ${version.join('.')}`);
    }

    const currentSock = makeWASocket({
      version,
      auth: state,
      logger: baileysLogger,
      browser: Browsers.macOS('Chrome'),
      markOnlineOnConnect: false,
      syncFullHistory: false,
    });
    s.sock = currentSock;

    registerWhatsAppSender(sendTextToOwner);
    registerTargetWhatsAppSender(sendTextToNumber);
    registerTargetWhatsAppImageSender(sendImageToNumber);

    currentSock.ev.on('creds.update', saveCreds);

    currentSock.ev.on('connection.update', async (update) => {
      if (currentSock !== s.sock) return; // ignore events from superseded sockets
      const { connection, lastDisconnect, qr } = update;

      if (qr) {
        s.reconnectAttempts = 0;
        s.waState.status = 'qr';
        s.waState.lastError = null;
        try {
          s.waState.qrCodeDataUrl = await QRCode.toDataURL(qr, {
            width: 300,
            margin: 2,
          });
        } catch (err) {
          console.error(`[WhatsApp #${uid}] Failed to encode QR DataURL:`, err.message);
        }
        console.log(`[WhatsApp #${uid}] QR Code siap discan melalui Web Dashboard.`);
        emitDataChange('status', 'system', { userId: uid });
      }

      if (connection === 'open') {
        s.reconnectAttempts = 0;
        s.waState.status = 'connected';
        s.waState.qrCodeDataUrl = null;
        s.waState.lastError = null;
        s.waState.lastConnectedAt = getWibParts().display;
        s.waState.connectedPhone = currentSock.user?.id ? currentSock.user.id.split(':')[0] : null;
        console.log(`[WhatsApp #${uid}] Terhubung sebagai ${s.waState.connectedPhone || 'bot'}`);
        emitDataChange('status', 'system', { userId: uid });
        if (uid === 1) {
          for (const su of userRepo.listSharedWaApproved()) {
            emitDataChange('status', 'system', { userId: su.id });
          }
        }
      }

      if (connection === 'close') {
        const statusCode =
          lastDisconnect?.error?.output?.statusCode ||
          lastDisconnect?.error?.statusCode;
        const loggedOut = statusCode === DisconnectReason.loggedOut || statusCode === 401;

        s.waState.status = 'disconnected';
        s.waState.qrCodeDataUrl = null;
        s.waState.connectedPhone = null;
        s.waState.lastError = loggedOut
          ? 'Sesi WhatsApp logout. Silakan scan ulang QR Code.'
          : lastDisconnect?.error?.message || `Koneksi terputus (kode ${statusCode || 'unknown'})`;
        emitDataChange('status', 'system', { userId: uid });
        if (uid === 1) {
          for (const su of userRepo.listSharedWaApproved()) {
            emitDataChange('status', 'system', { userId: su.id });
          }
        }

        const latestUser = userRepo.getById(uid);
        if (!latestUser || !latestUser.is_active) {
          return;
        }

        if (loggedOut) {
          console.warn(`[WhatsApp #${uid}] Session logged out (kode ${statusCode}). Clearing auth folder...`);
          try {
            fs.rmSync(authDir, { recursive: true, force: true });
          } catch {
            // ignore
          }
          s.reconnectAttempts = 0;
          if (uid === 1) {
            s.reconnectTimer = setTimeout(() => {
              initWhatsApp({ userId: uid }).catch(() => {});
            }, 2500);
          }
        } else {
          s.reconnectAttempts += 1;
          const delayMs = Math.min(30000, 2000 * Math.pow(1.5, s.reconnectAttempts - 1));
          console.log(
            `[WhatsApp #${uid}] Koneksi terputus (kode ${statusCode || 'unknown'}): ${s.waState.lastError}. Reconnecting in ${Math.round(delayMs / 1000)}s...`
          );
          s.reconnectTimer = setTimeout(() => {
            initWhatsApp({ userId: uid }).catch(() => {});
          }, delayMs);
        }
      }
    });

    currentSock.ev.on('messages.upsert', async (upsert) => {
      if (currentSock !== s.sock) return;
      if (upsert.type !== 'notify') return;

      for (const msg of upsert.messages || []) {
        if (!msg.message) continue;

        const preview = extractMessagePayload(msg);
        const route = resolveIncomingRouteOnSession(uid, msg.key, preview?.text || '');
        if (!route || route.role === 'DROP' || !route.targetUserId) {
          continue; // Strict Silent Drop
        }

        const targetUid = route.targetUserId;
        runWithUserContext(targetUid, () => {
          if (route.role === 'OWNER') {
            processAllowedMessage(msg).catch((err) => {
              console.error(`[WhatsApp #${targetUid}] Uncaught message handler error:`, err);
            });
            return;
          }
          if (route.role === 'VIP') {
            processVipMessage(msg).catch((err) => {
              console.error(`[WhatsApp-VIP #${targetUid}] Uncaught VIP handler error:`, err);
            });
            return;
          }
          if (route.role === 'TARGET_OK') {
            processTargetOkMessage(msg).catch((err) => {
              console.error(`[WhatsApp #${targetUid}] Uncaught target ok handler error:`, err);
            });
          }
        });
      }
    });
  } catch (err) {
    s.waState.status = 'disconnected';
    s.waState.lastError = err.message;
    console.error(`[WhatsApp #${uid}] Initialization failed:`, err.message);
    s.reconnectTimer = setTimeout(() => {
      initWhatsApp({ userId: uid }).catch(() => {});
    }, 10000);
  } finally {
    s.isInitializing = false;
  }
}

export async function stopWhatsAppSession(userId = getCurrentUserId(), { clearAuth = false } = {}) {
  const uid = Math.max(1, Math.round(Number(userId) || 1));
  const s = getSession(uid);
  if (s.reconnectTimer) {
    clearTimeout(s.reconnectTimer);
    s.reconnectTimer = null;
  }
  try {
    if (s.sock) {
      if (clearAuth) {
        await s.sock.logout().catch(() => {});
      }
      s.sock.end(undefined);
    }
  } catch {
    // ignore
  }
  s.sock = null;
  s.reconnectAttempts = 0;
  s.waState.status = 'disconnected';
  s.waState.qrCodeDataUrl = null;
  s.waState.connectedPhone = null;
  s.waState.lastError = null;
  if (clearAuth) {
    try {
      fs.rmSync(getUserAuthDir(uid), { recursive: true, force: true });
    } catch {
      // ignore
    }
  }
}

export async function logoutWhatsApp(userId = getCurrentUserId()) {
  const uid = Math.max(1, Math.round(Number(userId) || 1));
  await stopWhatsAppSession(uid, { clearAuth: true });
  setTimeout(() => {
    initWhatsApp({ userId: uid, resetBackoff: true }).catch(() => {});
  }, 1000);
}

/**
 * Boot primary Admin WhatsApp session plus any active secondary user who has already linked creds.json.
 * Users who have not scanned QR yet stay lazy (0 MB RAM) until they click Reconnect/Scan QR in Dashboard.
 */
export async function initAllWhatsAppSessions() {
  const activeUsers = userRepo.listActive();
  let delayMs = 0;
  for (const user of activeUsers) {
    const waMode = userRepo.getWaMode(user.id);
    if (user.id > 1 && (waMode === 'SHARED_APPROVED' || waMode === 'SHARED_PENDING')) {
      continue; // Uses Admin #1's WhatsApp session (0 MB extra RAM)
    }
    const authDir = getUserAuthDir(user.id);
    const hasSavedCreds = fs.existsSync(path.join(authDir, 'creds.json'));
    if (user.id === 1 || hasSavedCreds) {
      const startDelay = delayMs;
      delayMs += 1500;
      setTimeout(() => {
        initWhatsApp({ userId: user.id }).catch((err) => {
          console.error(`[WhatsApp #${user.id}] Startup init error:`, err?.message || err);
        });
      }, startDelay);
    }
  }
}
