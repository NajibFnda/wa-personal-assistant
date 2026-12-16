import fs from 'node:fs';
import path from 'node:path';
import {
  auditRepo,
  catatanRepo,
  contactRepo,
  extractScheduleUrl,
  focusRepo,
  getActiveUploadsDir,
  habitRepo,
  inferIsPresensi,
  inferRingLoud,
  jadwalRepo,
  memoriRepo,
  normalizeCategory,
  normalizeIncomeCategory,
  normalizeOutboundMode,
  normalizeRecurrence,
  normalizeScheduleLink,
  normalizeWaPhone,
  outboundAlarmRepo,
  outboundPendingRepo,
  pengeluaranRepo,
  presensiPendingRepo,
  reminderRepo,
  resolveUploadPath,
  settingsRepo,
  tugasRepo,
  vaultRepo,
  wishlistRepo,
} from '../config/db.js';
import {
  BULAN_ID,
  addMinutesWib,
  formatCountdown,
  formatRupiah,
  getHariFromDateStr,
  getWibParts,
  HARI_ID,
  normalizeDateStr,
  normalizeDeadline,
  normalizeHari,
  normalizeJam,
  parseFlexibleBirthDate,
  parseIndonesianNominal,
  shiftDateStr,
} from '../utils/time.js';
import { userRepo } from '../config/masterDb.js';
import { getCurrentUserId } from '../config/userContext.js';
import { checkBudgetThresholds } from './budget.js';
import { emitDataChange } from './events.js';
import { generateAiImage, generateMonthlyPartnerRecap, generatePartnerRecommendation } from './gemini.js';
import { getLastReminder, sendRingTestNotification, sendWhatsAppImageToTarget } from './notifier.js';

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

function isImagePath(filePath) {
  const ext = path.extname(String(filePath || '')).toLowerCase();
  return ['.jpg', '.jpeg', '.png', '.webp', '.gif'].includes(ext);
}

function saveMediaFile(targetDir, relPrefix, buffer, mimeType, preferredName = '') {
  const ext = extensionFromMime(mimeType, preferredName);
  const base = preferredName
    ? path
        .basename(preferredName, path.extname(preferredName))
        .replace(/[^a-zA-Z0-9_-]+/g, '_')
        .slice(0, 40)
    : 'media';
  const finalName = `${Date.now()}-${base || 'file'}${ext}`;
  const fullPath = path.join(targetDir, finalName);
  fs.writeFileSync(fullPath, buffer);
  return `${relPrefix}/${finalName}`;
}

function stripOuterQuotes(str) {
  return String(str || '')
    .trim()
    .replace(/^["“'‘]+|["”'’]+$/g, '')
    .trim();
}

function parsePipe(str) {
  const idx = str.indexOf('|');
  if (idx === -1) return [str.trim(), ''];
  return [str.slice(0, idx).trim(), str.slice(idx + 1).trim()];
}

function formatBirthDateIndo(dateStr) {
  const norm = parseFlexibleBirthDate(dateStr);
  if (!norm) return dateStr || '';
  const [y, m, d] = norm.split('-').map(Number);
  return `${d} ${BULAN_ID[m - 1] || m} ${y}`;
}

export function formatContactCard(c, { heading = '📇 *Profil Kontak*' } = {}) {
  const displayName = c.nama_lengkap || c.nama;
  const lines = [heading];
  lines.push(`• Nama Lengkap: *${displayName}*`);
  if (c.nama_lengkap && c.nama && c.nama_lengkap.toLowerCase() !== c.nama.toLowerCase()) {
    lines.push(`• Panggilan / Alias: *${c.nama}*`);
  }
  if (c.relasi) lines.push(`• Relasi: ${c.relasi}`);
  if (c.nik) lines.push(`• NIK: \`${c.nik}\``);
  if (c.tanggal_lahir) {
    const ageNote = c.umur !== null && c.umur !== undefined ? ` (${c.umur} tahun)` : '';
    const cdNote =
      c.birthday_days_until === 0
        ? ' — *Ultah HARI INI!*'
        : c.birthday_days_until !== null && c.birthday_days_until !== undefined
          ? ` _(H-${c.birthday_days_until} ultah${c.birthday_turning_age ? ` ke-${c.birthday_turning_age}` : ''})_`
          : '';
    lines.push(`• Tanggal Lahir: ${formatBirthDateIndo(c.tanggal_lahir)}${ageNote}${cdNote}`);
  } else if (c.umur !== null && c.umur !== undefined) {
    lines.push(`• Umur: ${c.umur} tahun`);
  }
  if (c.nomor) {
    lines.push(`• Nomor WA: \`${c.nomor}\`${Number(c.can_use_bot) === 1 ? ' *[VIP Bot]*' : ''}`);
  }
  if (c.alamat) lines.push(`• Alamat: ${c.alamat}`);
  if (c.catatan) lines.push(`• Catatan: _${c.catatan}_`);
  if (c.foto_path) lines.push('• Foto Profil: Tersimpan');
  return lines.join('\n');
}

const ALARM_DELETE_STOPWORDS = new Set([
  'yang',
  'di',
  'pada',
  'pukul',
  'jam',
  'pkl',
  'hari',
  'tanggal',
  'tgl',
  'untuk',
  'buat',
  'ke',
  'ku',
  'aku',
  'saya',
  'gw',
  'gue',
  'dong',
  'ya',
  'yah',
  'tolong',
  'alarm',
  'jadwal',
  'pengingat',
  'reminder',
  'cepat',
  'pribadi',
  'biasa',
  'keras',
  'rutin',
  'sekali',
  'jalan',
  'orang',
  'nomor',
  'lain',
  'kirim',
  'pesan',
  'pesannya',
  'bernama',
  'namanya',
  'judul',
  'judulnya',
  'tentang',
  'soal',
  'itu',
  'ini',
  'nya',
  'wib',
]);

function formatJadwalLabel(j) {
  const when = j.is_rutin
    ? `${j.hari === 'Setiap Hari' ? 'Setiap Hari' : `Tiap ${j.hari}`} ${j.jam} WIB`
    : `${j.hari}, ${j.tanggal} ${j.jam} WIB`;
  return `\`#${j.id}\` — *${j.nama}* _(${when})_`;
}

function formatReminderLabel(r) {
  return `\`#${r.id}\` — *${r.pesan}* _(${r.trigger_at} WIB)_`;
}

function formatOutboundLabel(a) {
  const when =
    a.mode === 'HARIAN'
      ? `Setiap Hari ${a.jam}`
      : a.mode === 'MINGGUAN'
        ? `Tiap ${a.hari} ${a.jam}`
        : `${a.tanggal} ${a.jam}`;
  return `\`#${a.id}\` — *${a.target_nama}* (${when} WIB) — "${a.pesan}"`;
}

function extractClockFromDeleteQuery(str) {
  const text = String(str || '');
  const halfMatch = text.match(
    /(?:(pagi|siang|sore|malam|malem|subuh|dini\s+hari)\s+(?:ini\s+)?)?\b(?:(?:jam|pukul|pkl)\s+)?setengah\s+(\d{1,2})(?:\s*(pagi|siang|sore|malam|malem|subuh|dini\s+hari|wib))?\b/i
  );
  if (halfMatch) {
    let rawH = Number(halfMatch[2]);
    let period = (halfMatch[3] || halfMatch[1] || '').toLowerCase().trim();
    if (period === 'wib') period = '';
    if (period === 'malem') period = 'malam';
    if (period === 'subuh') period = 'pagi';
    if (Number.isInteger(rawH) && rawH >= 1 && rawH <= 24) {
      let hour = rawH - 1;
      if (period === 'siang' && hour >= 0 && hour <= 5) hour = hour === 0 ? 12 : hour + 12;
      else if (period === 'sore' && hour >= 1 && hour <= 7) hour += 12;
      else if (period === 'malam') hour = hour === 12 ? 0 : hour <= 11 ? hour + 12 : hour;
      else if ((period === 'pagi' || period === 'dini hari') && hour === 12) hour = 0;
      if (hour >= 0 && hour <= 23) {
        return {
          jam: `${String(hour).padStart(2, '0')}:30`,
          matched: halfMatch[0],
        };
      }
    }
  }

  const withPrefix = text.match(
    /(?:(pagi|siang|sore|malam|malem|subuh|dini\s+hari)\s+(?:ini\s+)?)?\b(?:jam|pukul|pkl)\s*(\d{1,2})(?:[:.](\d{2}))?(?:\s*(pagi|siang|sore|malam|malem|subuh|dini\s+hari|wib))?\b/i
  );
  if (withPrefix) {
    let hour = Number(withPrefix[2]);
    const min = withPrefix[3] !== undefined ? Number(withPrefix[3]) : 0;
    let period = (withPrefix[4] || withPrefix[1] || '').toLowerCase().trim();
    if (period === 'wib') period = '';
    if (period === 'malem') period = 'malam';
    if (period === 'subuh') period = 'pagi';
    if (Number.isInteger(hour) && hour >= 0 && hour <= 23 && Number.isInteger(min) && min >= 0 && min <= 59) {
      if (period === 'siang' && hour >= 1 && hour <= 5) hour += 12;
      else if (period === 'sore' && hour >= 1 && hour <= 7) hour += 12;
      else if (period === 'malam') hour = hour === 12 ? 0 : hour <= 11 ? hour + 12 : hour;
      else if ((period === 'pagi' || period === 'dini hari') && hour === 12) hour = 0;
      return {
        jam: `${String(hour).padStart(2, '0')}:${String(min).padStart(2, '0')}`,
        matched: withPrefix[0],
      };
    }
  }

  const bareClock = text.match(
    /\b(\d{1,2})[:.](\d{2})(?:\s*(pagi|siang|sore|malam|malem|subuh|dini\s+hari|wib))?\b/i
  );
  if (bareClock) {
    let hour = Number(bareClock[1]);
    const min = Number(bareClock[2]);
    let period = (bareClock[3] || '').toLowerCase().trim();
    if (period === 'wib') period = '';
    if (period === 'malem') period = 'malam';
    if (period === 'subuh') period = 'pagi';
    if (Number.isInteger(hour) && hour >= 0 && hour <= 23 && Number.isInteger(min) && min >= 0 && min <= 59) {
      if (period === 'siang' && hour >= 1 && hour <= 5) hour += 12;
      else if (period === 'sore' && hour >= 1 && hour <= 7) hour += 12;
      else if (period === 'malam') hour = hour === 12 ? 0 : hour <= 11 ? hour + 12 : hour;
      else if ((period === 'pagi' || period === 'dini hari') && hour === 12) hour = 0;
      return {
        jam: `${String(hour).padStart(2, '0')}:${String(min).padStart(2, '0')}`,
        matched: bareClock[0],
      };
    }
  }
  return null;
}

function normalizeSearchStr(str) {
  return String(str || '')
    .toLowerCase()
    .replace(/["“”'‘’!?(),;]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function tokenizeDeleteKeyword(str) {
  const cleaned = normalizeSearchStr(str);
  if (!cleaned) return [];
  const rawTokens = cleaned.split(/\s+/).filter(Boolean);
  const meaningful = rawTokens.filter((t) => !ALARM_DELETE_STOPWORDS.has(t));
  return meaningful;
}

const JADWAL_PREFIX_WORDS = new Set(['presensi', 'absen', 'absensi', 'kuliah', 'kelas', 'matkul', 'mata', 'praktikum', 'jadwal', 'alarm']);
const JADWAL_ACRONYM_SKIP_WORDS = new Set(['dan', 'di', 'ke', 'dari', 'pada', 'untuk', 'yang', 'atau', 'of', 'and', 'for', 'in', 'to']);

function getJadwalAcronyms(nama) {
  const words = normalizeSearchStr(nama)
    .split(/\s+/)
    .filter((w) => /^[a-z0-9]+$/.test(w));
  const out = new Set();
  if (words.length >= 2) {
    out.add(words.map((w) => w[0]).join(''));
    const noConn = words.filter((w) => !JADWAL_ACRONYM_SKIP_WORDS.has(w));
    if (noConn.length >= 2) out.add(noConn.map((w) => w[0]).join(''));
  }
  const stripped = [...words];
  while (stripped.length > 1 && JADWAL_PREFIX_WORDS.has(stripped[0])) {
    stripped.shift();
  }
  if (stripped.length >= 2) {
    out.add(stripped.map((w) => w[0]).join(''));
    const noConn = stripped.filter((w) => !JADWAL_ACRONYM_SKIP_WORDS.has(w));
    if (noConn.length >= 2) out.add(noConn.map((w) => w[0]).join(''));
  }
  return out;
}

function matchesSingleJadwalPhrase(jadwal, tokens) {
  if (!tokens.length) return true;
  const specificTokens = tokens.filter((t) => !JADWAL_PREFIX_WORDS.has(t));
  const activeTokens = specificTokens.length > 0 ? specificTokens : tokens;
  const hay = normalizeSearchStr(`${jadwal.nama} ${jadwal.hari || ''} ${jadwal.tanggal || ''} ${jadwal.jam}`);
  const hayWords = hay.split(/\s+/).filter(Boolean);
  const acronyms = getJadwalAcronyms(jadwal.nama);

  if (activeTokens.every((t) => hay.includes(t) || (t.length >= 2 && acronyms.has(t)))) {
    return true;
  }

  // Reverse acronym match: query is full course name ("Manajemen Proyek Teknologi Informasi"), schedule is "MPTI"
  if (activeTokens.length >= 2) {
    const queryAcronym = activeTokens.map((w) => w[0]).join('');
    const queryAcronymNoConn = activeTokens
      .filter((w) => !JADWAL_ACRONYM_SKIP_WORDS.has(w))
      .map((w) => w[0])
      .join('');
    if (
      (queryAcronym.length >= 2 && hayWords.includes(queryAcronym)) ||
      (queryAcronymNoConn.length >= 2 && hayWords.includes(queryAcronymNoConn))
    ) {
      return true;
    }
  }
  return false;
}

function matchesJadwalQueryTokens(jadwal, rawQueryText, fallbackTokens = []) {
  const raw = String(rawQueryText || '').trim();
  if (raw && /\b(?:atau|or)\b/i.test(raw)) {
    const alts = raw
      .split(/\s+\b(?:atau|or)\b\s+/i)
      .map((part) => tokenizeDeleteKeyword(part))
      .filter((toks) => toks.length > 0);
    if (alts.length > 0) {
      return alts.some((toks) => matchesSingleJadwalPhrase(jadwal, toks));
    }
  }
  return matchesSingleJadwalPhrase(jadwal, fallbackTokens);
}

function resolveDeleteContactFilter(rawTarget) {
  const raw = String(rawTarget || '').trim();
  if (!raw) return null;
  const saved = contactRepo.findByNameOrNumber(raw);
  if (saved) {
    return {
      raw,
      nomor: saved.nomor,
      namaLower: saved.nama.toLowerCase(),
      rawLower: raw.toLowerCase(),
      rawStripped: raw.toLowerCase().replace(/(?:ku|nya)$/i, '').trim(),
    };
  }
  const phone = normalizeWaPhone(raw);
  return {
    raw,
    nomor: phone || null,
    namaLower: '',
    rawLower: raw.toLowerCase(),
    rawStripped: raw.toLowerCase().replace(/(?:ku|nya)$/i, '').trim(),
  };
}

function matchesOutboundContact(alarm, contactFilter) {
  if (!contactFilter) return true;
  if (contactFilter.nomor && alarm.target_nomor === contactFilter.nomor) return true;
  const targetName = String(alarm.target_nama || '').toLowerCase();
  if (contactFilter.namaLower && targetName.includes(contactFilter.namaLower)) return true;
  if (contactFilter.rawStripped && contactFilter.rawStripped.length >= 2 && targetName.includes(contactFilter.rawStripped)) {
    return true;
  }
  if (contactFilter.rawLower && targetName.includes(contactFilter.rawLower)) return true;
  return false;
}

function matchesOutboundTokens(alarm, tokens) {
  if (!tokens.length) return true;
  const hay = normalizeSearchStr(
    `${alarm.target_nama} ${alarm.target_nomor} ${alarm.pesan} ${alarm.mode} ${alarm.hari || ''} ${alarm.tanggal || ''} ${alarm.jam}`
  );
  return tokens.every((tok) => {
    if (hay.includes(tok)) return true;
    const stripped = tok.replace(/(?:ku|nya)$/i, '').trim();
    if (stripped.length >= 2 && hay.includes(stripped)) return true;
    const asPhone = normalizeWaPhone(tok);
    if (asPhone && alarm.target_nomor === asPhone) return true;
    const contact = contactRepo.findByNameOrNumber(tok);
    if (contact && alarm.target_nomor === contact.nomor) return true;
    return false;
  });
}

export function formatActiveAlarmsForDelete(scope = 'ALL') {
  const normScope = String(scope || 'ALL').toUpperCase();
  const blocks = [];

  if (normScope === 'ALL' || normScope === 'JADWAL') {
    const jadwal = jadwalRepo.list({ aktif: 1 });
    if (jadwal.length) {
      blocks.push(
        `📅 *Jadwal / Alarm Pribadi (${jadwal.length}):*\n` +
          jadwal.map((j) => `• ${formatJadwalLabel(j)}`).join('\n')
      );
    }
  }

  if (normScope === 'ALL' || normScope === 'REMINDER') {
    const reminders = reminderRepo.list({ selesai: 0 });
    if (reminders.length) {
      blocks.push(
        `⏰ *Pengingat Cepat (${reminders.length}):*\n` +
          reminders.map((r) => `• ${formatReminderLabel(r)}`).join('\n')
      );
    }
  }

  if (normScope === 'ALL' || normScope === 'OUTBOUND') {
    const outbound = outboundAlarmRepo.list({ aktif: 1 });
    if (outbound.length) {
      blocks.push(
        `📤 *Alarm Nomor Lain (${outbound.length}):*\n` +
          outbound.map((a) => `• ${formatOutboundLabel(a)}`).join('\n')
      );
    }
  }

  if (!blocks.length) {
    const emptyLabel =
      normScope === 'JADWAL'
        ? 'jadwal/alarm pribadi'
        : normScope === 'REMINDER'
          ? 'pengingat cepat'
          : normScope === 'OUTBOUND'
            ? 'alarm ke nomor lain'
            : 'alarm atau jadwal';
    return `✅ Tidak ada ${emptyLabel} aktif saat ini.`;
  }

  const cmdHint =
    normScope === 'JADWAL'
      ? '`/hj #id`, `/hj <nama/jam/hari>`, `/hj terakhir`, atau `/hj semua`'
      : normScope === 'REMINDER'
        ? '`/hr #id`, `/hr <pesan>`, `/hr terakhir`, atau `/hr semua`'
        : normScope === 'OUTBOUND'
          ? '`/hk #id`, `/hk <kontak/pesan/jam>`, `/hk terakhir`, atau `/hk semua`'
          : '`/ha <kata kunci/jam>`, `/hj #id`, `/hr #id`, `/hk #id`, atau `"hapus alarm <nama/jam>"`';

  return `🗑️ *Daftar Alarm Aktif*\n\n${blocks.join('\n\n')}\n\n_Cara hapus: ${cmdHint}._`;
}

/**
 * Shared owner alarm deletion engine used by both 0ms Slash Commands (/ha, /hj, /hr, /hk)
 * and natural-language AI / fast-path (HAPUS_ALARM).
 */
export function deleteOwnerAlarms({
  scope = 'ALL',
  query = '',
  jam = null,
  hari = null,
  tanggal = null,
  targetKontak = '',
  deleteAll = false,
  allowFallbackAll = false,
  now = new Date(),
} = {}) {
  const nowParts = getWibParts(now);
  let normScope = ['ALL', 'JADWAL', 'REMINDER', 'OUTBOUND'].includes(String(scope || '').toUpperCase())
    ? String(scope).toUpperCase()
    : 'ALL';

  let rawQuery = stripOuterQuotes(String(query || '').trim());
  const rawTarget = String(targetKontak || '').trim();
  if (rawTarget && normScope === 'ALL') {
    normScope = 'OUTBOUND';
  }

  // 1. Direct deletion by explicit ID (#5 or bare 5 for scoped commands)
  const idMatch =
    normScope === 'ALL' ? rawQuery.match(/^#(\d{1,6})$/) : rawQuery.match(/^#?(\d{1,6})$/);
  if (idMatch && !jam && !hari && !tanggal && !rawTarget && !deleteAll) {
    const targetId = Number(idMatch[1]);
    const foundJadwal =
      normScope === 'ALL' || normScope === 'JADWAL' ? jadwalRepo.getById(targetId) : null;
    const foundReminder =
      normScope === 'ALL' || normScope === 'REMINDER' ? reminderRepo.getById(targetId) : null;
    const foundOutbound =
      normScope === 'ALL' || normScope === 'OUTBOUND' ? outboundAlarmRepo.getById(targetId) : null;

    const candidates = [];
    if (foundJadwal) candidates.push({ type: 'JADWAL', item: foundJadwal });
    if (foundReminder) candidates.push({ type: 'REMINDER', item: foundReminder });
    if (foundOutbound) candidates.push({ type: 'OUTBOUND', item: foundOutbound });

    if (!candidates.length) {
      const cmdScope = normScope === 'JADWAL' ? '/hj' : normScope === 'REMINDER' ? '/hr' : normScope === 'OUTBOUND' ? '/hk' : '/ha';
      return {
        deletedCount: 0,
        text: `Alarm dengan ID \`#${targetId}\` tidak ditemukan.\nKetik \`${cmdScope}\` untuk melihat daftar ID yang tersedia.`,
      };
    }

    if (candidates.length > 1) {
      const lines = candidates.map((c) => {
        if (c.type === 'JADWAL') return `• Jadwal Pribadi: ${formatJadwalLabel(c.item)} → hapus dengan \`/hj #${c.item.id}\``;
        if (c.type === 'REMINDER') return `• Pengingat Cepat: ${formatReminderLabel(c.item)} → hapus dengan \`/hr #${c.item.id}\``;
        return `• Alarm Nomor Lain: ${formatOutboundLabel(c.item)} → hapus dengan \`/hk #${c.item.id}\``;
      });
      return {
        deletedCount: 0,
        ambiguous: true,
        text: `🗑️ *ID \`#${targetId}\` ada di beberapa kategori:*\n\n${lines.join('\n')}`,
      };
    }

    const chosen = candidates[0];
    let stoppedPendingCount = 0;
    if (chosen.type === 'JADWAL') {
      stoppedPendingCount = presensiPendingRepo.acknowledgeByJadwalId(chosen.item.id, nowParts.dateTimeStr).length;
      jadwalRepo.remove(chosen.item.id);
      emitDataChange('jadwal', 'whatsapp');
      const extra = stoppedPendingCount ? '\n_Pengingat presensi berulang yang sedang aktif juga ikut dihentikan._' : '';
      return {
        deletedCount: 1,
        text: `🗑️ *Jadwal / Alarm Dihapus:*\n• ${formatJadwalLabel(chosen.item)}${extra}`,
      };
    }
    if (chosen.type === 'REMINDER') {
      reminderRepo.remove(chosen.item.id);
      emitDataChange('reminder', 'whatsapp');
      return {
        deletedCount: 1,
        text: `🗑️ *Pengingat Cepat Dihapus:*\n• ${formatReminderLabel(chosen.item)}`,
      };
    }
    stoppedPendingCount = outboundPendingRepo.acknowledgeByAlarmId(
      chosen.item.id,
      nowParts.dateTimeStr,
      'OWNER'
    ).length;
    outboundAlarmRepo.remove(chosen.item.id);
    emitDataChange('outbound', 'whatsapp');
    const extra = stoppedPendingCount ? '\n_Pengingat berulang yang sedang berjalan juga ikut dihentikan._' : '';
    return {
      deletedCount: 1,
      text: `🗑️ *Alarm Nomor Lain Dihapus:*\n• ${formatOutboundLabel(chosen.item)}${extra}`,
    };
  }

  // 2. Detect explicit "semua" / "all" flag inside query
  let effectiveDeleteAll = Boolean(deleteAll);
  if (/^(?:semua|seluruh|all)\b/i.test(rawQuery)) {
    effectiveDeleteAll = true;
    rawQuery = rawQuery.replace(/^(?:semua|seluruh|all)\s*/i, '').trim();
  } else if (/\b(?:semua|semuanya|seluruhnya|all)$/i.test(rawQuery)) {
    effectiveDeleteAll = true;
    rawQuery = rawQuery.replace(/\s*\b(?:semua|semuanya|seluruhnya|all)$/i, '').trim();
  }

  // 3. Extract time, date, weekday, daily hint from rawQuery if not already provided
  let workingQuery = rawQuery;
  let effectiveJam = jam ? normalizeJam(jam) : null;
  if (!effectiveJam && workingQuery) {
    const clk = extractClockFromDeleteQuery(workingQuery);
    if (clk) {
      effectiveJam = clk.jam;
      workingQuery = workingQuery.replace(clk.matched, ' ').replace(/\s+/g, ' ').trim();
    }
  }

  let effectiveTanggal = tanggal ? normalizeDateStr(tanggal) : null;
  if (!effectiveTanggal && workingQuery) {
    const isoMatch = workingQuery.match(/\b(\d{4}-\d{1,2}-\d{1,2})\b/);
    if (isoMatch && normalizeDateStr(isoMatch[1])) {
      effectiveTanggal = normalizeDateStr(isoMatch[1]);
      workingQuery = workingQuery.replace(isoMatch[0], ' ').replace(/\s+/g, ' ').trim();
    } else if (/\blusa\b/i.test(workingQuery)) {
      effectiveTanggal = shiftDateStr(nowParts.dateStr, 2);
      workingQuery = workingQuery.replace(/\blusa\b/gi, ' ').replace(/\s+/g, ' ').trim();
    } else if (/\bbesok\b/i.test(workingQuery)) {
      effectiveTanggal = shiftDateStr(nowParts.dateStr, 1);
      workingQuery = workingQuery.replace(/\bbesok\b/gi, ' ').replace(/\s+/g, ' ').trim();
    } else if (/\bhari\s+ini\b/i.test(workingQuery)) {
      effectiveTanggal = nowParts.dateStr;
      workingQuery = workingQuery.replace(/\bhari\s+ini\b/gi, ' ').replace(/\s+/g, ' ').trim();
    }
  }

  let isHarian = false;
  if (workingQuery && /\b(?:setiap\s+hari|tiap\s+hari|harian|daily)\b/i.test(workingQuery)) {
    isHarian = true;
    workingQuery = workingQuery.replace(/\b(?:setiap\s+hari|tiap\s+hari|harian|daily)\b/gi, ' ').replace(/\s+/g, ' ').trim();
  }

  let effectiveHari = hari ? normalizeHari(hari) : null;
  if (!effectiveHari && workingQuery) {
    const dayMatch = workingQuery.match(/\b(?:hari\s+)?(senin|selasa|rabu|kamis|jum'?at|sabtu|minggu|ahad)\b/i);
    if (dayMatch) {
      effectiveHari = normalizeHari(dayMatch[1]);
      workingQuery = workingQuery.replace(dayMatch[0], ' ').replace(/\s+/g, ' ').trim();
    }
  }

  const contactFilter = resolveDeleteContactFilter(rawTarget);
  const keywordTokens = tokenizeDeleteKeyword(workingQuery);

  // 4. Special shortcut: "terakhir" / "terbaru" / "tadi" (delete latest active alarm in scope)
  const isLatestShortcut =
    !effectiveDeleteAll &&
    !effectiveJam &&
    !effectiveHari &&
    !effectiveTanggal &&
    !isHarian &&
    keywordTokens.length === 1 &&
    /^(?:terakhir|terbaru|barusan|tadi|last|latest)$/.test(keywordTokens[0]);

  if (isLatestShortcut) {
    const latestJadwal =
      normScope === 'ALL' || normScope === 'JADWAL'
        ? jadwalRepo.list({ aktif: 1 }).sort((a, b) => b.id - a.id)[0] || null
        : null;
    const latestReminder =
      normScope === 'ALL' || normScope === 'REMINDER'
        ? reminderRepo.list({ selesai: 0 }).sort((a, b) => b.id - a.id)[0] || null
        : null;
    const latestOutbound =
      normScope === 'ALL' || normScope === 'OUTBOUND'
        ? outboundAlarmRepo
            .list({ aktif: 1 })
            .filter((a) => matchesOutboundContact(a, contactFilter))
            .sort((a, b) => b.id - a.id)[0] || null
        : null;

    const latestCandidates = [];
    if (latestJadwal) latestCandidates.push({ type: 'JADWAL', item: latestJadwal });
    if (latestReminder) latestCandidates.push({ type: 'REMINDER', item: latestReminder });
    if (latestOutbound) latestCandidates.push({ type: 'OUTBOUND', item: latestOutbound });

    if (!latestCandidates.length) {
      return { deletedCount: 0, text: formatActiveAlarmsForDelete(normScope) };
    }
    if (latestCandidates.length === 1) {
      const only = latestCandidates[0];
      return deleteOwnerAlarms({
        scope: only.type,
        query: `#${only.item.id}`,
        now,
      });
    }
    const lines = latestCandidates.map((c) => {
      if (c.type === 'JADWAL') return `• Jadwal Pribadi: ${formatJadwalLabel(c.item)} → \`/hj #${c.item.id}\``;
      if (c.type === 'REMINDER') return `• Pengingat Cepat: ${formatReminderLabel(c.item)} → \`/hr #${c.item.id}\``;
      return `• Alarm Nomor Lain: ${formatOutboundLabel(c.item)} → \`/hk #${c.item.id}\``;
    });
    return {
      deletedCount: 0,
      ambiguous: true,
      text: `🗑️ *Ada beberapa kategori alarm aktif. Pilih alarm terakhir yang ingin dihapus:*\n\n${lines.join('\n')}`,
    };
  }

  // 5. If no criteria at all and not deleteAll -> safely show active alarms list
  const hasFilter =
    Boolean(effectiveJam) ||
    Boolean(effectiveHari) ||
    Boolean(effectiveTanggal) ||
    isHarian ||
    Boolean(contactFilter) ||
    keywordTokens.length > 0;

  if (!hasFilter && !effectiveDeleteAll) {
    return {
      deletedCount: 0,
      listed: true,
      text: formatActiveAlarmsForDelete(normScope),
    };
  }

  // 6. Match across active alarms in target scope
  const collectMatches = (targetScope) => {
    const matchedJadwal = [];
    const matchedReminders = [];
    const matchedOutbound = [];

    if (targetScope === 'ALL' || targetScope === 'JADWAL') {
      const allJadwal = jadwalRepo.list({ aktif: 1 });
      for (const j of allJadwal) {
        if (effectiveJam && j.jam !== effectiveJam) continue;
        if (isHarian && String(j.hari || '').toLowerCase() !== 'setiap hari') continue;
        if (effectiveHari) {
          const jHari = String(j.hari || '').toLowerCase();
          if (jHari !== effectiveHari.toLowerCase()) continue;
        }
        if (effectiveTanggal && !effectiveHari) {
          const targetDay = getHariFromDateStr(effectiveTanggal).toLowerCase();
          const sameDate = j.tanggal === effectiveTanggal;
          const rutinSameDay = Number(j.is_rutin) === 1 && String(j.hari || '').toLowerCase() === targetDay;
          if (!sameDate && !rutinSameDay) continue;
        }
        if (keywordTokens.length > 0) {
          if (!matchesJadwalQueryTokens(j, workingQuery, keywordTokens)) continue;
        }
        matchedJadwal.push(j);
      }
    }

    if (targetScope === 'ALL' || targetScope === 'REMINDER') {
      const allRem = reminderRepo.list({ selesai: 0 });
      for (const r of allRem) {
        if (isHarian) continue;
        const rDate = String(r.trigger_at || '').slice(0, 10);
        const rJam = String(r.trigger_at || '').slice(11, 16);
        const rHari = rDate ? getHariFromDateStr(rDate) : '';
        if (effectiveJam && rJam !== effectiveJam) continue;
        if (effectiveTanggal && rDate !== effectiveTanggal) continue;
        if (effectiveHari && !effectiveTanggal && rHari.toLowerCase() !== effectiveHari.toLowerCase()) continue;
        if (keywordTokens.length > 0) {
          const hay = normalizeSearchStr(`${r.pesan} ${r.trigger_at} ${rHari}`);
          if (!keywordTokens.every((t) => hay.includes(t))) continue;
        }
        matchedReminders.push(r);
      }
    }

    if (targetScope === 'ALL' || targetScope === 'OUTBOUND') {
      const allOut = outboundAlarmRepo.list({ aktif: 1 });
      for (const a of allOut) {
        if (!matchesOutboundContact(a, contactFilter)) continue;
        if (effectiveJam && a.jam !== effectiveJam) continue;
        if (isHarian && a.mode !== 'HARIAN') continue;
        if (effectiveHari && !String(a.hari || '').toLowerCase().includes(effectiveHari.toLowerCase())) continue;
        if (effectiveTanggal && a.tanggal !== effectiveTanggal) continue;
        if (!matchesOutboundTokens(a, keywordTokens)) continue;
        matchedOutbound.push(a);
      }
    }

    return { matchedJadwal, matchedReminders, matchedOutbound };
  };

  let { matchedJadwal, matchedReminders, matchedOutbound } = collectMatches(normScope);
  let totalMatches = matchedJadwal.length + matchedReminders.length + matchedOutbound.length;

  // Natural-language fallback: if "hapus jadwal <x>" had 0 matches in jadwal and !deleteAll, check ALL
  if (totalMatches === 0 && allowFallbackAll && !effectiveDeleteAll && normScope !== 'ALL' && !contactFilter) {
    const fallback = collectMatches('ALL');
    const fbTotal =
      fallback.matchedJadwal.length + fallback.matchedReminders.length + fallback.matchedOutbound.length;
    if (fbTotal > 0) {
      matchedJadwal = fallback.matchedJadwal;
      matchedReminders = fallback.matchedReminders;
      matchedOutbound = fallback.matchedOutbound;
      totalMatches = fbTotal;
    }
  }

  // 7. If no scheduled alarms matched, check standalone active repeating queues (e.g. /kirim sekarang or active presensi)
  if (totalMatches === 0) {
    const stoppedOutboundPending = [];
    const stoppedPresensiPending = [];

    if (normScope === 'ALL' || normScope === 'OUTBOUND') {
      const activePending = outboundPendingRepo.listActive();
      const matchedPending = activePending.filter((p) => {
        if (!matchesOutboundContact(p, contactFilter)) return false;
        if (effectiveJam && p.jam_awal !== effectiveJam) return false;
        if (keywordTokens.length > 0) {
          const hay = normalizeSearchStr(`${p.target_nama} ${p.target_nomor} ${p.pesan} ${p.jam_awal}`);
          if (!keywordTokens.every((tok) => hay.includes(tok) || (contactRepo.findByNameOrNumber(tok)?.nomor === p.target_nomor))) {
            return false;
          }
        }
        return true;
      });
      if (matchedPending.length && (matchedPending.length === 1 || effectiveDeleteAll || Boolean(contactFilter))) {
        for (const p of matchedPending) {
          const ack = outboundPendingRepo.acknowledgeById(p.id, nowParts.dateTimeStr, 'OWNER');
          if (ack) stoppedOutboundPending.push(ack);
        }
        if (stoppedOutboundPending.length) emitDataChange('outbound', 'whatsapp');
      }
    }

    if (!stoppedOutboundPending.length && (normScope === 'ALL' || normScope === 'JADWAL')) {
      const activePresensi = presensiPendingRepo.listActive();
      const matchedPres = activePresensi.filter((p) => {
        if (effectiveJam && p.jam_awal !== effectiveJam) return false;
        if (keywordTokens.length > 0) {
          const hay = normalizeSearchStr(`${p.nama} ${p.jam_awal} ${p.tanggal}`);
          if (!keywordTokens.every((t) => hay.includes(t))) return false;
        }
        return true;
      });
      if (matchedPres.length && (matchedPres.length === 1 || effectiveDeleteAll)) {
        for (const p of matchedPres) {
          const ack = presensiPendingRepo.acknowledgeById(p.id, nowParts.dateTimeStr);
          if (ack) stoppedPresensiPending.push(ack);
        }
        if (stoppedPresensiPending.length) emitDataChange('jadwal', 'whatsapp');
      }
    }

    if (stoppedOutboundPending.length || stoppedPresensiPending.length) {
      const lines = [
        ...stoppedOutboundPending.map((p) => `• *${p.target_nama}* (\`${p.target_nomor}\`) — "${p.pesan}"`),
        ...stoppedPresensiPending.map((p) => `• *${p.nama}* (${p.jam_awal} WIB)`),
      ];
      return {
        deletedCount: stoppedOutboundPending.length + stoppedPresensiPending.length,
        text: `🛑 *Pengingat Berulang Aktif Dihentikan (${lines.length}):*\n${lines.join('\n')}`,
      };
    }

    const descParts = [];
    if (rawTarget) descParts.push(`ke ${rawTarget}`);
    if (effectiveHari) descParts.push(effectiveHari);
    if (effectiveTanggal) descParts.push(effectiveTanggal);
    if (effectiveJam) descParts.push(`${effectiveJam} WIB`);
    if (isHarian) descParts.push('Harian');
    if (keywordTokens.length) descParts.push(keywordTokens.join(' '));
    const desc = descParts.join(' ') || rawQuery || 'kriteria tersebut';
    const listCmd = normScope === 'JADWAL' ? '/hj' : normScope === 'REMINDER' ? '/hr' : normScope === 'OUTBOUND' ? '/hk' : '/ha';
    return {
      deletedCount: 0,
      text: `Tidak ditemukan alarm aktif yang cocok dengan *"${desc}"*.\nKetik \`${listCmd}\` untuk melihat daftar alarm aktif beserta ID-nya.`,
    };
  }

  // 8. Detect single dual-recipient alarm pair (same jam & same message in jadwal + outbound)
  const isDualPair =
    matchedJadwal.length === 1 &&
    matchedOutbound.length === 1 &&
    matchedReminders.length === 0 &&
    matchedJadwal[0].jam === matchedOutbound[0].jam &&
    normalizeSearchStr(matchedJadwal[0].nama) === normalizeSearchStr(matchedOutbound[0].pesan);

  // 9. Disambiguate safely when multiple distinct alarms match without explicit "semua"
  if (totalMatches > 1 && !effectiveDeleteAll && !isDualPair) {
    const sections = [];
    if (matchedJadwal.length) {
      sections.push(
        `📅 *Jadwal / Alarm Pribadi (${matchedJadwal.length}):*\n` +
          matchedJadwal.map((j) => `• ${formatJadwalLabel(j)}`).join('\n')
      );
    }
    if (matchedReminders.length) {
      sections.push(
        `⏰ *Pengingat Cepat (${matchedReminders.length}):*\n` +
          matchedReminders.map((r) => `• ${formatReminderLabel(r)}`).join('\n')
      );
    }
    if (matchedOutbound.length) {
      sections.push(
        `📤 *Alarm Nomor Lain (${matchedOutbound.length}):*\n` +
          matchedOutbound.map((a) => `• ${formatOutboundLabel(a)}`).join('\n')
      );
    }

    const sampleCmd = matchedJadwal.length
      ? `/hj #${matchedJadwal[0].id}`
      : matchedReminders.length
        ? `/hr #${matchedReminders[0].id}`
        : `/hk #${matchedOutbound[0].id}`;
    const allCmd =
      normScope === 'JADWAL'
        ? '/hj semua'
        : normScope === 'REMINDER'
          ? '/hr semua'
          : normScope === 'OUTBOUND'
            ? '/hk semua'
            : '/ha semua';
    const allCmdExample = rawQuery ? `${allCmd} ${rawQuery}` : allCmd;

    return {
      deletedCount: 0,
      ambiguous: true,
      text:
        `🗑️ *Ditemukan ${totalMatches} alarm yang cocok:*\n\n${sections.join('\n\n')}\n\n` +
        `_Sebutkan lebih spesifik (nama/jam), hapus pakai ID (misal \`${sampleCmd}\`), atau tambahkan \`semua\` (misal \`${allCmdExample}\` / "hapus semua alarm ...") untuk menghapus semuanya._`,
    };
  }

  // 10. Execute deletion across matched records + stop linked active pending loops
  const deletedLines = [];
  let stoppedPendingTotal = 0;

  if (matchedJadwal.length) {
    for (const j of matchedJadwal) {
      stoppedPendingTotal += presensiPendingRepo.acknowledgeByJadwalId(j.id, nowParts.dateTimeStr).length;
      if (jadwalRepo.remove(j.id)) {
        deletedLines.push(`• [Jadwal] ${formatJadwalLabel(j)}`);
      }
    }
    emitDataChange('jadwal', 'whatsapp');
  }

  if (matchedReminders.length) {
    for (const r of matchedReminders) {
      if (reminderRepo.remove(r.id)) {
        deletedLines.push(`• [Pengingat Cepat] ${formatReminderLabel(r)}`);
      }
    }
    emitDataChange('reminder', 'whatsapp');
  }

  if (matchedOutbound.length) {
    for (const a of matchedOutbound) {
      stoppedPendingTotal += outboundPendingRepo.acknowledgeByAlarmId(
        a.id,
        nowParts.dateTimeStr,
        'OWNER'
      ).length;
      if (outboundAlarmRepo.remove(a.id)) {
        deletedLines.push(`• [Nomor Lain] ${formatOutboundLabel(a)}`);
      }
    }
    emitDataChange('outbound', 'whatsapp');
  }

  // If user explicitly asked to delete ALL in scope, also stop any remaining standalone repeating queues
  if (effectiveDeleteAll) {
    if (normScope === 'ALL' || normScope === 'OUTBOUND') {
      const extraPending = outboundPendingRepo.listActive().filter((p) => {
        if (!matchesOutboundContact(p, contactFilter)) return false;
        if (effectiveJam && p.jam_awal !== effectiveJam) return false;
        if (keywordTokens.length > 0) {
          const hay = normalizeSearchStr(`${p.target_nama} ${p.target_nomor} ${p.pesan} ${p.jam_awal}`);
          return keywordTokens.every(
            (tok) => hay.includes(tok) || contactRepo.findByNameOrNumber(tok)?.nomor === p.target_nomor
          );
        }
        return true;
      });
      for (const p of extraPending) {
        if (outboundPendingRepo.acknowledgeById(p.id, nowParts.dateTimeStr, 'OWNER')) {
          stoppedPendingTotal += 1;
        }
      }
      if (extraPending.length) emitDataChange('outbound', 'whatsapp');
    }
    if (normScope === 'ALL' || normScope === 'JADWAL') {
      const extraPres = presensiPendingRepo.listActive().filter((p) => {
        if (effectiveJam && p.jam_awal !== effectiveJam) return false;
        if (keywordTokens.length > 0) {
          const hay = normalizeSearchStr(`${p.nama} ${p.jam_awal} ${p.tanggal}`);
          return keywordTokens.every((t) => hay.includes(t));
        }
        return true;
      });
      for (const p of extraPres) {
        if (presensiPendingRepo.acknowledgeById(p.id, nowParts.dateTimeStr)) {
          stoppedPendingTotal += 1;
        }
      }
      if (extraPres.length) emitDataChange('jadwal', 'whatsapp');
    }
  }

  const pendingNote =
    stoppedPendingTotal > 0
      ? `\n\n_🛑 ${stoppedPendingTotal} pengingat berulang yang sedang berjalan juga otomatis dihentikan._`
      : '';

  return {
    deletedCount: deletedLines.length,
    text: `🗑️ *${deletedLines.length} Alarm Berhasil Dihapus:*\n${deletedLines.join('\n')}${pendingNote}`,
  };
}

const EDIT_MONTH_MAP = {
  jan: 1,
  januari: 1,
  feb: 2,
  februari: 2,
  mar: 3,
  maret: 3,
  apr: 4,
  april: 4,
  mei: 5,
  jun: 6,
  juni: 6,
  jul: 7,
  juli: 7,
  agu: 8,
  agt: 8,
  agustus: 8,
  sep: 9,
  sept: 9,
  september: 9,
  okt: 10,
  oktober: 10,
  nov: 11,
  november: 11,
  des: 12,
  desember: 12,
};

const EDIT_CHANGE_STOPWORDS = new Set([
  'jadi',
  'menjadi',
  'ke',
  'di',
  'pada',
  'pukul',
  'jam',
  'pkl',
  'hari',
  'tanggal',
  'tgl',
  'wib',
  'dong',
  'ya',
  'yah',
  'please',
  'pls',
  'mode',
  'alarm',
  'jadwal',
  'pengingat',
  'reminder',
  'pakai',
  'pake',
  'dengan',
  'saja',
  'aja',
  'lagi',
  'ulang',
]);

function getNextDateForHari(targetHari, now = new Date()) {
  const norm = normalizeHari(targetHari);
  const nowParts = getWibParts(now);
  if (!norm) return nowParts.dateStr;
  const todayIdx = HARI_ID.indexOf(nowParts.hari);
  const targetIdx = HARI_ID.indexOf(norm);
  if (todayIdx === -1 || targetIdx === -1) return nowParts.dateStr;
  let delta = (targetIdx - todayIdx + 7) % 7;
  if (delta === 0) delta = 7;
  return shiftDateStr(nowParts.dateStr, delta);
}

function shiftClockMinutes(jam, deltaMinutes) {
  const norm = normalizeJam(jam) || '00:00';
  const [h, m] = norm.split(':').map(Number);
  const total = h * 60 + m + Math.round(Number(deltaMinutes) || 0);
  const dayDelta = Math.floor(total / 1440);
  const rem = ((total % 1440) + 1440) % 1440;
  return {
    jam: `${String(Math.floor(rem / 60)).padStart(2, '0')}:${String(rem % 60).padStart(2, '0')}`,
    dayDelta,
  };
}

function formatJadwalDetail(j) {
  const when = j.is_rutin
    ? `${j.hari === 'Setiap Hari' ? 'Setiap Hari' : `Tiap ${j.hari}`} ${j.jam} WIB`
    : `${j.hari}, ${j.tanggal} ${j.jam} WIB`;
  const flags = [];
  if (Number(j.repeat_until_ok) === 1) flags.push(`Presensi ulang ${Number(j.repeat_interval_min) || 20}m`);
  else flags.push('1x');
  if (Number(j.ring_loud) === 1) flags.push('Ring Keras');
  return `${when} _(${flags.join(' • ')})_`;
}

function formatReminderDetail(r) {
  const ringTag = Number(r.ring_loud) === 1 ? ' _(Ring Keras)_' : '';
  return `${r.trigger_at} WIB${ringTag}`;
}

function formatOutboundDetail(a) {
  const when =
    a.mode === 'HARIAN'
      ? `Setiap Hari ${a.jam} WIB`
      : a.mode === 'MINGGUAN'
        ? `Tiap ${a.hari} ${a.jam} WIB`
        : `${a.tanggal} ${a.jam} WIB`;
  const rep = Number(a.repeat_until_ok) === 1 ? `ulang ${Number(a.interval_menit) || 10}m s/d OK` : '1x';
  return `${when} _(${rep})_`;
}

export function formatActiveAlarmsForEdit(scope = 'ALL') {
  const normScope = String(scope || 'ALL').toUpperCase();
  const blocks = [];

  if (normScope === 'ALL' || normScope === 'JADWAL') {
    const jadwal = jadwalRepo.list({ aktif: 1 });
    if (jadwal.length) {
      blocks.push(
        `📅 *Jadwal / Alarm Pribadi (${jadwal.length}):*\n` +
          jadwal.map((j) => `• ${formatJadwalLabel(j)}`).join('\n')
      );
    }
  }

  if (normScope === 'ALL' || normScope === 'REMINDER') {
    const reminders = reminderRepo.list({ selesai: 0 });
    if (reminders.length) {
      blocks.push(
        `⏰ *Pengingat Cepat (${reminders.length}):*\n` +
          reminders.map((r) => `• ${formatReminderLabel(r)}`).join('\n')
      );
    }
  }

  if (normScope === 'ALL' || normScope === 'OUTBOUND') {
    const outbound = outboundAlarmRepo.list({ aktif: 1 });
    if (outbound.length) {
      blocks.push(
        `📤 *Alarm Nomor Lain (${outbound.length}):*\n` +
          outbound.map((a) => `• ${formatOutboundLabel(a)}`).join('\n')
      );
    }
  }

  if (!blocks.length) {
    const emptyLabel =
      normScope === 'JADWAL'
        ? 'jadwal/alarm pribadi'
        : normScope === 'REMINDER'
          ? 'pengingat cepat'
          : normScope === 'OUTBOUND'
            ? 'alarm ke nomor lain'
            : 'alarm atau jadwal';
    return `✅ Tidak ada ${emptyLabel} aktif saat ini.`;
  }

  const cmdHint =
    normScope === 'JADWAL'
      ? '`/uj #id | <hari/tgl/jam/nama baru>`, `/uj <nama/hari> | <jam baru>`, atau `"ubah jadwal <nama> jadi jam 08:30"`'
      : normScope === 'REMINDER'
        ? '`/ur #id | <jam/durasi/pesan baru>` atau `"ubah pengingat <pesan> jadi jam 11:30"`'
        : normScope === 'OUTBOUND'
          ? '`/uk #id | <hari/harian/jam> [| <pesan baru>]` atau `"ubah alarm ke <kontak> jadi jam 06:30"`'
          : '`/uj #id | <perubahan>`, `/ur #id | <perubahan>`, `/uk #id | <perubahan>`, atau `"ubah jadwal <nama> jadi <hari/jam baru>"`';

  return `✏️ *Daftar Alarm Aktif untuk Diubah*\n\n${blocks.join('\n\n')}\n\n_Cara ubah: ${cmdHint}._`;
}

/**
 * Parse a schedule/alarm change specification string into structured patch fields.
 */
function parseEditChangeSpec(rawSpec, { now = new Date(), itemType = 'JADWAL' } = {}) {
  const nowParts = getWibParts(now);
  let spec = String(rawSpec || '').trim();
  const parsed = {
    newNama: null,
    newJam: null,
    newHari: null,
    newTanggal: null,
    newIsDaily: false,
    newIsRutin: null,
    newMode: null,
    newRingLoud: null,
    newRepeatUntilOk: null,
    newIntervalMin: null,
    newLink: null,
    clearLink: false,
    shiftMinutes: null,
    relativeTriggerAt: null,
  };
  if (!spec) return parsed;

  // Support secondary pipe inside change spec (e.g. "/uk #1 | 06:30 | Bangun sayang!" or "/uj #1 | 08:30 | https://meet.google.com/...")
  let pipedExtraName = null;
  if (spec.includes('|')) {
    const [left, right] = parsePipe(spec);
    spec = left;
    if (right) {
      const rightInt = right.match(/^(?:interval\s+)?(\d{1,3})\s*(?:menit|mnt|m)?$/i);
      const rightUrl = itemType === 'JADWAL' ? extractScheduleUrl(right) : null;
      if (itemType === 'OUTBOUND' && rightInt && Number(rightInt[1]) >= 2 && Number(rightInt[1]) <= 180) {
        parsed.newIntervalMin = Number(rightInt[1]);
      } else if (rightUrl && right.replace(rightUrl.matched, '').replace(/\b(?:link|url|zoom|meet|gmeet|kelas)\b/gi, '').trim() === '') {
        parsed.newLink = rightUrl.url;
      } else if (itemType === 'JADWAL' && /^(?:hapus|buang|kosongkan|tanpa|hilangkan)\s+(?:link|url|zoom|meet|gmeet)(?:\s+kelas)?$/i.test(right.trim())) {
        parsed.clearLink = true;
      } else {
        pipedExtraName = stripOuterQuotes(right);
      }
    }
  }

  spec = spec
    .replace(/^(?:menjadi|jadi|ke|->|=>)\s+/i, '')
    .replace(/\s+(?:dong|ya|yah|please|pls)$/i, '')
    .trim();

  // Explicit rename-only form ("nama Rapat Senin Pagi", "judul Kuliah AI", "pesan Bangun tidur!")
  const explicitRenameOnly = spec.match(/^(?:nama|judul|pesan|teks)(?:nya)?\s*(?:menjadi|jadi|:|=)?\s+([\s\S]+)$/i);
  if (explicitRenameOnly) {
    const candidate = stripOuterQuotes(explicitRenameOnly[1].trim());
    if (candidate) {
      parsed.newNama = candidate;
      return parsed;
    }
  }

  // Extract explicit quoted name/message if present alongside other tokens
  let quotedName = null;
  const quoteMatch = spec.match(/["“]([^"”]{1,200})["”]/);
  if (quoteMatch) {
    quotedName = quoteMatch[1].trim();
    spec = spec.replace(quoteMatch[0], ' ').replace(/\s+/g, ' ').trim();
  }

  let working = spec;

  // 0. Schedule class/meeting link ("https://meet.google.com/...", "link zoom https://...", "hapus link")
  if (itemType === 'JADWAL') {
    const clearLinkMatch = working.match(
      /\b(?:hapus|buang|kosongkan|tanpa|hilangkan)\s+(?:link|url|tautan|zoom|meet|gmeet|google\s+meet)(?:\s+(?:kelas|meeting|nya))?\b/i
    );
    if (clearLinkMatch) {
      parsed.clearLink = true;
      working = working.replace(clearLinkMatch[0], ' ').replace(/\s+/g, ' ').trim();
    }
    const foundUrl = extractScheduleUrl(working);
    if (foundUrl) {
      parsed.newLink = foundUrl.url;
      parsed.clearLink = false;
      working = working
        .replace(foundUrl.matched, ' ')
        .replace(/\b(?:link|url|tautan|zoom|meet|gmeet|google\s+meet)(?:\s+(?:kelas|meeting|zoom|meet|gmeet|nya))?\s*(?::|=|ke|jadi|menjadi)?\s*$/i, ' ')
        .replace(/^(?:link|url|tautan|zoom|meet|gmeet|google\s+meet)(?:\s+(?:kelas|meeting|zoom|meet|gmeet|nya))?\s*(?::|=|ke|jadi|menjadi)?\s+/i, ' ')
        .replace(/\s+/g, ' ')
        .trim();
    }
  }

  // 1. Relative time shift ("mundur 30 menit", "maju 15 menit", "diundur 1 jam", "geser +20m")
  const shiftMatch = working.match(
    /\b(?:(?:di)?(maju(?:kan|in)?|lebih\s+cepat)|(di)?(mundur(?:kan|in)?|undur(?:kan|in)?|tunda|lebih\s+lambat)|geser\s*([+-]))\s*(\d{1,3})\s*(menit|mnt|m|jam|j)\b/i
  );
  if (shiftMatch) {
    const isEarlier = Boolean(shiftMatch[1]) || shiftMatch[4] === '-';
    const val = Number(shiftMatch[5]);
    const unit = (shiftMatch[6] || '').toLowerCase();
    const mins = unit.startsWith('j') ? val * 60 : val;
    if (mins > 0 && mins <= 1440) {
      parsed.shiftMinutes = isEarlier ? -mins : mins;
      working = working.replace(shiftMatch[0], ' ').replace(/\s+/g, ' ').trim();
    }
  }

  // 2. Relative duration from now ("45m", "2j", "30 menit lagi")
  const relDurLagi = working.match(/\b(\d{1,3})\s*(menit|mnt|m|jam|j)\s+lagi\b/i);
  const relDurCompact =
    !relDurLagi && itemType === 'REMINDER'
      ? working.match(/(?:^|\s)(\d{1,3})\s*(menit|mnt|m|jam|j)(?=\s|$)/i)
      : null;
  const relDur = relDurLagi || relDurCompact;
  if (relDur && parsed.shiftMinutes === null) {
    const val = Number(relDur[1]);
    const unit = (relDur[2] || '').toLowerCase();
    const mins = unit.startsWith('j') ? val * 60 : val;
    if (mins >= 1 && mins <= 10080) {
      const target = addMinutesWib(mins, now);
      parsed.relativeTriggerAt = target.dateTimeStr;
      parsed.newTanggal = target.dateStr;
      parsed.newJam = target.timeStr;
      parsed.newIsRutin = false;
      working = working.replace(relDur[0], ' ').replace(/\s+/g, ' ').trim();
    }
  }

  // 3. Loud ring toggle ("tanpa ring", "pakai ring", "ring on/off", "dering keras")
  const ringOffMatch = working.match(
    /\b(?:tanpa\s+(?:ring|dering(?:\s+keras)?|alarm\s+keras)|no\s+ring|ring\s*off|matikan\s+ring|nonaktif(?:kan)?\s+ring)\b/i
  );
  if (ringOffMatch) {
    parsed.newRingLoud = false;
    working = working.replace(ringOffMatch[0], ' ').replace(/\s+/g, ' ').trim();
  } else {
    const ringOnMatch = working.match(
      /\b(?:(?:pakai|pake|dengan)\s+(?:ring|dering(?:\s+keras)?|alarm\s+keras)|ring\s*on|dering\s+keras|alarm\s+keras)\b|\bring\b/i
    );
    if (ringOnMatch) {
      parsed.newRingLoud = true;
      working = working.replace(ringOnMatch[0], ' ').replace(/\s+/g, ' ').trim();
    }
  }

  // 4. Interval & repeat toggle
  const intMatch = working.match(/\b(?:interval|tiap|setiap)\s+(\d{1,3})\s*(?:menit|mnt|m)\b/i);
  if (intMatch) {
    const iv = Number(intMatch[1]);
    if (iv >= 1 && iv <= 180) {
      parsed.newIntervalMin = iv;
      working = working.replace(intMatch[0], ' ').replace(/\s+/g, ' ').trim();
    }
  }

  const noRepeatMatch = working.match(
    /\b(?:1x|sekali\s+(?:bunyi|kirim|ingetin|saja)|tanpa\s+ulang|tidak\s+ulang|alarm\s+biasa|non\s*presensi)\b/i
  );
  if (noRepeatMatch) {
    parsed.newRepeatUntilOk = false;
    working = working.replace(noRepeatMatch[0], ' ').replace(/\s+/g, ' ').trim();
  } else {
    const repeatOnMatch = working.match(/\b(?:ulang\s+sampai\s+ok|sampai\s+ok|mode\s+presensi|berulang\s+ok)\b/i);
    if (repeatOnMatch) {
      parsed.newRepeatUntilOk = true;
      working = working.replace(repeatOnMatch[0], ' ').replace(/\s+/g, ' ').trim();
    }
  }

  // 5. Clock time ("jam 8 malam", "setengah 7 pagi", "08:30", "14.00")
  if (!parsed.newJam) {
    const clk = extractClockFromDeleteQuery(working);
    if (clk) {
      parsed.newJam = clk.jam;
      working = working.replace(clk.matched, ' ').replace(/\s+/g, ' ').trim();
    }
  }

  // 6. Daily / ISO date / Indonesian named date / relative date / weekday / rutin-sekali flags
  if (/\b(?:setiap\s+hari|tiap\s+hari|harian|daily)\b/i.test(working)) {
    parsed.newIsDaily = true;
    parsed.newIsRutin = true;
    parsed.newHari = 'Setiap Hari';
    parsed.newMode = 'HARIAN';
    working = working.replace(/\b(?:setiap\s+hari|tiap\s+hari|harian|daily)\b/gi, ' ').replace(/\s+/g, ' ').trim();
  }

  if (!parsed.newTanggal) {
    const isoMatch = working.match(/\b(\d{4}-\d{1,2}-\d{1,2})\b/);
    if (isoMatch && normalizeDateStr(isoMatch[1])) {
      parsed.newTanggal = normalizeDateStr(isoMatch[1]);
      parsed.newIsRutin = false;
      parsed.newMode = 'SEKALI';
      working = working.replace(isoMatch[0], ' ').replace(/\s+/g, ' ').trim();
    } else {
      const dmMatch = working.match(
        /\b(?:(?:tanggal|tgl)\s+)?(\d{1,2})\s+(jan(?:uari)?|feb(?:ruari)?|mar(?:et)?|apr(?:il)?|mei|jun(?:i)?|jul(?:i)?|agu(?:stus)?|agt|sep(?:t(?:ember)?)?|okt(?:ober)?|nov(?:ember)?|des(?:ember)?)(?:\s+(\d{4}))?\b/i
      );
      if (dmMatch) {
        const dayNum = Number(dmMatch[1]);
        const monthNum = EDIT_MONTH_MAP[dmMatch[2].toLowerCase()];
        const yearNum = dmMatch[3] ? Number(dmMatch[3]) : nowParts.year;
        if (monthNum && dayNum >= 1 && dayNum <= 31) {
          let candidate = `${String(yearNum).padStart(4, '0')}-${String(monthNum).padStart(2, '0')}-${String(dayNum).padStart(2, '0')}`;
          if (!dmMatch[3] && candidate < nowParts.dateStr) {
            candidate = `${String(yearNum + 1).padStart(4, '0')}-${String(monthNum).padStart(2, '0')}-${String(dayNum).padStart(2, '0')}`;
          }
          parsed.newTanggal = candidate;
          parsed.newIsRutin = false;
          parsed.newMode = 'SEKALI';
          working = working.replace(dmMatch[0], ' ').replace(/\s+/g, ' ').trim();
        }
      } else if (/\blusa\b/i.test(working)) {
        parsed.newTanggal = shiftDateStr(nowParts.dateStr, 2);
        parsed.newIsRutin = false;
        parsed.newMode = 'SEKALI';
        working = working.replace(/\blusa\b/gi, ' ').replace(/\s+/g, ' ').trim();
      } else if (/\bbesok\b/i.test(working)) {
        parsed.newTanggal = shiftDateStr(nowParts.dateStr, 1);
        parsed.newIsRutin = false;
        parsed.newMode = 'SEKALI';
        working = working.replace(/\bbesok\b/gi, ' ').replace(/\s+/g, ' ').trim();
      } else if (/\bhari\s+ini\b/i.test(working)) {
        parsed.newTanggal = nowParts.dateStr;
        parsed.newIsRutin = false;
        parsed.newMode = 'SEKALI';
        working = working.replace(/\bhari\s+ini\b/gi, ' ').replace(/\s+/g, ' ').trim();
      }
    }
  }

  let explicitRutin = false;
  let explicitSekali = false;
  if (/\b(?:tiap|setiap|rutin|mingguan)\b/i.test(working)) {
    explicitRutin = true;
    working = working.replace(/\b(?:tiap|setiap|rutin|mingguan)\b/gi, ' ').replace(/\s+/g, ' ').trim();
  }
  if (/\b(?:sekali(?:\s+jalan)?|tidak\s+rutin|non\s*rutin)\b/i.test(working)) {
    explicitSekali = true;
    working = working.replace(/\b(?:sekali(?:\s+jalan)?|tidak\s+rutin|non\s*rutin)\b/gi, ' ').replace(/\s+/g, ' ').trim();
  }

  if (!parsed.newHari && !parsed.newIsDaily) {
    const dayMatch = working.match(/\b(?:hari\s+)?(senin|selasa|rabu|kamis|jum'?at|sabtu|minggu|ahad)\b/i);
    if (dayMatch) {
      parsed.newHari = normalizeHari(dayMatch[1]);
      working = working.replace(dayMatch[0], ' ').replace(/\s+/g, ' ').trim();
    }
  }

  if (explicitRutin && !parsed.newTanggal) {
    parsed.newIsRutin = true;
    if (!parsed.newMode) parsed.newMode = parsed.newIsDaily ? 'HARIAN' : 'MINGGUAN';
  } else if (explicitSekali) {
    parsed.newIsRutin = false;
    parsed.newMode = 'SEKALI';
  }

  // 7. Remaining non-stopword text becomes new name/pesan
  if (pipedExtraName) {
    parsed.newNama = pipedExtraName;
  } else if (quotedName) {
    parsed.newNama = quotedName;
  } else if (working) {
    const stripped = working
      .replace(/^(?:nama|judul|pesan|teks)(?:nya)?\s*(?:menjadi|jadi|:|=)?\s+/i, '')
      .replace(/^(?:menjadi|jadi|ke|di|pada|pukul|jam|pkl|hari|tanggal|tgl)\s+/gi, '')
      .replace(/\s+(?:wib|dong|ya|yah|please|pls)$/gi, '')
      .replace(/^["“'‘]+|["”'’]+$/g, '')
      .trim();
    const tokens = stripped
      .toLowerCase()
      .replace(/[^a-z0-9\s]/g, ' ')
      .split(/\s+/)
      .filter(Boolean);
    const hasMeaningful = tokens.some((t) => !EDIT_CHANGE_STOPWORDS.has(t));
    if (stripped && hasMeaningful) {
      parsed.newNama = stripped;
    }
  }

  return parsed;
}

function splitEditCommandArgs(rawArgs, scope = 'JADWAL') {
  const text = String(rawArgs || '').trim();
  if (!text) return { query: '', changeSpec: '' };

  // 1. Explicit pipe separator ("/uj #5 | rabu 09:00", "/uj presensi selasa | 08:30")
  if (text.includes('|')) {
    const [left, right] = parsePipe(text);
    return { query: left.trim(), changeSpec: right.trim() };
  }

  // 2. Direct ID shorthand ("/uj #5 08:30", "/uj 5 rabu 09:00", "/ua #5 08:30")
  const idLead =
    scope === 'ALL'
      ? text.match(/^(#\d{1,6})(?:\s+([\s\S]+))?$/)
      : text.match(/^(#?\d{1,6})(?:\s+([\s\S]+))?$/);
  if (idLead) {
    return { query: idLead[1].trim(), changeSpec: (idLead[2] || '').trim() };
  }

  // 3. Explicit natural separators ("jadi", "menjadi", "->", "=>")
  const sepMatch = text.match(/^([\s\S]+?)\s+(?:menjadi|jadi|->|=>)\s+([\s\S]+)$/i);
  if (sepMatch) {
    return { query: sepMatch[1].trim(), changeSpec: sepMatch[2].trim() };
  }

  // 4. Relative shift ("/uj bimbingan mundur 30 menit", "/uj rapat maju 15 menit")
  const shiftSplit = text.match(
    /^([\s\S]+?)\s+((?:di)?(?:maju(?:kan|in)?|lebih\s+cepat|mundur(?:kan|in)?|undur(?:kan|in)?|tunda|lebih\s+lambat)\s+\d{1,3}\s*(?:menit|mnt|m|jam|j)[\s\S]*|geser\s*[+-]\s*\d{1,3}\s*(?:menit|mnt|m|jam|j)[\s\S]*)$/i
  );
  if (shiftSplit) {
    return { query: shiftSplit[1].trim(), changeSpec: shiftSplit[2].trim() };
  }

  // 5. "ke <schedule/time/day/date>" (only when what follows "ke" is time/day/date, not a contact)
  const keSplit = text.match(
    /^([\s\S]+?)\s+ke\s+((?:hari\s+)?(?:senin|selasa|rabu|kamis|jum'?at|sabtu|minggu|ahad|besok|lusa|hari\s+ini|setiap\s+hari|tiap\s+hari|harian|jam\s+\d|pukul\s+\d|pkl\s+\d|setengah\s+\d|\d{1,2}[:.]\d{2}|\d{4}-\d{1,2}-\d{1,2})[\s\S]*)$/i
  );
  if (keSplit) {
    return { query: keSplit[1].trim(), changeSpec: keSplit[2].trim() };
  }

  // 6. Trailing ring toggle ("/uj bangun pagi pakai ring", "/uj bangun pagi tanpa ring")
  const ringSplit = text.match(
    /^([\s\S]+?)\s+((?:tanpa|no|pakai|pake|dengan|matikan)\s+(?:ring|dering(?:\s+keras)?|alarm\s+keras)|ring\s*(?:on|off))$/i
  );
  if (ringSplit) {
    return { query: ringSplit[1].trim(), changeSpec: ringSplit[2].trim() };
  }

  // 7. Trailing URL or link clear ("/uj MPTI https://meet.google.com/...", "/uj MPTI hapus link")
  if (scope === 'JADWAL' || scope === 'ALL') {
    const clearLinkSplit = text.match(
      /^([\s\S]+?)\s+((?:hapus|buang|kosongkan|tanpa|hilangkan)\s+(?:link|url|tautan|zoom|meet|gmeet|google\s+meet)(?:\s+(?:kelas|meeting|nya))?)$/i
    );
    if (clearLinkSplit) {
      return { query: clearLinkSplit[1].trim(), changeSpec: clearLinkSplit[2].trim() };
    }
    const foundUrl = extractScheduleUrl(text);
    if (foundUrl) {
      const idx = text.indexOf(foundUrl.matched);
      if (idx > 0) {
        const leftPart = text
          .slice(0, idx)
          .replace(/\b(?:link|url|tautan|zoom|meet|gmeet|google\s+meet)(?:\s+(?:kelas|meeting|zoom|meet|gmeet))?\s*(?::|=)?\s*$/i, '')
          .trim();
        if (leftPart) {
          return { query: leftPart, changeSpec: text.slice(idx).trim() };
        }
      }
    }
  }

  return { query: text, changeSpec: '' };
}

function hasAnyEditChange(c) {
  return Boolean(
    c.newNama ||
      c.newJam ||
      c.newHari ||
      c.newTanggal ||
      c.newIsDaily ||
      c.newIsRutin !== null ||
      c.newMode ||
      c.newRingLoud !== null ||
      c.newRepeatUntilOk !== null ||
      c.newIntervalMin !== null ||
      c.newLink !== null ||
      c.clearLink ||
      c.shiftMinutes !== null ||
      c.relativeTriggerAt
  );
}

function applySingleAlarmEdit(type, item, changes, { nowParts, now }) {
  if (type === 'JADWAL') {
    const beforeSummary = `${item.nama} — ${formatJadwalDetail(item)}`;
    let nextNama = changes.newNama || item.nama;
    let nextJam = changes.newJam || item.jam;
    let nextIsRutin = Number(item.is_rutin) === 1 ? 1 : 0;
    let nextHari = item.hari;
    let nextTanggal = item.tanggal;

    if (changes.shiftMinutes !== null && !changes.newJam) {
      const shifted = shiftClockMinutes(nextJam, changes.shiftMinutes);
      nextJam = shifted.jam;
      if (shifted.dayDelta !== 0) {
        if (nextIsRutin === 0) {
          nextTanggal = shiftDateStr(nextTanggal || nowParts.dateStr, shifted.dayDelta);
          nextHari = getHariFromDateStr(nextTanggal);
        } else if (nextHari && nextHari !== 'Setiap Hari') {
          const idx = HARI_ID.indexOf(nextHari);
          if (idx !== -1) {
            nextHari = HARI_ID[((idx + shifted.dayDelta) % 7 + 7) % 7];
          }
        }
      }
    }

    if (changes.newIsDaily) {
      nextIsRutin = 1;
      nextHari = 'Setiap Hari';
      nextTanggal = null;
    } else if (changes.newTanggal) {
      nextIsRutin = 0;
      nextTanggal = changes.newTanggal;
      nextHari = getHariFromDateStr(nextTanggal);
    } else if (changes.newHari) {
      const wantRutin =
        changes.newIsRutin !== null ? Boolean(changes.newIsRutin) : Number(item.is_rutin) === 1;
      if (wantRutin) {
        nextIsRutin = 1;
        nextHari = changes.newHari;
        nextTanggal = null;
      } else {
        nextIsRutin = 0;
        nextTanggal = getNextDateForHari(changes.newHari, now);
        nextHari = changes.newHari;
      }
    } else if (changes.newIsRutin !== null) {
      if (changes.newIsRutin) {
        nextIsRutin = 1;
        nextHari = item.hari || (item.tanggal ? getHariFromDateStr(item.tanggal) : nowParts.hari);
        nextTanggal = null;
      } else {
        nextIsRutin = 0;
        nextTanggal =
          item.tanggal ||
          (item.hari && item.hari !== 'Setiap Hari' ? getNextDateForHari(item.hari, now) : nowParts.dateStr);
        nextHari = getHariFromDateStr(nextTanggal);
      }
    }

    const nextRingLoud =
      changes.newRingLoud !== null ? (changes.newRingLoud ? 1 : 0) : Number(item.ring_loud) === 1 ? 1 : 0;
    const nextRepeat =
      changes.newRepeatUntilOk !== null
        ? changes.newRepeatUntilOk
          ? 1
          : 0
        : Number(item.repeat_until_ok) === 1
          ? 1
          : 0;
    const nextInterval =
      changes.newIntervalMin !== null ? changes.newIntervalMin : Number(item.repeat_interval_min) || 20;
    const nextLink = changes.clearLink
      ? ''
      : changes.newLink !== null
        ? normalizeScheduleLink(changes.newLink, { strict: true })
        : String(item.link || '');

    const updated = jadwalRepo.update(item.id, {
      nama: nextNama,
      hari: nextHari,
      tanggal: nextTanggal,
      jam: nextJam,
      is_rutin: nextIsRutin,
      aktif: 1,
      repeat_until_ok: nextRepeat,
      repeat_interval_min: nextInterval,
      ring_loud: nextRingLoud,
      link: nextLink,
    });

    const scheduleChanged =
      item.jam !== updated.jam ||
      item.hari !== updated.hari ||
      item.tanggal !== updated.tanggal ||
      Number(item.is_rutin) !== Number(updated.is_rutin);
    const stoppedPending = scheduleChanged
      ? presensiPendingRepo.acknowledgeByJadwalId(item.id, nowParts.dateTimeStr).length
      : 0;
    emitDataChange('jadwal', 'whatsapp');

    const linkLine = updated.link
      ? `\n  🔗 Link Kelas: ${updated.link}`
      : changes.clearLink
        ? `\n  🔗 Link Kelas: _(dihapus)_`
        : '';

    return {
      updated,
      stoppedPending,
      line:
        `• [Jadwal] \`#${updated.id}\` *${updated.nama}*\n` +
        `  Sebelum: ${beforeSummary}\n` +
        `  Sesudah: ${updated.nama} — ${formatJadwalDetail(updated)}${linkLine}`,
    };
  }

  if (type === 'REMINDER') {
    const beforeSummary = `${item.pesan} — ${formatReminderDetail(item)}`;
    const oldDate = String(item.trigger_at || '').slice(0, 10) || nowParts.dateStr;
    const oldJam = String(item.trigger_at || '').slice(11, 16) || nowParts.timeStr;
    const nextPesan = changes.newNama || item.pesan;
    let nextTriggerAt = item.trigger_at;

    if (changes.relativeTriggerAt) {
      nextTriggerAt = changes.relativeTriggerAt;
    } else if (changes.shiftMinutes !== null && !changes.newJam) {
      const shifted = shiftClockMinutes(oldJam, changes.shiftMinutes);
      const nextDate = shifted.dayDelta !== 0 ? shiftDateStr(oldDate, shifted.dayDelta) : oldDate;
      nextTriggerAt = `${nextDate} ${shifted.jam}`;
    } else if (changes.newTanggal || changes.newHari || changes.newJam) {
      const nextDate =
        changes.newTanggal || (changes.newHari ? getNextDateForHari(changes.newHari, now) : oldDate);
      const nextJam = changes.newJam || oldJam;
      nextTriggerAt = `${nextDate} ${nextJam}`;
    }

    const nextRingLoud =
      changes.newRingLoud !== null ? (changes.newRingLoud ? 1 : 0) : Number(item.ring_loud) === 1 ? 1 : 0;

    const updated = reminderRepo.update(item.id, {
      pesan: nextPesan,
      trigger_at: nextTriggerAt,
      ring_loud: nextRingLoud,
      selesai: 0,
    });
    emitDataChange('reminder', 'whatsapp');

    return {
      updated,
      stoppedPending: 0,
      line:
        `• [Pengingat Cepat] \`#${updated.id}\` *${updated.pesan}*\n` +
        `  Sebelum: ${beforeSummary}\n` +
        `  Sesudah: ${updated.pesan} — ${formatReminderDetail(updated)}`,
    };
  }

  // OUTBOUND
  const beforeSummary = `${item.target_nama} — "${item.pesan}" (${formatOutboundDetail(item)})`;
  const nextPesan = changes.newNama || item.pesan;
  let nextJam = changes.newJam || item.jam;
  let nextMode = item.mode;
  let nextHari = item.hari;
  let nextTanggal = item.tanggal;

  if (changes.shiftMinutes !== null && !changes.newJam) {
    const shifted = shiftClockMinutes(nextJam, changes.shiftMinutes);
    nextJam = shifted.jam;
    if (shifted.dayDelta !== 0) {
      if (nextMode === 'SEKALI') {
        nextTanggal = shiftDateStr(nextTanggal || nowParts.dateStr, shifted.dayDelta);
        nextHari = getHariFromDateStr(nextTanggal);
      } else if (nextMode === 'MINGGUAN' && nextHari && !nextHari.includes(',')) {
        const idx = HARI_ID.indexOf(nextHari);
        if (idx !== -1) {
          nextHari = HARI_ID[((idx + shifted.dayDelta) % 7 + 7) % 7];
        }
      }
    }
  }

  if (changes.newIsDaily || changes.newMode === 'HARIAN') {
    nextMode = 'HARIAN';
    nextHari = 'Setiap Hari';
    nextTanggal = null;
  } else if (changes.newTanggal) {
    nextMode = 'SEKALI';
    nextTanggal = changes.newTanggal;
    nextHari = getHariFromDateStr(nextTanggal);
  } else if (changes.newHari) {
    const wantWeekly = changes.newIsRutin !== null ? Boolean(changes.newIsRutin) : item.mode !== 'SEKALI';
    if (wantWeekly) {
      nextMode = 'MINGGUAN';
      nextHari = changes.newHari;
      nextTanggal = null;
    } else {
      nextMode = 'SEKALI';
      nextTanggal = getNextDateForHari(changes.newHari, now);
      nextHari = changes.newHari;
    }
  } else if (changes.newIsRutin !== null) {
    if (changes.newIsRutin && nextMode === 'SEKALI') {
      nextMode = 'MINGGUAN';
      nextHari = item.hari || getHariFromDateStr(item.tanggal || nowParts.dateStr);
      nextTanggal = null;
    } else if (!changes.newIsRutin && nextMode !== 'SEKALI') {
      nextMode = 'SEKALI';
      nextTanggal = item.tanggal || nowParts.dateStr;
      nextHari = getHariFromDateStr(nextTanggal);
    }
  }

  const nextRepeat =
    changes.newRepeatUntilOk !== null
      ? changes.newRepeatUntilOk
        ? 1
        : 0
      : Number(item.repeat_until_ok) === 1
        ? 1
        : 0;
  const nextInterval =
    changes.newIntervalMin !== null
      ? Math.max(2, Math.min(180, Number(changes.newIntervalMin)))
      : Number(item.interval_menit) || 10;

  const updated = outboundAlarmRepo.update(item.id, {
    pesan: nextPesan,
    mode: nextMode,
    hari: nextHari,
    tanggal: nextTanggal,
    jam: nextJam,
    repeat_until_ok: nextRepeat,
    interval_menit: nextInterval,
    aktif: 1,
  });

  const scheduleChanged =
    item.jam !== updated.jam ||
    item.mode !== updated.mode ||
    item.hari !== updated.hari ||
    item.tanggal !== updated.tanggal;
  const stoppedPending = scheduleChanged
    ? outboundPendingRepo.acknowledgeByAlarmId(item.id, nowParts.dateTimeStr, 'OWNER').length
    : 0;
  emitDataChange('outbound', 'whatsapp');

  return {
    updated,
    stoppedPending,
    line:
      `• [Nomor Lain] \`#${updated.id}\` *${updated.target_nama}* — "${updated.pesan}"\n` +
      `  Sebelum: ${beforeSummary}\n` +
      `  Sesudah: ${updated.target_nama} — "${updated.pesan}" (${formatOutboundDetail(updated)})`,
  };
}

/**
 * Shared owner schedule/alarm edit engine used by both 0ms Slash Commands (/uj, /ua, /ur, /uk)
 * and natural-language AI / fast-path (UBAH_JADWAL).
 */
export function editOwnerAlarms({
  scope = 'ALL',
  query = '',
  filterJam = null,
  filterHari = null,
  filterTanggal = null,
  targetKontak = '',
  changeSpec = '',
  newNama = null,
  newJam = null,
  newHari = null,
  newTanggal = null,
  newIsRutin = null,
  newRepeatUntilOk = null,
  newIntervalMin = null,
  newRingLoud = null,
  newLink = null,
  clearLink = false,
  shiftMinutes = null,
  allowFallbackAll = false,
  now = new Date(),
} = {}) {
  const nowParts = getWibParts(now);
  let normScope = ['ALL', 'JADWAL', 'REMINDER', 'OUTBOUND'].includes(String(scope || '').toUpperCase())
    ? String(scope).toUpperCase()
    : 'ALL';

  let rawQuery = stripOuterQuotes(String(query || '').trim());
  const rawTarget = String(targetKontak || '').trim();
  if (rawTarget && normScope === 'ALL') {
    normScope = 'OUTBOUND';
  }

  // Merge parsed changeSpec with explicit structured change fields (explicit fields take precedence)
  const buildChangesForType = (itemType) => {
    const fromSpec = parseEditChangeSpec(changeSpec, { now, itemType });
    const normNewHariRaw = newHari !== undefined && newHari !== null ? String(newHari).trim() : '';
    const isExplicitDaily = /^\s*(?:setiap\s+hari|tiap\s+hari|harian|daily)\s*$/i.test(normNewHariRaw);
    return {
      newNama:
        newNama !== undefined && newNama !== null && String(newNama).trim()
          ? stripOuterQuotes(String(newNama).trim())
          : fromSpec.newNama,
      newJam: newJam ? normalizeJam(String(newJam)) || fromSpec.newJam : fromSpec.newJam,
      newHari: isExplicitDaily
        ? 'Setiap Hari'
        : normNewHariRaw
          ? normalizeHari(normNewHariRaw) || fromSpec.newHari
          : fromSpec.newHari,
      newTanggal: newTanggal ? normalizeDateStr(String(newTanggal)) || fromSpec.newTanggal : fromSpec.newTanggal,
      newIsDaily: isExplicitDaily || fromSpec.newIsDaily,
      newIsRutin:
        newIsRutin !== undefined && newIsRutin !== null ? Boolean(newIsRutin) : fromSpec.newIsRutin,
      newMode: isExplicitDaily ? 'HARIAN' : fromSpec.newMode,
      newRingLoud:
        newRingLoud !== undefined && newRingLoud !== null ? Boolean(newRingLoud) : fromSpec.newRingLoud,
      newRepeatUntilOk:
        newRepeatUntilOk !== undefined && newRepeatUntilOk !== null
          ? Boolean(newRepeatUntilOk)
          : fromSpec.newRepeatUntilOk,
      newIntervalMin:
        newIntervalMin !== undefined && newIntervalMin !== null && Number.isFinite(Number(newIntervalMin))
          ? Number(newIntervalMin)
          : fromSpec.newIntervalMin,
      newLink:
        newLink !== undefined && newLink !== null && String(newLink).trim()
          ? normalizeScheduleLink(String(newLink).trim()) || fromSpec.newLink
          : fromSpec.newLink,
      clearLink: Boolean(clearLink) || fromSpec.clearLink,
      shiftMinutes:
        shiftMinutes !== undefined && shiftMinutes !== null && Number.isFinite(Number(shiftMinutes)) && Number(shiftMinutes) !== 0
          ? Number(shiftMinutes)
          : fromSpec.shiftMinutes,
      relativeTriggerAt: fromSpec.relativeTriggerAt,
    };
  };

  const previewChanges = buildChangesForType(normScope === 'ALL' ? 'JADWAL' : normScope);
  const anyChange = hasAnyEditChange(previewChanges);

  // 1. Empty query & no criteria -> show active alarms list for editing
  if (!rawQuery && !filterJam && !filterHari && !filterTanggal && !rawTarget) {
    return {
      updatedCount: 0,
      listed: true,
      text: formatActiveAlarmsForEdit(normScope),
    };
  }

  // 2. Direct lookup by explicit ID (#5 or bare 5 for scoped commands)
  const idMatch =
    normScope === 'ALL' ? rawQuery.match(/^#(\d{1,6})$/) : rawQuery.match(/^#?(\d{1,6})$/);
  if (idMatch && !filterJam && !filterHari && !filterTanggal && !rawTarget) {
    const targetId = Number(idMatch[1]);
    const foundJadwal =
      normScope === 'ALL' || normScope === 'JADWAL' ? jadwalRepo.getById(targetId) : null;
    const foundReminder =
      normScope === 'ALL' || normScope === 'REMINDER' ? reminderRepo.getById(targetId) : null;
    const foundOutbound =
      normScope === 'ALL' || normScope === 'OUTBOUND' ? outboundAlarmRepo.getById(targetId) : null;

    const candidates = [];
    if (foundJadwal) candidates.push({ type: 'JADWAL', item: foundJadwal });
    if (foundReminder) candidates.push({ type: 'REMINDER', item: foundReminder });
    if (foundOutbound) candidates.push({ type: 'OUTBOUND', item: foundOutbound });

    if (!candidates.length) {
      const cmdScope =
        normScope === 'JADWAL' ? '/uj' : normScope === 'REMINDER' ? '/ur' : normScope === 'OUTBOUND' ? '/uk' : '/ua';
      return {
        updatedCount: 0,
        text: `Jadwal/alarm dengan ID \`#${targetId}\` tidak ditemukan.\nKetik \`${cmdScope}\` untuk melihat daftar ID yang tersedia.`,
      };
    }

    if (candidates.length > 1) {
      const specHint = changeSpec ? ` | ${changeSpec}` : ' | 08:30';
      const lines = candidates.map((c) => {
        if (c.type === 'JADWAL') return `• Jadwal Pribadi: ${formatJadwalLabel(c.item)} → \`/uj #${c.item.id}${specHint}\``;
        if (c.type === 'REMINDER') return `• Pengingat Cepat: ${formatReminderLabel(c.item)} → \`/ur #${c.item.id}${specHint}\``;
        return `• Alarm Nomor Lain: ${formatOutboundLabel(c.item)} → \`/uk #${c.item.id}${specHint}\``;
      });
      return {
        updatedCount: 0,
        ambiguous: true,
        text: `✏️ *ID \`#${targetId}\` ada di beberapa kategori:*\n\n${lines.join('\n')}`,
      };
    }

    const chosen = candidates[0];
    const itemChanges = buildChangesForType(chosen.type);
    if (!hasAnyEditChange(itemChanges)) {
      const cmd = chosen.type === 'JADWAL' ? '/uj' : chosen.type === 'REMINDER' ? '/ur' : '/uk';
      const label =
        chosen.type === 'JADWAL'
          ? formatJadwalLabel(chosen.item)
          : chosen.type === 'REMINDER'
            ? formatReminderLabel(chosen.item)
            : formatOutboundLabel(chosen.item);
      return {
        updatedCount: 0,
        text:
          `✏️ *Target Ditemukan:*\n• ${label}\n\n` +
          `Belum ada perubahan yang disebutkan. Contoh:\n` +
          `• \`${cmd} #${chosen.item.id} | 08:30\`\n` +
          `• \`${cmd} #${chosen.item.id} | rabu 09:00\`\n` +
          `• \`${cmd} #${chosen.item.id} | nama Judul Baru\``,
      };
    }

    const res = applySingleAlarmEdit(chosen.type, chosen.item, itemChanges, { nowParts, now });
    const pendingNote = res.stoppedPending
      ? `\n\n_🛑 ${res.stoppedPending} pengingat berulang lama yang sedang berjalan ikut dihentikan agar mengikuti jadwal baru._`
      : '';
    return {
      updatedCount: 1,
      text: `✏️ *Jadwal / Alarm Berhasil Diubah:*\n${res.line}${pendingNote}`,
    };
  }

  // 3. Extract filter time/date/weekday/daily from rawQuery
  let workingQuery = rawQuery;
  let effectiveJam = filterJam ? normalizeJam(filterJam) : null;
  if (!effectiveJam && workingQuery) {
    const clk = extractClockFromDeleteQuery(workingQuery);
    if (clk) {
      effectiveJam = clk.jam;
      workingQuery = workingQuery.replace(clk.matched, ' ').replace(/\s+/g, ' ').trim();
    }
  }

  let effectiveTanggal = filterTanggal ? normalizeDateStr(filterTanggal) : null;
  if (!effectiveTanggal && workingQuery) {
    const isoMatch = workingQuery.match(/\b(\d{4}-\d{1,2}-\d{1,2})\b/);
    if (isoMatch && normalizeDateStr(isoMatch[1])) {
      effectiveTanggal = normalizeDateStr(isoMatch[1]);
      workingQuery = workingQuery.replace(isoMatch[0], ' ').replace(/\s+/g, ' ').trim();
    } else if (/\blusa\b/i.test(workingQuery)) {
      effectiveTanggal = shiftDateStr(nowParts.dateStr, 2);
      workingQuery = workingQuery.replace(/\blusa\b/gi, ' ').replace(/\s+/g, ' ').trim();
    } else if (/\bbesok\b/i.test(workingQuery)) {
      effectiveTanggal = shiftDateStr(nowParts.dateStr, 1);
      workingQuery = workingQuery.replace(/\bbesok\b/gi, ' ').replace(/\s+/g, ' ').trim();
    } else if (/\bhari\s+ini\b/i.test(workingQuery)) {
      effectiveTanggal = nowParts.dateStr;
      workingQuery = workingQuery.replace(/\bhari\s+ini\b/gi, ' ').replace(/\s+/g, ' ').trim();
    }
  }

  let isHarian = false;
  if (workingQuery && /\b(?:setiap\s+hari|tiap\s+hari|harian|daily)\b/i.test(workingQuery)) {
    isHarian = true;
    workingQuery = workingQuery.replace(/\b(?:setiap\s+hari|tiap\s+hari|harian|daily)\b/gi, ' ').replace(/\s+/g, ' ').trim();
  }

  let effectiveHari = filterHari ? normalizeHari(filterHari) : null;
  let hariExtractedFromQuery = false;
  const queryBeforeHari = workingQuery;
  if (!effectiveHari && workingQuery) {
    const dayMatch = workingQuery.match(/\b(?:hari\s+)?(senin|selasa|rabu|kamis|jum'?at|sabtu|minggu|ahad)\b/i);
    if (dayMatch) {
      effectiveHari = normalizeHari(dayMatch[1]);
      hariExtractedFromQuery = true;
      workingQuery = workingQuery.replace(dayMatch[0], ' ').replace(/\s+/g, ' ').trim();
    }
  }

  const contactFilter = resolveDeleteContactFilter(rawTarget);
  const keywordTokens = tokenizeDeleteKeyword(workingQuery);

  // 4. Special shortcut: "terakhir" / "terbaru" / "tadi"
  const isLatestShortcut =
    !effectiveJam &&
    !effectiveHari &&
    !effectiveTanggal &&
    !isHarian &&
    keywordTokens.length === 1 &&
    /^(?:terakhir|terbaru|barusan|tadi|last|latest)$/.test(keywordTokens[0]);

  if (isLatestShortcut) {
    const latestJadwal =
      normScope === 'ALL' || normScope === 'JADWAL'
        ? jadwalRepo.list({ aktif: 1 }).sort((a, b) => b.id - a.id)[0] || null
        : null;
    const latestReminder =
      normScope === 'ALL' || normScope === 'REMINDER'
        ? reminderRepo.list({ selesai: 0 }).sort((a, b) => b.id - a.id)[0] || null
        : null;
    const latestOutbound =
      normScope === 'ALL' || normScope === 'OUTBOUND'
        ? outboundAlarmRepo
            .list({ aktif: 1 })
            .filter((a) => matchesOutboundContact(a, contactFilter))
            .sort((a, b) => b.id - a.id)[0] || null
        : null;

    const latestCandidates = [];
    if (latestJadwal) latestCandidates.push({ type: 'JADWAL', item: latestJadwal });
    if (latestReminder) latestCandidates.push({ type: 'REMINDER', item: latestReminder });
    if (latestOutbound) latestCandidates.push({ type: 'OUTBOUND', item: latestOutbound });

    if (!latestCandidates.length) {
      return { updatedCount: 0, text: formatActiveAlarmsForEdit(normScope) };
    }
    if (latestCandidates.length === 1) {
      const only = latestCandidates[0];
      return editOwnerAlarms({
        scope: only.type,
        query: `#${only.item.id}`,
        changeSpec,
        newNama,
        newJam,
        newHari,
        newTanggal,
        newIsRutin,
        newRepeatUntilOk,
        newIntervalMin,
        newRingLoud,
        newLink,
        clearLink,
        shiftMinutes,
        now,
      });
    }
    const specHint = changeSpec ? ` | ${changeSpec}` : ' | 08:30';
    const lines = latestCandidates.map((c) => {
      if (c.type === 'JADWAL') return `• Jadwal Pribadi: ${formatJadwalLabel(c.item)} → \`/uj #${c.item.id}${specHint}\``;
      if (c.type === 'REMINDER') return `• Pengingat Cepat: ${formatReminderLabel(c.item)} → \`/ur #${c.item.id}${specHint}\``;
      return `• Alarm Nomor Lain: ${formatOutboundLabel(c.item)} → \`/uk #${c.item.id}${specHint}\``;
    });
    return {
      updatedCount: 0,
      ambiguous: true,
      text: `✏️ *Ada beberapa kategori alarm aktif. Pilih alarm terakhir yang ingin diubah:*\n\n${lines.join('\n')}`,
    };
  }

  const hasFilter =
    Boolean(effectiveJam) ||
    Boolean(effectiveHari) ||
    Boolean(effectiveTanggal) ||
    isHarian ||
    Boolean(contactFilter) ||
    keywordTokens.length > 0;

  if (!hasFilter) {
    return {
      updatedCount: 0,
      listed: true,
      text: formatActiveAlarmsForEdit(normScope),
    };
  }

  // 5. Collect matches across active alarms in target scope
  const collectMatches = (targetScope, { overrideHari = effectiveHari, overrideTokens = keywordTokens } = {}) => {
    const matchedJadwal = [];
    const matchedReminders = [];
    const matchedOutbound = [];

    if (targetScope === 'ALL' || targetScope === 'JADWAL') {
      const allJadwal = jadwalRepo.list({ aktif: 1 });
      for (const j of allJadwal) {
        if (effectiveJam && j.jam !== effectiveJam) continue;
        if (isHarian && String(j.hari || '').toLowerCase() !== 'setiap hari') continue;
        if (overrideHari && String(j.hari || '').toLowerCase() !== overrideHari.toLowerCase()) continue;
        if (effectiveTanggal && !overrideHari) {
          const targetDay = getHariFromDateStr(effectiveTanggal).toLowerCase();
          const sameDate = j.tanggal === effectiveTanggal;
          const rutinSameDay = Number(j.is_rutin) === 1 && String(j.hari || '').toLowerCase() === targetDay;
          if (!sameDate && !rutinSameDay) continue;
        }
        if (overrideTokens.length > 0) {
          const queryForJadwal = overrideTokens === keywordTokens ? workingQuery : queryBeforeHari;
          if (!matchesJadwalQueryTokens(j, queryForJadwal, overrideTokens)) continue;
        }
        matchedJadwal.push(j);
      }
    }

    if (targetScope === 'ALL' || targetScope === 'REMINDER') {
      const allRem = reminderRepo.list({ selesai: 0 });
      for (const r of allRem) {
        if (isHarian) continue;
        const rDate = String(r.trigger_at || '').slice(0, 10);
        const rJam = String(r.trigger_at || '').slice(11, 16);
        const rHari = rDate ? getHariFromDateStr(rDate) : '';
        if (effectiveJam && rJam !== effectiveJam) continue;
        if (effectiveTanggal && rDate !== effectiveTanggal) continue;
        if (overrideHari && !effectiveTanggal && rHari.toLowerCase() !== overrideHari.toLowerCase()) continue;
        if (overrideTokens.length > 0) {
          const hay = normalizeSearchStr(`${r.pesan} ${r.trigger_at} ${rHari}`);
          if (!overrideTokens.every((t) => hay.includes(t))) continue;
        }
        matchedReminders.push(r);
      }
    }

    if (targetScope === 'ALL' || targetScope === 'OUTBOUND') {
      const allOut = outboundAlarmRepo.list({ aktif: 1 });
      for (const a of allOut) {
        if (!matchesOutboundContact(a, contactFilter)) continue;
        if (effectiveJam && a.jam !== effectiveJam) continue;
        if (isHarian && a.mode !== 'HARIAN') continue;
        if (overrideHari && !String(a.hari || '').toLowerCase().includes(overrideHari.toLowerCase())) continue;
        if (effectiveTanggal && a.tanggal !== effectiveTanggal) continue;
        if (!matchesOutboundTokens(a, overrideTokens)) continue;
        matchedOutbound.push(a);
      }
    }

    return { matchedJadwal, matchedReminders, matchedOutbound };
  };

  let { matchedJadwal, matchedReminders, matchedOutbound } = collectMatches(normScope);
  let totalMatches = matchedJadwal.length + matchedReminders.length + matchedOutbound.length;

  // If a weekday word inside the title (e.g. "Rapat Senin Pagi" scheduled on Kamis) caused 0 matches, retry treating it as keyword
  if (totalMatches === 0 && hariExtractedFromQuery) {
    const titleTokens = tokenizeDeleteKeyword(queryBeforeHari);
    const retry = collectMatches(normScope, { overrideHari: null, overrideTokens: titleTokens });
    const retryTotal = retry.matchedJadwal.length + retry.matchedReminders.length + retry.matchedOutbound.length;
    if (retryTotal > 0) {
      matchedJadwal = retry.matchedJadwal;
      matchedReminders = retry.matchedReminders;
      matchedOutbound = retry.matchedOutbound;
      totalMatches = retryTotal;
    }
  }

  if (totalMatches === 0 && allowFallbackAll && normScope !== 'ALL' && !contactFilter) {
    const fallback = collectMatches('ALL');
    const fbTotal =
      fallback.matchedJadwal.length + fallback.matchedReminders.length + fallback.matchedOutbound.length;
    if (fbTotal > 0) {
      matchedJadwal = fallback.matchedJadwal;
      matchedReminders = fallback.matchedReminders;
      matchedOutbound = fallback.matchedOutbound;
      totalMatches = fbTotal;
    }
  }

  if (totalMatches === 0) {
    const descParts = [];
    if (rawTarget) descParts.push(`ke ${rawTarget}`);
    if (effectiveHari) descParts.push(effectiveHari);
    if (effectiveTanggal) descParts.push(effectiveTanggal);
    if (effectiveJam) descParts.push(`${effectiveJam} WIB`);
    if (isHarian) descParts.push('Harian');
    if (keywordTokens.length) descParts.push(keywordTokens.join(' '));
    const desc = descParts.join(' ') || rawQuery || 'kriteria tersebut';
    const listCmd =
      normScope === 'JADWAL' ? '/uj' : normScope === 'REMINDER' ? '/ur' : normScope === 'OUTBOUND' ? '/uk' : '/ua';
    return {
      updatedCount: 0,
      text: `Tidak ditemukan jadwal/alarm aktif yang cocok dengan *"${desc}"*.\nKetik \`${listCmd}\` untuk melihat daftar aktif beserta ID-nya.`,
    };
  }

  // 6. Detect single dual-recipient pair (same jam & same message in jadwal + outbound)
  const isDualPair =
    matchedJadwal.length === 1 &&
    matchedOutbound.length === 1 &&
    matchedReminders.length === 0 &&
    matchedJadwal[0].jam === matchedOutbound[0].jam &&
    normalizeSearchStr(matchedJadwal[0].nama) === normalizeSearchStr(matchedOutbound[0].pesan);

  // 7. Safely disambiguate when multiple distinct schedules/alarms match
  if (totalMatches > 1 && !isDualPair) {
    const specHint = changeSpec ? ` | ${changeSpec}` : previewChanges.newJam ? ` | ${previewChanges.newJam}` : ' | 08:30';
    const sections = [];
    if (matchedJadwal.length) {
      sections.push(
        `📅 *Jadwal / Alarm Pribadi (${matchedJadwal.length}):*\n` +
          matchedJadwal.map((j) => `• ${formatJadwalLabel(j)} → \`/uj #${j.id}${specHint}\``).join('\n')
      );
    }
    if (matchedReminders.length) {
      sections.push(
        `⏰ *Pengingat Cepat (${matchedReminders.length}):*\n` +
          matchedReminders.map((r) => `• ${formatReminderLabel(r)} → \`/ur #${r.id}${specHint}\``).join('\n')
      );
    }
    if (matchedOutbound.length) {
      sections.push(
        `📤 *Alarm Nomor Lain (${matchedOutbound.length}):*\n` +
          matchedOutbound.map((a) => `• ${formatOutboundLabel(a)} → \`/uk #${a.id}${specHint}\``).join('\n')
      );
    }

    return {
      updatedCount: 0,
      ambiguous: true,
      text:
        `✏️ *Ditemukan ${totalMatches} jadwal/alarm yang cocok:*\n\n${sections.join('\n\n')}\n\n` +
        `_Sebutkan lebih spesifik (nama/hari/jam) atau ubah langsung pakai ID seperti contoh di atas._`,
    };
  }

  // 8. Ensure at least one actual change was provided
  if (!anyChange) {
    const firstType = matchedJadwal.length ? 'JADWAL' : matchedReminders.length ? 'REMINDER' : 'OUTBOUND';
    const firstItem = matchedJadwal[0] || matchedReminders[0] || matchedOutbound[0];
    const cmd = firstType === 'JADWAL' ? '/uj' : firstType === 'REMINDER' ? '/ur' : '/uk';
    const label =
      firstType === 'JADWAL'
        ? formatJadwalLabel(firstItem)
        : firstType === 'REMINDER'
          ? formatReminderLabel(firstItem)
          : formatOutboundLabel(firstItem);
    return {
      updatedCount: 0,
      text:
        `✏️ *Target Ditemukan:*\n• ${label}\n\n` +
        `Belum ada perubahan waktu/hari/nama yang disebutkan. Contoh:\n` +
        `• \`${cmd} #${firstItem.id} | 08:30\`\n` +
        `• \`${cmd} #${firstItem.id} | rabu 09:00\`\n` +
        `• \`${cmd} #${firstItem.id} | nama Judul Baru\``,
    };
  }

  // 9. Apply update to matched item (or dual-recipient pair)
  const editedLines = [];
  let stoppedPendingTotal = 0;

  for (const j of matchedJadwal) {
    const res = applySingleAlarmEdit('JADWAL', j, buildChangesForType('JADWAL'), { nowParts, now });
    editedLines.push(res.line);
    stoppedPendingTotal += res.stoppedPending;
  }
  for (const r of matchedReminders) {
    const res = applySingleAlarmEdit('REMINDER', r, buildChangesForType('REMINDER'), { nowParts, now });
    editedLines.push(res.line);
    stoppedPendingTotal += res.stoppedPending;
  }
  for (const a of matchedOutbound) {
    const res = applySingleAlarmEdit('OUTBOUND', a, buildChangesForType('OUTBOUND'), { nowParts, now });
    editedLines.push(res.line);
    stoppedPendingTotal += res.stoppedPending;
  }

  const pendingNote =
    stoppedPendingTotal > 0
      ? `\n\n_🛑 ${stoppedPendingTotal} pengingat berulang lama yang sedang berjalan ikut dihentikan agar mengikuti jadwal baru._`
      : '';

  return {
    updatedCount: editedLines.length,
    text: `✏️ *${editedLines.length} Jadwal / Alarm Berhasil Diubah:*\n${editedLines.join('\n')}${pendingNote}`,
  };
}

const OWNER_ONLY_WA_COMMANDS = new Set(['p', 'cp', 'w', 'm', 'ide', 'rekappacar', 'kontak', 'hapuskontak']);

function isCurrentUserOwnerAdmin() {
  const uid = getCurrentUserId();
  if (uid === 1) return true;
  const u = userRepo.getById(uid);
  return Boolean(u && u.role === 'ADMIN');
}

function buildHelpText() {
  const isOwner = isCurrentUserOwnerAdmin();
  return [
    '⚡ *Daftar Perintah Cepat (0ms Instan)*',
    '',
    ...(isOwner
      ? [
          '💝 *Memori Pacar*',
          '• `/p <cerita>` _(bisa + foto)_',
          '• `/p <cerita> | <deskripsi>`',
          '• `/p <YYYY-MM-DD> <cerita>`',
          '• `/cp <kata kunci / tanggal>`',
          '',
          '🎁 *Wishlist & Momen Spesial*',
          '• `/w` — Lihat semua wishlist',
          '• `/w <judul> | <deskripsi>` — Tambah wishlist',
          '• `/m` — Lihat semua momen spesial',
          '• `/m <YYYY-MM-DD> <judul> [bulanan|tahunan|sekali]`',
          '',
        ]
      : []),
    '🗂️ *Quick Vault*',
    '• `/v` — Lihat semua isi Vault',
    '• `/v <kata kunci>` — Ambil item Vault',
    '• `/v <kata kunci> | <isi/link>` — Simpan link/catatan',
    '• _(Kirim foto/file)_ caption `/v <kata kunci>`',
    '• `/rv <nama lama> | <nama baru>` — Ubah nama Vault',
    '• `/rv <nama baru>` — Ubah nama item terakhir',
    '',
    '📅 *Jadwal, Presensi & Snooze*',
    '• `/j` — Lihat jadwal hari ini',
    '• `/j <hari/YYYY-MM-DD> <HH:MM> <nama> [| <link Zoom/Meet>] [ring]`',
    '• `/uj <#id/nama> | <hari/tgl/jam/nama/link baru>` — Ubah jadwal/pasang link kelas (`/ej`, `/ua`)',
    '• `/hj [kata kunci / jam / #id / semua]` — Hapus jadwal/alarm pribadi',
    '• `/ha [kata kunci / jam / #id / semua]` — Hapus alarm (semua jenis)',
    '• `/ok` _(atau balas `ok`)_ — Hentikan pengingat presensi berulang (tiap 20m)',
    '• `/s <menit>` — Snooze pengingat terakhir',
    '• `/ring [detik]` — Tes dering keras HP (`ntfy` Urgent + `[ALARM-RING]`)',
    '• `/ntfy` — Lihat topik rahasia & cara pasang aplikasi `ntfy`',
    '',
    isOwner ? '📤 *Kontak Profil, Alarm Nomor Lain & VIP Bot*' : '📤 *Alarm Nomor Lain, Gambar AI & VIP Bot*',
    ...(isOwner
      ? [
          '• `/kontak` — Lihat daftar kontak & profil tersimpan',
          '• `/kontak <nama>` atau `/kontak cari <kata kunci>` — Lihat data diri lengkap (+ foto profil)',
          '• `/kontak <nama> <nomor>` — Simpan cepat kontak WA',
          '• `/kontak + nama: ... | nik: ... | lahir: YYYY-MM-DD | alamat: ... | hp: ...` _(bisa + foto)_',
          '• `/hapuskontak <nama/nomor>` — Hapus profil kontak',
        ]
      : []),
    isOwner
      ? '• `/vip` atau `/vip <kontak/no> <on|off>` — Atur izin Mode Pacar VIP Terbatas'
      : '• `/vip` atau `/vip <nomor> <on|off>` — Atur izin Mode Tamu VIP Terbatas',
    '• `/kirim` — Lihat daftar alarm ke nomor lain & antrean aktif',
    isOwner
      ? '• `/kirim <kontak/no> <sekarang|harian|hari|YYYY-MM-DD> [HH:MM] | <pesan> [| interval_m]` _(bisa lampirkan foto)_'
      : '• `/kirim <nomor> <sekarang|harian|hari|YYYY-MM-DD> [HH:MM] | <pesan> [| interval_m]` _(bisa lampirkan foto)_',
    isOwner
      ? '• `/uk <#id/kontak> | <harian/hari/jam> [| <pesan baru>]` — Ubah jadwal alarm ke nomor lain'
      : '• `/uk <#id/nomor> | <harian/hari/jam> [| <pesan baru>]` — Ubah jadwal alarm ke nomor lain',
    isOwner
      ? '• `/hk [kontak / pesan / #id / semua]` — Hapus jadwal alarm ke nomor lain'
      : '• `/hk [nomor / pesan / #id / semua]` — Hapus jadwal alarm ke nomor lain',
    isOwner
      ? '• `/stopkirim [kontak/no]` — Hentikan pengingat berulang ke nomor lain'
      : '• `/stopkirim [nomor]` — Hentikan pengingat berulang ke nomor lain',
    '• `/gambar <deskripsi>` — Generate gambar AI gratis',
    isOwner
      ? '• `/gambar ke <kontak/no> | <deskripsi> [| pesan]` — Generate gambar AI & kirim ke orang lain'
      : '• `/gambar ke <nomor> | <deskripsi> [| pesan]` — Generate gambar AI & kirim ke nomor lain',
    '',
    '📝 *Tugas & Deadline*',
    '• `/t` — Lihat semua tugas aktif',
    '• `/t <YYYY-MM-DD> [HH:MM] <matkul> | <judul>`',
    '• `/td <kata kunci>` — Tandai tugas selesai',
    '',
    '📚 *Catatan Kuliah & Ide*',
    '• `/n` — Lihat daftar catatan terbaru',
    '• `/n cari <topik>` — Cari catatan kuliah/ide',
    '• `/n <Kategori> | <Judul> | <Ringkasan>` — Tambah catatan',
    '',
    '💸 *Keuangan*',
    '• `+50k [ket]` / `-20k [ket]` — Catat cepat pemasukan (+) & pengeluaran (-)',
    '• `/k [item] <nominal>, ...` — Catat pengeluaran',
    '• `/pm [sumber] <nominal>, ...` — Catat pemasukan',
    '• `/ut [pemasukan|pengeluaran|nominal]` — Koreksi/ubah transaksi terakhir (`/ut` lihat ID)',
    '• `/ht [terakhir|#id|kata kunci]` — Hapus/batalkan transaksi keuangan',
    '• `/rk [hari|minggu|bulan]` — Rekap keuangan & saldo',
    '',
    '🔥 *Produktivitas & Pengingat Cepat*',
    '• `/r <30m|2j> <pesan>` — Pengingat instan (`/r` lihat, `/ur` ubah, `/hr` hapus)',
    '• `/h` — Lihat habit hari ini & streak',
    '• `/h + <nama>` — Tambah habit baru',
    '• `/h <kata kunci>` — Centang habit hari ini',
    '• `/fokus [menit] [topik]` — Mulai Pomodoro (`/fokus stop`)',
    '',
    ...(isOwner
      ? [
          '💝 *AI Asisten Pacar*',
          '• `/ide [kado|date]` — Ide kado/date personal dari Memori & Wishlist',
          '• `/rekappacar` — Rangkuman memori pacar 30 hari terakhir',
          '',
        ]
      : []),
    '🛠️ *Utilitas*',
    ...(isOwner
      ? ['• `/acc [username]` / `/tolak <username>` — Setujui/tolak izin pakai Bot WA Utama (Admin)']
      : []),
    '• `/log` — Lihat riwayat login & keamanan web',
    '• `/briefing` — Kirim Morning Briefing sekarang',
    '• `/backup` — Kirim backup assistant.db ke WA',
    '• `/help` atau `/menu` — Tampilkan daftar ini',
  ].join('\n');
}

/**
 * 0ms deterministic Slash Command handler.
 * Returns null when message does not start with `/`, allowing natural AI processing.
 */
export async function handleSlashCommand({
  text = '',
  mediaBuffer = null,
  mediaType = null,
  mimeType = null,
  fileName = null,
  now = new Date(),
}) {
  const clean = String(text || '').trim();
  if (!clean.startsWith('/')) return null;

  const match = clean.match(/^\/([a-zA-Z0-9_-]+)(?:\s+([\s\S]*))?$/);
  if (!match) return null;

  const cmd = match[1].toLowerCase();
  const args = (match[2] || '').trim();
  const nowParts = getWibParts(now);

  if (OWNER_ONLY_WA_COMMANDS.has(cmd) && !isCurrentUserOwnerAdmin()) {
    return { text: 'Maaf, fitur ini tidak tersedia pada akunmu.' };
  }

  switch (cmd) {
    /* ==================== HELP / MENU ==================== */
    case 'help':
    case 'menu':
      return { text: buildHelpText() };

    /* ==================== MEMORI PACAR ==================== */
    case 'p': {
      if (!args && !(mediaBuffer && mediaType === 'image')) {
        return {
          text: 'Format: `/p <cerita>` atau `/p <cerita> | <deskripsi>` atau `/p <YYYY-MM-DD> <cerita>` (bisa disertai foto).',
        };
      }

      let tanggal = nowParts.dateStr;
      let rest = args;
      const datePrefix = rest.match(/^(\d{4}-\d{1,2}-\d{1,2})\s+([\s\S]+)$/);
      if (datePrefix && normalizeDateStr(datePrefix[1])) {
        tanggal = normalizeDateStr(datePrefix[1]);
        rest = datePrefix[2].trim();
      }

      const [isiRaw, deskripsi] = parsePipe(rest);
      const isi = isiRaw || 'Foto kenangan';

      let mediaPath = null;
      if (mediaBuffer && mediaType === 'image') {
        mediaPath = saveMediaFile(getActiveUploadsDir('memori'), 'uploads/memori', mediaBuffer, mimeType, fileName || 'memori');
      }

      const saved = memoriRepo.create({
        tanggal,
        hari: getHariFromDateStr(tanggal),
        isi,
        deskripsi,
        media_path: mediaPath,
      });

      emitDataChange('memori', 'whatsapp');
      return {
        text:
          `💝 *Tersimpan di Brankas Memori*\n` +
          `📅 ${saved.hari}, ${saved.tanggal}\n` +
          `📝 ${saved.isi}` +
          (saved.deskripsi ? `\n📌 Deskripsi: ${saved.deskripsi}` : '') +
          (saved.media_path ? '\n🖼️ Foto ikut tersimpan di galeri.' : ''),
      };
    }

    case 'cp': {
      let rows;
      const dateQuery = normalizeDateStr(args);
      if (!args) {
        rows = memoriRepo.list({ limit: 5 });
      } else if (dateQuery) {
        rows = memoriRepo.list({ tanggal: dateQuery, limit: 15 });
      } else {
        rows = memoriRepo.list({ q: args, limit: 15 });
      }

      if (!rows.length) {
        return {
          text: args
            ? `Belum ada catatan memori yang cocok dengan *"${args}"*.`
            : 'Brankas memori masih kosong. Gunakan `/p <cerita>` untuk mulai mencatat.',
        };
      }

      const lines = rows.map(
        (m, i) =>
          `${i + 1}. *${m.hari}, ${m.tanggal}*\n   ${m.isi}${m.deskripsi ? `\n   _${m.deskripsi}_` : ''}`
      );
      const withImage = rows.find((r) => {
        const p = resolveUploadPath(r.media_path);
        return p && fs.existsSync(p);
      });

      const header = args ? `💝 *Hasil Pencarian Memori "${args}" (${rows.length}):*` : `💝 *${rows.length} Memori Terbaru:*`;
      return {
        text: `${header}\n\n${lines.join('\n\n')}`,
        imagePath: withImage ? resolveUploadPath(withImage.media_path) : null,
      };
    }

    /* ==================== WISHLIST & MOMEN ==================== */
    case 'w': {
      if (!args) {
        const items = wishlistRepo.list({ tipe: 'WISHLIST' });
        if (!items.length) {
          return { text: 'Wishlist masih kosong. Tambah dengan `/w <judul> | <deskripsi>`.' };
        }
        const lines = items.map(
          (w, i) => `${i + 1}. ${w.terpenuhi ? '✅' : '⬜'} *${w.judul}*${w.catatan ? `\n    _${w.catatan}_` : ''}`
        );
        return { text: `🎁 *Daftar Wishlist (${items.length}):*\n\n${lines.join('\n')}` };
      }

      const [judul, catatan] = parsePipe(args);
      if (!judul) {
        return { text: 'Format: `/w <judul>` atau `/w <judul> | <deskripsi>`.' };
      }
      const saved = wishlistRepo.create({ tipe: 'WISHLIST', judul, catatan });
      emitDataChange('wishlist', 'whatsapp');
      return {
        text: `🎁 *Wishlist Tersimpan:*\n• *${saved.judul}*${saved.catatan ? `\n• Deskripsi: ${saved.catatan}` : ''}`,
      };
    }

    case 'm': {
      if (!args) {
        const items = wishlistRepo.list({ tipe: 'MOMEN' });
        if (!items.length) {
          return { text: 'Belum ada momen spesial. Tambah dengan `/m <YYYY-MM-DD> <judul> [bulanan|tahunan|sekali]`.' };
        }
        const lines = items.map((m, i) => {
          const ulangLabel =
            m.ulang === 'BULANAN' ? 'Tiap Bulan' : m.ulang === 'SEKALI' ? 'Sekali' : 'Tiap Tahun';
          const cd = m.days_until !== null ? (m.days_until === 0 ? 'HARI INI!' : `H-${m.days_until}`) : 'Selesai';
          return `${i + 1}. *${m.judul}* — *${cd}*\n    📅 ${m.tanggal || '-'} (${ulangLabel})${m.catatan ? `\n    _${m.catatan}_` : ''}`;
        });
        return { text: `🎉 *Daftar Momen Spesial (${items.length}):*\n\n${lines.join('\n\n')}` };
      }

      const [leftPart, catatan] = parsePipe(args);
      const mMatch = leftPart.match(/^(\d{4}-\d{1,2}-\d{1,2})\s+([\s\S]+)$/);
      if (!mMatch || !normalizeDateStr(mMatch[1])) {
        return {
          text: 'Format: `/m <YYYY-MM-DD> <judul> [bulanan|tahunan|sekali] [| deskripsi]`\nContoh: `/m 2026-09-24 Tanggal Pacaran bulanan`',
        };
      }

      const tanggal = normalizeDateStr(mMatch[1]);
      let titlePart = mMatch[2].trim();
      let ulang = 'TAHUNAN';
      const recMatch = titlePart.match(/\s+(bulanan|tahunan|sekali)$/i);
      if (recMatch) {
        ulang = normalizeRecurrence(recMatch[1]);
        titlePart = titlePart.slice(0, recMatch.index).trim();
      }

      const saved = wishlistRepo.create({
        tipe: 'MOMEN',
        judul: titlePart,
        tanggal,
        catatan,
        ulang,
      });
      emitDataChange('wishlist', 'whatsapp');

      const ulangLabel =
        saved.ulang === 'BULANAN' ? 'Tiap Bulan' : saved.ulang === 'SEKALI' ? 'Sekali Saja' : 'Tiap Tahun';
      const daysLabel = (saved.effective_notif_days || [7, 3, 1])
        .map((d) => (d === 0 ? 'Hari H' : `H-${d}`))
        .join(', ');

      return {
        text:
          `🎉 *Momen Spesial Tersimpan:*\n` +
          `• *${saved.judul}*\n` +
          `• Tanggal: ${saved.tanggal} (${ulangLabel})` +
          (saved.catatan ? `\n• Deskripsi: ${saved.catatan}` : '') +
          `\n_Pengingat aktif pada ${daysLabel} pukul ${saved.effective_notif_jam || '08:00'} WIB._`,
      };
    }

    /* ==================== QUICK VAULT ==================== */
    case 'v': {
      // Save attached media (image/document/audio)
      if (mediaBuffer && (mediaType === 'document' || mediaType === 'image' || mediaType === 'audio')) {
        const key =
          args ||
          (fileName ? path.basename(fileName, path.extname(fileName)) : `File ${nowParts.dateStr} ${nowParts.timeStr}`);
        const relPath = saveMediaFile(getActiveUploadsDir('vault'), 'uploads/vault', mediaBuffer, mimeType, fileName || key);
        const saved = vaultRepo.create({
          kata_kunci: key,
          konten: relPath,
          tipe: 'FILE',
        });
        emitDataChange('vault', 'whatsapp');
        return {
          text: `🗂️ *File Tersimpan di Quick Vault:*\n• Kata Kunci: *${saved.kata_kunci}*\n• File: \`${path.basename(saved.konten)}\``,
        };
      }

      // Empty `/v` -> list all vault items
      if (!args) {
        const all = vaultRepo.list();
        if (!all.length) {
          return { text: 'Quick Vault masih kosong. Simpan dengan `/v <kata kunci> | <isi>` atau kirim foto dengan caption `/v <kata kunci>`.' };
        }
        const lines = all.map((item, i) => `${i + 1}. [${item.tipe}] *${item.kata_kunci}*`);
        return {
          text: `🗂️ *Daftar Isi Quick Vault (${all.length}):*\n\n${lines.join('\n')}\n\n_Ketik \`/v <kata kunci>\` untuk mengambil item._`,
        };
      }

      // Save with pipe separator: `/v <kata kunci> | <isi>`
      if (args.includes('|')) {
        const [key, contentRaw] = parsePipe(args);
        const content = stripOuterQuotes(contentRaw);
        if (!key || !content) {
          return { text: 'Format simpan: `/v <kata kunci> | <isi atau URL>`.' };
        }
        const saved = vaultRepo.create({
          kata_kunci: key,
          konten: content,
          tipe: 'LINK',
        });
        emitDataChange('vault', 'whatsapp');
        return {
          text: `🔗 *Tersimpan di Quick Vault:*\n• Judul / Kata Kunci: *${saved.kata_kunci}*\n• Isi: ${saved.konten}`,
        };
      }

      // Save URL without pipe: `/v <kata kunci> https://...`
      const urlMatch = args.match(/https?:\/\/[^\s]+/i);
      if (urlMatch) {
        const url = urlMatch[0];
        const key = args.replace(url, '').trim() || 'Link Vault';
        const saved = vaultRepo.create({
          kata_kunci: key,
          konten: url,
          tipe: 'LINK',
        });
        emitDataChange('vault', 'whatsapp');
        return {
          text: `🔗 *Link Tersimpan di Quick Vault:*\n• Kata Kunci: *${saved.kata_kunci}*\n• URL: ${saved.konten}`,
        };
      }

      // Otherwise retrieve matching vault item(s): `/v <kata kunci>`
      const matches = vaultRepo.search(args);
      if (!matches.length) {
        return {
          text: `Tidak ditemukan item Quick Vault dengan kata kunci *"${args}"*.\nKetik \`/v\` untuk melihat semua daftar atau \`/v ${args} | <isi>\` untuk menyimpannya.`,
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
          if (isImagePath(fullPath)) {
            return { text: `🖼️ *${best.kata_kunci}*${othersNote}`, imagePath: fullPath };
          }
          return {
            text: `📂 *${best.kata_kunci}*${othersNote}`,
            documentPath: fullPath,
            documentName: path.basename(fullPath),
            documentMime: guessMimeFromFilename(fullPath),
          };
        }
        return { text: `Item *${best.kata_kunci}* ditemukan, tetapi file fisiknya tidak ada di server.` };
      }

      const linkMatches = matches.filter((m) => m.tipe !== 'FILE').slice(0, 15);
      if (linkMatches.length > 1) {
        const lines = linkMatches
          .map((m, i) => `${i + 1}. *${m.kata_kunci}*\n    ${m.konten}`)
          .join('\n');
        return { text: `🔗 *Hasil Quick Vault "${args}" (${linkMatches.length}):*\n\n${lines}` };
      }

      return { text: `🔗 *${best.kata_kunci}*\n${best.konten}${othersNote}` };
    }

    case 'rv': {
      if (!args) {
        return {
          text: 'Format: `/rv <nama baru>` (ubah item terakhir) atau `/rv <nama lama> | <nama baru>`.',
        };
      }

      let oldKey = '';
      let newName = '';
      if (args.includes('|')) {
        [oldKey, newName] = parsePipe(args);
      } else if (args.includes('>')) {
        const idx = args.indexOf('>');
        oldKey = args.slice(0, idx).trim();
        newName = args.slice(idx + 1).trim();
      } else {
        newName = args.trim();
      }

      newName = stripOuterQuotes(newName);
      if (!newName) {
        return { text: 'Nama baru tidak boleh kosong. Contoh: `/rv deca | Foto Deca`' };
      }

      const target = oldKey ? vaultRepo.search(oldKey)[0] : vaultRepo.getLatest();
      if (!target) {
        return { text: `Item Quick Vault *"${oldKey || 'terakhir'}"* tidak ditemukan.` };
      }

      const oldName = target.kata_kunci;
      const updated = vaultRepo.update(target.id, { kata_kunci: newName });
      emitDataChange('vault', 'whatsapp');
      return {
        text: `✅ *Nama Quick Vault Diperbarui*\n• Sebelumnya: *${oldName}*\n• Sekarang: *${updated.kata_kunci}*`,
      };
    }

    /* ==================== JADWAL & SNOOZE ==================== */
    case 'j': {
      if (!args) {
        const today = jadwalRepo.getTodaySchedules(nowParts.hari, nowParts.dateStr);
        if (!today.length) {
          return {
            text: `📅 Tidak ada jadwal aktif hari ini (${nowParts.hari}, ${nowParts.dateStr}).\nTambah dengan \`/j selasa 07:50 Presensi Matkul\`.`,
          };
        }
        const lines = today.map(
          (j, i) =>
            `${i + 1}. \`#${j.id}\` *${j.jam} WIB* — ${j.nama} _(${j.is_rutin ? 'Rutin' : 'Sekali'})_` +
            (j.link ? `\n   🔗 ${j.link}` : '')
        );
        return {
          text: `📅 *Jadwal Hari Ini (${nowParts.hari}, ${nowParts.dateStr}):*\n\n${lines.join('\n')}\n\n_Ubah: \`/uj #id | <hari/jam baru>\` • Hapus: \`/hj #id\` atau \`/hj <nama/jam>\`._`,
        };
      }

      const jDelSub = args.match(/^(?:hapus|del|delete)(?:\s+([\s\S]*))?$/i);
      if (jDelSub) {
        const res = deleteOwnerAlarms({ scope: 'JADWAL', query: (jDelSub[1] || '').trim(), now });
        return { text: res.text };
      }

      const jEditSub = args.match(/^(?:ubah|edit|ganti|update)(?:\s+([\s\S]*))?$/i);
      if (jEditSub) {
        const { query: editQ, changeSpec } = splitEditCommandArgs((jEditSub[1] || '').trim(), 'JADWAL');
        const res = editOwnerAlarms({ scope: 'JADWAL', query: editQ, changeSpec, now });
        return { text: res.text };
      }

      const jMatch = args.match(/^(\S+)\s+(\d{1,2}[:.]\d{2})\s+([\s\S]+)$/);
      if (!jMatch) {
        return {
          text: 'Format: `/j <hari/YYYY-MM-DD> <HH:MM> <nama>`\nContoh: `/j selasa 07:50 Presensi Sistem Terdistribusi` atau `/j 2026-11-25 14:00 Bimbingan`',
        };
      }

      const dayOrDate = jMatch[1];
      const jam = normalizeJam(jMatch[2]);
      const rawTail = jMatch[3].trim();
      if (!jam) {
        return { text: 'Format jam tidak valid. Gunakan format 24 jam seperti `07:50` atau `14:00`.' };
      }

      const asDate = normalizeDateStr(dayOrDate);
      const asHari = normalizeHari(dayOrDate);
      if (!asDate && !asHari) {
        return { text: `Hari/tanggal *"${dayOrDate}"* tidak dikenali. Gunakan Senin–Minggu atau \`YYYY-MM-DD\`.` };
      }

      let namaPart = rawTail;
      let linkVal = '';
      if (rawTail.includes('|')) {
        const [left, right] = parsePipe(rawTail);
        const pipedUrl = extractScheduleUrl(right);
        if (pipedUrl) {
          namaPart = left.trim();
          linkVal = pipedUrl.url;
        }
      }
      if (!linkVal) {
        const inlineUrl = extractScheduleUrl(namaPart);
        if (inlineUrl) {
          linkVal = inlineUrl.url;
          namaPart = namaPart
            .replace(inlineUrl.matched, ' ')
            .replace(/\b(?:link|url|zoom|meet|gmeet|google\s+meet)\s*(?::|=)?\s*$/i, ' ')
            .replace(/\s+/g, ' ')
            .trim();
        }
      }

      const isRutinFlag = asDate ? 0 : 1;
      const ringFlag = inferRingLoud(namaPart) === true;
      const cleanNama =
        namaPart
          .replace(/(?:pakai|pake|dengan)\s+(?:ring|dering(?:\s+keras)?|alarm\s+keras)\b/gi, ' ')
          .replace(/\b(?:ring|dering(?:\s+keras)?)\s*$/i, '')
          .replace(/\s+/g, ' ')
          .trim() || namaPart;
      const isPresensi = inferIsPresensi({ nama: cleanNama, is_rutin: isRutinFlag });
      const rec = jadwalRepo.create({
        nama: cleanNama,
        hari: asHari || getHariFromDateStr(asDate),
        tanggal: asDate || null,
        jam,
        is_rutin: isRutinFlag,
        aktif: 1,
        repeat_until_ok: isPresensi ? 1 : 0,
        ring_loud: ringFlag ? 1 : 0,
        link: linkVal,
      });
      emitDataChange('jadwal', 'whatsapp');
      const ringNote = rec.ring_loud ? ' • Dering Keras [RING]' : '';
      const modeText = rec.repeat_until_ok
        ? `Presensi • ulang tiap ${Number(rec.repeat_interval_min) || 20}m sampai balas "ok"${ringNote}`
        : `Alarm Biasa • 1x pengingat${ringNote}`;
      const linkLine = rec.link ? `\n• 🔗 Link Kelas: ${rec.link}` : '';
      return {
        text: rec.is_rutin
          ? `📅 *Jadwal Rutin Tersimpan:*\n• *${rec.nama}*\n• Setiap ${rec.hari} pukul ${rec.jam} WIB\n• Mode: _${modeText}_${linkLine}`
          : `📅 *Jadwal Sekali Jalan Tersimpan:*\n• *${rec.nama}*\n• ${rec.hari}, ${rec.tanggal} pukul ${rec.jam} WIB\n• Mode: _${modeText}_${linkLine}`,
      };
    }

    case 's': {
      const menit = Math.max(1, Math.min(720, Number(args) || 10));
      const target = addMinutesWib(menit, now);
      const last = getLastReminder();
      const baseName = last?.activityName || last?.title || 'Pengingat';
      const nama = baseName.includes('(Snooze)') ? baseName : `${baseName} (Snooze)`;

      const rec = jadwalRepo.create({
        nama,
        hari: target.hari,
        tanggal: target.dateStr,
        jam: target.timeStr,
        is_rutin: 0,
        aktif: 1,
        repeat_until_ok: 0,
      });
      emitDataChange('jadwal', 'whatsapp');
      return {
        text: `⏰ *Snooze ${menit} menit!*\n*${rec.nama}* akan diingatkan lagi pukul *${rec.jam} WIB* (${rec.tanggal}).`,
      };
    }

    case 'ok': {
      const acked = presensiPendingRepo.acknowledgeAll(nowParts.dateTimeStr);
      if (!acked.length) {
        return { text: '✅ Tidak ada pengingat presensi berulang yang sedang aktif saat ini.' };
      }
      emitDataChange('jadwal', 'whatsapp');
      const names = acked.map((a) => `*${a.nama}* (${a.jam_awal} WIB)`).join(', ');
      return {
        text: `✅ *Presensi Dikonfirmasi!*\nPengingat berulang untuk ${names} telah dihentikan.`,
      };
    }

    case 'hj':
    case 'hapusjadwal':
    case 'dj': {
      const res = deleteOwnerAlarms({ scope: 'JADWAL', query: args, now });
      return { text: res.text };
    }

    case 'ha':
    case 'hapusalarm':
    case 'da': {
      const res = deleteOwnerAlarms({ scope: 'ALL', query: args, now });
      return { text: res.text };
    }

    case 'hr':
    case 'hapusreminder':
    case 'dr': {
      const res = deleteOwnerAlarms({ scope: 'REMINDER', query: args, now });
      return { text: res.text };
    }

    case 'hk':
    case 'hapuskirim':
    case 'dk': {
      const res = deleteOwnerAlarms({ scope: 'OUTBOUND', query: args, now });
      return { text: res.text };
    }

    case 'uj':
    case 'ej':
    case 'ubahjadwal':
    case 'editjadwal': {
      const { query: editQ, changeSpec } = splitEditCommandArgs(args, 'JADWAL');
      const res = editOwnerAlarms({ scope: 'JADWAL', query: editQ, changeSpec, now });
      return { text: res.text };
    }

    case 'ua':
    case 'ea':
    case 'ubahalarm':
    case 'editalarm': {
      const { query: editQ, changeSpec } = splitEditCommandArgs(args, 'ALL');
      const res = editOwnerAlarms({ scope: 'ALL', query: editQ, changeSpec, now });
      return { text: res.text };
    }

    case 'ur':
    case 'er':
    case 'ubahreminder':
    case 'editreminder': {
      const { query: editQ, changeSpec } = splitEditCommandArgs(args, 'REMINDER');
      const res = editOwnerAlarms({ scope: 'REMINDER', query: editQ, changeSpec, now });
      return { text: res.text };
    }

    case 'uk':
    case 'ek':
    case 'ubahkirim':
    case 'editkirim': {
      const { query: editQ, changeSpec } = splitEditCommandArgs(args, 'OUTBOUND');
      const res = editOwnerAlarms({ scope: 'OUTBOUND', query: editQ, changeSpec, now });
      return { text: res.text };
    }

    /* ==================== TUGAS & DEADLINE ==================== */
    case 't': {
      if (!args) {
        const active = tugasRepo.list({ selesai: 0 });
        if (!active.length) {
          return { text: '🎉 Tidak ada tugas aktif saat ini! Tambah dengan `/t 2026-11-26 23:59 Matkul | Judul`.' };
        }
        const lines = active.map((t, i) => {
          const cd = formatCountdown(t.deadline, now);
          const icon = cd.urgency === 'overdue' || cd.urgency === 'critical' ? '🔴' : cd.urgency === 'warning' ? '🟡' : '🟢';
          return `${i + 1}. ${icon} *${t.judul}*${t.matkul ? ` (${t.matkul})` : ''}\n    Deadline: ${t.deadline} WIB _(${cd.label})_`;
        });
        return { text: `📝 *Tugas Aktif (${active.length}):*\n\n${lines.join('\n\n')}` };
      }

      const tMatch = args.match(/^(\d{4}-\d{1,2}-\d{1,2})(?:\s+(\d{1,2}[:.]\d{2}))?\s+([\s\S]+)$/);
      if (!tMatch || !normalizeDateStr(tMatch[1])) {
        return {
          text: 'Format: `/t <YYYY-MM-DD> [HH:MM] <matkul> | <judul>`\nContoh: `/t 2026-11-26 23:59 Kriptografi | Laporan RSA`',
        };
      }

      const dateStr = normalizeDateStr(tMatch[1]);
      const jamStr = tMatch[2] ? normalizeJam(tMatch[2]) || '23:59' : '23:59';
      const deadline = normalizeDeadline(`${dateStr} ${jamStr}`);
      const restText = tMatch[3].trim();

      let matkul = '';
      let judul = restText;
      if (restText.includes('|')) {
        [matkul, judul] = parsePipe(restText);
      }

      const saved = tugasRepo.create({ judul, matkul, deadline });
      emitDataChange('tugas', 'whatsapp');
      return {
        text: `📝 *Tugas Tersimpan:*\n• *${saved.judul}*${saved.matkul ? ` (${saved.matkul})` : ''}\n• Deadline: ${saved.deadline} WIB\n_Pengingat otomatis aktif sebelum tenggat._`,
      };
    }

    case 'td': {
      if (!args) {
        return { text: 'Format: `/td <kata kunci tugas>` (contoh: `/td kriptografi`).' };
      }
      const matches = tugasRepo.findActiveByKeywords([args]);
      if (!matches.length) {
        return { text: `Tidak ditemukan tugas aktif yang cocok dengan *"${args}"*. Ketik \`/t\` untuk melihat daftar tugas.` };
      }
      const target = matches[0];
      tugasRepo.update(target.id, { selesai: 1 });
      emitDataChange('tugas', 'whatsapp');
      return {
        text: `✅ Tugas *${target.judul}*${target.matkul ? ` (${target.matkul})` : ''} ditandai *SELESAI*!`,
      };
    }

    /* ==================== KEUANGAN ==================== */
    case 'k':
    case 'pm': {
      const isIncome = cmd === 'pm';
      if (!args) {
        return {
          text: isIncome
            ? 'Format: `/pm [sumber] <nominal>, ...`\nContoh: `/pm 50k` atau `/pm uang saku 500rb, freelance 1.5jt`'
            : 'Format: `/k [item] <nominal>, ...`\nContoh: `/k 50k` atau `/k makan siang 18rb, bensin 25.000, kopi 20k`',
        };
      }

      const segments = args
        .split(/[,;\n]+/)
        .map((s) => s.trim())
        .filter(Boolean);
      const parsedItems = [];

      for (const seg of segments) {
        let item = '';
        let nominal = 0;

        // Pattern A: bare nominal ("/pm 50k", "/k 50.000", "/pm +Rp 50.000")
        const bareNum = seg.match(/^[+-]?\s*(?:rp\.?\s*)?(\d+(?:[.,]\d+)*)\s*(rb|ribu|k|jt|juta)?$/i);
        // Pattern B: nominal first then label ("/pm 50k uang saku", "/k 20k kopi")
        const numFirst =
          !bareNum &&
          seg.match(
            /^[+-]?\s*(?:rp\.?\s*)?(\d+(?:[.,]\d+)*)\s*(rb|ribu|k|jt|juta)?\s+(?:dari\s+|untuk\s+|buat\s+)?([a-zA-Z0-9\s&()\-/]{2,45})$/i
          );
        // Pattern C: label first then nominal ("/k makan siang 18.000", "/pm uang saku 500rb")
        const labelFirst =
          !bareNum &&
          !numFirst &&
          seg.match(/^([a-zA-Z0-9\s&()\-/]+?)\s+[+-]?\s*(?:rp\.?\s*)?(\d+(?:[.,]\d+)*)\s*(rb|ribu|k|jt|juta)?$/i);

        if (bareNum) {
          item = isIncome ? 'Uang Masuk' : 'Pengeluaran';
          nominal = parseIndonesianNominal(bareNum[1], bareNum[2]);
        } else if (numFirst) {
          nominal = parseIndonesianNominal(numFirst[1], numFirst[2]);
          item = numFirst[3].trim();
        } else if (labelFirst) {
          item = labelFirst[1].trim();
          nominal = parseIndonesianNominal(labelFirst[2], labelFirst[3]);
        } else {
          continue;
        }

        if (!item || !Number.isFinite(nominal) || nominal <= 0) continue;
        parsedItems.push({
          item: item.charAt(0).toUpperCase() + item.slice(1),
          nominal,
          kategori: isIncome ? normalizeIncomeCategory(item) : normalizeCategory(item),
          tipe: isIncome ? 'PEMASUKAN' : 'PENGELUARAN',
        });
      }

      if (!parsedItems.length) {
        return {
          text: isIncome
            ? 'Nominal belum terbaca. Contoh: `/pm 50k` atau `/pm uang saku 500rb, cashback 25k`.'
            : 'Nominal belum terbaca. Contoh: `/k 50k` atau `/k makan siang 18rb, kopi 20k`.',
        };
      }

      const created = pengeluaranRepo.createMany(parsedItems, nowParts.dateStr, isIncome ? 'PEMASUKAN' : 'PENGELUARAN');
      emitDataChange('pengeluaran', 'whatsapp');
      if (!isIncome) {
        checkBudgetThresholds(nowParts.monthStr).catch(() => {});
      }
      const total = created.reduce((sum, x) => sum + x.nominal, 0);
      const sign = isIncome ? '+' : '-';
      const lines = created
        .map((e) => `• ${e.item} — *${sign}${formatRupiah(e.nominal)}* _(${e.kategori})_`)
        .join('\n');

      return {
        text: isIncome
          ? `💰 *Pemasukan Tercatat (${nowParts.dateStr}):*\n${lines}\n\n*Total Masuk:* ${formatRupiah(total)}`
          : `💸 *Pengeluaran Tercatat (${nowParts.dateStr}):*\n${lines}\n\n*Total Keluar:* ${formatRupiah(total)}`,
      };
    }

    case 'ut':
    case 'ubahtransaksi':
    case 'koreksi': {
      const formatRecentFinance = () => {
        const recent = pengeluaranRepo.list({}).slice(0, 5);
        if (!recent.length) {
          return '📊 Belum ada transaksi keuangan tercatat.';
        }
        const lines = recent.map((r, i) => {
          const sign = r.tipe === 'PEMASUKAN' ? '+' : '-';
          const icon = r.tipe === 'PEMASUKAN' ? '🟢' : '🔴';
          return `${i + 1}. \`#${r.id}\` ${icon} *${r.item}* — *${sign}${formatRupiah(r.nominal)}* _(${r.kategori}, ${r.tanggal})_`;
        });
        return (
          `✏️ *5 Transaksi Keuangan Terbaru:*\n\n${lines.join('\n')}\n\n` +
          `*Cara koreksi cepat:*\n` +
          `• \`/ut pemasukan\` — Ubah transaksi terakhir jadi Pemasukan\n` +
          `• \`/ut pengeluaran\` — Ubah transaksi terakhir jadi Pengeluaran\n` +
          `• \`/ut 75k\` — Ubah nominal transaksi terakhir\n` +
          `• \`/ut #${recent[0].id} | pemasukan | Uang Saku | 50k\` — Ubah transaksi spesifik\n` +
          `• \`/ht\` atau \`/ht #${recent[0].id}\` — Hapus transaksi`
        );
      };

      if (!args) {
        return { text: formatRecentFinance() };
      }

      const parseTypeWord = (s) => {
        const low = String(s || '').trim().toLowerCase();
        if (/^(?:pemasukan|income|masuk|(?:uang|duit)\s+masuk|\+)$/.test(low)) return 'PEMASUKAN';
        if (/^(?:pengeluaran|expense|keluar|(?:uang|duit)\s+keluar|-)$/.test(low)) return 'PENGELUARAN';
        return null;
      };
      const parseNomWord = (s) => {
        const m = String(s || '')
          .trim()
          .match(/^[+-]?\s*(?:rp\.?\s*)?(\d+(?:[.,]\d+)*)\s*(rb|ribu|k|jt|juta)?$/i);
        if (!m) return 0;
        const n = parseIndonesianNominal(m[1], m[2]);
        return n >= 100 && n <= 1_000_000_000 ? n : 0;
      };

      let targetQuery = 'terakhir';
      const patch = {};

      if (args.includes('|')) {
        const segs = args
          .split('|')
          .map((s) => s.trim())
          .filter(Boolean);
        let changeSegs = segs;
        if (segs.length >= 2) {
          const firstIsIdOrLatest = /^(?:#\d+|terakhir|barusan|tadi|terbaru|last|latest)$/i.test(segs[0]);
          const firstIsType = Boolean(parseTypeWord(segs[0]));
          const firstIsNom = parseNomWord(segs[0]) > 0;
          if (firstIsIdOrLatest || (!firstIsType && !firstIsNom)) {
            targetQuery = segs[0];
            changeSegs = segs.slice(1);
          }
        }
        for (const seg of changeSegs) {
          const t = parseTypeWord(seg);
          if (t && !patch.tipe) {
            patch.tipe = t;
            continue;
          }
          const n = parseNomWord(seg);
          if (n > 0 && !patch.nominal) {
            patch.nominal = n;
            continue;
          }
          const d = normalizeDateStr(seg);
          if (d && !patch.tanggal) {
            patch.tanggal = d;
            continue;
          }
          if (!patch.item) {
            patch.item = seg.replace(/^(?:nama|item)\s+/i, '').trim();
          }
        }
      } else {
        let rest = args.trim();
        const leadId = rest.match(/^(#\d+|terakhir|barusan|tadi)\s+([\s\S]+)$/i);
        if (leadId) {
          targetQuery = leadId[1].trim();
          rest = leadId[2].trim();
        }
        const pureType = parseTypeWord(rest);
        const pureNom = parseNomWord(rest);
        if (pureType) {
          patch.tipe = pureType;
        } else if (pureNom > 0) {
          patch.nominal = pureNom;
        } else {
          const nameLead = rest.match(/^(?:nama|item)\s+([\s\S]+)$/i);
          if (nameLead) {
            patch.item = nameLead[1].trim();
          } else {
            const typeThenRest = rest.match(
              /^(pemasukan|income|masuk|pengeluaran|expense|keluar)\s+([\s\S]+)$/i
            );
            if (typeThenRest) {
              patch.tipe = parseTypeWord(typeThenRest[1]);
              const tail = typeThenRest[2].trim();
              const tailNom = parseNomWord(tail);
              if (tailNom > 0) {
                patch.nominal = tailNom;
              } else {
                const labelNom = tail.match(
                  /^([a-zA-Z0-9\s&()\-/]{2,45}?)\s+[+-]?\s*(?:rp\.?\s*)?(\d+(?:[.,]\d+)*)\s*(rb|ribu|k|jt|juta)?$/i
                );
                if (labelNom) {
                  patch.item = labelNom[1].trim();
                  patch.nominal = parseIndonesianNominal(labelNom[2], labelNom[3]);
                } else {
                  patch.item = tail;
                }
              }
            } else {
              const labelNom = rest.match(
                /^([a-zA-Z0-9\s&()\-/]{2,45}?)\s+[+-]?\s*(?:rp\.?\s*)?(\d+(?:[.,]\d+)*)\s*(rb|ribu|k|jt|juta)?$/i
              );
              if (labelNom) {
                patch.item = labelNom[1].trim();
                patch.nominal = parseIndonesianNominal(labelNom[2], labelNom[3]);
              }
            }
          }
        }
      }

      if (!Object.keys(patch).length) {
        return {
          text:
            'Perubahan belum terbaca.\n' +
            'Contoh:\n' +
            '• `/ut pemasukan` — ubah transaksi terakhir jadi Pemasukan\n' +
            '• `/ut 75k` — ubah nominal transaksi terakhir\n' +
            '• `/ut #id | pemasukan | Uang Saku | 50k`',
        };
      }

      const target = pengeluaranRepo.findRecentByQuery(targetQuery)[0] || null;
      if (!target) {
        return {
          text: `Transaksi *"${targetQuery}"* tidak ditemukan.\nKetik \`/ut\` untuk melihat daftar transaksi terbaru.`,
        };
      }

      if (patch.item) {
        patch.item = patch.item.charAt(0).toUpperCase() + patch.item.slice(1);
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

    case 'ht':
    case 'hapustransaksi':
    case 'bataltransaksi': {
      if (/^(?:list|daftar|lihat|cek)$/i.test(args)) {
        const recent = pengeluaranRepo.list({}).slice(0, 5);
        if (!recent.length) {
          return { text: '📊 Belum ada transaksi keuangan tercatat.' };
        }
        const lines = recent.map((r, i) => {
          const sign = r.tipe === 'PEMASUKAN' ? '+' : '-';
          const icon = r.tipe === 'PEMASUKAN' ? '🟢' : '🔴';
          return `${i + 1}. \`#${r.id}\` ${icon} *${r.item}* — *${sign}${formatRupiah(r.nominal)}* _(${r.kategori}, ${r.tanggal})_`;
        });
        return {
          text: `🗑️ *5 Transaksi Keuangan Terbaru:*\n\n${lines.join('\n')}\n\n_Hapus dengan \`/ht #id\` atau \`/ht\` untuk menghapus yang paling baru._`,
        };
      }

      let query = args || 'terakhir';
      let filterTipe;
      const tipePrefix = query.match(/^(pengeluaran|pemasukan)(?:\s+([\s\S]+))?$/i);
      if (tipePrefix) {
        filterTipe = tipePrefix[1].toUpperCase();
        query = (tipePrefix[2] || 'terakhir').trim();
      }

      const target = pengeluaranRepo.findRecentByQuery(query, filterTipe ? { tipe: filterTipe } : {})[0] || null;
      if (!target) {
        return {
          text: `Transaksi keuangan *"${args || 'terakhir'}"* tidak ditemukan.\nKetik \`/ht list\` untuk melihat daftar transaksi terbaru.`,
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

    case 'rk': {
      const mode = args.toLowerCase();
      let start = nowParts.dateStr;
      let end = nowParts.dateStr;
      let label = `Hari Ini (${nowParts.dateStr})`;
      let isAllTime = false;

      if (mode.startsWith('semua') || mode.startsWith('total') || mode.startsWith('all')) {
        start = undefined;
        end = undefined;
        label = 'Keseluruhan (Semua Waktu)';
        isAllTime = true;
      } else if (mode.startsWith('minggu')) {
        start = shiftDateStr(nowParts.dateStr, -6);
        label = `7 Hari Terakhir (${start} s/d ${end})`;
      } else if (mode.startsWith('bulan')) {
        start = `${nowParts.monthStr}-01`;
        label = `Bulan Ini (${nowParts.monthStr})`;
      }

      const summary = isAllTime
        ? pengeluaranRepo.getSummary({})
        : pengeluaranRepo.getSummary({ tanggal_mulai: start, tanggal_akhir: end });
      const allTime = pengeluaranRepo.getAllTimeTotals();
      const totalPrefix = allTime.balance > 0 ? '+' : allTime.balance < 0 ? '-' : '';
      const totalSaldoStr = `${totalPrefix}${formatRupiah(Math.abs(allTime.balance))}`;

      if (!summary.count) {
        return {
          text: `📊 Belum ada catatan keuangan untuk *${label}*.\n💰 *Saldo Bersih Keseluruhan:* ${totalSaldoStr} _(${allTime.count} transaksi)_`,
        };
      }

      const incLines = Object.entries(summary.incomeByCategory || {})
        .filter(([, val]) => val > 0)
        .sort((a, b) => b[1] - a[1])
        .map(([cat, val]) => `• ${cat}: *${formatRupiah(val)}*`)
        .join('\n');

      const expLines = Object.entries(summary.byCategory)
        .filter(([, val]) => val > 0)
        .sort((a, b) => b[1] - a[1])
        .map(([cat, val]) => `• ${cat}: *${formatRupiah(val)}*`)
        .join('\n');

      const saldoPrefix = summary.balance > 0 ? '+' : summary.balance < 0 ? '-' : '';
      const saldoStr = `${saldoPrefix}${formatRupiah(Math.abs(summary.balance))}`;

      const parts = [
        `📊 *Rekap Keuangan — ${label}*`,
        `Transaksi: ${summary.count}`,
        `🟢 *Pemasukan:* ${formatRupiah(summary.totalIncome)}`,
        `🔴 *Pengeluaran:* ${formatRupiah(summary.totalExpense)}`,
      ];
      if (isAllTime) {
        parts.push(`💰 *Saldo Bersih Keseluruhan:* ${saldoStr}`);
      } else {
        parts.push(`📈 *Selisih Periode:* ${saldoStr}`);
        parts.push(`💰 *Saldo Bersih Keseluruhan:* ${totalSaldoStr}`);
      }
      if (incLines) parts.push(`\n*Rincian Pemasukan:*\n${incLines}`);
      if (expLines) parts.push(`\n*Rincian Pengeluaran:*\n${expLines}`);

      return { text: parts.join('\n') };
    }

    /* ==================== QUICK REMINDER (/r) ==================== */
    case 'r': {
      if (!args) {
        const active = reminderRepo.list({ selesai: 0 });
        if (!active.length) {
          return {
            text: '⏰ Tidak ada pengingat cepat aktif.\nPasang dengan `/r 30m angkat jemuran` atau `/r 2j bayar kos`.',
          };
        }
        const lines = active.map((r, i) => `${i + 1}. \`#${r.id}\` *${r.pesan}* — ${r.trigger_at} WIB`);
        return {
          text: `⏰ *Pengingat Cepat Aktif (${active.length}):*\n\n${lines.join('\n')}\n\n_Hapus cepat: \`/hr #id\` atau \`/hr <pesan>\`._`,
        };
      }

      const rDelSub = args.match(/^(?:hapus|del|delete)(?:\s+([\s\S]*))?$/i);
      if (rDelSub) {
        const res = deleteOwnerAlarms({ scope: 'REMINDER', query: (rDelSub[1] || '').trim(), now });
        return { text: res.text };
      }

      const rMatch = args.match(/^(\d{1,3})\s*(m|mnt|menit|j|jam)?\s+([\s\S]+)$/i);
      if (!rMatch) {
        return {
          text: 'Format: `/r <durasi> <pesan>`\nContoh: `/r 30m angkat jemuran`, `/r 2j minum obat`, atau `/r 15 matiin kompor`.',
        };
      }
      const qty = Number(rMatch[1]);
      const unit = (rMatch[2] || 'm').toLowerCase();
      const mins = unit.startsWith('j') ? qty * 60 : qty;
      const rawPesan = rMatch[3].trim();
      const ringFlag = inferRingLoud(rawPesan) === true;
      const pesan = rawPesan
        .replace(/(?:pakai|pake|dengan)\s+(?:ring|dering(?:\s+keras)?|alarm\s+keras)\b/gi, ' ')
        .replace(/\b(?:ring|dering(?:\s+keras)?)\s*$/i, '')
        .replace(/\s+/g, ' ')
        .trim() || rawPesan;
      if (mins < 1 || mins > 1440) {
        return { text: 'Durasi pengingat cepat harus antara 1 menit sampai 24 jam.' };
      }
      const target = addMinutesWib(mins, now);
      const saved = reminderRepo.create({ pesan, trigger_at: target.dateTimeStr, ring_loud: ringFlag ? 1 : 0 });
      emitDataChange('reminder', 'whatsapp');
      const modeLine = saved.ring_loud ? '\n• Mode: _Dering Keras [RING] (MacroDroid)_' : '';
      return {
        text: `⏰ *Pengingat Cepat Dipasang!*\n• Pesan: *${saved.pesan}*\n• Akan berbunyi: *${target.timeStr} WIB* (${target.dateStr}, ${mins} menit lagi)${modeLine}`,
      };
    }

    /* ==================== HABIT TRACKER (/h) ==================== */
    case 'h': {
      if (!args) {
        const data = habitRepo.getDashboardData(14, now);
        if (!data.habits.length) {
          return {
            text: '🔥 Belum ada habit yang terdaftar.\nTambah habit baru dengan `/h + Olahraga 30 menit` atau dari Web Dashboard.',
          };
        }
        const lines = data.habits.map(
          (h, i) => `${i + 1}. ${h.doneToday ? '✅' : '⬜'} *${h.nama}* — 🔥 ${h.streak} hari`
        );
        return {
          text: `🔥 *Habit Harian (${data.summary.doneTodayCount}/${data.summary.totalHabits} selesai):*\n\n${lines.join('\n')}\n\n_Ketik \`/h <nama habit>\` untuk centang, atau \`/h + <habit baru>\` untuk menambah._`,
        };
      }

      if (args.startsWith('+')) {
        const raw = args.slice(1).trim();
        const [nama, target] = parsePipe(raw);
        if (!nama) {
          return { text: 'Format tambah habit: `/h + <nama habit>` atau `/h + Olahraga | 30 menit`' };
        }
        const created = habitRepo.create({ nama, target_harian: target });
        emitDataChange('habits', 'whatsapp');
        return {
          text: `🔥 *Habit Baru Ditambahkan:*\n• *${created.nama}*${created.target_harian ? ` (${created.target_harian})` : ''}\nKetik \`/h ${created.nama.split(' ')[0].toLowerCase()}\` setiap hari untuk menjaga streak!`,
        };
      }

      const found = habitRepo.findByKeyword(args);
      if (!found) {
        return {
          text: `Habit *"${args}"* belum terdaftar.\nKetik \`/h + ${args}\` untuk menambahkannya, atau \`/h\` untuk lihat daftar habit.`,
        };
      }
      habitRepo.toggleDate(found.id, nowParts.dateStr, true);
      emitDataChange('habits', 'whatsapp');
      const updated = habitRepo.getDashboardData(14, now).habits.find((x) => x.id === found.id);
      return {
        text: `✅ Mantap! Habit *${found.nama}* tercatat selesai hari ini!\n🔥 Streak saat ini: *${updated?.streak || 1} hari berturut-turut*.`,
      };
    }

    /* ==================== FOCUS / POMODORO (/fokus) ==================== */
    case 'fokus':
    case 'focus': {
      if (!args) {
        const active = focusRepo.getActive();
        const stats = focusRepo.getTodayStats(now);
        if (!active) {
          return {
            text: `🍅 Tidak ada sesi fokus berjalan.\n📊 Hari ini: *${stats.todaySessions} sesi (${stats.todayMinutes} menit)*.\nMulai dengan \`/fokus 25 belajar PCD\`.`,
          };
        }
        const remMin = Math.max(0, Math.ceil((new Date(active.endsAtIso).getTime() - now.getTime()) / 60000));
        return {
          text: `🍅 *Sesi Fokus Sedang Berjalan:*\n• Topik: *${active.label}*\n• Sisa waktu: *±${remMin} menit* (selesai ${active.endsAtDisplay} WIB)\n\n_Ketik \`/fokus stop\` untuk menghentikan._`,
        };
      }

      if (/^(stop|batal|berhenti|off)$/i.test(args)) {
        const stopped = focusRepo.stop();
        emitDataChange('focus', 'whatsapp');
        return {
          text: stopped ? `⏹️ Sesi fokus *${stopped.label}* dihentikan.` : 'Tidak ada sesi fokus yang sedang berjalan.',
        };
      }

      const fMatch = args.match(/^(\d{1,3})\s*(?:m|mnt|menit)?(?:\s+([\s\S]+))?$/i);
      const dur = fMatch ? Number(fMatch[1]) : 25;
      const label = fMatch ? (fMatch[2] || 'Sesi Fokus').trim() : args.trim();
      const session = focusRepo.start({ label, durationMinutes: dur, now });
      emitDataChange('focus', 'whatsapp');
      return {
        text: `🍅 *Mode Fokus Dimulai (${session.durationMinutes} menit)!*\n• Topik: *${session.label}*\n• Selesai pukul: *${session.endsAtDisplay} WIB*\n\nFokus dulu ya, nanti aku kabari pas waktunya istirahat!`,
      };
    }

    /* ==================== CATATAN KULIAH & IDE (/n) ==================== */
    case 'n':
    case 'catatan': {
      if (!args) {
        const list = catatanRepo.list();
        if (!list.length) {
          return {
            text: '📚 Belum ada catatan kuliah/ide.\nTambah cepat dengan `/n Kriptografi | Enkripsi AES | - Poin 1\\n- Poin 2` atau kirim Voice Note ke chat ini.',
          };
        }
        const lines = list
          .slice(0, 10)
          .map((n, i) => `${i + 1}. *[${n.kategori}]* *${n.judul}* _(${n.sumber_tipe})_`);
        return {
          text: `📚 *Catatan Kuliah & Ide (${list.length}):*\n\n${lines.join('\n')}\n\n_Ketik \`/n cari <kata kunci>\` untuk membaca ringkasan._`,
        };
      }

      const searchCmd = args.match(/^(?:cari|search)\s+([\s\S]+)$/i);
      if (searchCmd) {
        const query = searchCmd[1].trim();
        const matches = catatanRepo.search(query);
        if (!matches.length) {
          return { text: `📚 Tidak ditemukan catatan yang cocok dengan *"${query}"*.` };
        }
        const blocks = matches.slice(0, 4).map((n, i) => {
          const preview = n.ringkasan.length > 400 ? `${n.ringkasan.slice(0, 400)}...` : n.ringkasan;
          return `${i + 1}. *${n.judul}* _[${n.kategori} · ${n.sumber_tipe}]_\n${preview}`;
        });
        return {
          text: `📚 *Hasil Pencarian Catatan "${query}" (${matches.length}):*\n\n${blocks.join('\n\n')}`,
        };
      }

      const parts = args.split('|').map((s) => s.trim()).filter(Boolean);
      if (parts.length < 2) {
        return {
          text: 'Format: `/n <Kategori> | <Judul> | <Ringkasan>` atau `/n <Judul> | <Ringkasan>` atau `/n cari <kata kunci>`.',
        };
      }

      let kategori = 'Umum';
      let judul = '';
      let ringkasan = '';
      if (parts.length >= 3) {
        kategori = parts[0];
        judul = parts[1];
        ringkasan = parts.slice(2).join(' | ');
      } else {
        judul = parts[0];
        ringkasan = parts[1];
      }

      const saved = catatanRepo.create({
        judul,
        kategori,
        ringkasan,
        sumber_tipe: 'TEXT',
      });
      emitDataChange('catatan', 'whatsapp');
      return {
        text: `📚 *Catatan Tersimpan:*\n• Judul: *${saved.judul}*\n• Kategori: *${saved.kategori}*\n\n${saved.ringkasan}`,
      };
    }

    /* ==================== AI PARTNER IDEAS & MONTHLY RECAP ==================== */
    case 'ide': {
      const prompt = args || 'Berikan rekomendasi ide kado dan ide date untuk pacar saya';
      const memories = memoriRepo.list({ limit: 15 });
      const unfulfilledAll = wishlistRepo.list().filter((item) => !item.terpenuhi);
      const wishlists = unfulfilledAll.filter((item) => item.tipe === 'WISHLIST');
      const moments = unfulfilledAll.filter((item) => item.tipe === 'MOMEN');
      const isGift = /\b(kado|hadiah|gift|wishlist)\b/i.test(prompt);
      const isDate = /\b(date|kencan|weekend|jalan)\b/i.test(prompt);
      const mode = isGift && !isDate ? 'gift' : isDate && !isGift ? 'date' : 'auto';
      const answer = await generatePartnerRecommendation(
        { prompt, mode, memories, wishlists, moments, noEmoji: false },
        now
      );
      return { text: `💝 *Smart Date & Gift Assistant:*\n\n${answer}` };
    }

    case 'rekappacar': {
      const sinceDate = shiftDateStr(nowParts.dateStr, -30);
      const memories = memoriRepo.list({ tanggal_mulai: sinceDate, tanggal_akhir: nowParts.dateStr, limit: 35 });
      const recap = await generateMonthlyPartnerRecap(memories, `30 Hari Terakhir (${sinceDate} s/d ${nowParts.dateStr})`, now);
      return { text: `💝 *Rekap Memori Pacar (30 Hari Terakhir):*\n\n${recap}` };
    }

    /* ==================== UTILITAS ==================== */
    case 'log':
    case 'logs': {
      const logs = auditRepo.list({ limit: 10 });
      const stats = auditRepo.getStats();
      if (!logs.length) {
        return { text: '🛡️ Belum ada riwayat akses Web Dashboard yang tercatat.' };
      }
      const badgeMap = {
        LOGIN_BERHASIL: '✅ Login Berhasil',
        PIN_SALAH: '🚨 PIN Salah',
        AKSES_DITOLAK: '⛔ Akses Ditolak',
        LOGOUT: '🔒 Logout',
      };
      const lines = logs.map(
        (l, i) =>
          `${i + 1}. *${badgeMap[l.event] || l.event}* — ${l.waktu}\n    IP: \`${l.ip || '-'}\` | ${l.lokasi || '-'}\n    Perangkat: ${l.device || '-'}`
      );
      return {
        text: `🛡️ *Log Keamanan Web Dashboard*\nTotal: ${stats.total} | Berhasil: ${stats.successCount} | PIN Salah: ${stats.failedCount} | IP Unik: ${stats.uniqueIps}\n\n${lines.join('\n\n')}`,
      };
    }

    case 'ring': {
      const delaySec = args ? Math.max(0, Math.min(60, Math.round(Number(args) || 0))) : 0;
      if (delaySec > 0) {
        const timer = setTimeout(() => {
          sendRingTestNotification('Test Dering Keras HP (ntfy Urgent)').catch(() => {});
        }, delaySec * 1000);
        timer.unref?.();
        return {
          text: `🔔 Siap! Sinyal dering keras (WA + ntfy Urgent) akan dikirim dalam *${delaySec} detik*.\nSilakan kunci layar HP sekarang untuk menguji dering!`,
        };
      }
      await sendRingTestNotification('Test Dering Keras HP (ntfy Urgent)');
      return { skipReply: true };
    }

    case 'ntfy': {
      const s = settingsRepo.getNotificationSettings();
      return {
        text: [
          '🔔 *Pengaturan Dering Keras HP via `ntfy`*',
          `• Status: *${s.ntfyEnabled ? 'Aktif (Priority 5 / Urgent)' : 'Nonaktif'}*`,
          `• Server: \`${s.ntfyServer || 'https://ntfy.sh'}\``,
          `• Topik Rahasia Kamu:\n\`${s.ntfyTopic}\``,
          '',
          '*Cara Pasang di HP Android (30 Detik):*',
          '1. Install *ntfy* di Play Store (oleh Philipp C. Heckel).',
          '2. Buka ntfy → tap tombol *+* → tempel topik rahasia di atas → tap *Subscribe*.',
          '3. Buka *Settings* di ntfy → aktifkan *Keep alerting for highest priority* (biar berdering terus seperti ditelepon).',
          '4. Uji coba dengan kirim `/ring 5` di chat ini lalu kunci layar HP!',
        ].join('\n'),
      };
    }

    /* ==================== KONTAK PROFIL & OUTBOUND ALARMS (/kontak, /hapuskontak, /kirim, /stopkirim) ==================== */
    case 'hapuskontak': {
      if (!args) {
        return { text: 'Format: `/hapuskontak <nama / nomor / NIK>`\nContoh: `/hapuskontak Budi`' };
      }
      const target = contactRepo.findByNameOrNumber(args);
      if (!target) {
        return { text: `Kontak *"${args}"* tidak ditemukan. Ketik \`/kontak\` untuk melihat semua kontak.` };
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

    case 'kontak': {
      if (!args) {
        const list = contactRepo.list({}, now);
        if (!list.length) {
          return {
            text:
              '📇 Belum ada kontak tersimpan.\n' +
              '• Simpan cepat WA: `/kontak pacar 08123456789`\n' +
              '• Simpan profil lengkap: `/kontak + nama: Rina Putri | nik: 3201... | lahir: 2003-05-14 | alamat: Bandung | hp: 0812...`',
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
          if (Number(c.can_use_bot) === 1) meta.push('*[VIP Bot]*');
          return `${i + 1}. ${title}${meta.length ? ` — ${meta.join(' · ')}` : ''}${c.alamat ? `\n    📍 ${c.alamat}` : ''}`;
        });
        return {
          text: `📇 *Daftar Kontak & Profil (${list.length}):*\n\n${lines.join('\n')}\n\n_Ketik \`/kontak <nama>\` untuk melihat data diri lengkap (+ foto profil)._`,
        };
      }

      const delMatch = args.match(/^(?:hapus|delete|del)\s+([\s\S]+)$/i);
      if (delMatch) {
        const target = contactRepo.findByNameOrNumber(delMatch[1].trim());
        if (!target) {
          return { text: `Kontak *"${delMatch[1].trim()}"* tidak ditemukan.` };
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

      const fotoMatch = args.match(/^foto\s+([\s\S]+)$/i);
      if (fotoMatch) {
        if (!(mediaBuffer && mediaType === 'image')) {
          return { text: 'Kirim foto disertai caption `/kontak foto <nama kontak>` untuk memperbarui foto profil.' };
        }
        const target = contactRepo.findByNameOrNumber(fotoMatch[1].trim());
        if (!target) {
          return { text: `Kontak *"${fotoMatch[1].trim()}"* belum ditemukan.` };
        }
        const fotoPath = saveMediaFile(
          getActiveUploadsDir('contacts'),
          'uploads/contacts',
          mediaBuffer,
          mimeType,
          fileName || target.nama
        );
        const updated = contactRepo.update(target.id, { foto_path: fotoPath }, now);
        emitDataChange('contacts', 'whatsapp');
        emitDataChange('outbound', 'whatsapp');
        return {
          text: formatContactCard(updated, { heading: '📸 *Foto Profil Kontak Diperbarui*' }),
        };
      }

      if (args.startsWith('+') || args.includes('|')) {
        const rawBody = args.replace(/^\+\s*/, '').trim();
        const segments = rawBody.split('|').map((s) => s.trim());
        const hasKeyValue = segments.some((s) =>
          /^(?:nama(?:\s+lengkap)?|panggilan|alias|nik|no(?:mor)?(?:\s*wa|\s*hp)?|hp|wa|telp|lahir|tgl\s*lahir|tanggal\s*lahir|ultah|umur|usia|alamat|domisili|relasi|hubungan|catatan|note)\s*[:=]/i.test(
            s
          )
        );

        const fields = {};
        if (hasKeyValue) {
          for (const seg of segments) {
            const kv = seg.match(/^([^:=]+?)\s*[:=]\s*([\s\S]+)$/);
            if (!kv) {
              if (!fields.nama_lengkap && seg) fields.nama_lengkap = seg;
              continue;
            }
            const k = kv[1].trim().toLowerCase();
            const v = kv[2].trim();
            if (!v || v === '-') continue;
            if (/^nama\s+lengkap$/.test(k)) fields.nama_lengkap = v;
            else if (/^(?:nama|panggilan|alias)$/.test(k)) {
              if (!fields.nama) fields.nama = v;
              else if (!fields.nama_lengkap) fields.nama_lengkap = v;
            } else if (/^nik$/.test(k)) fields.nik = v;
            else if (/^(?:no(?:mor)?(?:\s*wa|\s*hp)?|hp|wa|telp)$/.test(k)) fields.nomor = v;
            else if (/^(?:lahir|tgl\s*lahir|tanggal\s*lahir|ultah)$/.test(k)) fields.tanggal_lahir = v;
            else if (/^(?:umur|usia)$/.test(k)) fields.umur = v;
            else if (/^(?:alamat|domisili)$/.test(k)) fields.alamat = v;
            else if (/^(?:relasi|hubungan)$/.test(k)) fields.relasi = v;
            else if (/^(?:catatan|note)$/.test(k)) fields.catatan = v;
          }
        } else {
          const cleanSeg = (val) => (val && val !== '-' ? val.trim() : '');
          const s0 = cleanSeg(segments[0]);
          const s1 = cleanSeg(segments[1]);
          const s2 = cleanSeg(segments[2]);
          const s3 = cleanSeg(segments[3]);
          const s4 = cleanSeg(segments[4]);
          if (s0) {
            fields.nama_lengkap = s0;
            fields.nama = s0;
          }
          if (s1) fields.nomor = s1;
          if (s2) fields.tanggal_lahir = s2;
          if (s3) fields.nik = s3;
          if (s4) fields.alamat = s4;
        }

        if (!fields.nama && fields.nama_lengkap) fields.nama = fields.nama_lengkap;
        if (!fields.nama) {
          return {
            text:
              'Format simpan profil kontak:\n' +
              '• `/kontak + nama: Rina Putri | nik: 3201... | lahir: 2003-05-14 | alamat: Bandung | hp: 0812...`\n' +
              '• Atau: `/kontak + Nama Lengkap | Nomor WA | YYYY-MM-DD | NIK | Alamat`',
          };
        }

        if (mediaBuffer && mediaType === 'image') {
          fields.foto_path = saveMediaFile(
            getActiveUploadsDir('contacts'),
            'uploads/contacts',
            mediaBuffer,
            mimeType,
            fileName || fields.nama
          );
        }

        let saveRes;
        try {
          saveRes = contactRepo.saveWithDedupe(fields, now);
        } catch (err) {
          return { text: `⚠️ ${err.message}` };
        }

        const { contact: saved, action } = saveRes;
        if (action !== 'unchanged') {
          emitDataChange('contacts', 'whatsapp');
          emitDataChange('outbound', 'whatsapp');
          emitDataChange('wishlist', 'whatsapp');
        }
        const heading =
          action === 'unchanged'
            ? 'ℹ️ *Kontak Sudah Ada (Data Sama, Tidak Diduplikasi)*'
            : action === 'updated'
              ? '✏️ *Profil Kontak Diperbarui (Tanpa Duplikat)*'
              : '✅ *Profil Kontak Tersimpan*';
        const syncNote = saved.tanggal_lahir
          ? `\n\n🎉 _Otomatis masuk ke Momen Spesial: *Ulang Tahun ${saved.display_name || saved.nama}* (Tahunan)._`
          : '';
        return {
          text: `${formatContactCard(saved, { heading })}${syncNote}`,
        };
      }

      const kMatch = args.match(/^(.+?)\s+([+\d][\d\s\-()]{8,18})$/);
      if (kMatch && !/^cari\b/i.test(kMatch[1].trim())) {
        const fields = { nama: kMatch[1].trim(), nomor: kMatch[2].trim() };
        if (mediaBuffer && mediaType === 'image') {
          fields.foto_path = saveMediaFile(
            getActiveUploadsDir('contacts'),
            'uploads/contacts',
            mediaBuffer,
            mimeType,
            fileName || fields.nama
          );
        }
        const saved = contactRepo.upsert(fields, now);
        emitDataChange('contacts', 'whatsapp');
        emitDataChange('outbound', 'whatsapp');
        return {
          text: `✅ *Kontak Tersimpan:*\n• Nama: *${saved.nama}*\n• Nomor WA: \`${saved.nomor}\`${saved.foto_path ? '\n• Foto Profil: Tersimpan' : ''}`,
        };
      }

      const searchQuery = args.replace(/^(?:cari|search|info|lihat)\s+/i, '').trim();
      const matches = contactRepo.search(searchQuery, now);
      if (!matches.length) {
        return {
          text:
            `Kontak *"${searchQuery}"* belum ditemukan.\n` +
            `• Simpan cepat: \`/kontak ${searchQuery} 0812xxxxxxxx\`\n` +
            `• Simpan profil lengkap: \`/kontak + nama: ${searchQuery} | nik: ... | lahir: YYYY-MM-DD | alamat: ...\``,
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

      const cards = matches.slice(0, 5).map((c, i) => formatContactCard(c, { heading: `${i + 1}. *${c.display_name || c.nama}*` }));
      const firstPhoto = matches.find((c) => {
        const p = c.foto_path ? resolveUploadPath(c.foto_path) : null;
        return p && fs.existsSync(p);
      });
      return {
        text: `📇 *Hasil Pencarian Kontak "${searchQuery}" (${matches.length}):*\n\n${cards.join('\n\n')}`,
        imagePath: firstPhoto ? resolveUploadPath(firstPhoto.foto_path) : null,
      };
    }

    case 'vip': {
      if (!args) {
        const vips = contactRepo.listVip();
        const envVips =
          getCurrentUserId() === 1
            ? [process.env.NOMOR_PACAR, process.env.VIP_NUMBERS]
                .filter(Boolean)
                .join(',')
                .split(',')
                .map((s) => normalizeWaPhone(s))
                .filter(Boolean)
            : [];
        const lines = vips.map((c, i) => `${i + 1}. *${c.nama}* (\`${c.nomor}\`) — _Aktif via Kontak_`);
        for (const num of envVips) {
          if (!vips.some((v) => v.nomor === num)) {
            lines.push(`${lines.length + 1}. \`${num}\` — _Aktif via .env (NOMOR_PACAR)_`);
          }
        }
        if (!lines.length) {
          return {
            text:
              '🛡️ *Akses Bot VIP Terbatas (Kosong)*\nBelum ada kontak yang diberi akses bot VIP.\n\nAktifkan dengan: `/vip pacar on`\nMatikan dengan: `/vip pacar off`',
          };
        }
        return {
          text:
            `🛡️ *Daftar Pengguna Bot VIP Terbatas (${lines.length}):*\n\n${lines.join('\n')}\n\n` +
            `_Pengguna VIP hanya bisa chat AI, buat gambar AI, dan pasang alarm (diri sendiri / ke kamu). Seluruh data pribadimu tetap terkunci._\n` +
            `Ubah izin: \`/vip <kontak/nomor> on|off\``,
        };
      }

      const vMatch = args.match(/^(.+?)\s+(on|off|aktif|nonaktif|ya|tidak|1|0)$/i);
      if (!vMatch) {
        return {
          text: 'Format: `/vip <nama kontak / nomor> <on|off>`\nContoh: `/vip pacar on` atau `/vip pacar off`',
        };
      }
      const targetQuery = vMatch[1].trim();
      const enable = /^(?:on|aktif|ya|1)$/i.test(vMatch[2].trim());
      const existingContact = contactRepo.findByNameOrNumber(targetQuery);
      const resolvedNum = existingContact?.nomor ? existingContact.nomor : normalizeWaPhone(targetQuery);
      if (!existingContact && !resolvedNum) {
        return {
          text: isCurrentUserOwnerAdmin()
            ? `Kontak *"${targetQuery}"* belum ditemukan. Simpan dulu dengan \`/kontak ${targetQuery} 0812xxxxxxxx\`.`
            : `Nomor *"${targetQuery}"* tidak valid. Gunakan nomor WhatsApp langsung, contoh: \`/vip 0812xxxxxxxx on\`.`,
        };
      }
      if (enable && !resolvedNum) {
        return {
          text: `⚠️ Kontak *${existingContact.display_name || existingContact.nama}* belum memiliki nomor WhatsApp sehingga belum bisa diberi akses Bot VIP.`,
        };
      }
      if (enable) {
        try {
          const waMod = await import('./whatsapp.js');
          waMod.checkSharedVipPhoneConflict(getCurrentUserId(), resolvedNum);
        } catch (err) {
          return { text: `⚠️ ${err.message}` };
        }
      }
      let updated;
      try {
        updated = contactRepo.setVipAccess(targetQuery, enable);
      } catch (err) {
        return { text: `⚠️ ${err.message}` };
      }
      if (!updated && resolvedNum) {
        updated = contactRepo.upsert({ nama: resolvedNum, nomor: resolvedNum, can_use_bot: enable ? 1 : 0 });
      }
      emitDataChange('contacts', 'whatsapp');
      emitDataChange('outbound', 'whatsapp');
      return {
        text: enable
          ? `✅ *Akses Bot VIP Diaktifkan!*\n• Pengguna: *${updated.nama}* (\`${updated.nomor}\`)\n• Izin: Chat AI, Generate Gambar AI, Alarm Diri Sendiri & Kirim Alarm ke Kamu.\n• Privasi: Seluruh data pribadimu (Keuangan, Memori, Wishlist, Vault, Jadwal, Tugas) tetap 100% terkunci.`
          : `🔒 *Akses Bot VIP Dimatikan!*\n• Pengguna: *${updated.nama}* (\`${updated.nomor}\`) kini kembali dibatasi hanya untuk membalas "ok" saat ada alarm aktif.`,
      };
    }

    case 'acc':
    case 'approve':
    case 'sharedwa': {
      if (getCurrentUserId() !== 1) {
        return { text: '🔒 Perintah ini khusus untuk Admin utama.' };
      }
      if (!args) {
        const pending = userRepo.listSharedWaPending();
        const approved = userRepo.listSharedWaApproved();
        const sections = [];
        if (pending.length) {
          sections.push(
            `⏳ *Menunggu Persetujuan (${pending.length}):*\n` +
              pending
                .map(
                  (u) =>
                    `• \`#${u.id}\` *${u.display_name || u.username}* (\`@${u.username}\`) — \`${u.nomor_utama || '-'}\`\n  Setujui: \`/acc ${u.username}\` • Tolak: \`/tolak ${u.username}\``
                )
                .join('\n')
          );
        }
        if (approved.length) {
          sections.push(
            `✅ *Aktif Memakai Bot WA Utama (${approved.length}):*\n` +
              approved
                .map(
                  (u) =>
                    `• \`#${u.id}\` *${u.display_name || u.username}* (\`@${u.username}\`) — \`${u.nomor_utama}\`\n  Cabut izin: \`/tolak ${u.username}\``
                )
                .join('\n')
          );
        }
        if (!sections.length) {
          return {
            text: '📱 Belum ada permintaan atau akun yang memakai Bot WA Utama.\n_Teman yang mendaftar lewat kode redeem dapat mengajukan izin Bot WA Utama dari halaman daftar atau Pengaturan Akun._',
          };
        }
        return { text: `🔐 *Kelola Akses Bot WA Utama (Database Terpisah)*\n\n${sections.join('\n\n')}` };
      }

      const rawTarget = args.trim().replace(/^@/, '');
      const idMatch = rawTarget.match(/^#?(\d+)$/);
      const targetUser = idMatch ? userRepo.getById(Number(idMatch[1])) : userRepo.getByUsername(rawTarget);
      if (!targetUser || targetUser.id === 1) {
        return { text: `Akun *"${args.trim()}"* tidak ditemukan. Ketik \`/acc\` untuk melihat daftar akun.` };
      }

      try {
        const updated = userRepo.setWaModeByAdmin(targetUser.id, 'SHARED_APPROVED');
        const waMod = await import('./whatsapp.js');
        await waMod.stopWhatsAppSession(targetUser.id, { clearAuth: false });
        emitDataChange('status', 'whatsapp', { userId: targetUser.id });
        waMod.notifyUserSharedWaApproved(updated).catch(() => {});
        return {
          text:
            `✅ *Akses Bot WA Utama Disetujui!*\n` +
            `• Akun: *${updated.display_name}* (\`@${updated.username}\`, \`#${updated.id}\`)\n` +
            `• Nomor WA: \`${updated.nomor_utama}\`\n` +
            `• Isolasi: Database & upload terpisah (\`user_${updated.id}\`), VIP & \`/kirim\` aktif terpisah.\n\n` +
            `_Cabut izin kapan saja: \`/tolak ${updated.username}\`._`,
        };
      } catch (err) {
        return { text: `⚠️ Gagal menyetujui akses: ${err.message}` };
      }
    }

    case 'tolak':
    case 'cabut':
    case 'revoke': {
      if (getCurrentUserId() !== 1) {
        return { text: '🔒 Perintah ini khusus untuk Admin utama.' };
      }
      if (!args) {
        return { text: 'Format: `/tolak <username atau #id>`\nKetik `/acc` untuk melihat daftar akun.' };
      }
      const rawTarget = args.trim().replace(/^@/, '');
      const idMatch = rawTarget.match(/^#?(\d+)$/);
      const targetUser = idMatch ? userRepo.getById(Number(idMatch[1])) : userRepo.getByUsername(rawTarget);
      if (!targetUser || targetUser.id === 1) {
        return { text: `Akun *"${args.trim()}"* tidak ditemukan. Ketik \`/acc\` untuk melihat daftar akun.` };
      }
      try {
        const updated = userRepo.setWaModeByAdmin(targetUser.id, 'SHARED_REJECTED');
        emitDataChange('status', 'whatsapp', { userId: targetUser.id });
        return {
          text:
            `🛑 *Akses Bot WA Utama Ditolak / Dicabut*\n` +
            `• Akun: *${updated.display_name}* (\`@${updated.username}\`, \`#${updated.id}\`)\n` +
            `• Chat dari nomor \`${updated.nomor_utama || '-'}\` ke bot utama kini kembali diabaikan (silent drop).\n` +
            `_Akun tersebut tetap bisa menghubungkan WA sendiri dengan scan QR di Web Dashboard._`,
        };
      } catch (err) {
        return { text: `⚠️ Gagal mencabut akses: ${err.message}` };
      }
    }

    case 'kirim': {
      if (!args) {
        const alarms = outboundAlarmRepo.list({ aktif: 1 });
        const pending = outboundPendingRepo.listActive();
        const blocks = [];
        if (pending.length) {
          blocks.push(
            `⏳ *Sedang Menunggu Balasan "ok" (${pending.length}):*\n` +
              pending
                .map(
                  (p, i) =>
                    `${i + 1}. *${p.target_nama}* (\`${p.target_nomor}\`) — ${p.pesan}\n    Ke-${p.repeat_count}/${p.max_repeats} • Ulang ${p.next_trigger_at.slice(11, 16)} WIB (tiap ${p.interval_menit}m)`
                )
                .join('\n')
          );
        }
        if (alarms.length) {
          blocks.push(
            `📤 *Jadwal Alarm Nomor Lain Aktif (${alarms.length}):*\n` +
              alarms
                .map((a, i) => {
                  const when = a.mode === 'HARIAN' ? `Setiap Hari ${a.jam}` : a.mode === 'MINGGUAN' ? `Tiap ${a.hari} ${a.jam}` : `${a.tanggal} ${a.jam}`;
                  const rep = a.repeat_until_ok ? `ulang tiap ${a.interval_menit}m s/d OK` : '1x';
                  return `${i + 1}. \`#${a.id}\` *${a.target_nama}* — ${when} WIB (${rep})\n    "${a.pesan}"`;
                })
                .join('\n') +
              '\n\n_Ubah: `/uk #id | <harian/hari/jam>` • Hapus: `/hk #id` atau `/hk <kontak/pesan>`._'
          );
        }
        if (!blocks.length) {
          return {
            text:
              '📤 Belum ada alarm ke nomor lain yang aktif.\n' +
              'Contoh:\n' +
              '• `/kirim pacar harian 06:00 | Bangun pagi! | 10`\n' +
              '• `/kirim 08123456789 sekarang | Angkat telpon | 5`',
          };
        }
        return { text: blocks.join('\n\n') };
      }

      const kDelSub = args.match(/^(?:hapus|del|delete)(?:\s+([\s\S]*))?$/i);
      if (kDelSub && !args.includes('|')) {
        const res = deleteOwnerAlarms({ scope: 'OUTBOUND', query: (kDelSub[1] || '').trim(), now });
        return { text: res.text };
      }

      const kEditSub = args.match(/^(?:ubah|edit|ganti|update)(?:\s+([\s\S]*))?$/i);
      if (kEditSub) {
        const { query: editQ, changeSpec } = splitEditCommandArgs((kEditSub[1] || '').trim(), 'OUTBOUND');
        const res = editOwnerAlarms({ scope: 'OUTBOUND', query: editQ, changeSpec, now });
        return { text: res.text };
      }

      const parts = args.split('|').map((s) => s.trim());
      if (parts.length < 2 || !parts[0] || !parts[1]) {
        return {
          text:
            'Format: `/kirim <kontak/no> <sekarang|harian|hari|YYYY-MM-DD> [HH:MM] | <pesan> [| interval_menit] [| max_ulang]`\n' +
            'Contoh:\n• `/kirim pacar harian 06:00 | Bangun pagi! | 10`\n• `/kirim pacar sekarang | Jangan lupa makan | 5`',
        };
      }

      const headerTokens = parts[0].split(/\s+/).filter(Boolean);
      const targetQuery = headerTokens[0];
      const whenToken = (headerTokens[1] || 'sekarang').toLowerCase();
      const jamToken = headerTokens[2] || '';
      const pesan = parts[1];
      const intervalMenit = parts[2] ? Math.max(2, Math.min(180, Number(parts[2]) || 10)) : 10;
      const maxRepeats = parts[3] ? Math.max(1, Math.min(60, Number(parts[3]) || 20)) : 20;

      const savedContact = contactRepo.findByNameOrNumber(targetQuery);
      const cleanNomor = savedContact?.nomor ? savedContact.nomor : normalizeWaPhone(targetQuery);
      const targetNama = savedContact ? savedContact.nama : cleanNomor;
      if (!cleanNomor) {
        return {
          text: savedContact
            ? `Kontak *${savedContact.display_name || savedContact.nama}* belum memiliki nomor WhatsApp. Tambahkan dulu dengan \`/kontak ${savedContact.nama} 0812xxxxxxxx\`.`
            : `Kontak *"${targetQuery}"* belum ditemukan. Simpan dulu dengan \`/kontak ${targetQuery} 0812xxxxxxxx\`.`,
        };
      }

      let mediaPath = '';
      if (mediaBuffer && mediaType === 'image') {
        mediaPath = saveMediaFile(getActiveUploadsDir('outbound'), 'uploads/outbound', mediaBuffer, mimeType, fileName || 'outbound');
      }

      if (whenToken === 'sekarang' || whenToken === 'now') {
        const { triggerOutboundAlarmNow } = await import('./scheduler.js');
        const repeatFlag = mediaPath && !parts[2] ? 0 : 1;
        await triggerOutboundAlarmNow(
          {
            target_nama: targetNama,
            target_nomor: cleanNomor,
            pesan,
            repeat_until_ok: repeatFlag,
            interval_menit: intervalMenit,
            max_repeats: maxRepeats,
            media_path: mediaPath,
          },
          now
        );
        return {
          text:
            `📤 *${mediaPath ? 'Gambar & Pesan Terkirim Sekarang!' : 'Alarm Terkirim Sekarang!'}*\n` +
            `• Tujuan: *${targetNama}* (\`${cleanNomor}\`)\n` +
            `• Pesan: *${pesan}*` +
            (mediaPath ? '\n• Lampiran: 🖼️ Gambar ikut dikirim' : '') +
            (repeatFlag ? `\n• Ulang tiap *${intervalMenit} menit* sampai dibalas *"ok"* (maks ${maxRepeats}x).` : '\n• Mode: 1x kirim saja.'),
        };
      }

      const cleanJam = normalizeJam(jamToken);
      if (!cleanJam) {
        return { text: 'Format jam belum valid. Contoh: `/kirim pacar harian 06:00 | Bangun pagi! | 10`' };
      }

      let mode = 'SEKALI';
      let hari = null;
      let tanggal = null;
      if (whenToken === 'harian' || whenToken === 'daily') {
        mode = 'HARIAN';
      } else if (normalizeDateStr(whenToken)) {
        mode = 'SEKALI';
        tanggal = normalizeDateStr(whenToken);
      } else if (normalizeHari(whenToken)) {
        mode = 'MINGGUAN';
        hari = normalizeHari(whenToken);
      } else {
        return { text: `Waktu *"${whenToken}"* tidak dikenali. Gunakan \`sekarang\`, \`harian\`, nama hari (\`senin\`), atau \`YYYY-MM-DD\`.` };
      }

      const created = outboundAlarmRepo.create({
        target_nama: targetNama,
        target_nomor: cleanNomor,
        pesan,
        mode: normalizeOutboundMode(mode),
        hari,
        tanggal,
        jam: cleanJam,
        repeat_until_ok: 1,
        interval_menit: intervalMenit,
        max_repeats: maxRepeats,
        media_path: mediaPath,
      });
      emitDataChange('outbound', 'whatsapp');
      const jadwalDesc =
        created.mode === 'HARIAN'
          ? `Setiap Hari pukul ${created.jam} WIB`
          : created.mode === 'MINGGUAN'
            ? `Tiap ${created.hari} pukul ${created.jam} WIB`
            : `${created.hari}, ${created.tanggal} pukul ${created.jam} WIB`;
      return {
        text:
          `📤 *Alarm Nomor Lain Tersimpan:*\n` +
          `• Tujuan: *${created.target_nama}* (\`${created.target_nomor}\`)\n` +
          `• Jadwal: *${jadwalDesc}*\n` +
          `• Pesan: *${created.pesan}*` +
          (created.media_path ? '\n• Lampiran: 🖼️ Foto ikut dikirim saat jadwal berbunyi' : '') +
          `\n• Ulang tiap *${created.interval_menit} menit* sampai dibalas *"ok"* (maks ${created.max_repeats}x).`,
      };
    }

    case 'gambar':
    case 'img': {
      if (!args) {
        return {
          text:
            '🎨 *Generate Gambar AI*\n' +
            '• `/gambar <deskripsi>` — Buat gambar untukmu sendiri\n' +
            '• `/gambar ke <kontak/nomor> | <deskripsi> [| pesan]` — Buat gambar lalu kirim langsung ke orang lain\n\n' +
            'Contoh: `/gambar kucing oren lucu pegang kopi`',
        };
      }

      const toMatch = args.match(/^ke\s+([^|\s]+)\s*\|\s*([\s\S]+)$/i);
      if (toMatch) {
        const targetQuery = toMatch[1].trim();
        const [promptPart, captionPart] = parsePipe(toMatch[2].trim());
        if (!promptPart) {
          return { text: 'Format: `/gambar ke <kontak/nomor> | <deskripsi gambar> [| pesan]`' };
        }
        const savedContact = contactRepo.findByNameOrNumber(targetQuery);
        const cleanNomor = savedContact?.nomor ? savedContact.nomor : normalizeWaPhone(targetQuery);
        const targetNama = savedContact ? savedContact.nama : cleanNomor;
        if (!cleanNomor) {
          return {
            text: savedContact
              ? `Kontak *${savedContact.display_name || savedContact.nama}* belum memiliki nomor WhatsApp. Tambahkan dulu dengan \`/kontak ${savedContact.nama} 0812xxxxxxxx\`.`
              : `Kontak *"${targetQuery}"* belum terdaftar. Simpan dulu dengan \`/kontak ${targetQuery} 0812xxxxxxxx\`.`,
          };
        }

        const img = await generateAiImage(promptPart);
        await sendWhatsAppImageToTarget(cleanNomor, img.filePath, captionPart || '');
        return {
          text:
            `🎨 *Gambar AI Dibuat & Dikirim!*\n` +
            `• Tujuan: *${targetNama}* (\`${cleanNomor}\`)\n` +
            (captionPart ? `• Pesan: *${captionPart}*\n` : '') +
            `• Engine: _${img.provider}_`,
          imagePath: img.filePath,
        };
      }

      const img = await generateAiImage(args);
      return {
        text: `🎨 *Gambar AI Selesai!*\n• Prompt: _${args}_\n• Engine: _${img.provider}_`,
        imagePath: img.filePath,
      };
    }

    case 'stopkirim': {
      let stopped = [];
      if (!args) {
        stopped = outboundPendingRepo.acknowledgeAll(nowParts.dateTimeStr, 'OWNER');
      } else {
        const savedContact = contactRepo.findByNameOrNumber(args);
        const cleanNomor = savedContact?.nomor ? savedContact.nomor : normalizeWaPhone(args);
        if (cleanNomor) {
          stopped = outboundPendingRepo.acknowledgeByPhone(cleanNomor, nowParts.dateTimeStr, 'OWNER');
        }
      }
      if (!stopped.length) {
        return { text: '✅ Tidak ada alarm nomor lain yang sedang berjalan saat ini.' };
      }
      emitDataChange('outbound', 'whatsapp');
      const names = stopped.map((s) => `*${s.target_nama}* (${s.pesan})`).join(', ');
      return { text: `🛑 Pengingat berulang untuk ${names} telah dihentikan.` };
    }

    case 'briefing': {
      const { runMorningBriefing } = await import('./scheduler.js');
      await runMorningBriefing(now);
      return { skipReply: true };
    }

    case 'backup': {
      const { runWeeklyBackup } = await import('./scheduler.js');
      await runWeeklyBackup(now);
      return { skipReply: true };
    }

    default:
      return {
        text: `Perintah */${cmd}* tidak dikenali.\nKetik */help* untuk melihat daftar semua perintah cepat.`,
      };
  }
}
