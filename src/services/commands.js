import fs from 'node:fs';
import path from 'node:path';
import {
  auditRepo,
  catatanRepo,
  contactRepo,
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
  addMinutesWib,
  formatCountdown,
  formatRupiah,
  getHariFromDateStr,
  getWibParts,
  normalizeDateStr,
  normalizeDeadline,
  normalizeHari,
  normalizeJam,
  shiftDateStr,
} from '../utils/time.js';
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
          const hay = normalizeSearchStr(`${j.nama} ${j.hari || ''} ${j.tanggal || ''} ${j.jam}`);
          if (!keywordTokens.every((t) => hay.includes(t))) continue;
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

function buildHelpText() {
  return [
    '⚡ *Daftar Perintah Cepat (0ms Instan)*',
    '',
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
    '• `/j <hari/YYYY-MM-DD> <HH:MM> <nama> [ring]`',
    '• `/hj [kata kunci / jam / #id / semua]` — Hapus jadwal/alarm pribadi',
    '• `/ha [kata kunci / jam / #id / semua]` — Hapus alarm (semua jenis)',
    '• `/ok` _(atau balas `ok`)_ — Hentikan pengingat presensi berulang (tiap 20m)',
    '• `/s <menit>` — Snooze pengingat terakhir',
    '• `/ring [detik]` — Tes dering keras HP (`ntfy` Urgent + `[ALARM-RING]`)',
    '• `/ntfy` — Lihat topik rahasia & cara pasang aplikasi `ntfy`',
    '',
    '📤 *Alarm, Gambar & Akses VIP Bot*',
    '• `/kontak` atau `/kontak <nama> <nomor>` — Lihat/simpan kontak tujuan',
    '• `/vip` atau `/vip <kontak/no> <on|off>` — Atur izin Mode Pacar VIP Terbatas',
    '• `/kirim` — Lihat daftar alarm ke nomor lain & antrean aktif',
    '• `/kirim <kontak/no> <sekarang|harian|hari|YYYY-MM-DD> [HH:MM] | <pesan> [| interval_m]` _(bisa lampirkan foto)_',
    '• `/hk [kontak / pesan / #id / semua]` — Hapus jadwal alarm ke nomor lain',
    '• `/stopkirim [kontak/no]` — Hentikan pengingat berulang ke nomor lain',
    '• `/gambar <deskripsi>` — Generate gambar AI gratis',
    '• `/gambar ke <kontak/no> | <deskripsi> [| pesan]` — Generate gambar AI & kirim ke orang lain',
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
    '• `/k <item> <nominal>, ...` — Catat pengeluaran',
    '• `/pm <sumber> <nominal>, ...` — Catat pemasukan',
    '• `/rk [hari|minggu|bulan]` — Rekap keuangan & saldo',
    '',
    '🔥 *Produktivitas & Pengingat Cepat*',
    '• `/r <30m|2j> <pesan>` — Pengingat instan (`/r` lihat daftar, `/hr` hapus)',
    '• `/h` — Lihat habit hari ini & streak',
    '• `/h + <nama>` — Tambah habit baru',
    '• `/h <kata kunci>` — Centang habit hari ini',
    '• `/fokus [menit] [topik]` — Mulai Pomodoro (`/fokus stop`)',
    '',
    '💝 *AI Asisten Pacar*',
    '• `/ide [kado|date]` — Ide kado/date personal dari Memori & Wishlist',
    '• `/rekappacar` — Rangkuman memori pacar 30 hari terakhir',
    '',
    '🛠️ *Utilitas*',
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
          (j, i) => `${i + 1}. \`#${j.id}\` *${j.jam} WIB* — ${j.nama} _(${j.is_rutin ? 'Rutin' : 'Sekali'})_`
        );
        return {
          text: `📅 *Jadwal Hari Ini (${nowParts.hari}, ${nowParts.dateStr}):*\n\n${lines.join('\n')}\n\n_Hapus cepat: \`/hj #id\` atau \`/hj <nama/jam>\`._`,
        };
      }

      const jDelSub = args.match(/^(?:hapus|del|delete)(?:\s+([\s\S]*))?$/i);
      if (jDelSub) {
        const res = deleteOwnerAlarms({ scope: 'JADWAL', query: (jDelSub[1] || '').trim(), now });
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
      const nama = jMatch[3].trim();
      if (!jam) {
        return { text: 'Format jam tidak valid. Gunakan format 24 jam seperti `07:50` atau `14:00`.' };
      }

      const asDate = normalizeDateStr(dayOrDate);
      const asHari = normalizeHari(dayOrDate);
      if (!asDate && !asHari) {
        return { text: `Hari/tanggal *"${dayOrDate}"* tidak dikenali. Gunakan Senin–Minggu atau \`YYYY-MM-DD\`.` };
      }

      const isRutinFlag = asDate ? 0 : 1;
      const ringFlag = inferRingLoud(nama) === true;
      const cleanNama = nama
        .replace(/(?:pakai|pake|dengan)\s+(?:ring|dering(?:\s+keras)?|alarm\s+keras)\b/gi, ' ')
        .replace(/\b(?:ring|dering(?:\s+keras)?)\s*$/i, '')
        .replace(/\s+/g, ' ')
        .trim() || nama;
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
      });
      emitDataChange('jadwal', 'whatsapp');
      const ringNote = rec.ring_loud ? ' • Dering Keras [RING]' : '';
      const modeText = rec.repeat_until_ok
        ? `Presensi • ulang tiap ${Number(rec.repeat_interval_min) || 20}m sampai balas "ok"${ringNote}`
        : `Alarm Biasa • 1x pengingat${ringNote}`;
      return {
        text: rec.is_rutin
          ? `📅 *Jadwal Rutin Tersimpan:*\n• *${rec.nama}*\n• Setiap ${rec.hari} pukul ${rec.jam} WIB\n• Mode: _${modeText}_`
          : `📅 *Jadwal Sekali Jalan Tersimpan:*\n• *${rec.nama}*\n• ${rec.hari}, ${rec.tanggal} pukul ${rec.jam} WIB\n• Mode: _${modeText}_`,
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
            ? 'Format: `/pm <sumber> <nominal>, ...`\nContoh: `/pm uang saku 500rb, freelance 1.5jt`'
            : 'Format: `/k <item> <nominal>, ...`\nContoh: `/k makan siang 18rb, bensin 25rb, kopi 20k`',
        };
      }

      const segments = args
        .split(/[,;\n]+/)
        .map((s) => s.trim())
        .filter(Boolean);
      const parsedItems = [];

      for (const seg of segments) {
        const m = seg.match(/^([a-zA-Z0-9\s&()\-/]+?)\s+(\d+(?:[.,]\d+)?)\s*(rb|ribu|k|jt|juta)?$/i);
        if (!m) continue;
        const item = m[1].trim();
        const rawNum = Number(m[2].replace(',', '.'));
        const unit = (m[3] || '').toLowerCase();
        let mult = 1;
        if (unit === 'rb' || unit === 'ribu' || unit === 'k') mult = 1000;
        else if (unit === 'jt' || unit === 'juta') mult = 1000000;
        const nominal = Math.round(rawNum * mult);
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
            ? 'Nominal belum terbaca. Contoh: `/pm uang saku 500rb, cashback 25k`.'
            : 'Nominal belum terbaca. Contoh: `/k makan siang 18rb, kopi 20k`.',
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

    /* ==================== OUTBOUND ALARMS (/kontak, /kirim, /stopkirim) ==================== */
    case 'kontak': {
      if (!args) {
        const list = contactRepo.list();
        if (!list.length) {
          return {
            text: '📇 Belum ada kontak tujuan tersimpan.\nSimpan dengan `/kontak pacar 08123456789` atau lewat Web Dashboard.',
          };
        }
        const lines = list.map(
          (c, i) =>
            `${i + 1}. *${c.nama}* — \`${c.nomor}\`${Number(c.can_use_bot) === 1 ? ' *[VIP Bot]*' : ''}${c.catatan ? ` _(${c.catatan})_` : ''}`
        );
        return { text: `📇 *Daftar Kontak Tujuan (${list.length}):*\n\n${lines.join('\n')}` };
      }

      const kMatch = args.match(/^(.+?)\s+([+\d][\d\s\-()]{8,18})$/);
      if (!kMatch) {
        return { text: 'Format: `/kontak <nama> <nomor WA>`\nContoh: `/kontak pacar 08123456789`' };
      }
      const saved = contactRepo.upsert({ nama: kMatch[1].trim(), nomor: kMatch[2].trim() });
      emitDataChange('outbound', 'whatsapp');
      return {
        text: `✅ *Kontak Tersimpan:*\n• Nama: *${saved.nama}*\n• Nomor WA: \`${saved.nomor}\``,
      };
    }

    case 'vip': {
      if (!args) {
        const vips = contactRepo.listVip();
        const envVips = [process.env.NOMOR_PACAR, process.env.VIP_NUMBERS]
          .filter(Boolean)
          .join(',')
          .split(',')
          .map((s) => normalizeWaPhone(s))
          .filter(Boolean);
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
      let updated = contactRepo.setVipAccess(targetQuery, enable);
      if (!updated) {
        const cleanNum = normalizeWaPhone(targetQuery);
        if (cleanNum) {
          updated = contactRepo.upsert({ nama: cleanNum, nomor: cleanNum, can_use_bot: enable ? 1 : 0 });
        } else {
          return {
            text: `Kontak *"${targetQuery}"* belum ditemukan. Simpan dulu dengan \`/kontak ${targetQuery} 0812xxxxxxxx\`.`,
          };
        }
      }
      emitDataChange('outbound', 'whatsapp');
      return {
        text: enable
          ? `✅ *Akses Bot VIP Diaktifkan!*\n• Pengguna: *${updated.nama}* (\`${updated.nomor}\`)\n• Izin: Chat AI, Generate Gambar AI, Alarm Diri Sendiri & Kirim Alarm ke Kamu.\n• Privasi: Seluruh data pribadimu (Keuangan, Memori, Wishlist, Vault, Jadwal, Tugas) tetap 100% terkunci.`
          : `🔒 *Akses Bot VIP Dimatikan!*\n• Pengguna: *${updated.nama}* (\`${updated.nomor}\`) kini kembali dibatasi hanya untuk membalas "ok" saat ada alarm aktif.`,
      };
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
              '\n\n_Hapus jadwal: `/hk #id` atau `/hk <kontak/pesan>`._'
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
      const cleanNomor = savedContact ? savedContact.nomor : normalizeWaPhone(targetQuery);
      const targetNama = savedContact ? savedContact.nama : cleanNomor;
      if (!cleanNomor) {
        return {
          text: `Kontak *"${targetQuery}"* belum ditemukan. Simpan dulu dengan \`/kontak ${targetQuery} 0812xxxxxxxx\`.`,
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
        const cleanNomor = savedContact ? savedContact.nomor : normalizeWaPhone(targetQuery);
        const targetNama = savedContact ? savedContact.nama : cleanNomor;
        if (!cleanNomor) {
          return { text: `Kontak *"${targetQuery}"* belum terdaftar. Simpan dulu dengan \`/kontak ${targetQuery} 0812xxxxxxxx\`.` };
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
        const cleanNomor = savedContact ? savedContact.nomor : normalizeWaPhone(args);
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
