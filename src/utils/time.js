export const WIB_TIMEZONE = 'Asia/Jakarta';

export const HARI_ID = [
  'Minggu',
  'Senin',
  'Selasa',
  'Rabu',
  'Kamis',
  'Jumat',
  'Sabtu',
];

export const BULAN_ID = [
  'Januari',
  'Februari',
  'Maret',
  'April',
  'Mei',
  'Juni',
  'Juli',
  'Agustus',
  'September',
  'Oktober',
  'November',
  'Desember',
];

const WEEKDAY_MAP = {
  Sun: 'Minggu',
  Mon: 'Senin',
  Tue: 'Selasa',
  Wed: 'Rabu',
  Thu: 'Kamis',
  Fri: 'Jumat',
  Sat: 'Sabtu',
};

/**
 * Extract Jakarta (WIB / UTC+7) date & time components safely regardless of OS timezone.
 */
export function getWibParts(date = new Date()) {
  const formatter = new Intl.DateTimeFormat('en-US', {
    timeZone: WIB_TIMEZONE,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    weekday: 'short',
    hour12: false,
  });

  const parts = {};
  for (const part of formatter.formatToParts(date)) {
    if (part.type !== 'literal') {
      parts[part.type] = part.value;
    }
  }

  const year = Number(parts.year);
  const month = Number(parts.month);
  const day = Number(parts.day);
  let hour = Number(parts.hour);
  if (hour === 24) hour = 0;
  const minute = Number(parts.minute);
  const second = Number(parts.second);

  const yyyy = String(year).padStart(4, '0');
  const mm = String(month).padStart(2, '0');
  const dd = String(day).padStart(2, '0');
  const hh = String(hour).padStart(2, '0');
  const min = String(minute).padStart(2, '0');
  const sec = String(second).padStart(2, '0');

  const hari = WEEKDAY_MAP[parts.weekday] || 'Senin';
  const bulanNama = BULAN_ID[month - 1] || '';

  return {
    year,
    month,
    day,
    hour,
    minute,
    second,
    hari,
    bulanNama,
    dateStr: `${yyyy}-${mm}-${dd}`,
    monthStr: `${yyyy}-${mm}`,
    timeStr: `${hh}:${min}`,
    dateTimeStr: `${yyyy}-${mm}-${dd} ${hh}:${min}`,
    display: `${hari}, ${day} ${bulanNama} ${year}, ${hh}:${min} WIB`,
    displayDate: `${hari}, ${day} ${bulanNama} ${year}`,
    epochMs: date.getTime(),
  };
}

/**
 * Normalize Indonesian day name input (e.g. "jum'at", "senin", "ahad") to canonical Title Case.
 */
export function normalizeHari(input) {
  if (!input || typeof input !== 'string') return null;
  const cleaned = input.trim().toLowerCase().replace(/['`’\s]/g, '');
  const map = {
    senin: 'Senin',
    selasa: 'Selasa',
    rabu: 'Rabu',
    kamis: 'Kamis',
    jumat: 'Jumat',
    sabtu: 'Sabtu',
    minggu: 'Minggu',
    ahad: 'Minggu',
    monday: 'Senin',
    tuesday: 'Selasa',
    wednesday: 'Rabu',
    thursday: 'Kamis',
    friday: 'Jumat',
    saturday: 'Sabtu',
    sunday: 'Minggu',
  };
  return map[cleaned] || null;
}

function applyIndonesianPeriod(hour, rawPeriod = '') {
  let h = Number(hour);
  let period = String(rawPeriod || '').toLowerCase().trim();
  if (period === 'wib') period = '';
  if (period === 'malem') period = 'malam';
  if (period === 'subuh') period = 'pagi';
  if (period === 'am') period = 'pagi';
  if (period === 'pm') {
    if (h >= 1 && h <= 11) h += 12;
    return h;
  }
  if (period === 'siang') {
    if (h >= 1 && h <= 5) h += 12;
  } else if (period === 'sore') {
    if (h >= 1 && h <= 7) h += 12;
  } else if (period === 'malam') {
    if (h === 12) h = 0;
    else if (h >= 1 && h <= 11) h += 12;
  } else if (period === 'pagi' || period === 'dini hari') {
    if (h === 12) h = 0;
  }
  return h;
}

/**
 * Normalize time string into HH:MM (24-hour).
 * Accepts canonical "07:00", "7.30", as well as natural Indonesian/12h forms
 * like "jam 7 pagi", "7 pagi", "2 siang", "8 malam", "setengah 7", "7:30 pm".
 */
export function normalizeJam(input) {
  if (!input || typeof input !== 'string') return null;
  const trimmed = input.trim();
  if (!trimmed) return null;

  // 1. Canonical HH:MM or HH.MM (optionally followed by period / am / pm / WIB)
  const colonMatch = trimmed.match(
    /^(?:(?:jam|pukul|pkl)\s*)?(\d{1,2})[:.](\d{2})(?::\d{2})?(?:\s*(pagi|siang|sore|malam|malem|subuh|dini\s+hari|am|pm|wib))?$/i
  );
  if (colonMatch) {
    let h = Number(colonMatch[1]);
    const m = Number(colonMatch[2]);
    if (m < 0 || m > 59 || h < 0 || h > 23) return null;
    if (colonMatch[3]) h = applyIndonesianPeriod(h, colonMatch[3]);
    if (h < 0 || h > 23) return null;
    return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}`;
  }

  // 2. "setengah 7" / "setengah 7 malam" -> 06:30 / 18:30
  const halfMatch = trimmed.match(
    /^(?:(?:jam|pukul|pkl)\s*)?setengah\s+(\d{1,2})(?:\s*(pagi|siang|sore|malam|malem|subuh|dini\s+hari|am|pm|wib))?$/i
  );
  if (halfMatch) {
    let h = Number(halfMatch[1]);
    if (h < 1 || h > 24) return null;
    h = h === 1 ? 12 : h - 1;
    if (halfMatch[2]) {
      h = applyIndonesianPeriod(h, halfMatch[2]);
    }
    if (h < 0 || h > 23) return null;
    return `${String(h).padStart(2, '0')}:30`;
  }

  // 3. Natural hour without minutes: "jam 7 pagi", "7 pagi", "jam 7", "pukul 14", "7pm"
  const natMatch =
    trimmed.match(
      /^(?:(pagi|siang|sore|malam|malem|subuh|dini\s+hari)\s+)?(?:jam|pukul|pkl)\s*(\d{1,2})(?:\s*(pagi|siang|sore|malam|malem|subuh|dini\s+hari|am|pm|wib))?$/i
    ) ||
    trimmed.match(
      /^(\d{1,2})\s*(pagi|siang|sore|malam|malem|subuh|dini\s+hari|am|pm|wib)$/i
    );
  if (natMatch) {
    const hasLead = natMatch.length === 4;
    let h = Number(hasLead ? natMatch[2] : natMatch[1]);
    const period = hasLead ? natMatch[3] || natMatch[1] || '' : natMatch[2] || '';
    if (h < 0 || h > 23) return null;
    if (period) h = applyIndonesianPeriod(h, period);
    if (h < 0 || h > 23) return null;
    return `${String(h).padStart(2, '0')}:00`;
  }

  return null;
}

/**
 * Extract a natural Indonesian clock time from a freeform sentence.
 * E.g. "ingatkan aku hari sabtu jam 7 pagi" -> { jam: '07:00', matched: 'jam 7 pagi' }
 */
export function extractFlexibleJamFromText(text, { now = null, hasDateHint = false } = {}) {
  const clean = String(text || '');
  if (!clean) return null;

  // 1. "setengah <H> [pagi|siang|sore|malam]"
  const halfMatch = clean.match(
    /\b(?:(?:jam|pukul|pkl)\s*)?setengah\s+(\d{1,2})(?:\s*(pagi|siang|sore|malam|malem|subuh|dini\s+hari|wib))?\b/i
  );
  if (halfMatch) {
    const jam = normalizeJam(halfMatch[0]);
    if (jam) return { jam, matched: halfMatch[0] };
  }

  // 2. "[pagi/malam ini] jam/pukul/pkl <H>[:MM] [pagi/siang/sore/malam/am/pm/wib]"
  const prefixed = clean.match(
    /(?:(pagi|siang|sore|malam|malem|subuh|dini\s+hari)\s+(?:ini\s+)?)?\b(?:jam|pukul|pkl)\s*(\d{1,2})(?:[:.](\d{2}))?(?:\s*(pagi|siang|sore|malam|malem|subuh|dini\s+hari|am|pm|wib))?\b/i
  );
  if (prefixed) {
    let h = Number(prefixed[2]);
    const m = prefixed[3] !== undefined ? Number(prefixed[3]) : 0;
    const period = (prefixed[4] || prefixed[1] || '').toLowerCase().trim();
    if (Number.isInteger(h) && h >= 0 && h <= 23 && Number.isInteger(m) && m >= 0 && m <= 59) {
      if (period) {
        h = applyIndonesianPeriod(h, period);
      } else if (prefixed[3] === undefined && h >= 1 && h <= 11 && now && !hasDateHint) {
        const nowHour = Number(getWibParts(now).timeStr.slice(0, 2));
        if (h <= nowHour && h + 12 > nowHour) h += 12;
      }
      if (h >= 0 && h <= 23) {
        return {
          jam: `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}`,
          matched: prefixed[0],
        };
      }
    }
  }

  // 3. Bare HH:MM / HH.MM with optional period ("07:00", "7.30 pagi", "14:00 WIB")
  const bareClock = clean.match(
    /\b(\d{1,2})[:.](\d{2})(?:\s*(pagi|siang|sore|malam|malem|subuh|dini\s+hari|am|pm|wib))?\b/i
  );
  if (bareClock) {
    const jam = normalizeJam(bareClock[0]);
    if (jam) return { jam, matched: bareClock[0] };
  }

  // 4. Bare hour with explicit period ("7 pagi", "2 siang", "8 malam", "7pm")
  const barePeriod = clean.match(
    /\b(\d{1,2})\s*(pagi|siang|sore|malam|malem|subuh|dini\s+hari|am|pm)\b/i
  );
  if (barePeriod) {
    const jam = normalizeJam(barePeriod[0]);
    if (jam) return { jam, matched: barePeriod[0] };
  }

  return null;
}

/**
 * Normalize YYYY-MM-DD date string.
 */
export function normalizeDateStr(input) {
  if (!input || typeof input !== 'string') return null;
  const match = input.trim().match(/^(\d{4})-(\d{1,2})-(\d{1,2})/);
  if (!match) return null;
  const y = Number(match[1]);
  const m = Number(match[2]);
  const d = Number(match[3]);
  if (m < 1 || m > 12 || d < 1 || d > 31) return null;
  return `${String(y).padStart(4, '0')}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
}

const MONTH_NAME_MAP = {
  januari: 1,
  jan: 1,
  january: 1,
  februari: 2,
  feb: 2,
  pebruari: 2,
  february: 2,
  maret: 3,
  mar: 3,
  march: 3,
  april: 4,
  apr: 4,
  mei: 5,
  may: 5,
  juni: 6,
  jun: 6,
  june: 6,
  juli: 7,
  jul: 7,
  july: 7,
  agustus: 8,
  agu: 8,
  agt: 8,
  aug: 8,
  august: 8,
  september: 9,
  sep: 9,
  sept: 9,
  oktober: 10,
  okt: 10,
  oct: 10,
  october: 10,
  november: 11,
  nov: 11,
  nopember: 11,
  desember: 12,
  des: 12,
  dec: 12,
  december: 12,
};

/**
 * Parse flexible birth/event date inputs into canonical YYYY-MM-DD:
 * - "2003-05-14"
 * - "14-05-2003" or "14/05/2003"
 * - "14 Mei 2003" / "5 Agu 2001"
 */
export function parseFlexibleBirthDate(input) {
  if (!input || typeof input !== 'string') return null;
  const str = input.trim();
  if (!str) return null;

  const iso = normalizeDateStr(str);
  if (iso) return iso;

  const dmy = str.match(/^(\d{1,2})[\/.-](\d{1,2})[\/.-](\d{4})$/);
  if (dmy) {
    const d = Number(dmy[1]);
    const m = Number(dmy[2]);
    const y = Number(dmy[3]);
    if (y >= 1900 && y <= 2100 && m >= 1 && m <= 12 && d >= 1 && d <= 31) {
      return `${String(y).padStart(4, '0')}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
    }
  }

  const named = str.match(/^(\d{1,2})\s+([a-zA-Z]+)\s+(\d{4})$/);
  if (named) {
    const d = Number(named[1]);
    const m = MONTH_NAME_MAP[named[2].toLowerCase()];
    const y = Number(named[3]);
    if (m && y >= 1900 && y <= 2100 && d >= 1 && d <= 31) {
      return `${String(y).padStart(4, '0')}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
    }
  }

  return null;
}

/**
 * Calculate exact completed age in years from a YYYY-MM-DD birth date in WIB timezone.
 */
export function calculateAgeFromBirthDate(birthDateStr, nowDate = new Date()) {
  const norm = parseFlexibleBirthDate(birthDateStr);
  if (!norm) return null;
  const [by, bm, bd] = norm.split('-').map(Number);
  const today = getWibParts(nowDate);
  let age = today.year - by;
  if (today.month < bm || (today.month === bm && today.day < bd)) {
    age -= 1;
  }
  return age >= 0 && age <= 150 ? age : null;
}

/**
 * Get Indonesian weekday name from a YYYY-MM-DD date string.
 */
export function getHariFromDateStr(dateStr) {
  const norm = normalizeDateStr(dateStr);
  if (!norm) return getWibParts().hari;
  const dt = new Date(`${norm}T12:00:00+07:00`);
  if (Number.isNaN(dt.getTime())) return getWibParts().hari;
  return getWibParts(dt).hari;
}

/**
 * Parse a WIB datetime string ("YYYY-MM-DD HH:MM", "YYYY-MM-DDTHH:MM", or "YYYY-MM-DD") into Date.
 */
export function parseWibDateTime(dateTimeStr) {
  if (!dateTimeStr || typeof dateTimeStr !== 'string') return null;
  const cleaned = dateTimeStr.trim().replace('T', ' ');
  const fullMatch = cleaned.match(/^(\d{4})-(\d{1,2})-(\d{1,2})\s+(\d{1,2}):(\d{2})(?::(\d{2}))?/);
  if (fullMatch) {
    const [, y, m, d, hh, mm, ss = '00'] = fullMatch;
    const iso = `${y.padStart(4, '0')}-${m.padStart(2, '0')}-${d.padStart(2, '0')}T${hh.padStart(2, '0')}:${mm.padStart(2, '0')}:${ss.padStart(2, '0')}+07:00`;
    const dt = new Date(iso);
    return Number.isNaN(dt.getTime()) ? null : dt;
  }

  const dateOnly = normalizeDateStr(cleaned);
  if (dateOnly) {
    const dt = new Date(`${dateOnly}T23:59:00+07:00`);
    return Number.isNaN(dt.getTime()) ? null : dt;
  }

  return null;
}

/**
 * Normalize deadline to canonical "YYYY-MM-DD HH:MM".
 */
export function normalizeDeadline(input, fallbackJam = '23:59') {
  if (!input || typeof input !== 'string') return null;
  const dt = parseWibDateTime(input);
  if (!dt) return null;
  const hasTime = /\d{1,2}:\d{2}/.test(input);
  const parts = getWibParts(dt);
  if (!hasTime) {
    return `${parts.dateStr} ${normalizeJam(fallbackJam) || '23:59'}`;
  }
  return parts.dateTimeStr;
}

/**
 * Add N minutes to a Date and return WIB parts.
 */
export function addMinutesWib(minutes, fromDate = new Date()) {
  const target = new Date(fromDate.getTime() + Number(minutes) * 60 * 1000);
  return getWibParts(target);
}

/**
 * Subtract N minutes from a WIB datetime string ("YYYY-MM-DD HH:MM") and return WIB parts.
 */
export function subtractMinutesWib(dateTimeStr, minutes) {
  const dt = parseWibDateTime(dateTimeStr);
  if (!dt || !Number.isFinite(Number(minutes))) return null;
  return getWibParts(new Date(dt.getTime() - Number(minutes) * 60 * 1000));
}

function normalizePreReminderUnit(rawUnit = '') {
  const u = String(rawUnit || '').toLowerCase().trim();
  if (!u || u === 'h' || u === 'hari' || u === 'd' || u === 'day' || u === 'days') {
    return { unit: 'hari', multMin: 1440 };
  }
  if (u === 'mgg' || u === 'minggu' || u === 'w' || u === 'week' || u === 'weeks') {
    return { unit: 'minggu', multMin: 10080 };
  }
  if (u === 'jam' || u === 'j' || u === 'hr' || u === 'hrs' || u === 'hour' || u === 'hours') {
    return { unit: 'jam', multMin: 60 };
  }
  if (u === 'menit' || u === 'mnt' || u === 'm' || u === 'min' || u === 'mins' || u === 'minute' || u === 'minutes') {
    return { unit: 'menit', multMin: 1 };
  }
  return null;
}

/**
 * Parse a single pre-reminder offset token (e.g. "H-3 hari", "h-24 jam", "3d", "24h", "30m", "2 hari sebelumnya").
 */
export function parseSinglePreReminderOffset(raw) {
  if (raw === null || raw === undefined) return null;
  if (typeof raw === 'number' && Number.isFinite(raw) && raw > 0 && raw <= 8760) {
    const val = Math.round(raw);
    return { minutes: val * 60, value: val, unit: 'jam', label: `H-${val} jam` };
  }
  const s = String(raw).trim();
  if (!s) return null;

  // Match "H-3 hari", "h-24 jam", "H-3" (bare H-N defaults to hari), "3d", "24h", "30m", "2 hari sebelumnya"
  let m = s.match(/^h\s*[-–]\s*(\d{1,3})\s*(minggu|mgg|hari|jam|menit|mnt|w|d|h|j|m)?$/i);
  if (m) {
    const value = Number(m[1]);
    // Special disambiguation: "H-24h" -> hours; "H-3" (no unit) -> hari; "H-3h" -> hari if <= 30? No, "H-24h" in English is hours, "H-3 hari" in ID is days!
    const rawU = (m[2] || '').toLowerCase();
    const info =
      !rawU
        ? { unit: 'hari', multMin: 1440 }
        : rawU === 'h'
          ? { unit: 'jam', multMin: 60 }
          : normalizePreReminderUnit(rawU);
    if (!info || value <= 0) return null;
    const minutes = value * info.multMin;
    if (minutes < 1 || minutes > 525600) return null;
    return { minutes, value, unit: info.unit, label: `H-${value} ${info.unit}` };
  }

  m = s.match(
    /^(\d{1,3})\s*(minggu|mgg|hari|jam|menit|mnt|weeks?|days?|hours?|hrs?|mins?|minutes?|w|d|h|j|m)(?:\s+(?:sebelum(?:nya)?|sblm|before))?$/i
  );
  if (m) {
    const value = Number(m[1]);
    const rawU = (m[2] || '').toLowerCase();
    const info = rawU === 'h' ? { unit: 'jam', multMin: 60 } : normalizePreReminderUnit(rawU);
    if (!info || value <= 0) return null;
    const minutes = value * info.multMin;
    if (minutes < 1 || minutes > 525600) return null;
    return { minutes, value, unit: info.unit, label: `H-${value} ${info.unit}` };
  }

  return null;
}

/**
 * Extract all pre-reminder offsets from freeform Indonesian text
 * (e.g. "ingatkan aku hari senin, ingatkan h-3 hari dan h-24 jam" -> [H-3 hari, H-24 jam]).
 */
export function extractPreReminderOffsetsFromText(text) {
  const clean = String(text || '');
  if (!clean) return [];
  const found = [];

  // Pattern 1: "H-3 hari", "h-24 jam", "h-30 menit", "H-2 minggu", "H-3"
  const hRe = /\bh\s*[-–]\s*(\d{1,3})(?:\s*(minggu|mgg|hari|jam|menit|mnt|w|d|h|j|m)\b)?/gi;
  let m;
  while ((m = hRe.exec(clean)) !== null) {
    const parsed = parseSinglePreReminderOffset(m[0]);
    if (parsed) found.push({ ...parsed, matched: m[0] });
  }

  // Pattern 2: "3 hari sebelumnya", "24 jam sebelum", "1 minggu sebelumnya", "seminggu sebelumnya", "sehari sebelumnya"
  const beforeRe =
    /\b(\d{1,3}|se)(?:\s*)(minggu|mgg|hari|jam|menit|mnt)\s+(?:sebelum(?:nya)?|sblm)\b/gi;
  while ((m = beforeRe.exec(clean)) !== null) {
    const num = m[1].toLowerCase() === 'se' ? 1 : Number(m[1]);
    const parsed = parseSinglePreReminderOffset(`${num} ${m[2]}`);
    if (parsed) found.push({ ...parsed, matched: m[0] });
  }

  return deduplicatePreReminderOffsets(found);
}

/**
 * Normalize an array or comma-separated list of pre-reminder specs (from AI payload or text).
 */
export function parsePreReminderOffsets(input) {
  if (!input) return [];
  const rawList = Array.isArray(input)
    ? input
    : typeof input === 'string'
      ? input.split(/[,;&\n]+|\bdan\b/i)
      : [input];
  const out = [];
  for (const item of rawList) {
    const parsed = parseSinglePreReminderOffset(item);
    if (parsed) {
      out.push(parsed);
    } else if (typeof item === 'string') {
      out.push(...extractPreReminderOffsetsFromText(item));
    }
  }
  return deduplicatePreReminderOffsets(out);
}

function deduplicatePreReminderOffsets(list) {
  const seen = new Map();
  for (const item of list) {
    if (!item || !Number.isFinite(item.minutes) || item.minutes <= 0) continue;
    if (!seen.has(item.minutes)) {
      seen.set(item.minutes, item);
    }
  }
  return [...seen.values()].sort((a, b) => b.minutes - a.minutes);
}

/**
 * Shift a YYYY-MM-DD date string by N days.
 */
export function shiftDateStr(dateStr, deltaDays) {
  const norm = normalizeDateStr(dateStr) || getWibParts().dateStr;
  const dt = new Date(`${norm}T12:00:00+07:00`);
  dt.setUTCDate(dt.getUTCDate() + deltaDays);
  return getWibParts(dt).dateStr;
}

function isLeapYear(year) {
  return (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0;
}

function daysBetweenDateStrs(fromDateStr, toDateStr) {
  const [fy, fm, fd] = fromDateStr.split('-').map(Number);
  const [ty, tm, td] = toDateStr.split('-').map(Number);
  const fromUtc = Date.UTC(fy, fm - 1, fd);
  const toUtc = Date.UTC(ty, tm - 1, td);
  return Math.round((toUtc - fromUtc) / (24 * 60 * 60 * 1000));
}

function daysInMonth(year, month) {
  return new Date(Date.UTC(year, month, 0)).getUTCDate();
}

/**
 * Calculate days until a special moment.
 * Supports recurrence modes:
 * - 'TAHUNAN' (default): repeats every year on the same month & day
 * - 'BULANAN': repeats every month on the same day-of-month (clamped to month length, e.g. 31 -> 28/29 Feb)
 * - 'SEKALI': fires once on the exact stored date (returns null once passed)
 */
export function getDaysUntilMoment(dateStr, nowDate = new Date(), recurrence = 'TAHUNAN') {
  if (!dateStr || typeof dateStr !== 'string') return null;
  const today = getWibParts(nowDate);
  const todayStr = today.dateStr;
  const mode = ['BULANAN', 'SEKALI', 'TAHUNAN'].includes(String(recurrence || '').toUpperCase())
    ? String(recurrence).toUpperCase()
    : 'TAHUNAN';

  const full = dateStr.trim().match(/^(\d{4})-(\d{1,2})-(\d{1,2})$/);
  const mmdd = dateStr.trim().match(/^(\d{1,2})-(\d{1,2})$/);

  let year = null;
  let month;
  let day;

  if (full) {
    year = Number(full[1]);
    month = Number(full[2]);
    day = Number(full[3]);
  } else if (mmdd) {
    month = Number(mmdd[1]);
    day = Number(mmdd[2]);
  } else {
    return null;
  }

  if (month < 1 || month > 12 || day < 1 || day > 31) return null;

  const exactStr =
    year !== null
      ? `${String(year).padStart(4, '0')}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`
      : null;

  if (mode === 'SEKALI') {
    if (!exactStr || exactStr < todayStr) return null;
    return {
      nextDate: exactStr,
      daysUntil: daysBetweenDateStrs(todayStr, exactStr),
      recurrence: 'SEKALI',
      milestoneCount: null,
    };
  }

  if (mode === 'BULANAN') {
    if (exactStr && exactStr >= todayStr) {
      return {
        nextDate: exactStr,
        daysUntil: daysBetweenDateStrs(todayStr, exactStr),
        recurrence: 'BULANAN',
        milestoneCount: 0,
      };
    }

    let targetYear = today.year;
    let targetMonth = today.month;
    let targetDay = Math.min(day, daysInMonth(targetYear, targetMonth));
    let candidate = `${String(targetYear).padStart(4, '0')}-${String(targetMonth).padStart(2, '0')}-${String(targetDay).padStart(2, '0')}`;

    if (candidate < todayStr) {
      targetMonth += 1;
      if (targetMonth > 12) {
        targetMonth = 1;
        targetYear += 1;
      }
      targetDay = Math.min(day, daysInMonth(targetYear, targetMonth));
      candidate = `${String(targetYear).padStart(4, '0')}-${String(targetMonth).padStart(2, '0')}-${String(targetDay).padStart(2, '0')}`;
    }

    const milestoneCount =
      year !== null ? Math.max(0, (targetYear - year) * 12 + (targetMonth - month)) : null;

    return {
      nextDate: candidate,
      daysUntil: daysBetweenDateStrs(todayStr, candidate),
      recurrence: 'BULANAN',
      milestoneCount,
    };
  }

  // Default: TAHUNAN
  if (exactStr && exactStr >= todayStr) {
    return {
      nextDate: exactStr,
      daysUntil: daysBetweenDateStrs(todayStr, exactStr),
      recurrence: 'TAHUNAN',
      milestoneCount: 0,
    };
  }

  let targetYear = today.year;
  let targetDay = month === 2 && day === 29 && !isLeapYear(targetYear) ? 28 : day;
  let candidate = `${String(targetYear).padStart(4, '0')}-${String(month).padStart(2, '0')}-${String(targetDay).padStart(2, '0')}`;

  if (candidate < todayStr) {
    targetYear += 1;
    targetDay = month === 2 && day === 29 && !isLeapYear(targetYear) ? 28 : day;
    candidate = `${String(targetYear).padStart(4, '0')}-${String(month).padStart(2, '0')}-${String(targetDay).padStart(2, '0')}`;
  }

  const milestoneCount = year !== null ? Math.max(0, targetYear - year) : null;

  return {
    nextDate: candidate,
    daysUntil: daysBetweenDateStrs(todayStr, candidate),
    recurrence: 'TAHUNAN',
    milestoneCount,
  };
}

/**
 * Format Indonesian Rupiah currency.
 */
export function formatRupiah(amount) {
  const n = Math.round(Number(amount) || 0);
  return 'Rp ' + n.toLocaleString('id-ID');
}

/**
 * Parse Indonesian shorthand/formatted nominal string into integer Rupiah.
 * Supports: "50k", "50rb", "1.5jt", "1,5jt", "50.000", "1.500.000", "50000", "Rp 50.000".
 */
export function parseIndonesianNominal(numStr, unitStr = '') {
  const raw = String(numStr || '').trim().replace(/^rp\.?\s*/i, '');
  if (!raw) return 0;
  const unit = String(unitStr || '').trim().toLowerCase();
  let mult = 1;
  if (unit === 'rb' || unit === 'ribu' || unit === 'k') mult = 1000;
  else if (unit === 'jt' || unit === 'juta') mult = 1000000;

  let cleaned = raw;
  if (!unit && /^\d{1,3}(?:\.\d{3})+$/.test(cleaned)) {
    cleaned = cleaned.replace(/\./g, '');
  } else if (!unit && /^\d{1,3}(?:,\d{3})+$/.test(cleaned)) {
    cleaned = cleaned.replace(/,/g, '');
  } else {
    cleaned = cleaned.replace(',', '.');
  }

  const parsed = Number(cleaned);
  if (!Number.isFinite(parsed) || parsed <= 0) return 0;
  return Math.round(parsed * mult);
}

/**
 * Format countdown string from WIB deadline string.
 */
export function formatCountdown(deadlineStr, now = new Date()) {
  const dt = parseWibDateTime(deadlineStr);
  if (!dt) return { diffMs: 0, label: 'Tanggal tidak valid', urgency: 'normal' };

  const diffMs = dt.getTime() - now.getTime();
  const absMs = Math.abs(diffMs);
  const totalMinutes = Math.floor(absMs / 60000);
  const days = Math.floor(totalMinutes / (60 * 24));
  const hours = Math.floor((totalMinutes % (60 * 24)) / 60);
  const minutes = totalMinutes % 60;

  const parts = [];
  if (days > 0) parts.push(`${days} hari`);
  if (hours > 0) parts.push(`${hours} jam`);
  if (days === 0 && minutes > 0) parts.push(`${minutes} menit`);
  if (parts.length === 0) parts.push('< 1 menit');

  if (diffMs <= 0) {
    return {
      diffMs,
      label: `Lewat ${parts.join(' ')}`,
      urgency: 'overdue',
    };
  }

  const urgency =
    diffMs <= 3 * 60 * 60 * 1000
      ? 'critical'
      : diffMs <= 24 * 60 * 60 * 1000
      ? 'warning'
      : 'normal';

  return {
    diffMs,
    label: `${parts.join(' ')} lagi`,
    urgency,
  };
}
