import { GoogleGenAI, ThinkingLevel, Type } from '@google/genai';
import fs from 'node:fs';
import path from 'node:path';
import {
  aiLogRepo,
  contactRepo,
  extractScheduleUrl,
  getActiveUploadsDir,
  inferIsPresensi,
  inferRingLoud,
  normalizeCategory,
  normalizeIncomeCategory,
  normalizeScheduleLink,
  normalizeWaPhone,
  pengeluaranRepo,
} from '../config/db.js';
import { userRepo } from '../config/masterDb.js';
import { getCurrentUserId } from '../config/userContext.js';
import {
  HARI_ID,
  addMinutesWib,
  formatRupiah,
  getWibParts,
  normalizeDateStr,
  normalizeHari,
  normalizeJam,
  parseFlexibleBirthDate,
  parseIndonesianNominal,
  shiftDateStr,
} from '../utils/time.js';

export const PRIMARY_GEMINI_MODEL = 'gemini-3.8-flash';

const DEFAULT_MODEL_CHAIN = [
  { model: 'gemini-3.8-flash', thinkingLevel: ThinkingLevel.LOW },
  { model: 'gemini-3.1-flash-lite', thinkingLevel: ThinkingLevel.MINIMAL },
  { model: 'gemini-3.5-flash-lite', thinkingLevel: ThinkingLevel.MINIMAL },
  { model: 'gemini-3.6-flash', thinkingLevel: ThinkingLevel.LOW },
  { model: 'gemini-3.5-flash', thinkingLevel: ThinkingLevel.LOW },
];

const GROQ_BASE_URL = 'https://api.groq.com/openai/v1';
const GROQ_TEXT_CHAIN = [
  { model: 'qwen/qwen3.8-27b', reasoning_effort: 'none' },
  { model: 'openai/gpt-oss-20b', reasoning_effort: 'low' },
  { model: 'openai/gpt-oss-120b', reasoning_effort: 'low' },
];
const GROQ_VISION_CHAIN = [
  { model: 'qwen/qwen3.8-27b', reasoning_effort: 'none' },
];
const GROQ_WHISPER_MODELS = ['whisper-large-v3-turbo', 'whisper-large-v3'];

const TRANSIENT_COOLDOWN_MS = 12 * 1000; // Brief 12s cooldown for 503 spikes / timeouts
const GROQ_RATE_LIMIT_COOLDOWN_MS = 65 * 1000; // 65s cooldown for Groq per-minute RPM/TPM 429
const QUOTA_COOLDOWN_MS = 30 * 60 * 1000; // Long 30m cooldown for Gemini daily quota 429 / 404 retired
const REQUEST_TIMEOUT_MS = 12000;
const GROQ_TIMEOUT_MS = 10000;
const HEDGE_DELAY_MS = 1800;
const modelCooldownUntil = new Map();
const lastUsedModelByUser = new Map();

function userCdKey(key) {
  return `u${getCurrentUserId()}:${key}`;
}

function getActiveAiKeys() {
  return userRepo.getDecryptedAiKeys(getCurrentUserId());
}

function getGroqApiKey() {
  const key = String(getActiveAiKeys().groqApiKey || '').trim();
  if (!key || key === 'your_groq_api_key_here') return null;
  return key;
}

export function isGroqConfigured() {
  return Boolean(getGroqApiKey());
}

function getCooldownDuration(err, provider = 'gemini') {
  const status = Number(err?.status || err?.statusCode);
  const msg = String(err?.message || '');
  if (provider === 'groq') {
    if (status === 404 || /model_not_found|decommissioned/i.test(msg)) return QUOTA_COOLDOWN_MS;
    if (status === 429) {
      if (/tokens per day|requests per day|TPD|RPD/i.test(msg)) return QUOTA_COOLDOWN_MS;
      return GROQ_RATE_LIMIT_COOLDOWN_MS;
    }
    return TRANSIENT_COOLDOWN_MS;
  }
  if (status === 404 || status === 429) return QUOTA_COOLDOWN_MS;
  if (/(RESOURCE_EXHAUSTED|exceeded your current quota|NOT_FOUND|no longer available)/i.test(msg)) {
    return QUOTA_COOLDOWN_MS;
  }
  return TRANSIENT_COOLDOWN_MS;
}

const delay = (ms) => new Promise((r) => setTimeout(r, ms));

export function getModelChain() {
  const configured = String(getActiveAiKeys().geminiModel || '').trim();
  if (!configured) return [...DEFAULT_MODEL_CHAIN];
  const matched = DEFAULT_MODEL_CHAIN.find((entry) => entry.model === configured);
  const first = matched || { model: configured, thinkingLevel: null };
  return [first, ...DEFAULT_MODEL_CHAIN.filter((entry) => entry.model !== configured)];
}

export function getActiveModelName() {
  const last = lastUsedModelByUser.get(getCurrentUserId());
  if (last) return last;
  if (isGroqConfigured()) return `groq:${GROQ_TEXT_CHAIN[0].model}`;
  return getModelChain()[0].model;
}

function isRetryableModelError(err) {
  const name = String(err?.name || '');
  if (name === 'AbortError' || name === 'TimeoutError') return true;
  const status = Number(err?.status || err?.statusCode);
  if ([404, 429, 500, 503, 504].includes(status)) return true;
  const msg = String(err?.message || '');
  if (status === 400 && /thinking level/i.test(msg)) return true;
  if (/(NOT_FOUND|UNAVAILABLE|RESOURCE_EXHAUSTED|high demand|no longer available|overloaded|timed out|aborted)/i.test(msg)) {
    return true;
  }
  return false;
}

function safeRecordAiLog({ provider, status, latency_ms = 0, model = '' }) {
  try {
    aiLogRepo.record({ provider, status, latency_ms, model });
  } catch {
    // Telemetry logging must never interrupt AI responses
  }
}

/**
 * Hedged parallel model execution:
 * Starts the fastest available model immediately; if it hasn't responded within HEDGE_DELAY_MS (1.8s),
 * fires the second model in parallel and resolves with whichever finishes first, aborting the slower one.
 */
async function generateWithFallback(client, buildRequest, { isFallback = false } = {}) {
  const chain = getModelChain();
  const nowMs = Date.now();
  const t0 = Date.now();

  const available = chain.filter((e) => (modelCooldownUntil.get(userCdKey(e.model)) || 0) <= nowMs);
  const inCooldown = chain.filter((e) => (modelCooldownUntil.get(userCdKey(e.model)) || 0) > nowMs);
  const order = [...available, ...inCooldown];

  const callSingleModel = async (entry, externalController) => {
    const req = buildRequest(entry.model);
    const timeoutSignal = AbortSignal.timeout(REQUEST_TIMEOUT_MS);
    const signal = externalController
      ? AbortSignal.any([timeoutSignal, externalController.signal])
      : timeoutSignal;

    req.config = {
      maxOutputTokens: 2400,
      ...(req.config || {}),
      ...(entry.thinkingLevel
        ? { thinkingConfig: { thinkingLevel: entry.thinkingLevel } }
        : {}),
      abortSignal: signal,
    };

    try {
      const response = await client.models.generateContent(req);
      modelCooldownUntil.delete(userCdKey(entry.model));
      lastUsedModelByUser.set(getCurrentUserId(), entry.model);
      return { response, model: entry.model };
    } catch (err) {
      if (!externalController?.signal.aborted && isRetryableModelError(err)) {
        modelCooldownUntil.set(userCdKey(entry.model), Date.now() + getCooldownDuration(err));
      }
      throw err;
    }
  };

  const racePair = async (primary, secondary) => {
    const ac1 = new AbortController();
    const ac2 = new AbortController();
    let hedgeTimer = null;
    let triggerSecondaryNow = null;

    const p2 = new Promise((resolve, reject) => {
      let started = false;
      const startSecondary = () => {
        if (started) return;
        started = true;
        if (hedgeTimer) clearTimeout(hedgeTimer);
        callSingleModel(secondary, ac2)
          .then((res) => {
            ac1.abort();
            resolve(res);
          })
          .catch(reject);
      };
      triggerSecondaryNow = startSecondary;
      hedgeTimer = setTimeout(startSecondary, HEDGE_DELAY_MS);
    });

    const p1 = callSingleModel(primary, ac1)
      .then((res) => {
        if (hedgeTimer) clearTimeout(hedgeTimer);
        ac2.abort();
        return res;
      })
      .catch((err) => {
        if (triggerSecondaryNow) triggerSecondaryNow();
        throw err;
      });

    try {
      return await Promise.any([p1, p2]);
    } finally {
      if (hedgeTimer) clearTimeout(hedgeTimer);
    }
  };

  const logSuccess = (outcome) => {
    safeRecordAiLog({
      provider: 'GEMINI',
      status: isFallback ? 'FALLBACK' : 'SUCCESS',
      latency_ms: Date.now() - t0,
      model: outcome.model,
    });
    return outcome.response;
  };

  // Round 1: Race top 2 healthy models with 1.8s hedge delay
  if (order.length >= 2) {
    try {
      return logSuccess(await racePair(order[0], order[1]));
    } catch {
      // Transient 503 spikes on Flash models are very brief (~1s); retry top 2 models once
      await delay(900);
      try {
        return logSuccess(await racePair(chain[0], chain[1]));
      } catch {
        // Proceed to remaining models
      }
    }
  } else if (order.length === 1) {
    try {
      return logSuccess(await callSingleModel(order[0], null));
    } catch {
      // fall through
    }
  }

  // Fallback: race remaining non-quota-blocked models in parallel
  const rest = order.slice(2).filter((e) => (modelCooldownUntil.get(userCdKey(e.model)) || 0) <= Date.now());
  if (rest.length > 0) {
    const controllers = rest.map(() => new AbortController());
    try {
      const winner = await Promise.any(
        rest.map((entry, idx) =>
          callSingleModel(entry, controllers[idx]).then((res) => {
            controllers.forEach((c, j) => {
              if (j !== idx) c.abort();
            });
            return res;
          })
        )
      );
      return logSuccess(winner);
    } catch {
      // all fallback models failed
    }
  }

  safeRecordAiLog({
    provider: 'GEMINI',
    status: 'ERROR',
    latency_ms: Date.now() - t0,
    model: chain[0]?.model || PRIMARY_GEMINI_MODEL,
  });

  throw new Error('Server AI Google sedang padat atau lambat merespons. Silakan coba kirim ulang sebentar lagi (atau gunakan slash command seperti /t, /p, /v, /k, /n).');
}

function resolveRelativeIndonesianDate(text, now = new Date()) {
  const parts = getWibParts(now);
  const str = String(text || '');

  const isoMatch = str.match(/\b(\d{4}-\d{1,2}-\d{1,2})\b/);
  if (isoMatch && normalizeDateStr(isoMatch[1])) {
    return { dateStr: normalizeDateStr(isoMatch[1]), matchedText: isoMatch[0] };
  }

  // Specific weekday (e.g. "hari kamis besok", "kamis depan", "selasa")
  const dayMatch = str.match(/\b(?:hari\s+)?(senin|selasa|rabu|kamis|jum'?at|sabtu|minggu|ahad)(?:\s+(?:besok|depan|ini))?\b/i);
  if (dayMatch) {
    const targetHari = normalizeHari(dayMatch[1]);
    const todayIdx = HARI_ID.indexOf(parts.hari);
    const targetIdx = HARI_ID.indexOf(targetHari);
    if (todayIdx !== -1 && targetIdx !== -1) {
      let delta = (targetIdx - todayIdx + 7) % 7;
      if (delta === 0 && /\b(besok|depan)\b/i.test(dayMatch[0])) delta = 7;
      return { dateStr: shiftDateStr(parts.dateStr, delta), matchedText: dayMatch[0], hari: targetHari };
    }
  }

  if (/\blusa\b/i.test(str)) {
    return { dateStr: shiftDateStr(parts.dateStr, 2), matchedText: 'lusa' };
  }
  if (/\bbesok\b/i.test(str)) {
    return { dateStr: shiftDateStr(parts.dateStr, 1), matchedText: 'besok' };
  }
  if (/\bhari\s+ini\b/i.test(str)) {
    return { dateStr: parts.dateStr, matchedText: 'hari ini' };
  }

  return null;
}

function extractBudgetFromText(str) {
  const m = String(str || '').match(
    /(?:di\s*bawah|under|maks(?:imal)?|max|budget|anggaran|sekitar|kurang\s+dari)?\s*(?:rp\.?\s*)?(\d+(?:[.,]\d+)?)\s*(rb|ribu|k|jt|juta)\b/i
  );
  if (!m) return null;
  const num = Number(String(m[1]).replace(',', '.'));
  const unit = String(m[2] || '').toLowerCase();
  if (!Number.isFinite(num) || num <= 0) return null;
  let mult = 1;
  if (unit === 'rb' || unit === 'ribu' || unit === 'k') mult = 1000;
  else if (unit === 'jt' || unit === 'juta') mult = 1000000;
  const val = Math.round(num * mult);
  return val >= 5000 ? val : null;
}

const PROTEST_WHY_PREFIX_RE =
  /^(?:(?:loh|lho|lah|eh|hah|wah|aduh|waduh|astaga|masa|masak)\s+)*(?:ko|kok|kenapa|knp|napa|mengapa|ngapa)\b/i;

function isDirectFinanceClassificationProtest(clean) {
  if (!clean || clean.length > 95) return false;
  if (!PROTEST_WHY_PREFIX_RE.test(clean)) return false;
  if (!/\b(pengeluaran|pemasukan|keluar|masuk|catat|dicatat|tercatat|salah|keliru|bukan|minus|plus|berkurang)\b/i.test(clean)) {
    return false;
  }
  // Do not hijack actual summary / spending-habit questions
  if (/\b(berapa|rekap|total|rincian|daftar|list|cek|lih?at|boros|gede|besar|banyak|habis|tinggi|naik|turun)\b/i.test(clean)) {
    return false;
  }
  return true;
}

function buildFinanceProtestReply(clean = '') {
  let latest = null;
  try {
    latest = pengeluaranRepo.getLatest();
  } catch {
    latest = null;
  }

  const protestedExpense = /\b(pengeluaran|keluar|minus|berkurang|bukan\s+pemasukan)\b/i.test(clean);
  const protestedIncome = /\b(pemasukan|income|masuk|plus|bukan\s+pengeluaran)\b/i.test(clean) && !protestedExpense;

  if (latest) {
    const isInc = latest.tipe === 'PEMASUKAN';
    const tipeLabel = isInc ? 'Pemasukan' : 'Pengeluaran';
    const sign = isInc ? '+' : '-';
    const flipCmd = isInc ? 'pengeluaran' : 'pemasukan';
    const flipLabel = isInc ? 'Pengeluaran' : 'Pemasukan';

    if ((protestedExpense && isInc) || (protestedIncome && !isInc)) {
      return (
        `Tenang, transaksi terakhirmu tercatat sebagai *${tipeLabel}* kok:\n` +
        `• *${latest.item}* — *${sign}${formatRupiah(latest.nominal)}* _(${latest.kategori}, ${latest.tanggal})_\n\n` +
        `Kalau mau diubah atau dibatalkan, ketik *"harusnya ${flipCmd}"*, \`/ut ${flipCmd}\`, atau *"hapus transaksi terakhir"* (\`/ht\`).`
      );
    }

    return (
      `Maaf ya kalau tadi salah catat! 🙏\n` +
      `Transaksi terakhirmu tercatat sebagai *${tipeLabel}*:\n` +
      `• *${latest.item}* — *${sign}${formatRupiah(latest.nominal)}* _(${latest.kategori}, ${latest.tanggal})_\n\n` +
      `Kalau harusnya *${flipLabel}*, cukup balas:\n` +
      `• *"harusnya ${flipCmd}"* atau \`/ut ${flipCmd}\`\n` +
      `• Atau ketik *"hapus transaksi terakhir"* / \`/ht\` untuk membatalkannya.\n\n` +
      `_(Tips: sekarang \`+50k\` otomatis dicatat sebagai Pemasukan dan \`-50k\` sebagai Pengeluaran.)_`
    );
  }

  return (
    'Maaf ya kalau tadi sempat salah tangkap! 🙏\n' +
    'Kalau ada transaksi yang keliru, kamu bisa balas *"harusnya pemasukan"*, *"harusnya pengeluaran"*, atau *"hapus transaksi terakhir"* (`/ut` / `/ht`).\n' +
    '_(Tips: format `+50k` otomatis dicatat sebagai Pemasukan dan `-50k` sebagai Pengeluaran.)_'
  );
}

function parseFinanceTypeToken(str) {
  const s = String(str || '').trim().toLowerCase();
  if (/^(?:pemasukan|income|masuk|(?:uang|duit)\s+masuk)$/.test(s)) return 'PEMASUKAN';
  if (/^(?:pengeluaran|expense|keluar|(?:uang|duit)\s+keluar)$/.test(s)) return 'PENGELUARAN';
  return null;
}

function stripFinanceFillerTail(str) {
  return String(str || '')
    .trim()
    .replace(/[.!]+$/, '')
    .replace(/\s+(?:dong|ya|yah|aja|saja|nih|sih|pls|please|deh|kok)$/i, '')
    .trim();
}

function parseFinanceEditValueTail(rawVal, { forceName = false, forceNominal = false } = {}) {
  const val = stripFinanceFillerTail(rawVal).replace(/^["“'‘]+|["”'’]+$/g, '').trim();
  if (!val) return null;

  if (forceName) {
    return { nama_baru: val.charAt(0).toUpperCase() + val.slice(1) };
  }

  const nomOnly = val.match(/^[+-]?\s*(?:(rp\.?)\s*)?(\d+(?:[.,]\d+)*)\s*(rb|ribu|k|jt|juta)?$/i);
  if (nomOnly) {
    const nominal = parseIndonesianNominal(nomOnly[2], nomOnly[3]);
    if (nominal >= 100 && nominal <= 1_000_000_000) {
      return { nominal };
    }
    return null;
  }
  if (forceNominal) return null;

  const pureType = parseFinanceTypeToken(val);
  if (pureType) {
    return { tipe_keuangan: pureType };
  }

  // Type + rest (e.g. "pemasukan 75k", "pemasukan uang saku", "pemasukan uang saku 75k", "pemasukan 75k uang saku")
  const typeLead = val.match(/^(pemasukan|income|(?:uang|duit)\s+masuk|pengeluaran|expense|(?:uang|duit)\s+keluar)\s+(.+)$/i);
  if (typeLead) {
    const tipe_keuangan = parseFinanceTypeToken(typeLead[1]);
    const tail = typeLead[2].trim();
    const tailNomOnly = tail.match(/^[+-]?\s*(?:rp\.?\s*)?(\d+(?:[.,]\d+)*)\s*(rb|ribu|k|jt|juta)?$/i);
    if (tailNomOnly) {
      const nominal = parseIndonesianNominal(tailNomOnly[1], tailNomOnly[2]);
      if (nominal >= 100 && nominal <= 1_000_000_000) return { tipe_keuangan, nominal };
    }
    const tailNomFirst = tail.match(
      /^[+-]?\s*(?:rp\.?\s*)?(\d+(?:[.,]\d+)*)\s*(rb|ribu|k|jt|juta)?\s+(?:dari\s+|untuk\s+|buat\s+)?([a-zA-Z0-9\s&()\-/]{2,45})$/i
    );
    if (tailNomFirst) {
      const nominal = parseIndonesianNominal(tailNomFirst[1], tailNomFirst[2]);
      const name = tailNomFirst[3].trim();
      if (nominal >= 100 && nominal <= 1_000_000_000 && name) {
        return { tipe_keuangan, nominal, nama_baru: name.charAt(0).toUpperCase() + name.slice(1) };
      }
    }
    const tailLabelFirst = tail.match(
      /^([a-zA-Z0-9\s&()\-/]{2,45}?)\s+[+-]?\s*(?:rp\.?\s*)?(\d+(?:[.,]\d+)*)\s*(rb|ribu|k|jt|juta)?$/i
    );
    if (tailLabelFirst) {
      const nominal = parseIndonesianNominal(tailLabelFirst[2], tailLabelFirst[3]);
      const name = tailLabelFirst[1].trim();
      if (nominal >= 100 && nominal <= 1_000_000_000 && name) {
        return { tipe_keuangan, nominal, nama_baru: name.charAt(0).toUpperCase() + name.slice(1) };
      }
    }
    if (/^[a-zA-Z0-9\s&()\-/]{2,45}$/.test(tail)) {
      return { tipe_keuangan, nama_baru: tail.charAt(0).toUpperCase() + tail.slice(1) };
    }
  }

  // Label + nominal (e.g. "kopi 25k") or nominal + label ("25k kopi")
  const nomFirst = val.match(
    /^[+-]?\s*(?:rp\.?\s*)?(\d+(?:[.,]\d+)*)\s*(rb|ribu|k|jt|juta)?\s+([a-zA-Z0-9\s&()\-/]{2,45})$/i
  );
  if (nomFirst) {
    const nominal = parseIndonesianNominal(nomFirst[1], nomFirst[2]);
    const name = nomFirst[3].trim();
    if (nominal >= 100 && nominal <= 1_000_000_000 && name) {
      return { nominal, nama_baru: name.charAt(0).toUpperCase() + name.slice(1) };
    }
  }
  const labelFirst = val.match(
    /^([a-zA-Z0-9\s&()\-/]{2,45}?)\s+[+-]?\s*(?:rp\.?\s*)?(\d+(?:[.,]\d+)*)\s*(rb|ribu|k|jt|juta)?$/i
  );
  if (labelFirst) {
    const nominal = parseIndonesianNominal(labelFirst[2], labelFirst[3]);
    const name = labelFirst[1].trim();
    if (nominal >= 100 && nominal <= 1_000_000_000 && name) {
      return { nominal, nama_baru: name.charAt(0).toUpperCase() + name.slice(1) };
    }
  }

  return null;
}

function parseFinanceEditFastPath(clean) {
  if (!clean || clean.includes('?')) return null;
  if (/\b(jadwal|alarm|pengingat|reminder|presensi|tugas|deadline|vault|kontak|memori|wishlist|momen|habit|fokus|pomodoro)\b/i.test(clean)) {
    return null;
  }

  const trimmed = stripFinanceFillerTail(clean);

  // Pattern A: Conversational type-flip correction ("harusnya pemasukan", "itu pemasukan", "bukan pengeluaran tapi pemasukan", "ubah jadi pemasukan")
  const convA1 = trimmed.match(
    /^(?:(?:salah|keliru|eh|loh|lho|aduh|maaf)\s*[,!]?\s*)*(?:bukan\s+(?:pengeluaran|pemasukan)\s*(?:[,!]\s*)?(?:(?:tapi|tp|melainkan)\s+)?)?(?:(?:se)?harusnya|harus\s+nya|maksud(?:nya|ku)|mksd(?:nya|ku)|itu|yang\s+(?:barusan|tadi|terakhir)|tadi\s+itu|barusan\s+itu|(?:tolong\s+)?(?:ubah|rubah|ganti|edit|koreksi|revisi|pindah(?:in|kan)?)\s+(?:jadi|menjadi|ke))\s+(.+)$/i
  );
  const convA2 =
    !convA1 &&
    trimmed.match(
      /^(?:(?:salah|keliru|eh|loh|lho|aduh|maaf)\s*[,!]?\s*)*bukan\s+(?:pengeluaran|pemasukan)\s*(?:[,!]?\s*(?:tapi|tp|melainkan)\s+|,\s*)(.+)$/i
    );
  const convMatch = convA1 || convA2;
  if (convMatch) {
    const parsed = parseFinanceEditValueTail(convMatch[1]);
    if (parsed && parsed.tipe_keuangan) {
      return {
        intent: 'UBAH_KEUANGAN',
        reply_message: 'Siap, transaksi langsung dikoreksi!',
        payload: {
          kata_kunci: 'terakhir',
          ...parsed,
        },
      };
    }
  }

  // Pattern B: Explicit target + change ("ubah transaksi terakhir jadi 75k", "ubah pengeluaran kopi jadi 25k", "ganti nama transaksi terakhir jadi uang saku")
  const explicitMatch = trimmed.match(
    /^(?:tolong\s+)?(?:ubah(?:in|kan)?|rubah(?:in|kan)?|ganti(?:in|kan)?|edit|koreksi|revisi|rename)\s+(?:(nama|judul|item|nominal|jumlah|harga|tipe|jenis)\s+)?(?:catatan\s+)?(transaksi|keuangan|pengeluaran|pemasukan|nominal)(?:\s+(?:yang\s+)?(.+?))?\s+(?:menjadi|jadi|ke|->|=>)\s+(.+)$/i
  );
  if (explicitMatch) {
    const fieldHint = (explicitMatch[1] || '').toLowerCase();
    const noun = (explicitMatch[2] || '').toLowerCase();
    const rawTarget = (explicitMatch[3] || '').trim();
    const rawVal = (explicitMatch[4] || '').trim();

    const forceName = /^(?:nama|judul|item)$/.test(fieldHint) || /^rename\b/i.test(trimmed);
    const forceNominal = /^(?:nominal|jumlah|harga)$/.test(fieldHint) || noun === 'nominal';
    const parsed = parseFinanceEditValueTail(rawVal, { forceName, forceNominal });
    if (parsed) {
      const targetQuery = !rawTarget || /^(?:terakhir|barusan|tadi|terbaru|ini|itu)$/i.test(rawTarget) ? 'terakhir' : rawTarget;
      const filterTipe =
        noun === 'pengeluaran' ? 'PENGELUARAN' : noun === 'pemasukan' ? 'PEMASUKAN' : undefined;
      return {
        intent: 'UBAH_KEUANGAN',
        reply_message: 'Siap, transaksi langsung diperbarui!',
        payload: {
          kata_kunci: targetQuery,
          ...(filterTipe ? { filter_tipe: filterTipe } : {}),
          ...parsed,
        },
      };
    }
  }

  return null;
}

function parseFinanceDeleteFastPath(clean) {
  if (!clean || clean.includes('?')) return null;
  if (/\b(jadwal|alarm|pengingat|reminder|presensi|tugas|deadline|vault|kontak|memori|wishlist|momen|habit|fokus|pomodoro)\b/i.test(clean)) {
    return null;
  }

  const trimmed = stripFinanceFillerTail(clean);

  const undoMatch = trimmed.match(
    /^(?:tolong\s+)?undo\s+(pengeluaran|pemasukan|transaksi|catatan(?:\s+keuangan)?|keuangan)(?:\s+(?:yang\s+)?(.+))?$/i
  );
  const delMatch =
    !undoMatch &&
    trimmed.match(
      /^(?:tolong\s+)?(?:hapus(?:kan|in)?|delete|del|batal(?:kan|in)?|cancel)\s+(?:catatan\s+)?(pengeluaran|pemasukan|transaksi|keuangan)(?:\s+(?:yang\s+)?(.+))?$/i
    );

  const m = undoMatch || delMatch;
  if (!m) return null;

  const noun = (m[1] || '').toLowerCase();
  const rawQuery = stripFinanceFillerTail(m[2] || '');
  const filterTipe = noun === 'pengeluaran' ? 'PENGELUARAN' : noun === 'pemasukan' ? 'PEMASUKAN' : undefined;
  const kataKunci =
    !rawQuery || /^(?:terakhir|barusan|tadi|terbaru|ini|itu)$/i.test(rawQuery) ? 'terakhir' : rawQuery;

  return {
    intent: 'HAPUS_KEUANGAN',
    reply_message: 'Siap, transaksi langsung dihapus!',
    payload: {
      kata_kunci: kataKunci,
      ...(filterTipe ? { tipe_keuangan: filterTipe } : {}),
    },
  };
}

function parseSignedFinanceFastPath(clean, nowParts) {
  if (!clean || clean.includes('?')) return null;
  if (!/^[+-]/.test(clean)) return null;
  // Never mistake international phone numbers (e.g. "+6281234567890") for income shorthand
  if (/^\+62\d{6,}/.test(clean)) return null;
  if (/\b(jam|pukul|besok|lusa|tugas|jadwal|alarm|ingetin|ingatkan|kontak|nik|lahir|alamat|vault|menit|detik|bab|halaman)\b/i.test(clean)) {
    return null;
  }

  const segments = clean
    .split(/[,;\n]+/)
    .map((s) => s.trim())
    .filter(Boolean);
  if (segments.length < 1 || segments.length > 10) return null;

  const firstSign = segments[0][0];
  if (firstSign !== '+' && firstSign !== '-') return null;
  // Require all segments to use the same sign so mixed "+50k, -20k" is never silently misfiled
  if (!segments.every((seg) => seg[0] === firstSign)) return null;

  const isIncome = firstSign === '+';
  const items = [];

  for (const seg of segments) {
    const body = seg.slice(1).trim();
    if (!body) return null;
    if (isIncome && /^62\d{6,}/.test(body)) return null;

    let itemName = '';
    let hasRp = false;
    let numStr = '';
    let unitStr = '';

    // Pattern A: bare nominal ("+50k", "-50rb", "+50.000", "+Rp 50.000", "+50000")
    const bareNum = body.match(/^(?:(rp\.?)\s*)?(\d+(?:[.,]\d+)*)\s*(rb|ribu|k|jt|juta)?$/i);
    // Pattern B: nominal first then label ("+50k uang saku", "+50rb dari ortu", "-20k kopi")
    const numFirst =
      !bareNum &&
      body.match(
        /^(?:(rp\.?)\s*)?(\d+(?:[.,]\d+)*)\s*(rb|ribu|k|jt|juta)?\s+(?:dari\s+|untuk\s+|buat\s+)?([a-zA-Z0-9\s&()\-/]{2,45})$/i
      );
    // Pattern C: label first then nominal ("+uang saku 50k", "-kopi 20k", "-makan siang 18.000")
    const labelFirst =
      !bareNum &&
      !numFirst &&
      body.match(
        /^(?:(?:dari|beli|bayar|jajan)\s+)?([a-zA-Z0-9\s&()\-/]{2,45}?)\s+(?:(rp\.?)\s*)?(\d+(?:[.,]\d+)*)\s*(rb|ribu|k|jt|juta)?$/i
      );

    if (bareNum) {
      itemName = isIncome ? 'Uang Masuk' : 'Pengeluaran';
      hasRp = Boolean(bareNum[1]);
      numStr = bareNum[2];
      unitStr = bareNum[3] || '';
    } else if (numFirst) {
      hasRp = Boolean(numFirst[1]);
      numStr = numFirst[2];
      unitStr = numFirst[3] || '';
      itemName = numFirst[4].trim();
    } else if (labelFirst) {
      itemName = labelFirst[1].trim();
      hasRp = Boolean(labelFirst[2]);
      numStr = labelFirst[3];
      unitStr = labelFirst[4] || '';
    } else {
      return null;
    }

    const nominal = parseIndonesianNominal(numStr, unitStr);
    const hasSep = /[.,]/.test(numStr);
    const bareDigits = !hasRp && !unitStr && !hasSep;

    if (!itemName || !Number.isFinite(nominal) || nominal <= 0 || nominal > 1_000_000_000) {
      return null;
    }
    if (bareDigits) {
      // Reject phone-length digit strings and non-currency numbers like "+1", "-5", "+100", "-2026"
      if (numStr.length >= 10) return null;
      if (nominal < 1000 || nominal % 100 !== 0) return null;
    } else if (nominal < 100) {
      return null;
    }

    items.push({
      item: itemName.charAt(0).toUpperCase() + itemName.slice(1),
      nominal,
      kategori: isIncome ? normalizeIncomeCategory(itemName) : normalizeCategory(itemName),
    });
  }

  if (!items.length) return null;
  return {
    intent: isIncome ? 'CATAT_PEMASUKAN' : 'CATAT_PENGELUARAN',
    reply_message: isIncome ? 'Mantap, pemasukan langsung dicatat!' : 'Siap, pengeluaran langsung dicatat!',
    payload: {
      tanggal: nowParts.dateStr,
      expenses: items,
    },
  };
}

/**
 * Post-LLM safety guard to prevent finance misclassifications even when a message falls through to Groq/Gemini:
 * 1. Why/protest questions ("ko pengeluaran?", "kok jadi pengeluaran?") must NEVER trigger REKAP/CATAT finance intents.
 * 2. Leading "+<nominal>" must NEVER become CATAT_PENGELUARAN; leading "-<nominal>" must NEVER become CATAT_PEMASUKAN.
 */
export function applyFinanceSafetyGuard(result, rawText = '') {
  if (!result || typeof result !== 'object') return result;
  const clean = String(rawText || '').trim();
  if (!clean) return result;

  // 1. Block protest/why-question from turning into REKAP_PENGELUARAN or CATAT_*
  const isWhyProtest =
    PROTEST_WHY_PREFIX_RE.test(clean) &&
    !/\b(berapa|rekap|total|rincian|daftar|list|cek|lih?at)\b/i.test(clean);
  if (
    isWhyProtest &&
    ['REKAP_PENGELUARAN', 'CATAT_PENGELUARAN', 'CATAT_PEMASUKAN'].includes(result.intent)
  ) {
    return {
      intent: 'OBROLAN_BIASA',
      reply_message: buildFinanceProtestReply(clean),
      payload: {},
    };
  }

  // 2. Enforce explicit "+" sign -> CATAT_PEMASUKAN
  if (
    result.intent === 'CATAT_PENGELUARAN' &&
    /^\+\s*(?:rp\.?\s*)?\d/i.test(clean) &&
    !/^\+62\d{6,}/.test(clean)
  ) {
    const fixedExpenses = Array.isArray(result.payload?.expenses)
      ? result.payload.expenses.map((e) => {
          const item = /^pengeluaran$/i.test(String(e.item || '').trim()) ? 'Uang Masuk' : e.item;
          return { ...e, item, kategori: normalizeIncomeCategory(item || e.kategori) };
        })
      : [];
    return {
      ...result,
      intent: 'CATAT_PEMASUKAN',
      reply_message: /pengeluaran/i.test(String(result.reply_message || ''))
        ? 'Mantap, pemasukan langsung dicatat!'
        : result.reply_message,
      payload: {
        ...(result.payload || {}),
        expenses: fixedExpenses,
      },
    };
  }

  // 3. Enforce explicit "-" sign -> CATAT_PENGELUARAN
  if (result.intent === 'CATAT_PEMASUKAN' && /^-\s*(?:rp\.?\s*)?\d/i.test(clean)) {
    const fixedExpenses = Array.isArray(result.payload?.expenses)
      ? result.payload.expenses.map((e) => {
          const item = /^(?:uang\s+masuk|pemasukan)$/i.test(String(e.item || '').trim()) ? 'Pengeluaran' : e.item;
          return { ...e, item, kategori: normalizeCategory(item || e.kategori) };
        })
      : [];
    return {
      ...result,
      intent: 'CATAT_PENGELUARAN',
      reply_message: /pemasukan/i.test(String(result.reply_message || ''))
        ? 'Siap, pengeluaran langsung dicatat!'
        : result.reply_message,
      payload: {
        ...(result.payload || {}),
        expenses: fixedExpenses,
      },
    };
  }

  return result;
}

function parseFlexibleBirthFromTtl(val = '') {
  const cleanVal = String(val || '').trim();
  if (!cleanVal) return null;
  const direct = parseFlexibleBirthDate(cleanVal);
  if (direct) return direct;

  // Handle Indonesian TTL format: "Bandung, 14 Mei 2003" or "Jakarta, 17-08-2001"
  if (cleanVal.includes(',')) {
    const afterComma = cleanVal.slice(cleanVal.lastIndexOf(',') + 1).trim();
    const fromComma = parseFlexibleBirthDate(afterComma);
    if (fromComma) return fromComma;
  }

  const dateSub = cleanVal.match(
    /\b(\d{4}-\d{1,2}-\d{1,2}|\d{1,2}\s*[-/.\s]\s*(?:jan\w*|feb\w*|mar\w*|apr\w*|mei|may|jun\w*|jul\w*|agu\w*|agt|aug\w*|sep\w*|okt\w*|oct\w*|nov\w*|des\w*|dec\w*|\d{1,2})\s*[-/.\s]\s*\d{4})\b/i
  );
  if (dateSub) {
    return parseFlexibleBirthDate(dateSub[1]);
  }
  return null;
}

function cleanBiodataVal(v = '') {
  return String(v || '')
    .trim()
    .replace(/^[\s.:;=|\-–—•*\/,]+/, '')
    .replace(/[\s:;=|\-–—•*\/,]+$/, '')
    .replace(/\s+/g, ' ')
    .trim();
}

function assembleFullAddress(parts = {}) {
  const out = [];
  const street = cleanBiodataVal(parts.street);
  if (street && street !== '-') out.push(street);

  const rtrw = cleanBiodataVal(parts.rtrw);
  const rt = cleanBiodataVal(parts.rt);
  const rw = cleanBiodataVal(parts.rw);
  if (rtrw && rtrw !== '-') {
    out.push(/^rt\b/i.test(rtrw) ? rtrw : `RT/RW ${rtrw}`);
  } else if ((rt && rt !== '-') || (rw && rw !== '-')) {
    const rtPart = rt && rt !== '-' ? (/^rt\b/i.test(rt) ? rt : `RT ${rt}`) : '';
    const rwPart = rw && rw !== '-' ? (/^rw\b/i.test(rw) ? rw : `RW ${rw}`) : '';
    out.push([rtPart, rwPart].filter(Boolean).join('/'));
  }

  const kel = cleanBiodataVal(parts.kel);
  if (kel && kel !== '-') {
    out.push(/^(?:kel\.?|kelurahan|desa)\b/i.test(kel) ? kel : `Kel. ${kel}`);
  }
  const kec = cleanBiodataVal(parts.kec);
  if (kec && kec !== '-') {
    out.push(/^(?:kec\.?|kecamatan)\b/i.test(kec) ? kec : `Kec. ${kec}`);
  }
  const city = cleanBiodataVal(parts.city);
  if (city && city !== '-') out.push(city);
  const prov = cleanBiodataVal(parts.prov);
  if (prov && prov !== '-') out.push(prov);
  const zip = cleanBiodataVal(parts.zip);
  if (zip && zip !== '-') out.push(zip);

  return out.join(', ');
}

/**
 * Parse line-by-line key-value biodata forms (including dotted-leader forms like
 * "Nama Lengkap.: ...", "Alamat.......: ...", "RT...........: 2", "Kelurahan....: ...").
 */
function parseKeyValueBiodataBlock(blockText = '') {
  const lines = String(blockText || '')
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);
  if (lines.length < 2) return null;

  const kvLineRe = /^(?:[-•*]|\d{1,2}[.)])?\s*([a-zA-Z][a-zA-Z0-9\s/&().-]{1,32}?)\s*[.\s]*[:=]+\s*(.*)$/;
  const kvMatches = lines.map((line) => ({ line, m: line.match(kvLineRe) }));
  const matchedCount = kvMatches.filter((x) => Boolean(x.m)).length;
  if (matchedCount < 2) return null;

  const entry = { kata_kunci: '', isi_catatan: '' };
  const addrParts = {};
  const seenCore = new Set();
  let afterPenemuan = false;

  for (const { line, m } of kvMatches) {
    if (!m) {
      // Capture phone number lines listed under "Penemuan.....: 1 Nomor"
      if (afterPenemuan && !entry.nomor_wa) {
        const phMatch = line.match(/(?:\+?62|0)8\d[\d\s\-]{7,13}/);
        if (phMatch) {
          const ph = normalizeWaPhone(phMatch[0]);
          if (ph) entry.nomor_wa = ph;
        }
      }
      continue;
    }

    const normKey = m[1]
      .toLowerCase()
      .replace(/[.]+/g, ' ')
      .replace(/\s*\/\s*/g, '/')
      .replace(/\s+/g, ' ')
      .trim();
    const rawVal = cleanBiodataVal(m[2]);

    if (normKey === 'penemuan' || normKey === 'hasil') {
      afterPenemuan = true;
      if (!entry.nomor_wa && rawVal) {
        const phMatch = rawVal.match(/(?:\+?62|0)8\d[\d\s\-]{7,13}/);
        if (phMatch) {
          const ph = normalizeWaPhone(phMatch[0]);
          if (ph) entry.nomor_wa = ph;
        }
      }
      continue;
    }

    if (!rawVal || rawVal === '-') continue;

    if (normKey === 'nama lengkap' || normKey === 'nama') {
      if (seenCore.has('name')) return null; // Multiple people in one block
      seenCore.add('name');
      entry.nama_lengkap = rawVal;
      if (!entry.target_kontak) entry.target_kontak = rawVal;
    } else if (normKey === 'nama panggilan' || normKey === 'panggilan' || normKey === 'alias') {
      entry.target_kontak = rawVal;
    } else if (normKey === 'nik' || normKey === 'no ktp' || normKey === 'no nik' || normKey === 'nomor induk') {
      if (seenCore.has('nik')) return null;
      seenCore.add('nik');
      entry.nik = rawVal.replace(/\D/g, '') || rawVal;
    } else if (normKey === 'pencarian' || normKey === 'target' || normKey === 'query') {
      const digits = rawVal.replace(/\D/g, '');
      if (digits.length === 16 && !entry.nik) {
        entry.nik = digits;
        seenCore.add('nik');
      } else if (!entry.nomor_wa) {
        const ph = normalizeWaPhone(rawVal);
        if (ph) entry.nomor_wa = ph;
      }
    } else if (
      normKey === 'tanggal lahir' ||
      normKey === 'tgl lahir' ||
      normKey === 'ttl' ||
      normKey === 'tempat/tanggal lahir' ||
      normKey === 'tempat/tgl lahir' ||
      normKey === 'lahir' ||
      normKey === 'ultah' ||
      normKey === 'ulang tahun'
    ) {
      if (seenCore.has('dob')) return null;
      seenCore.add('dob');
      const parsedDate = parseFlexibleBirthFromTtl(rawVal);
      if (parsedDate) entry.tanggal_lahir = parsedDate;
    } else if (normKey === 'umur' || normKey === 'usia') {
      const num = Number(rawVal.replace(/[^\d]/g, ''));
      if (Number.isFinite(num) && num >= 0 && num <= 150) entry.umur = num;
    } else if (normKey === 'alamat' || normKey === 'domisili' || normKey === 'jalan') {
      addrParts.street = rawVal;
    } else if (normKey === 'rt') {
      addrParts.rt = rawVal;
    } else if (normKey === 'rw') {
      addrParts.rw = rawVal;
    } else if (normKey === 'rt/rw' || normKey === 'rt rw') {
      addrParts.rtrw = rawVal;
    } else if (normKey === 'kelurahan' || normKey === 'desa' || normKey === 'kel/desa' || normKey === 'kel') {
      addrParts.kel = rawVal;
    } else if (normKey === 'kecamatan' || normKey === 'kec') {
      addrParts.kec = rawVal;
    } else if (normKey === 'kab/kota' || normKey === 'kabupaten/kota' || normKey === 'kabupaten' || normKey === 'kota' || normKey === 'kab') {
      addrParts.city = rawVal;
    } else if (normKey === 'provinsi' || normKey === 'propinsi') {
      addrParts.prov = rawVal;
    } else if (normKey === 'kode pos' || normKey === 'kodepos') {
      addrParts.zip = rawVal;
    } else if (
      normKey === 'no hp' ||
      normKey === 'nomor hp' ||
      normKey === 'no wa' ||
      normKey === 'nomor wa' ||
      normKey === 'wa' ||
      normKey === 'hp' ||
      normKey === 'telp' ||
      normKey === 'telepon' ||
      normKey === 'no telp' ||
      normKey === 'nomor' ||
      normKey === 'msisdn'
    ) {
      const ph = normalizeWaPhone(rawVal);
      if (ph) entry.nomor_wa = ph;
    } else if (normKey === 'relasi' || normKey === 'hubungan') {
      entry.relasi = rawVal;
    } else if (normKey === 'catatan' || normKey === 'keterangan') {
      entry.isi_catatan = rawVal;
    }
    // Metadata lines like Permintaan, Waktu, Tanggal, Jenis Kelamin, Agama, Pekerjaan are cleanly ignored
  }

  const fullAddr = assembleFullAddress(addrParts);
  if (fullAddr) {
    entry.alamat = fullAddr;
  }

  const hasAnyDetail = Boolean(
    entry.nik ||
      entry.tanggal_lahir ||
      entry.umur !== undefined ||
      entry.alamat ||
      entry.nomor_wa ||
      entry.relasi ||
      entry.isi_catatan
  );
  if (!(entry.target_kontak || entry.nama_lengkap) || !hasAnyDetail) return null;
  entry.kata_kunci = entry.nomor_wa || entry.target_kontak || entry.nama_lengkap || '';
  return entry;
}

function parseSingleContactBlock(blockText = '') {
  const cleaned = String(blockText || '')
    .trim()
    .replace(/^(?:\d{1,2}[.)]\s+|[-•*]\s+)/, '')
    .trim();
  if (!cleaned) return null;

  // Try structured multi-line key-value biodata form first (supports dotted leaders & RT/RW/Kel/Kec/Kab/Prov!)
  if (cleaned.includes('\n')) {
    const kvLines = cleaned
      .split(/\r?\n/)
      .filter((l) => /^(?:[-•*]|\d{1,2}[.)])?\s*[a-zA-Z][a-zA-Z0-9\s/&().-]{1,32}?\s*[.\s]*[:=]+\s*/.test(l.trim())).length;
    if (kvLines >= 2) {
      return parseKeyValueBiodataBlock(cleaned);
    }
  }

  // Allow simple "Nama 081234567890" single-line entry inside a multi-person list
  if (!cleaned.includes('\n')) {
    const simplePhone = cleaned.match(/^([a-zA-Z][a-zA-Z0-9\s.'-]{1,45}?)\s+([+\d][\d\s\-()]{8,18})$/);
    if (simplePhone) {
      const nm = simplePhone[1].replace(/^(?:nama(?:\s+lengkap)?\s*[:=]\s*)/i, '').trim();
      const ph = normalizeWaPhone(simplePhone[2]);
      if (nm && ph && !/\b(?:nik|lahir|alamat|umur)\b/i.test(nm)) {
        return {
          target_kontak: nm,
          nama_lengkap: nm,
          nomor_wa: ph,
          kata_kunci: ph,
          isi_catatan: '',
        };
      }
    }
  }

  const labelRegex =
    /(?:^|[,;\n|]|\s+)\b(nama\s+lengkap|nama\s+panggilan|panggilan|alias|nama(?=[\s.:=]*[:=])|nik|tempat\s*[/,&]?\s*(?:tgl|tanggal)\s+lahir|ttl|tanggal\s+lahir|tgl\s+lahir|lahir|ultah|ulang\s+tahun|umur|usia|alamat|domisili|nomor\s*wa|no\.?\s*wa|nomor\s*hp|no\.?\s*hp|wa|hp|telp|relasi|hubungan|catatan)\b\s*(?:[\s.:=]*[:=]+|adalah|nya)?\s*/gi;
  const foundLabels = [...cleaned.matchAll(labelRegex)];
  if (!foundLabels.length) return null;

  const entry = { kata_kunci: '', isi_catatan: '' };
  const seenCore = new Set();

  const leadName = cleaned
    .slice(0, foundLabels[0].index)
    .replace(/^[,;:\-|\s.:=•*]+|[,;:\-|\s:=•*]+$/g, '')
    .replace(/^(?:nama(?:\s+lengkap)?|atas\s+nama|untuk|buat)\s*[:=.\s]*/i, '')
    .replace(/^[\s.:;=|\-–—•*\/,]+/, '')
    .trim();
  if (leadName) {
    entry.nama_lengkap = leadName;
    entry.target_kontak = leadName;
    seenCore.add('name');
  }

  for (let i = 0; i < foundLabels.length; i += 1) {
    const rawKey = foundLabels[i][1].toLowerCase().replace(/\s+/g, ' ').replace(/\./g, '');
    const valStart = foundLabels[i].index + foundLabels[i][0].length;
    const valEnd = i + 1 < foundLabels.length ? foundLabels[i + 1].index : cleaned.length;
    const val = cleaned
      .slice(valStart, valEnd)
      .replace(/^[\s.:;=|\-–—•*\/,]+|[\s:;=|\-–—•*\/,]+$/g, '')
      .trim();
    if (!val) continue;

    if (rawKey === 'nama lengkap' || rawKey === 'nama') {
      if (seenCore.has('name')) return null; // Duplicate name label -> multiple people inside one block!
      seenCore.add('name');
      entry.nama_lengkap = val;
      if (!entry.target_kontak) entry.target_kontak = val;
    } else if (rawKey === 'nama panggilan' || rawKey === 'panggilan' || rawKey === 'alias') {
      entry.target_kontak = val;
    } else if (rawKey === 'nik') {
      const nikDigits = val.replace(/\D/g, '');
      if (nikDigits.length >= 4) {
        if (seenCore.has('nik')) return null; // Duplicate NIK -> multiple people inside one block!
        seenCore.add('nik');
        entry.nik = nikDigits;
      }
    } else if (
      rawKey === 'ttl' ||
      rawKey.includes('lahir') ||
      rawKey === 'ultah' ||
      rawKey === 'ulang tahun'
    ) {
      if (seenCore.has('dob')) return null; // Duplicate DOB -> multiple people inside one block!
      seenCore.add('dob');
      const parsedDate = parseFlexibleBirthFromTtl(val);
      if (parsedDate) entry.tanggal_lahir = parsedDate;
    } else if (rawKey === 'umur' || rawKey === 'usia') {
      const num = Number(val.replace(/[^\d]/g, ''));
      if (Number.isFinite(num) && num >= 0 && num <= 150) entry.umur = num;
    } else if (rawKey === 'alamat' || rawKey === 'domisili') {
      entry.alamat = val;
    } else if (
      rawKey === 'nomor wa' ||
      rawKey === 'no wa' ||
      rawKey === 'nomor hp' ||
      rawKey === 'no hp' ||
      rawKey === 'wa' ||
      rawKey === 'hp' ||
      rawKey === 'telp'
    ) {
      const ph = normalizeWaPhone(val);
      if (ph) entry.nomor_wa = ph;
    } else if (rawKey === 'relasi' || rawKey === 'hubungan') {
      entry.relasi = val;
    } else if (rawKey === 'catatan') {
      entry.isi_catatan = val;
    }
  }

  const hasAnyDetail = Boolean(
    entry.nik ||
      entry.tanggal_lahir ||
      entry.umur !== undefined ||
      entry.alamat ||
      entry.nomor_wa ||
      entry.relasi ||
      entry.isi_catatan
  );
  if (!(entry.target_kontak || entry.nama_lengkap) || !hasAnyDetail) return null;
  entry.kata_kunci = entry.nomor_wa || entry.target_kontak || entry.nama_lengkap || '';
  return entry;
}

/**
 * Check whether a 16-digit Indonesian NIK encodes the exact YYYY-MM-DD birth date.
 * Digits 7-12 = DDMMYY (female adds +40 to DD).
 */
function nikMatchesBirthDate(nik, dobYmd) {
  const digits = String(nik || '').replace(/\D/g, '');
  const dob = String(dobYmd || '').trim();
  if (!/^\d{16}$/.test(digits) || !/^\d{4}-\d{2}-\d{2}$/.test(dob)) return false;
  const rawDD = Number(digits.slice(6, 8));
  const nikMM = Number(digits.slice(8, 10));
  const nikYY = Number(digits.slice(10, 12));
  const nikDD = rawDD > 40 ? rawDD - 40 : rawDD;
  const [y, m, d] = dob.split('-').map(Number);
  return nikDD === d && nikMM === m && nikYY === y % 100;
}

/**
 * Safety net for multi-person contact batches (from text or Kartu Keluarga Vision AI):
 * If any 16-digit NIK does not match its assigned person's DOB, but DOES match another person's
 * exact DDMMYY in the same batch (e.g. a 1-row OCR/table shift), reassign those shifted NIKs
 * cleanly back to their rightful owners without touching already-matching or unmatched NIKs.
 */
export function alignBatchContactsNikByDob(contacts = []) {
  if (!Array.isArray(contacts) || contacts.length < 2) return contacts;

  const cloned = contacts.map((c) => ({ ...c }));
  const mismatchedPool = []; // { fromIdx, nik }

  for (let i = 0; i < cloned.length; i += 1) {
    const nikDigits = String(cloned[i].nik || '').replace(/\D/g, '');
    const dob = parseFlexibleBirthDate(cloned[i].tanggal_lahir || '') || '';
    if (!/^\d{16}$/.test(nikDigits)) continue;
    if (dob && nikMatchesBirthDate(nikDigits, dob)) continue;
    mismatchedPool.push({ fromIdx: i, nik: nikDigits });
  }

  if (!mismatchedPool.length) return cloned;

  // Find people who currently lack a DOB-matching NIK (empty or mismatched)
  const needsNik = [];
  for (let i = 0; i < cloned.length; i += 1) {
    const nikDigits = String(cloned[i].nik || '').replace(/\D/g, '');
    const dob = parseFlexibleBirthDate(cloned[i].tanggal_lahir || '') || '';
    if (!dob) continue;
    if (/^\d{16}$/.test(nikDigits) && nikMatchesBirthDate(nikDigits, dob)) continue;
    needsNik.push({ idx: i, dob });
  }

  if (!needsNik.length) return cloned;

  const assignments = new Map(); // targetIdx -> { nik, fromIdx }
  const usedPoolIndices = new Set();

  for (const target of needsNik) {
    const poolIdx = mismatchedPool.findIndex(
      (p, idx) => !usedPoolIndices.has(idx) && p.fromIdx !== target.idx && nikMatchesBirthDate(p.nik, target.dob)
    );
    if (poolIdx !== -1) {
      usedPoolIndices.add(poolIdx);
      assignments.set(target.idx, mismatchedPool[poolIdx]);
    }
  }

  if (!assignments.size) return cloned;

  // Clear moved NIKs from their old wrong owners first, then place onto rightful owners
  for (const moved of assignments.values()) {
    if (String(cloned[moved.fromIdx].nik || '').replace(/\D/g, '') === moved.nik) {
      cloned[moved.fromIdx].nik = '';
    }
  }
  for (const [targetIdx, moved] of assignments.entries()) {
    cloned[targetIdx].nik = moved.nik;
  }

  return cloned;
}

function parseMultiOrSingleContactFastPath(clean) {
  const profileSaveLead = clean.match(
    /^(?:tolong\s+)?(?:simpan(?:in|kan)?|catat|tambah(?:kan)?|save|update|ubah|edit|masukin|masukkan)\s+(?:(?:semua|daftar|list|beberapa)\s+)?(?:data\s+diri|biodata|profil(?:\s+kontak)?|kontak)(?:\s+(?:berikut|ini|di\s+bawah(?:\s+ini)?|beberapa\s+orang|keluarga|teman))?\s*[:\-]?\s*([\s\S]+)$/i
  );

  let rawBody = '';
  let fromImplicitBiodataForm = false;
  if (profileSaveLead) {
    rawBody = profileSaveLead[1].trim();
  } else if (
    clean.includes('\n') &&
    !clean.includes('?') &&
    !/^(?:hapus|delete|del|batal|cek|cari|lihat|rekap|ubah\s+jadwal|kirim)\b/i.test(clean) &&
    /(?:^|\n)\s*(?:[-•*]|\d{1,2}[.)])?\s*(?:nama(?:\s+lengkap)?)\s*[.\s]*[:=]+\s*\S/i.test(clean) &&
    /(?:^|\n)\s*(?:[-•*]|\d{1,2}[.)])?\s*(?:nik|pencarian|tanggal\s+lahir|tgl\s+lahir|ttl|alamat|domisili|kelurahan|kecamatan|kab\s*\/?\s*kota|provinsi|no\.?\s*hp|no\.?\s*wa)\s*[.\s]*[:=]+\s*\S/i.test(
      clean
    )
  ) {
    rawBody = clean;
    fromImplicitBiodataForm = true;
  }

  if (!rawBody) return null;

  const penemuanBatchSplit = rawBody
    .split(/(?=(?:^|\n)\s*penemuan[\s.:=]*[:=]+\s*\d+\s+dari\s+\d+)/i)
    .map((b) => b.trim())
    .filter(Boolean);
  const permintaanSplit = rawBody
    .split(/(?=(?:^|\n)\s*permintaan[\s.:=]*[:=])/i)
    .map((b) => b.trim())
    .filter(Boolean);
  const blankSplit = rawBody
    .split(/\n\s*(?:[-=_*]{3,}\s*)?\n+/)
    .map((b) => b.trim())
    .filter(Boolean);
  const numberedSplit = rawBody
    .split(/(?:^|\n)\s*\d{1,2}[.)]\s+/)
    .map((b) => b.trim())
    .filter(Boolean);
  const nikStartSplit = rawBody
    .split(/(?=(?:^|\n)\s*(?:[-•*]\s*)?nik[\s.:=]*[:=])/i)
    .map((b) => b.trim())
    .filter(Boolean);
  const nameStartSplit = rawBody
    .split(/(?=(?:^|\n)\s*(?:[-•*]\s*)?(?:nama\s+lengkap|nama[\s.:=]*[:=]))/i)
    .map((b) => b.trim())
    .filter(Boolean);
  const lineSplit = rawBody
    .split(/\n+/)
    .map((b) => b.trim())
    .filter(Boolean);

  const nikLineCount = (rawBody.match(/(?:^|\n)\s*(?:[-•*]\s*)?nik[\s.:=]*[:=]/gi) || []).length;
  const nikCount = (rawBody.match(/(?:^|[,;\n|]|\s+)\bnik\b/gi) || []).length;
  const nameLabelCount = (rawBody.match(/(?:^|[,;\n|]|\s+)\b(?:nama\s+lengkap|nama[\s.:=]*[:=])/gi) || []).length;

  // Determine whether NIK appears BEFORE Nama in the first record so we NEVER split in the middle of a person!
  const firstNikPos = rawBody.search(/(?:^|\n)\s*(?:[-•*]\s*)?nik[\s.:=]*[:=]/i);
  const firstNamePos = rawBody.search(/(?:^|\n)\s*(?:[-•*]\s*)?(?:nama\s+lengkap|nama[\s.:=]*[:=])/i);
  const nikPrecedesName = firstNikPos !== -1 && (firstNamePos === -1 || firstNikPos < firstNamePos);

  const numberedNonPhoneMarkers = rawBody
    .split(/\r?\n/)
    .filter((ln) => /^\s*\d{1,2}[.)]\s+/.test(ln) && !/^\s*\d{1,2}[.)]\s*(?:\+?62|0)8\d/.test(ln)).length;
  const looksMultiPerson =
    penemuanBatchSplit.length >= 2 ||
    permintaanSplit.length >= 2 ||
    nameLabelCount >= 2 ||
    nikLineCount >= 2 ||
    nikCount >= 2 ||
    numberedNonPhoneMarkers >= 2 ||
    (blankSplit.length >= 2 && !fromImplicitBiodataForm);

  const leadingFieldSplit =
    nikPrecedesName && nikLineCount >= 2
      ? [nikStartSplit]
      : !nikPrecedesName && nameLabelCount >= 2
        ? [nameStartSplit]
        : [];

  const candidateGroups = [
    penemuanBatchSplit,
    permintaanSplit,
    blankSplit,
    numberedSplit,
    ...leadingFieldSplit,
    lineSplit,
  ].filter((g) => g.length >= 2);
  for (const group of candidateGroups) {
    if (group.length > 30) continue;
    const parsed = [];
    let allValid = true;
    for (const blk of group) {
      const item = parseSingleContactBlock(blk);
      if (!item) {
        allValid = false;
        break;
      }
      parsed.push(item);
    }
    if (allValid && parsed.length >= 2) {
      const aligned = alignBatchContactsNikByDob(parsed);
      return {
        intent: 'SIMPAN_KONTAK',
        reply_message: `Siap, ${aligned.length} profil kontak langsung diproses!`,
        payload: {
          contacts: aligned,
          kata_kunci: aligned.map((c) => c.nama_lengkap || c.target_kontak).join(', ').slice(0, 120),
          isi_catatan: '',
        },
      };
    }
  }

  // If input clearly holds multiple people but is free-form/complex, delegate to Gemini/Groq AI
  // instead of silently overwriting fields into a single profile!
  if (looksMultiPerson) {
    return null;
  }

  const single = fromImplicitBiodataForm ? parseKeyValueBiodataBlock(rawBody) : parseSingleContactBlock(rawBody);
  if (!single) return null;
  return {
    intent: 'SIMPAN_KONTAK',
    reply_message: 'Siap, profil kontak langsung disimpan!',
    payload: single,
  };
}

const SELF_RECIPIENT_RE = /^(?:aku|saya|gw|gue|diriku|diri\s+sendiri|sendiri|sini|me|myself)$/i;

/**
 * 0ms Local Fast-Path Classifier for unambiguous commands.
 * Bypasses LLM network latency completely for common deterministic patterns.
 */
export function tryLocalFastIntent({ text = '', hasMedia = false, fileName = null, now = new Date() }) {
  const clean = String(text || '').trim();
  const nowParts = getWibParts(now);

  // 1. Explicit Vault Save with user-supplied title (fast-path 0ms)
  // Note: If user writes only "simpan ini" (without a title) or 'simpan ini "..."' (without a title),
  // we intentionally return null so Gemini AI proactively invents a smart descriptive title!
  const isOtherModuleHint = /\b(jadwal|presensi|krs|matkul|mata\s+kuliah|kelas|zoom|gmeet|google\s+meet|tugas|deadline|struk|pengeluaran|memori|pacar|wishlist|ultah|anniversary|momen|catatan\s+kuliah|catatan\s+ide|kuliah|rangkum|ringkas|kado|hadiah|kencan|weekend|kontak|biodata|data\s+diri|nik)\b/i.test(
    clean
  );

  // 1-Media-Kontak: Save/update profile photo for a contact ("simpan foto profil kontak Rina", "ganti foto kontak pacar")
  if (hasMedia && clean) {
    const contactPhotoMatch = clean.match(
      /^(?:tolong\s+)?(?:simpan(?:in|kan)?|save|ganti|ubah|update|pasang|set)?\s*(?:foto(?:\s+profil)?|profil|avatar|pp)\s+(?:kontak\s+)?(?:untuk\s+|buat\s+)?(.+?)(?:\s+(?:ke|di)\s+kontak)?$/i
    );
    const hasContactOrProfilHint = /\b(?:kontak|profil|avatar|pp)\b/i.test(clean);
    if (contactPhotoMatch && hasContactOrProfilHint && !/\b(?:vault|memori|kirim\s+ke|alarm|pengingat)\b/i.test(clean)) {
      const targetName = contactPhotoMatch[1]
        .replace(/^(?:kontak|profil|foto|ini|itu)\s+/i, '')
        .trim();
      if (targetName && !/^(?:ini|itu|kontak|profil|foto)$/i.test(targetName)) {
        return {
          intent: 'SIMPAN_KONTAK',
          reply_message: 'Siap, foto profil kontak langsung disimpan!',
          payload: {
            target_kontak: targetName,
            kata_kunci: targetName,
            isi_catatan: '',
          },
        };
      }
    }
  }

  // 1A. Quoted text save with explicit title outside quotes: e.g. `simpan judul anime ini "great of the fireflies"`
  if (!hasMedia && !isOtherModuleHint) {
    const quotedMatch = clean.match(
      /^(?:tolong\s+)?(?:simpan(?:in|kan)?|save|masukin|masukkan|taruh|catat)(?:\s+(?:ke|di)\s+(?:quick\s+)?vault)?\s+(.+?)\s*["“'‘]([^"”'’]+)["”'’]\s*$/i
    );
    if (quotedMatch) {
      const beforeQuote = quotedMatch[1]
        .replace(/\b(?:ini|itu|ke\s+(?:quick\s+)?vault|di\s+(?:quick\s+)?vault|sebagai|dengan\s+nama|nama|label|kata\s+kunci)\b/gi, ' ')
        .replace(/[:;,.\-]+/g, ' ')
        .replace(/\s+/g, ' ')
        .trim();
      const insideQuote = quotedMatch[2].trim();
      if (beforeQuote && insideQuote && !/^(file|gambar|foto|link|dokumen|vault|catatan|teks)$/i.test(beforeQuote)) {
        const titleCaseKey = beforeQuote.replace(/\b\w/g, (c) => c.toUpperCase());
        return {
          intent: 'SIMPAN_VAULT',
          reply_message: 'Siap, langsung disimpan ke Quick Vault!',
          payload: {
            kata_kunci: titleCaseKey,
            isi_catatan: insideQuote,
            tipe_item: 'LINK',
          },
        };
      }
    }
  }

  // 1B. Media or URL save with explicit non-trivial title: e.g. "simpan ini, pengumpulan paper"
  const vaultSaveMatch = clean.match(
    /^(?:tolong\s+)?(?:simpan(?:in|kan)?|save|masukin|masukkan|taruh)(?:\s+(?:ini|itu|file|dokumen|gambar|foto|screenshot|ss|link))?(?:\s+(?:ke|di)\s+(?:quick\s+)?vault)?(?:\s+(?:sebagai|dengan\s+(?:nama|label|kata\s+kunci)|nama|label|kata\s+kunci))?[\s,.:;\-]+(.+)$/i
  );
  if (vaultSaveMatch && !isOtherModuleHint && (hasMedia || /https?:\/\//i.test(clean))) {
    const rawRest = vaultSaveMatch[1].trim();
    const urlMatch = rawRest.match(/https?:\/\/[^\s]+/i);
    const label = rawRest
      .replace(/https?:\/\/[^\s]+/gi, '')
      .replace(/^(?:ini|itu|file|gambar|foto|link|dokumen)[\s,.:;\-]*/i, '')
      .replace(/[\s,.:;\-]+(?:ke|di)\s+(?:quick\s+)?vault$/i, '')
      .trim();
    const isTrivial = !label || /^(ini|itu|file|gambar|foto|link|dokumen|vault)$/i.test(label);
    if (!isTrivial) {
      return {
        intent: 'SIMPAN_VAULT',
        reply_message: 'Siap, langsung disimpan ke Quick Vault!',
        payload: {
          kata_kunci: label,
          isi_catatan: urlMatch ? urlMatch[0] : rawRest,
          tipe_item: hasMedia ? 'FILE' : 'LINK',
        },
      };
    }
  }

  // 1C. Send attached photo/image to another contact/number (immediately or scheduled!)
  if (hasMedia && clean) {
    const mediaOutboundLead =
      clean.match(
        /(?:kirim(?:kan|in)?|teruskan|forward|send|kasih(?:in|kan)?)\s+(?:(?:foto|gambar|image|pic|file|dokumen|alarm|pengingat)\s+)?(?:(?:ini|itu|tadi|terakhir|juga|lagi|baru)\s+){0,2}(?:ke|untuk|buat)\s+([+\d][\d\-]{7,16}|[a-zA-Z][a-zA-Z0-9._-]{1,24})\b/i
      ) ||
      clean.match(
        /(?:pasang(?:kan|in)?|buat(?:kan)?)\s+(?:foto|gambar|image|pic|alarm|pengingat)(?:\s+(?:ini|itu|juga|lagi|baru)){0,2}\s+(?:ke|untuk|buat)\s+([+\d][\d\-]{7,16}|[a-zA-Z][a-zA-Z0-9._-]{1,24})\b/i
      );
    const rawCandidateTarget = mediaOutboundLead ? mediaOutboundLead[1].trim() : '';
    const isNonContactDestination =
      SELF_RECIPIENT_RE.test(rawCandidateTarget) ||
      /^(?:vault|quick|memori|catatan|kalender|dashboard|tugas|jadwal|keuangan|email|drive|wa|whatsapp|grup|group)$/i.test(
        rawCandidateTarget
      );
    if (mediaOutboundLead && rawCandidateTarget && !isNonContactDestination) {
      const rawTarget = rawCandidateTarget;
      const dailyPeriodMatch = clean.match(/\b(?:setiap|tiap)\s+(hari|pagi|siang|sore|malam)\b/i);
      const isDaily = Boolean(dailyPeriodMatch) || /\bharian\b/i.test(clean);
      const relDate = resolveRelativeIndonesianDate(clean, now);
      const isWeekly = !isDaily && /\b(tiap|setiap|rutin)\b/i.test(clean) && Boolean(relDate?.hari);
      const clockMatch = clean.match(
        /\b(?:mulai\s+)?(?:dari\s+)?(?:jam|pukul|pkl)\s*(\d{1,2})(?:[:.](\d{2}))?(?:\s*(pagi|siang|sore|malam|dini\s+hari))?\b/i
      );
      const intervalMatch = clean.match(
        /\b(?:(?:tiap|setiap|interval(?:\s+(?:pengulangan|ulang))?|pengulangan|ulang(?:i|an)?)\s*(?:tiap|setiap)?\s*)(\d{1,3})\s*(?:menit|mnt|m)\b/i
      );
      const maxMatch = clean.match(/\b(?:maks(?:imal)?|max)\s+(\d{1,2})\s*(?:x|kali)?\b/i);

      let jam = null;
      if (clockMatch) {
        let hour = Number(clockMatch[1]);
        const min = clockMatch[2] !== undefined ? Number(clockMatch[2]) : 0;
        const period = (clockMatch[3] || (dailyPeriodMatch && dailyPeriodMatch[1] !== 'hari' ? dailyPeriodMatch[1] : '') || '')
          .toLowerCase()
          .trim();
        if (Number.isInteger(hour) && hour >= 0 && hour <= 23 && Number.isInteger(min) && min >= 0 && min <= 59) {
          if (period === 'siang' && hour >= 1 && hour <= 5) hour += 12;
          else if (period === 'sore' && hour >= 1 && hour <= 7) hour += 12;
          else if (period === 'malam') hour = hour === 12 ? 0 : hour <= 11 ? hour + 12 : hour;
          else if ((period === 'pagi' || period === 'dini hari') && hour === 12) hour = 0;
          jam = `${String(hour).padStart(2, '0')}:${String(min).padStart(2, '0')}`;
        }
      }

      const quoted = clean.match(/["“'‘]([^"”'’]+)["”'’]/);
      let pesan = quoted ? quoted[1].trim() : '';
      if (!pesan) {
        const msgAfter = clean.match(/\b(?:dengan\s+)?(?:pesan(?:nya)?|caption(?:nya)?|tulisan(?:nya)?|bilang)\s*[:\-]?\s*(.+)$/i);
        pesan = msgAfter ? msgAfter[1].trim() : '';
      }
      const wantsRepeat =
        /\b(sampai\s+(?:dia\s+)?(?:dibalas|dijawab|balas|jawab)|ulang(?:i)?\s+tiap|alarm)\b/i.test(clean) &&
        !/\b(sekali\s+saja|1x\s+saja|tanpa\s+ulang|jangan\s+ulang)\b/i.test(clean);

      const modeJadwal = !jam ? 'SEKARANG' : isDaily ? 'HARIAN' : isWeekly ? 'MINGGUAN' : 'SEKALI';
      const resolvedDate =
        modeJadwal === 'SEKALI'
          ? relDate
            ? relDate.dateStr
            : jam > nowParts.timeStr
              ? nowParts.dateStr
              : shiftDateStr(nowParts.dateStr, 1)
          : null;

      return {
        intent: 'KIRIM_ALARM_ORANG',
        reply_message: 'Siap, gambar ke nomor tujuan langsung diproses!',
        payload: {
          target_kontak: rawTarget,
          mode_jadwal: modeJadwal,
          hari: modeJadwal === 'MINGGUAN' ? relDate?.hari || nowParts.hari : null,
          tanggal: resolvedDate,
          jam: jam || nowParts.timeStr,
          ulang_sampai_ok: wantsRepeat,
          interval_menit: intervalMatch ? Number(intervalMatch[1]) : 10,
          max_repeats: maxMatch ? Number(maxMatch[1]) : 20,
          judul: pesan || (wantsRepeat ? 'Foto untukmu' : ''),
          isi_catatan: pesan || '',
          kata_kunci: rawTarget,
        },
      };
    }
  }

  // Remaining fast-paths are text-only commands
  if (hasMedia || !clean) return null;

  // 1A-Link. Attach, update, or remove a class/meeting link (Zoom/Google Meet/Teams) on an existing schedule (0ms)
  // Example: "tiap matkul MPTI atau Manajemen Proyek Teknologi Informasi, kirim link https://meet.google.com/... ke aku"
  if (!/\bvault\b/i.test(clean)) {
    const removeSchedLink = clean.match(
      /^(?:tolong\s+)?(?:hapus(?:kan|in)?|buang|kosongkan|hilangkan)\s+(?:link|url|tautan|zoom|meet|gmeet|google\s+meet)(?:\s+(?:zoom|meet|gmeet|kelas|meeting))?\s+(?:(?:di|pada|untuk|buat|dari)\s+)?(?:jadwal|matkul|mata\s+kuliah|kelas|kuliah|presensi)\s+(.+?)(?:\s+(?:dong|ya|yah))?$/i
    );
    if (removeSchedLink) {
      const targetQuery = removeSchedLink[1].replace(/[.,;!?]+$/g, '').trim();
      if (targetQuery) {
        return {
          intent: 'UBAH_JADWAL',
          reply_message: 'Siap, link kelas pada jadwal langsung dihapus!',
          payload: {
            scope_alarm: 'JADWAL',
            kata_kunci: targetQuery,
            judul: targetQuery,
            hapus_link: true,
          },
        };
      }
    }

    const foundSchedUrl = extractScheduleUrl(clean);
    if (foundSchedUrl) {
      const withoutUrl = clean.replace(foundSchedUrl.matched, ' ').replace(/\s+/g, ' ').trim();
      const hasScheduleWord = /\b(?:jadwal|matkul|mata\s+kuliah|kelas|kuliah|presensi|praktikum)\b/i.test(withoutUrl);
      const hasClockTime = /\b(?:jam|pukul|pkl)\s*\d|\b\d{1,2}[:.]\d{2}\b/i.test(withoutUrl);
      const keRecipient = withoutUrl.match(
        /\b(?:kirim(?:kan|in)?|kasih(?:in|kan)?)\b[\s\S]*?\bke\s+([+\d][\d\-]{7,16}|[a-zA-Z][a-zA-Z0-9._-]{1,24})\b/i
      );
      const isExternalRecipient = Boolean(
        /\b(?:pacar\w*|doi|dia)\b/i.test(withoutUrl) ||
          (keRecipient &&
            !SELF_RECIPIENT_RE.test(keRecipient[1].trim()) &&
            !/^(?:jadwal|matkul|mata|kelas|kuliah|presensi|praktikum|link|zoom|meet|gmeet)$/i.test(keRecipient[1].trim()))
      );

      if (hasScheduleWord && !hasClockTime && !isExternalRecipient) {
        const targetQuery = withoutUrl
          .replace(/\b(?:ke|untuk|buat)\s+(?:aku|saya|gw|gue|diriku(?:\s+sendiri)?|diri\s+sendiri|sendiri|sini|me|myself)\b/gi, ' ')
          .replace(
            /\b(?:tolong|tiap(?:\s+ada)?|setiap(?:\s+ada)?|kalau(?:\s+ada)?|kalo(?:\s+ada)?|pas(?:\s+ada)?|saat(?:\s+ada)?|kirim(?:kan|in)?|kasih(?:in|kan)?|pasang(?:kan|in)?|tambah(?:kan|in)?|simpan(?:kan|in)?|masukin|masukkan|ubah(?:in|kan)?|ganti(?:in|kan)?|update|edit|set|pakai|pake|sertakan|sertain|sekalian|otomatis|juga|dong|ya|yah|please|pls)\b/gi,
            ' '
          )
          .replace(/\b(?:link|url|tautan|google\s+meet|gmeet|meet|zoom|teams|meeting|online)\b/gi, ' ')
          .replace(/\b(?:jadwal|matkul|mata\s+kuliah|kelas|kuliah|presensi|praktikum)\b/gi, ' ')
          .replace(/\b(?:menjadi|jadi|dengan|ke|di|pada|untuk|buat|ini|itu|nya)\b/gi, ' ')
          .replace(/[,.;:!?]+/g, ' ')
          .replace(/\s+/g, ' ')
          .trim();

        if (targetQuery) {
          return {
            intent: 'UBAH_JADWAL',
            reply_message: 'Siap, link kelas langsung dipasang ke jadwal!',
            payload: {
              scope_alarm: 'JADWAL',
              kata_kunci: targetQuery,
              judul: targetQuery,
              link_baru: foundSchedUrl.url,
            },
          };
        }
      }
    }
  }

  // 1B. Rename Vault Item ("ubah nama di vault ini menjadi deca", "ganti nama kripto jadi tugas kripto", "rename jadi deca")
  const isNonVaultDomainEdit =
    !/\bvault\b/i.test(clean) &&
    (/^(?:tolong\s+)?(?:ubah|ganti|edit|rename)\s+(?:(?:nama|judul|pesan|jam|waktu|hari|tanggal|tgl|deadline|nominal|jumlah|harga)\s+)?(?:jadwal|alarm|pengingat|reminder|presensi|tugas|deadline|habit|memori|catatan|wishlist|momen|kontak|pengeluaran|pemasukan|transaksi|keuangan|nominal|budget)\b/i.test(
      clean
    ) ||
      /\b(?:menjadi|jadi|ke)\s+(?:pemasukan|income|(?:uang|duit)\s+masuk|pengeluaran|expense|(?:uang|duit)\s+keluar)\b/i.test(
        clean
      ));
  const vaultRenameMatch = !isNonVaultDomainEdit
    ? clean.match(
        /^(?:tolong\s+)?(?:ubah|ganti|edit|rename)\s+(?:nama|judul|label|kata\s+kunci)?\s*(?:(?:item|file|foto|gambar|link)\s+)?(?:(?:di|pada|dalam)\s+(?:quick\s+)?vault\s+)?(.*?)\s*(?:menjadi|jadi|ke)\s+(.+)$/i
      )
    : null;
  if (vaultRenameMatch) {
    let targetKey = vaultRenameMatch[1]
      .replace(/^(?:di|pada|dalam)\s+(?:quick\s+)?vault\b/i, '')
      .replace(/\b(?:di|pada|dalam)\s+(?:quick\s+)?vault\b/i, '')
      .replace(/^(?:vault|item|file|foto|gambar|link)\s+/i, '')
      .trim();
    const newName = vaultRenameMatch[2].replace(/^["'`]+|["'`]+$/g, '').trim();
    if (newName) {
      return {
        intent: 'UBAH_VAULT',
        reply_message: 'Siap, nama item di Quick Vault diubah!',
        payload: {
          kata_kunci: targetKey || 'terakhir',
          nama_baru: newName,
          judul: newName,
        },
      };
    }
  }

  // 2. List all Vault items ("lihat semua isi vault", "liat vault", "daftar vault", "isi vault apa aja")
  if (
    /^(?:lih?at|cek|daftar|list|tampil(?:in|kan)?)\s+(?:semua\s+)?(?:isi\s+)?(?:quick\s+)?vault\b/i.test(clean) ||
    /^(?:isi\s+)?(?:quick\s+)?vault\s+(?:apa\s+aja|apa\s+saja|semua)\??$/i.test(clean)
  ) {
    return {
      intent: 'CARI_VAULT',
      reply_message: 'Berikut daftar isi Quick Vault:',
      payload: { kata_kunci: 'SEMUA' },
    };
  }

  // 2A. Save contact alias ("simpan kontak pacar 08123456789", "catat nomor budi 628123456789")
  const saveContactMatch = !clean.includes('\n')
    ? clean.match(
        /^(?:tolong\s+)?(?:simpan|catat|tambah(?:kan)?|save)\s+(?:kontak|nomor(?:\s+wa)?)\s+([a-zA-Z0-9\s._-]{2,30}?)\s+([+\d][\d\s\-()]{8,18})$/i
      )
    : null;
  if (saveContactMatch) {
    const nama = saveContactMatch[1].trim();
    const nomor = normalizeWaPhone(saveContactMatch[2]);
    if (nama && nomor) {
      return {
        intent: 'SIMPAN_KONTAK',
        reply_message: 'Siap, kontak tujuan langsung disimpan!',
        payload: {
          target_kontak: nama.charAt(0).toUpperCase() + nama.slice(1),
          nomor_wa: nomor,
          kata_kunci: nomor,
          isi_catatan: nomor,
        },
      };
    }
  }

  // 2A-2. Save/update structured contact profile(s) — single OR multi-person batch!
  const parsedContactsFast = parseMultiOrSingleContactFastPath(clean);
  if (parsedContactsFast) {
    return parsedContactsFast;
  }

  // 2A-3. List / Search Contact Profile ("lihat kontak", "cek kontak Rina", "data diri Budi", "NIK nya Rina berapa", "alamat Budi")
  if (
    /^(?:cek|lih?at|daftar|list|tampil(?:in|kan)?|buka)\s+(?:semua\s+)?(?:daftar\s+)?kontak(?:\s+(?:profil|tujuan|tersimpan))?\??$/i.test(
      clean
    )
  ) {
    return {
      intent: 'CARI_KONTAK',
      reply_message: 'Membuka daftar kontak tersimpan...',
      payload: { kata_kunci: 'SEMUA', isi_catatan: '' },
    };
  }

  const contactLookupDirect = clean.match(
    /^(?:tolong\s+)?(?:cek|lih?at|cari(?:in|kan)?|buka|info|tampil(?:in|kan)?|minta|ambil(?:in|kan)?)\s+(?:kontak|data\s+diri|biodata|profil(?:\s+kontak)?)\s+(.+?)\??$/i
  );
  if (contactLookupDirect && contactLookupDirect[1].trim()) {
    const q = contactLookupDirect[1].replace(/^(?:dari|milik|nya|si)\s+/i, '').trim();
    if (q) {
      return {
        intent: 'CARI_KONTAK',
        reply_message: 'Mencari profil kontak...',
        payload: { kata_kunci: q, isi_catatan: '' },
      };
    }
  }

  const contactFieldAsk =
    clean.match(
      /^(?:berapa|apa|dimana|di\s*mana|kapan|cek|lih?at|cari|minta)\s+(?:nik|alamat|nomor(?:\s*wa|\s*hp)?|no(?:\s*wa|\s*hp)?|tanggal\s+lahir|tgl\s+lahir|umur|usia|data\s+diri|biodata)(?:\s+(?:nya|si|dari|kontak))?\s+([a-zA-Z0-9\s._-]{2,40}?)\??$/i
    ) ||
    clean.match(
      /^(?:nik|alamat|nomor(?:\s*wa|\s*hp)?|no(?:\s*wa|\s*hp)?|tanggal\s+lahir|tgl\s+lahir|umur|usia|data\s+diri|biodata)(?:\s+(?:nya|si|dari|kontak))?\s+([a-zA-Z0-9\s._-]{2,40}?)(?:\s+(?:berapa|apa|dimana|di\s*mana|kapan))?\??$/i
    );
  if (contactFieldAsk && contactFieldAsk[1].trim()) {
    const targetName = contactFieldAsk[1]
      .replace(/\b(?:berapa|apa|dimana|di\s*mana|kapan|itu|ya|dong)\b/gi, '')
      .trim();
    if (targetName && !/^(?:aku|saya|gw|gue|kamu|bot|hari\s+ini|sekarang)$/i.test(targetName)) {
      return {
        intent: 'CARI_KONTAK',
        reply_message: 'Mencari data kontak...',
        payload: { kata_kunci: targetName, isi_catatan: '' },
      };
    }
  }

  // 2A-4. Delete Contact ("hapus kontak Budi", "delete kontak Rina")
  const delContactMatch = clean.match(
    /^(?:tolong\s+)?(?:hapus(?:kan|in)?|delete|del|buang|remove)\s+(?:kontak|data\s+diri|biodata|profil(?:\s+kontak)?)\s+(.+)$/i
  );
  if (delContactMatch && delContactMatch[1].trim()) {
    return {
      intent: 'HAPUS_KONTAK',
      reply_message: 'Menghapus kontak...',
      payload: {
        kata_kunci: delContactMatch[1].trim(),
        target_kontak: delContactMatch[1].trim(),
        isi_catatan: '',
      },
    };
  }

  // 2B. Stop active repeating outbound alarm ("stop alarm ke pacar", "matikan pengingat ke 08123456789", "hentikan alarm orang lain")
  const stopOutboundMatch = clean.match(
    /^(?:tolong\s+)?(?:stop|hentikan|matikan)\s+(?:semua\s+)?(?:alarm|pengingat)\s+(?:(?:berulang|aktif)\s+)?(?:(?:ke|untuk|buat)\s+(.+)|(orang\s+lain|nomor\s+lain))$/i
  );
  if (stopOutboundMatch && !/\b(fokus|focus|pomodoro|presensi)\b/i.test(clean)) {
    const rawStopTarget = (stopOutboundMatch[1] || stopOutboundMatch[2] || '').trim();
    const firstWord = rawStopTarget.split(/\s+/)[0] || '';
    const isExplicitRecipient =
      Boolean(stopOutboundMatch[2]) ||
      /\bke\s+/i.test(clean) ||
      /^(?:pacar\w*|doi|dia|ayang|sayang)$/i.test(firstWord) ||
      Boolean(normalizeWaPhone(firstWord)) ||
      (() => {
        try {
          return Boolean(contactRepo.findByNameOrNumber(firstWord));
        } catch {
          return false;
        }
      })();
    if (isExplicitRecipient) {
      const rawTarget = rawStopTarget
        .replace(/\b(orang\s+lain|nomor\s+lain|semua)\b/gi, '')
        .trim();
      return {
        intent: 'STOP_ALARM_ORANG',
        reply_message: 'Siap, menghentikan alarm ke nomor tujuan...',
        payload: {
          target_kontak: rawTarget || 'SEMUA',
          kata_kunci: rawTarget || 'SEMUA',
          isi_catatan: '',
        },
      };
    }
  }

  // 2B2. Delete personal schedule, quick reminder, or outbound alarm ("hapus alarm bangun pagi", "hapus jadwal selasa 07:50", "hapus alarm ke pacar jam 6 pagi", "hapus semua jadwal")
  const deleteAlarmMatch = clean.match(
    /^(?:tolong\s+)?(?:hapus(?:kan|in)?|delete|del|buang|hilang(?:kan|in)?|batal(?:kan|in)?|cancel|copot|cabut|matikan|nonaktif(?:kan|in)?)\s+(?:(semua|seluruh|all)\s+)?(jadwal(?:\s+(?:kuliah|presensi|kirim))?|alarm(?:\s+(?:pribadi|biasa|keras|rutin|harian|orang\s+lain|nomor\s+lain|kirim))?|pengingat(?:\s+(?:cepat|presensi|rutin|orang\s+lain|nomor\s+lain))?|reminder(?:\s+cepat)?|presensi)(?:\s+([\s\S]+))?$/i
  );
  if (deleteAlarmMatch && !/\b(fokus|focus|pomodoro)\b/i.test(clean)) {
    let deleteAll = Boolean(deleteAlarmMatch[1]);
    const nounRaw = (deleteAlarmMatch[2] || '').toLowerCase();
    let rest = (deleteAlarmMatch[3] || '').trim();

    if (/^(?:semua|seluruh|all)\b/i.test(rest)) {
      deleteAll = true;
      rest = rest.replace(/^(?:semua|seluruh|all)\s*/i, '').trim();
    } else if (/\b(?:semua|semuanya|seluruhnya|all)$/i.test(rest)) {
      deleteAll = true;
      rest = rest.replace(/\s*\b(?:semua|semuanya|seluruhnya|all)$/i, '').trim();
    }

    rest = rest
      .replace(/^(?:yang\s+)+/i, '')
      .replace(/\s+(?:dong|ya|yah|please|pls)$/i, '')
      .trim();

    let scopeAlarm = 'ALL';
    if (/(?:orang\s+lain|nomor\s+lain|kirim)/i.test(nounRaw)) {
      scopeAlarm = 'OUTBOUND';
    } else if (/(?:pengingat\s+cepat|reminder\s+cepat)/i.test(nounRaw)) {
      scopeAlarm = 'REMINDER';
    } else if (/^(?:jadwal|presensi)/i.test(nounRaw)) {
      scopeAlarm = 'JADWAL';
    }

    // Detect explicit outbound recipient ("ke pacar", "ke 0812...", "untuk/buat <kontak/pacar/nomor>")
    let targetKontak = '';
    const recipientMatch = rest.match(
      /^(?:(ke|untuk|buat)\s+)([+\d][\d\-]{7,16}|[a-zA-Z][a-zA-Z0-9._-]{1,24})\b([\s\S]*)$/i
    );
    if (recipientMatch) {
      const prep = recipientMatch[1].toLowerCase();
      const cand = recipientMatch[2].trim();
      const tail = (recipientMatch[3] || '').trim();
      const isKnownRecipient =
        prep === 'ke' ||
        /^(?:pacar\w*|doi|dia|ayang|sayang)$/i.test(cand) ||
        Boolean(normalizeWaPhone(cand)) ||
        (() => {
          try {
            return Boolean(contactRepo.findByNameOrNumber(cand));
          } catch {
            return false;
          }
        })();
      if (isKnownRecipient) {
        targetKontak = cand;
        scopeAlarm = 'OUTBOUND';
        rest = tail;
      } else {
        // Purpose preposition like "buat minum obat" / "untuk angkat jemuran"
        rest = `${cand}${tail ? ` ${tail}` : ''}`.trim();
      }
    }

    // Extract optional clock time ("jam 6 pagi", "jam 8 malam", "07:50")
    let extractedJam = null;
    const delClockPrefix = rest.match(
      /(?:(pagi|siang|sore|malam|malem|subuh|dini\s+hari)\s+(?:ini\s+)?)?\b(?:jam|pukul|pkl)\s*(\d{1,2})(?:[:.](\d{2}))?(?:\s*(pagi|siang|sore|malam|malem|subuh|dini\s+hari|wib))?\b/i
    );
    const delClockBare = !delClockPrefix
      ? rest.match(/\b(\d{1,2})[:.](\d{2})(?:\s*(pagi|siang|sore|malam|malem|subuh|dini\s+hari|wib))?\b/i)
      : null;

    if (delClockPrefix) {
      let hour = Number(delClockPrefix[2]);
      const min = delClockPrefix[3] !== undefined ? Number(delClockPrefix[3]) : 0;
      let period = (delClockPrefix[4] || delClockPrefix[1] || '').toLowerCase().trim();
      if (period === 'wib') period = '';
      if (period === 'malem') period = 'malam';
      if (period === 'subuh') period = 'pagi';
      if (Number.isInteger(hour) && hour >= 0 && hour <= 23 && Number.isInteger(min) && min >= 0 && min <= 59) {
        if (period === 'siang' && hour >= 1 && hour <= 5) hour += 12;
        else if (period === 'sore' && hour >= 1 && hour <= 7) hour += 12;
        else if (period === 'malam') hour = hour === 12 ? 0 : hour <= 11 ? hour + 12 : hour;
        else if ((period === 'pagi' || period === 'dini hari') && hour === 12) hour = 0;
        extractedJam = `${String(hour).padStart(2, '0')}:${String(min).padStart(2, '0')}`;
        rest = rest.replace(delClockPrefix[0], ' ').replace(/\s+/g, ' ').trim();
      }
    } else if (delClockBare) {
      let hour = Number(delClockBare[1]);
      const min = Number(delClockBare[2]);
      let period = (delClockBare[3] || '').toLowerCase().trim();
      if (period === 'wib') period = '';
      if (period === 'malem') period = 'malam';
      if (period === 'subuh') period = 'pagi';
      if (Number.isInteger(hour) && hour >= 0 && hour <= 23 && Number.isInteger(min) && min >= 0 && min <= 59) {
        if (period === 'siang' && hour >= 1 && hour <= 5) hour += 12;
        else if (period === 'sore' && hour >= 1 && hour <= 7) hour += 12;
        else if (period === 'malam') hour = hour === 12 ? 0 : hour <= 11 ? hour + 12 : hour;
        else if ((period === 'pagi' || period === 'dini hari') && hour === 12) hour = 0;
        extractedJam = `${String(hour).padStart(2, '0')}:${String(min).padStart(2, '0')}`;
        rest = rest.replace(delClockBare[0], ' ').replace(/\s+/g, ' ').trim();
      }
    }

    // Extract optional relative/ISO date or weekday
    let extractedHari = null;
    let extractedTanggal = null;
    const relDate = resolveRelativeIndonesianDate(rest, now);
    if (relDate) {
      if (relDate.hari && !/\b(besok|depan)\b/i.test(relDate.matchedText)) {
        extractedHari = relDate.hari;
      } else {
        extractedTanggal = relDate.dateStr;
      }
      rest = rest.replace(relDate.matchedText, ' ').replace(/\s+/g, ' ').trim();
    }

    rest = rest
      .replace(/^(?:yang|di|pada|untuk|buat)(?:\s+|$)/i, '')
      .replace(/^["“'‘]+|["”'’]+$/g, '')
      .trim();

    return {
      intent: 'HAPUS_ALARM',
      reply_message: 'Siap, memproses penghapusan alarm...',
      payload: {
        kata_kunci: rest,
        judul: rest,
        jam: extractedJam || undefined,
        hari: extractedHari || undefined,
        tanggal: extractedTanggal || undefined,
        target_kontak: targetKontak || undefined,
        scope_alarm: scopeAlarm,
        hapus_semua: deleteAll,
      },
    };
  }

  // 2B3. Edit / reschedule personal schedule, quick reminder, or outbound alarm
  // ("ubah jadwal presensi selasa jadi jam 08:30", "pindahin jadwal bimbingan ke besok jam 14:00", "ubah alarm ke pacar jam 6 pagi jadi jam 06:30")
  const editAlarmMatch = clean.match(
    /^(?:tolong\s+)?(ubah(?:kan|in)?|rubah(?:kan|in)?|ganti(?:kan|in)?|edit(?:kan|in)?|update|revisi|pindah(?:kan|in)?|geser(?:kan|in)?|undur(?:kan|in)?|mundur(?:kan|in)?|maju(?:kan|in)?|reschedule|set\s+ulang)\s+(?:(nama|judul|pesan|jam|waktu|hari|tanggal|tgl)\s+)?(jadwal(?:\s+(?:kuliah|presensi|kirim))?|alarm(?:\s+(?:pribadi|biasa|keras|rutin|harian|orang\s+lain|nomor\s+lain|kirim))?|pengingat(?:\s+(?:cepat|presensi|rutin|orang\s+lain|nomor\s+lain))?|reminder(?:\s+cepat)?|presensi)(?:\s+([\s\S]+))?$/i
  );
  if (editAlarmMatch && !/\b(fokus|focus|pomodoro|vault)\b/i.test(clean)) {
    const verbRaw = (editAlarmMatch[1] || '').toLowerCase();
    const propWord = (editAlarmMatch[2] || '').toLowerCase();
    const nounRaw = (editAlarmMatch[3] || '').toLowerCase();
    let rest = (editAlarmMatch[4] || '')
      .trim()
      .replace(/^(?:yang\s+)+/i, '')
      .replace(/\s+(?:dong|ya|yah|please|pls)$/i, '')
      .trim();

    let scopeAlarm = 'ALL';
    if (/(?:orang\s+lain|nomor\s+lain|kirim)/i.test(nounRaw)) {
      scopeAlarm = 'OUTBOUND';
    } else if (/(?:pengingat\s+cepat|reminder\s+cepat)/i.test(nounRaw)) {
      scopeAlarm = 'REMINDER';
    } else if (/^(?:jadwal|presensi)/i.test(nounRaw)) {
      scopeAlarm = 'JADWAL';
    }

    // Extract leading outbound recipient ("ke pacar", "ke 0812...", "untuk/buat <kontak/pacar/nomor>")
    let targetKontak = '';
    const editRecipMatch = rest.match(
      /^(?:(ke|untuk|buat)\s+)([+\d][\d\-]{7,16}|[a-zA-Z][a-zA-Z0-9._-]{1,24})\b([\s\S]*)$/i
    );
    if (editRecipMatch) {
      const prep = editRecipMatch[1].toLowerCase();
      const cand = editRecipMatch[2].trim();
      const tail = (editRecipMatch[3] || '').trim();
      const isTimeOrDayWord =
        /^(?:senin|selasa|rabu|kamis|jum'?at|sabtu|minggu|ahad|besok|lusa|hari|jam|pukul|pkl|setiap|tiap|harian|setengah)$/i.test(
          cand
        );
      const isKnownRecipient =
        !isTimeOrDayWord &&
        (prep === 'ke' ||
          /^(?:pacar\w*|doi|dia|ayang|sayang)$/i.test(cand) ||
          Boolean(normalizeWaPhone(cand)) ||
          (() => {
            try {
              return Boolean(contactRepo.findByNameOrNumber(cand));
            } catch {
              return false;
            }
          })());
      if (isKnownRecipient) {
        targetKontak = cand;
        scopeAlarm = 'OUTBOUND';
        rest = tail;
      }
    }

    // Split rest into targetPart (which alarm) and changePart (new time/day/date/name/flag)
    let targetPart = rest;
    let changePart = '';

    if (/^(?:menjadi|jadi|ke|->|=>)\s+/i.test(rest)) {
      targetPart = '';
      changePart = rest.replace(/^(?:menjadi|jadi|ke|->|=>)\s+/i, '').trim();
    } else if (rest.includes('|')) {
      const idx = rest.indexOf('|');
      targetPart = rest.slice(0, idx).trim();
      changePart = rest.slice(idx + 1).trim();
    } else {
      const sepMatch = rest.match(/^([\s\S]+?)\s+(?:menjadi|jadi|->|=>)\s+([\s\S]+)$/i);
      if (sepMatch) {
        targetPart = sepMatch[1].trim();
        changePart = sepMatch[2].trim();
      } else {
        const shiftInline = rest.match(
          /^([\s\S]+?)\s+((?:di)?(?:maju(?:kan|in)?|lebih\s+cepat|mundur(?:kan|in)?|undur(?:kan|in)?|tunda|lebih\s+lambat)\s+\d{1,3}\s*(?:menit|mnt|m|jam|j)[\s\S]*|geser\s*[+-]\s*\d{1,3}\s*(?:menit|mnt|m|jam|j)[\s\S]*)$/i
        );
        if (shiftInline) {
          targetPart = shiftInline[1].trim();
          changePart = shiftInline[2].trim();
        } else if (/^(?:maju|mundur|undur)/.test(verbRaw)) {
          const verbShift = rest.match(/^([\s\S]*?)\s*(\d{1,3})\s*(menit|mnt|m|jam|j)$/i);
          if (verbShift) {
            targetPart = verbShift[1].trim();
            const dir = verbRaw.startsWith('maju') ? 'maju' : 'mundur';
            changePart = `${dir} ${verbShift[2]} ${verbShift[3]}`;
          }
        }
        if (!changePart) {
          const keChange = rest.match(
            /^([\s\S]+?)\s+ke\s+((?:hari\s+)?(?:senin|selasa|rabu|kamis|jum'?at|sabtu|minggu|ahad|besok|lusa|hari\s+ini|setiap\s+hari|tiap\s+hari|harian|jam\s+\d|pukul\s+\d|pkl\s+\d|setengah\s+\d|\d{1,2}[:.]\d{2}|\d{4}-\d{1,2}-\d{1,2})[\s\S]*)$/i
          );
          if (keChange) {
            targetPart = keChange[1].trim();
            changePart = keChange[2].trim();
          } else {
            const ringChange = rest.match(
              /^([\s\S]+?)\s+((?:tanpa|no|pakai|pake|dengan|matikan)\s+(?:ring|dering(?:\s+keras)?|alarm\s+keras)|ring\s*(?:on|off))$/i
            );
            if (ringChange) {
              targetPart = ringChange[1].trim();
              changePart = ringChange[2].trim();
            }
          }
        }
      }
    }

    targetPart = targetPart
      .replace(/^(?:yang|di|pada|untuk|buat)(?:\s+|$)/i, '')
      .replace(/^["“'‘]+|["”'’]+$/g, '')
      .trim();

    const isRenameProp = /^(?:nama|judul|pesan)$/.test(propWord);
    const cleanedNewName =
      isRenameProp && changePart ? changePart.replace(/^["“'‘]+|["”'’]+$/g, '').trim() : undefined;

    return {
      intent: 'UBAH_JADWAL',
      reply_message: 'Siap, memproses perubahan jadwal/alarm...',
      payload: {
        kata_kunci: targetPart,
        judul: targetPart,
        target_kontak: targetKontak || undefined,
        scope_alarm: scopeAlarm,
        nama_baru: cleanedNewName || undefined,
        change_spec: cleanedNewName ? '' : changePart,
      },
    };
  }

  // 2C. Outbound alarm to another contact/number — OR dual-recipient ("ingetin aku dan pacarku ...")!
  // MUST run BEFORE CARI_VAULT & TAMBAH_JADWAL!
  let alsoNotifyOwner = false;
  let outboundLead = null;
  let rawOutboundTarget = '';

  const dualMeFirst = clean.match(
    /(?:(?:kirim(?:kan|in)?|pasang(?:kan|in)?|buat(?:kan)?|bikin(?:in|kan)?)\s+(?:alarm|pengingat)(?:\s+(?:juga|lagi|baru|rutin|harian|otomatis|dong|ya|terus)){0,2}\s+(?:ke|untuk|buat)|(?:ingetin|ingatkan|bangunin|remind))\s+(?:aku|saya|gw|gue)\s+(?:dan|sama|&|\+|bareng)\s+([+\d][\d\-]{7,16}|[a-zA-Z][a-zA-Z0-9._-]{1,24})\b/i
  );
  const dualTargetFirst =
    !dualMeFirst &&
    clean.match(
      /(?:(?:kirim(?:kan|in)?|pasang(?:kan|in)?|buat(?:kan)?|bikin(?:in|kan)?)\s+(?:alarm|pengingat)(?:\s+(?:juga|lagi|baru|rutin|harian|otomatis|dong|ya|terus)){0,2}\s+(?:ke|untuk|buat)|(?:ingetin|ingatkan|bangunin|remind))\s+([+\d][\d\-]{7,16}|pacar\w*|doi|dia)\s+(?:dan|sama|&|\+|bareng)\s+(?:aku|saya|gw|gue)\b/i
    );
  const dualKita =
    !dualMeFirst &&
    !dualTargetFirst &&
    clean.match(/(?:ingetin|ingatkan|bangunin|remind)\s+(?:kita\s+berdua|kami\s+berdua|kita)\b/i);

  if (dualMeFirst) {
    outboundLead = dualMeFirst;
    rawOutboundTarget = dualMeFirst[1].trim();
    alsoNotifyOwner = true;
  } else if (dualTargetFirst) {
    outboundLead = dualTargetFirst;
    rawOutboundTarget = dualTargetFirst[1].trim();
    alsoNotifyOwner = true;
  } else if (dualKita) {
    outboundLead = dualKita;
    rawOutboundTarget = 'pacar';
    alsoNotifyOwner = true;
  } else {
    outboundLead =
      clean.match(
        /(?:kirim(?:kan|in)?|pasang(?:kan|in)?|buat(?:kan)?|bikin(?:in|kan)?)\s+(?:alarm|pengingat)(?:\s+(?:juga|lagi|baru|rutin|harian|otomatis|dong|ya|terus)){0,2}\s+(?:ke|untuk|buat)\s+([+\d][\d\-]{7,16}|[a-zA-Z][a-zA-Z0-9._-]{1,24})\b/i
      ) || clean.match(/(?:ingetin|ingatkan|bangunin)\s+([+\d][\d\-]{7,16}|pacar\w*|doi|dia)\b/i);
    if (outboundLead) rawOutboundTarget = outboundLead[1].trim();
  }

  if (outboundLead && rawOutboundTarget && !SELF_RECIPIENT_RE.test(rawOutboundTarget) && !/\b(tunda|snooze)\b/i.test(clean)) {
    const rawTarget = rawOutboundTarget;
    const isNow = /\b(sekarang|langsung|saat\s+ini)\b/i.test(clean);
    const dailyPeriodMatch = clean.match(/\b(?:setiap|tiap)\s+(hari|pagi|siang|sore|malam|malem|subuh)\b/i);
    const isDaily = Boolean(dailyPeriodMatch) || /\bharian\b/i.test(clean);
    const relDate = resolveRelativeIndonesianDate(clean, now);
    const isWeekly = !isDaily && /\b(tiap|setiap|rutin)\b/i.test(clean) && Boolean(relDate?.hari);
    const clockMatch = clean.match(
      /(?:(pagi|siang|sore|malam|malem|subuh|dini\s+hari)\s+(?:ini\s+)?)?(?:mulai\s+)?(?:dari\s+)?(?:jam|pukul|pkl)\s*(\d{1,2})(?:[:.](\d{2}))?(?:\s*(pagi|siang|sore|malam|malem|subuh|dini\s+hari))?\b/i
    );
    const intervalMatch = clean.match(
      /\b(?:(?:tiap|setiap|interval(?:\s+(?:pengulangan|ulang))?|pengulangan|ulang(?:i|an)?)\s*(?:tiap|setiap)?\s*)(\d{1,3})\s*(?:menit|mnt|m)\b/i
    );
    const maxMatch = clean.match(/\b(?:maks(?:imal)?|max)\s+(\d{1,2})\s*(?:x|kali)?\b/i);
    const explicitOnce = /\b(sekali\s+saja|1x\s+saja|tanpa\s+ulang|jangan\s+ulang)\b/i.test(clean);
    const explicitRepeat = /\b(alarm|bangunin|sampai\s+(?:dia\s+)?(?:dibalas|dijawab|balas|jawab)|ulang(?:i)?|tiap\s+\d+)\b/i.test(clean);

    let jam = null;
    if (clockMatch) {
      let hour = Number(clockMatch[2]);
      const min = clockMatch[3] !== undefined ? Number(clockMatch[3]) : 0;
      let period = (
        clockMatch[4] ||
        clockMatch[1] ||
        (dailyPeriodMatch && dailyPeriodMatch[1] !== 'hari' ? dailyPeriodMatch[1] : '') ||
        ''
      )
        .toLowerCase()
        .trim();
      if (period === 'malem') period = 'malam';
      if (period === 'subuh') period = 'pagi';
      if (Number.isInteger(hour) && hour >= 0 && hour <= 23 && Number.isInteger(min) && min >= 0 && min <= 59) {
        if (period === 'siang' && hour >= 1 && hour <= 5) hour += 12;
        else if (period === 'sore' && hour >= 1 && hour <= 7) hour += 12;
        else if (period === 'malam') hour = hour === 12 ? 0 : hour <= 11 ? hour + 12 : hour;
        else if ((period === 'pagi' || period === 'dini hari') && hour === 12) hour = 0;
        else if (!period && clockMatch[3] === undefined && hour >= 1 && hour <= 11 && !isDaily && !isWeekly && !relDate) {
          const nowHour = Number(nowParts.timeStr.slice(0, 2));
          if (hour <= nowHour && hour + 12 > nowHour) hour += 12;
        }
        jam = `${String(hour).padStart(2, '0')}:${String(min).padStart(2, '0')}`;
      }
    }

    if (isNow || jam) {
      const quoted = clean.match(/["“'‘]([^"”'’]+)["”'’]/);
      let pesan = quoted ? quoted[1].trim() : '';
      if (!pesan) {
        pesan = clean
          .replace(outboundLead[0], ' ')
          .replace(clockMatch ? clockMatch[0] : '', ' ')
          .replace(relDate ? relDate.matchedText : '', ' ')
          .replace(intervalMatch ? intervalMatch[0] : '', ' ')
          .replace(maxMatch ? maxMatch[0] : '', ' ')
          .replace(
            /\b(?:tolong|nanti|setiap\s+(?:hari|pagi|siang|sore|malam|malem|subuh)|tiap\s+(?:hari|pagi|siang|sore|malam|malem|subuh)|harian|rutin|tiap|setiap|mulai|dari|sekarang|langsung|saat\s+ini|malem|malam|pagi|siang|sore|subuh)\b/gi,
            ' '
          )
          .replace(
            /\b(?:dengan\s+pesan|ulang(?:i)?|diulang|sampai\s+(?:dia\s+)?(?:balas|jawab|dibalas)\s*(?:ok|oke)|sampai\s+(?:ok|oke)|sekali\s+saja|1x\s+saja|tanpa\s+ulang|jangan\s+ulang|pesan(?:nya)?|isi(?:nya)?|pakai\s+ring|pake\s+ring|tanpa\s+ring)\b/gi,
            ' '
          )
          .replace(/\s+/g, ' ')
          .trim()
          .replace(/^(?:untuk|buat|biar|supaya|agar|bilang|kasih\s+tahu)\s+/i, '')
          .trim();
      }
      if (!pesan) pesan = 'Jangan lupa ya!';
      pesan = pesan.charAt(0).toUpperCase() + pesan.slice(1);

      const modeJadwal = isNow ? 'SEKARANG' : isDaily ? 'HARIAN' : isWeekly ? 'MINGGUAN' : 'SEKALI';
      const resolvedDate =
        modeJadwal === 'SEKALI'
          ? relDate
            ? relDate.dateStr
            : jam > nowParts.timeStr
              ? nowParts.dateStr
              : shiftDateStr(nowParts.dateStr, 1)
          : null;
      const shouldRepeatOutbound = alsoNotifyOwner ? explicitRepeat && !explicitOnce : !explicitOnce;

      return {
        intent: 'KIRIM_ALARM_ORANG',
        reply_message: alsoNotifyOwner
          ? 'Siap, pengingat untuk kamu dan pasangan/kontak tujuan langsung dipasang!'
          : 'Siap, alarm ke nomor tujuan langsung diproses!',
        payload: {
          target_kontak: rawTarget,
          also_notify_owner: alsoNotifyOwner,
          ring_loud: inferRingLoud(clean) === true,
          mode_jadwal: modeJadwal,
          hari: modeJadwal === 'MINGGUAN' ? relDate?.hari || nowParts.hari : null,
          tanggal: resolvedDate,
          jam: jam || nowParts.timeStr,
          ulang_sampai_ok: shouldRepeatOutbound,
          interval_menit: intervalMatch ? Number(intervalMatch[1]) : 10,
          max_repeats: maxMatch ? Number(maxMatch[1]) : 20,
          judul: pesan,
          isi_catatan: pesan,
          kata_kunci: rawTarget,
        },
      };
    }
  }

  // 2D. Generate AI Image ("buatkan gambar kucing oren lucu pegang kopi", "buatkan gambar bunga mawar lalu kirim ke pacarku dengan pesan 'Selamat pagi'")
  const genImgMatch = clean.match(
    /^(?:tolong\s+)?(?:buat(?:kan|in)?|bikin(?:kan|in)?|generate|gambar(?:kan|in)?|lukis(?:kan)?)\s+(?:aku\s+|saya\s+)?(?:sebuah\s+)?(?:gambar|foto|ilustrasi|poster|stiker|wallpaper|image)\s+(.+)$/i
  );
  if (genImgMatch) {
    let rest = genImgMatch[1].trim();
    let targetKontak = '';
    let captionPesan = '';

    const sendSplit = rest.match(
      /^(.*?)\s+(?:lalu|terus|dan|kemudian|,)?\s*kirim(?:kan|in)?(?:\s+(?:gambar(?:nya)?|foto(?:nya)?|hasil(?:nya)?))?\s+(?:ke|untuk|buat)\s+([+\d][\d\-]{7,16}|[a-zA-Z][a-zA-Z0-9._-]{1,24})\b(.*)$/i
    );
    if (sendSplit) {
      rest = sendSplit[1].trim();
      targetKontak = sendSplit[2].trim();
      const tail = (sendSplit[3] || '').trim();
      const qTail = tail.match(/["“'‘]([^"”'’]+)["”'’]/);
      if (qTail) {
        captionPesan = qTail[1].trim();
      } else {
        const pTail = tail.match(/(?:dengan\s+)?(?:pesan(?:nya)?|caption(?:nya)?|tulisan(?:nya)?|bilang)\s*[:\-]?\s*(.+)$/i);
        if (pTail) captionPesan = pTail[1].trim();
      }
    }

    const promptGambar = rest.replace(/^[,.\s]+|[,.\s]+$/g, '').trim();
    if (promptGambar) {
      return {
        intent: 'GENERATE_GAMBAR',
        reply_message: targetKontak
          ? 'Siap, sedang membuat gambar AI lalu mengirimnya ke tujuan...'
          : 'Siap, sedang membuat gambar AI untukmu...',
        payload: {
          prompt_gambar: promptGambar,
          target_kontak: targetKontak || undefined,
          isi_catatan: captionPesan || '',
          kata_kunci: promptGambar.slice(0, 60),
        },
      };
    }
  }

  // 3. Retrieve Vault item ("liat anime", "lihat kripto", "minta pengumpulan paper", "kirim file modul")
  const vaultGetMatch = clean.match(
    /^(?:tolong\s+)?(?:minta|ambil(?:in|kan)?|kirim(?:in|kan)?|cari(?:in|kan)?|lih?at|cek|buka|tunjuk(?:in|kan)?|tampil(?:in|kan)?)\s+(?:(?:link|file|dokumen|gambar|foto|ss|item|vault)\s+)?(.+?)(?:\s+(?:di|dari)\s+vault)?\??$/i
  );
  if (
    vaultGetMatch &&
    !/\b(alarm|pengingat|kontak|nik|biodata|data\s+diri|alamat|tanggal\s+lahir|umur|profil|interval|menit|jam|pukul|ulang\w*|ring|dering|telpon|telepon|bangun\w*|tugas|deadline|jadwal|presensi|memori|cerita|pacar\w*|aktivitas|kegiatan|dia|doi|riwayat|history|pengeluaran|pemasukan|income|keuangan|saldo|transaksi|jajan|biaya|rekap|wishlist|momen|kemarin|lalu|catatan|kuliah|materi|rangkum|ringkas|kado|hadiah|kencan|date|weekend|budget|rekomendasi)\b/i.test(
      clean
    )
  ) {
    return {
      intent: 'CARI_VAULT',
      reply_message: 'Mencari di Quick Vault...',
      payload: { kata_kunci: vaultGetMatch[1].trim() },
    };
  }

  // 4. Snooze ("tunda 10 menit", "ingetin lagi 15 menit", "snooze 5 menit")
  const snoozeMatch = clean.match(
    /^(?:tolong\s+)?(?:tunda|snooze|ingetin\s+lagi|ingatkan\s+lagi)(?:\s+selama)?\s+(\d{1,3})\s*menit(?:\s+lagi)?$/i
  );
  if (snoozeMatch) {
    return {
      intent: 'SNOOZE_JADWAL',
      reply_message: 'Siap, pengingat ditunda!',
      payload: { menit_tunda: Number(snoozeMatch[1]) },
    };
  }

  // 4B. Quick Reminder ("ingetin 30 menit lagi angkat jemuran", "ingatkan 2 jam lagi bayar kos pakai ring")
  const quickRemMatch = clean.match(
    /^(?:tolong\s+)?(?:ingetin|ingatkan|remind(?:\s+me)?|telpon|telepon|call|bangunin)\s+(?:aku\s+|saya\s+)?(?:dalam\s+)?(\d{1,3})\s*(menit|mnt|m|jam|j)\s*(?:lagi\s+)?(?:untuk\s+|buat\s+)?(.+)$/i
  );
  if (quickRemMatch) {
    const qty = Number(quickRemMatch[1]);
    const unit = quickRemMatch[2].toLowerCase();
    const menit = unit.startsWith('j') ? qty * 60 : qty;
    const ringFlag = inferRingLoud(clean) === true;
    const pesan = quickRemMatch[3]
      .replace(/(?:pakai|pake|dengan)\s+(?:ring|dering(?:\s+keras)?|alarm\s+keras|bunyi\s+keras|telpon|telepon|call)\b/gi, ' ')
      .replace(/\b(?:tanpa\s+(?:ring|dering|telpon|telepon)|no\s+ring)\b/gi, ' ')
      .replace(/\b(?:ring|dering(?:\s+keras)?)\s*$/i, '')
      .replace(/\s+/g, ' ')
      .trim() || 'Pengingat Cepat';
    if (menit >= 1 && menit <= 1440 && pesan) {
      return {
        intent: 'TAMBAH_REMINDER',
        reply_message: ringFlag ? 'Siap, pengingat cepat dengan dering keras dipasang!' : 'Siap, pengingat cepat dipasang!',
        payload: {
          menit_tunda: menit,
          judul: pesan,
          isi_catatan: pesan,
          ring_loud: ringFlag,
        },
      };
    }
  }

  // 4C. Focus / Pomodoro Timer ("mulai fokus 25 menit belajar PCD", "fokus 45 menit ngoding", "pomodoro 25")
  const focusStartMatch = clean.match(
    /^(?:mulai\s+)?(?:fokus|focus|pomodoro)(?:\s+(\d{1,3})\s*(?:menit|mnt|m)?)?(?:\s+(.+))?$/i
  );
  if (focusStartMatch && !/^(stop|batal|berhenti|cek|status)$/i.test((focusStartMatch[2] || '').trim())) {
    const durasi = Number(focusStartMatch[1]) || 25;
    const label = (focusStartMatch[2] || 'Sesi Fokus').trim();
    return {
      intent: 'MULAI_FOKUS',
      reply_message: 'Siap, mode fokus dimulai!',
      payload: {
        menit_tunda: Math.max(1, Math.min(240, durasi)),
        judul: label,
      },
    };
  }

  // 4D. Partner Smart Date & Gift Recommendations / Monthly Recap
  if (/\b(rekap|rangkum(?:an)?)\s+(?:memori|cerita|kenangan|aktivitas)\s+(?:pacar|dia|bulan\s+ini)\b/i.test(clean)) {
    return {
      intent: 'IDE_PACAR',
      reply_message: 'Menyusun rekap memori bulanan pacarmu...',
      payload: {
        kata_kunci: 'REKAP',
      },
    };
  }

  if (
    /\b(ide|saran|rekomendasi|kasih\s+(?:ide|rekomendasi|saran))\s+(?:kado|hadiah|kejutan|gift|date|kencan|jalan|nonton|makan|tempat\s+(?:kencan|date|jalan|makan))\b/i.test(
      clean
    ) ||
    /(?:weekend|akhir\s+pekan|libur|malam\s+minggu|besok).*(?:ngajak|ajak|kencan|date|jalan|hangout).*(?:dia|pacar|doi)/i.test(
      clean
    ) ||
    /(?:enaknya|bagusnya|mending)\s+(?:ngajak|ajak)\s+(?:dia|pacar|doi)\s+(?:ke\s*mana|ngapain)/i.test(clean)
  ) {
    const budget = extractBudgetFromText(clean);
    return {
      intent: 'REKOMENDASI_PACAR',
      reply_message: 'Menyiapkan rekomendasi personal buat pacarmu...',
      payload: {
        kata_kunci: clean,
        ...(budget ? { budget } : {}),
      },
    };
  }

  // 4E. Search / List Study & Project Notes ("cari catatan kuliah Kriptografi tentang enkripsi", "lihat catatan kuliah", "cek semua catatan")
  if (!/\b(pacar|dia|doi|memori)\b/i.test(clean)) {
    if (/^(?:cek|lih?at|daftar|list|buka|tampil(?:in|kan)?)\s+(?:semua\s+)?catatan(?:\s+(?:kuliah|ide|materi|proyek))?\??$/i.test(clean)) {
      return {
        intent: 'CARI_CATATAN',
        reply_message: 'Membuka daftar catatan kuliah & ide...',
        payload: { kata_kunci: 'SEMUA' },
      };
    }
    const noteSearchMatch = clean.match(
      /^(?:tolong\s+)?(?:cari(?:in|kan)?|cek|lih?at|buka|minta|tampil(?:in|kan)?)\s+catatan(?:\s+(?:kuliah|materi|ide|proyek))?\s+(.+?)\??$/i
    );
    if (noteSearchMatch && noteSearchMatch[1].trim()) {
      return {
        intent: 'CARI_CATATAN',
        reply_message: 'Mencari di catatan kuliah & ide...',
        payload: { kata_kunci: noteSearchMatch[1].trim() },
      };
    }
  }

  // 5. Check Tasks ("cek tugas", "lihat tugas", "daftar tugas", "ada tugas apa aja?")
  if (
    /^(?:cek|lih?at|daftar|list|info|tampil(?:in|kan)?)\s+(?:semua\s+)?(?:tugas|deadline)(?:\s+aktif)?\??$/i.test(clean) ||
    /^ada\s+(?:tugas|deadline)\s+apa(?:\s+aja|\s+saja)?\??$/i.test(clean)
  ) {
    return {
      intent: 'CEK_TUGAS',
      reply_message: 'Mengecek daftar tugas aktif...',
      payload: {},
    };
  }

  // 5B. Check Schedules ("cek jadwal", "lihat jadwal", "jadwal hari ini", "jadwal besok", "jadwal selasa")
  if (
    /^(?:cek|lih?at|daftar|list|info|tampil(?:in|kan)?)\s+(?:semua\s+)?jadwal(?:\s+(?:kuliah|presensi|aktif|hari\s+ini|besok|lusa|senin|selasa|rabu|kamis|jum'?at|sabtu|minggu|ahad))?\??$/i.test(clean) ||
    /^jadwal(?:\s+(?:kuliah|presensi))?\s+(?:hari\s+ini|besok|lusa|senin|selasa|rabu|kamis|jum'?at|sabtu|minggu|ahad|apa\s+aja|apa\s+saja)\??$/i.test(clean) ||
    /^ada\s+jadwal\s+apa(?:\s+(?:aja|saja|hari\s+ini|besok))?\??$/i.test(clean)
  ) {
    const relDate = resolveRelativeIndonesianDate(clean, now);
    return {
      intent: 'CEK_JADWAL',
      reply_message: 'Mengecek daftar jadwal...',
      payload: {
        hari: relDate?.hari || null,
        tanggal: relDate?.dateStr || null,
      },
    };
  }

  // 5C. Check Partner Memories / Activities ("cek pacar", "cek aktivitas pacar", "aktivitas pacar", "cek memori", "catatan pacar")
  if (
    /^(?:cek|lih?at|daftar|list|info|buka|tampil(?:in|kan)?)\s+(?:semua\s+)?(?:aktivitas|kegiatan|memori|catatan|cerita|riwayat|history|keseharian)?\s*(?:pacar|dia|doi|brankas\s+memori)\??$/i.test(clean) ||
    /^(?:cek|lih?at|daftar|list|info|buka|tampil(?:in|kan)?)\s+(?:semua\s+)?(?:memori|brankas\s+memori|aktivitas\s+pacar|catatan\s+pacar|cerita\s+pacar)\??$/i.test(clean) ||
    /^(?:aktivitas|kegiatan|memori|catatan|cerita|riwayat|keseharian)\s+(?:pacar|dia|doi)\??$/i.test(clean)
  ) {
    return {
      intent: 'CARI_MEMORI',
      reply_message: 'Mengecek brankas memori pacar...',
      payload: { kata_kunci: '' },
    };
  }

  // 5D. Search Partner Memory with explicit topic ("cari memori matcha", "cek aktivitas pacar kemarin", "cek memori pacar sakit")
  const memSearchMatch = clean.match(
    /^(?:cari|cek|lih?at)\s+(?:(?:aktivitas|kegiatan|memori|cerita)\s+(?:pacar|dia|doi)?|catatan\s+(?:pacar|dia|doi))\s*(.+?)\??$/i
  );
  if (memSearchMatch && !/\b(wishlist|momen|ultah|ulang\s+tahun|anniversary|jadian)\b/i.test(clean)) {
    const queryText = memSearchMatch[1].trim();
    const relDate = resolveRelativeIndonesianDate(queryText, now);
    if (queryText) {
      const remainingKey = relDate
        ? queryText.replace(relDate.matchedText, '').trim()
        : queryText;
      return {
        intent: 'CARI_MEMORI',
        reply_message: 'Mencari di brankas memori...',
        payload: {
          tanggal: relDate ? relDate.dateStr : undefined,
          kata_kunci: remainingKey,
        },
      };
    }
  }

  // 6. Complete Task ("tugas Kriptografi udah kelar", "selesai tugas basis data")
  const taskDone1 = clean.match(/^tugas\s+(.+?)\s+(?:udah|sudah)\s+(?:kelar|selesai|beres|done)\b/i);
  const taskDone2 = clean.match(/^(?:selesai(?:in|kan)?|kelar(?:in|kan)?|beres(?:in|kan)?)\s+tugas\s+(.+)$/i);
  if (taskDone1 || taskDone2) {
    const target = (taskDone1 ? taskDone1[1] : taskDone2[1]).trim();
    return {
      intent: 'SELESAI_TUGAS',
      reply_message: 'Siap, tugas ditandai selesai!',
      payload: { judul: target, kata_kunci: target },
    };
  }

  // 6B. Natural Indonesian Add Task ("tugas matkul pcd mempelajari segmentasi hari kamis besok")
  if (
    /^(?:tolong\s+)?(?:(?:catat|tambah(?:kan)?|simpan|ada)\s+)?tugas\b/i.test(clean) &&
    !/\b(udah|sudah|kelar|selesai|beres|done|apa\s+aja|apa\s+saja)\b/i.test(clean)
  ) {
    const relDate = resolveRelativeIndonesianDate(clean, now);
    if (relDate) {
      const jamMatch = clean.match(/\b(?:jam|pukul|pkl)\s*(\d{1,2}[:.]\d{2})\b/i);
      const jam = jamMatch ? normalizeJam(jamMatch[1]) || '23:59' : '23:59';

      let body = clean
        .replace(/^(?:tolong\s+)?(?:(?:catat|tambah(?:kan)?|simpan|ada)\s+)?tugas\b/i, '')
        .replace(relDate.matchedText, ' ');
      if (jamMatch) body = body.replace(jamMatch[0], ' ');
      body = body.replace(/\b(?:deadline|dl|tenggat|maksimal|max|sampai|pada|untuk)\b/gi, ' ');

      let matkul = '';
      const matkulMatch = body.match(/\b(?:matkul|mata\s+kuliah)\s+([a-zA-Z0-9_-]+)/i);
      if (matkulMatch) {
        matkul = matkulMatch[1].length <= 4 ? matkulMatch[1].toUpperCase() : matkulMatch[1];
        body = body.replace(matkulMatch[0], ' ');
      }

      const judul = body.replace(/^[\s,.:;\-]+|[\s,.:;\-]+$/g, '').replace(/\s+/g, ' ').trim();
      if (judul) {
        const cleanJudul = judul.charAt(0).toUpperCase() + judul.slice(1);
        return {
          intent: 'TAMBAH_TUGAS',
          reply_message: 'Siap, tugas langsung dicatat!',
          payload: {
            judul: cleanJudul,
            matkul,
            tanggal: relDate.dateStr,
            jam,
            kata_kunci: cleanJudul,
            isi_catatan: cleanJudul,
          },
        };
      }
    }
  }

  // 6C. Natural Indonesian Add Schedule / Alarm for SELF ONLY
  // NEVER hijack outbound alarms (addressed to pacar/contact/other phone) or long complex multi-clause sentences (let Groq/Gemini AI handle those!).
  const savedContactNames = (() => {
    try {
      return contactRepo.list().map((c) => c.nama).filter(Boolean);
    } catch {
      return [];
    }
  })();
  const mentionsSavedContact = savedContactNames.some((n) => {
    const esc = n.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    return new RegExp(`(?:ke|untuk|buat|ingetin|ingatkan|bangunin|dan|sama|&)\\s+${esc}\\b`, 'i').test(clean);
  });
  const inlineSchedUrlPre = extractScheduleUrl(clean);
  const cleanWithoutSchedUrl = inlineSchedUrlPre
    ? clean.replace(inlineSchedUrlPre.matched, ' ').replace(/\s+/g, ' ').trim()
    : clean;
  const looksLikeOutboundOrComplex =
    mentionsSavedContact ||
    /\b(kirim(?:kan|in)?\s+(?:alarm|pengingat)|(?:ke|untuk|buat|dan|sama)\s+(?:pacar\w*|doi|dia|[+]?0?8\d{7,}|62\d{7,})|kita\s+berdua|kami\s+berdua|dia\s+(?:balas|jawab)|sampai\s+(?:dia\s+)?(?:dibalas|dijawab|balas|jawab)|kontak|nomor\s+lain|orang\s+lain|pesannya)\b/i.test(
      cleanWithoutSchedUrl
    ) ||
    cleanWithoutSchedUrl.length > 120 ||
    /["“][^"”]+["”]/.test(cleanWithoutSchedUrl);

  if (
    !looksLikeOutboundOrComplex &&
    /\b(ingetin|ingatkan|jadwal|presensi|absen|alarm|telpon|telepon|bangunin|kelas|matkul|mata\s+kuliah|kuliah)\b/i.test(cleanWithoutSchedUrl) &&
    !/\b(tunda|snooze|(?:menit|mnt|jam)\s+lagi|hapus\w*|delete|buang|hilang\w*|batal\w*|cancel|nonaktif\w*|ubah\w*|diubah|rubah\w*|dirubah|ganti\w*|diganti|edit\w*|diedit|update|revisi|pindah\w*|dipindah\w*|geser\w*|digeser\w*|undur\w*|diundur\w*|mundur\w*|dimundur\w*|maju\w*|dimaju\w*|reschedule)\b/i.test(cleanWithoutSchedUrl)
  ) {
    const clockMatch = clean.match(
      /(?:(pagi|siang|sore|malam|malem|subuh|dini\s+hari)\s+(?:ini\s+)?)?\b(?:jam|pukul|pkl)\s*(\d{1,2})(?:[:.](\d{2}))?(?:\s*(pagi|siang|sore|malam|malem|subuh|dini\s+hari))?\b/i
    );
    const relDate = resolveRelativeIndonesianDate(clean, now);
    if (clockMatch) {
      let hour = Number(clockMatch[2]);
      const min = clockMatch[3] !== undefined ? Number(clockMatch[3]) : 0;
      let period = (clockMatch[4] || clockMatch[1] || '').toLowerCase().trim();
      if (period === 'malem') period = 'malam';
      if (period === 'subuh') period = 'pagi';
      const validClock = Number.isInteger(hour) && hour >= 0 && hour <= 23 && Number.isInteger(min) && min >= 0 && min <= 59;

      if (validClock) {
        if (period === 'siang') {
          if (hour >= 1 && hour <= 5) hour += 12;
        } else if (period === 'sore') {
          if (hour >= 1 && hour <= 7) hour += 12;
        } else if (period === 'malam') {
          if (hour === 12) hour = 0;
          else if (hour >= 1 && hour <= 11) hour += 12;
        } else if (period === 'pagi' || period === 'dini hari') {
          if (hour === 12) hour = 0;
        } else if (clockMatch[3] === undefined && hour >= 1 && hour <= 11) {
          const nowHour = Number(nowParts.timeStr.slice(0, 2));
          if (!relDate && hour <= nowHour && hour + 12 > nowHour) {
            hour += 12;
          }
        }

        const jam = `${String(hour).padStart(2, '0')}:${String(min).padStart(2, '0')}`;
        const isRutin = /\b(tiap|setiap|rutin)\b/i.test(clean) && Boolean(relDate?.hari);
        const resolvedDate = relDate
          ? relDate.dateStr
          : jam > nowParts.timeStr
            ? nowParts.dateStr
            : shiftDateStr(nowParts.dateStr, 1);

        const inlineSchedUrl = extractScheduleUrl(clean);
        const scheduleLink = inlineSchedUrl ? inlineSchedUrl.url : '';
        let nama = clean
          .replace(inlineSchedUrl ? inlineSchedUrl.matched : '', ' ')
          .replace(clockMatch[0], ' ')
          .replace(relDate ? relDate.matchedText : '', ' ')
          .replace(
            /\b(?:tolong\s+)?(?:(?:pasang|buat(?:kan)?|bikin(?:in)?|set)\s+)?(?:ingetin|ingatkan|tambah(?:kan)?\s+(?:jadwal|alarm)|catat\s+jadwal|jadwal|alarm(?:\s+biasa|\s+keras)?|telpon|telepon|call|bangunin)(?:\s+(?:aku|saya|gw|gue|dong))?\b/gi,
            ' '
          )
          .replace(/\b(?:tiap|setiap|rutin)\b/gi, ' ')
          .replace(/(?:pakai|pake|dengan)\s+(?:ring|dering(?:\s+keras)?|alarm\s+keras|bunyi\s+keras|telpon|telepon|call)\b/gi, ' ')
          .replace(/\b(?:tanpa\s+(?:ring|dering|telpon|telepon)|no\s+ring)\b/gi, ' ')
          .replace(/\b(?:ring|dering(?:\s+keras)?)\b/gi, ' ')
          .replace(/\b(?:link|url|tautan|google\s+meet|gmeet|meet|zoom)\s*(?::|=)?\b/gi, ' ')
          .replace(/\b(?:matkul|mata\s+kuliah|nanti|malem|malam|pagi|siang|sore|subuh)\b/gi, ' ')
          .replace(/\s+/g, ' ')
          .trim()
          .replace(/^(?:untuk|buat|soal|biar|supaya|agar)\s+/i, '')
          .trim();

        const ringFlag = inferRingLoud(clean) === true;
        if (!nama) {
          nama = /\bbangunin\b/i.test(clean) ? 'Bangun Tidur' : ringFlag ? 'Pengingat Alarm' : 'Pengingat';
        }
        nama = nama.charAt(0).toUpperCase() + nama.slice(1);
        const isPresensi = inferIsPresensi({ nama, is_rutin: isRutin, rawText: clean });
        return {
          intent: 'TAMBAH_JADWAL',
          reply_message: isPresensi
            ? 'Siap, pengingat presensi langsung disimpan!'
            : ringFlag
              ? 'Siap, alarm dengan dering keras langsung dipasang!'
              : 'Siap, alarm biasa langsung dipasang!',
          payload: {
            judul: nama,
            hari: relDate?.hari || null,
            tanggal: isRutin ? null : resolvedDate,
            jam,
            is_rutin: isRutin,
            is_presensi: isPresensi,
            ring_loud: ringFlag,
            ...(scheduleLink ? { link: scheduleLink } : {}),
            kata_kunci: nama,
            isi_catatan: nama,
          },
        };
      }
    }
  }

  // 7. Check Wishlist / Moments ("cek wishlist", "lihat momen spesial")
  const wishCheck = clean.match(/^(?:cek|lihat|daftar|list)\s+(?:semua\s+)?(wishlist|momen(?:\s+spesial)?)\??$/i);
  if (wishCheck) {
    const word = wishCheck[1].toLowerCase();
    return {
      intent: 'CEK_WISHLIST_MOMEN',
      reply_message: 'Mengecek daftar...',
      payload: {
        tipe_item: word.startsWith('momen') ? 'MOMEN' : 'WISHLIST',
      },
    };
  }

  // 8A. Direct Finance Protest / Clarification Guard ("ko pengeluaran?", "kok jadi pengeluaran?", "kenapa dicatat pengeluaran?")
  if (isDirectFinanceClassificationProtest(clean)) {
    return {
      intent: 'OBROLAN_BIASA',
      reply_message: buildFinanceProtestReply(clean),
      payload: {},
    };
  }

  // 8B. Finance Edit / Correction ("harusnya pemasukan", "ubah transaksi terakhir jadi 75k", "ganti nama transaksi terakhir jadi uang saku")
  const financeEditFast = parseFinanceEditFastPath(clean);
  if (financeEditFast) {
    return financeEditFast;
  }

  // 8C. Finance Delete / Undo ("hapus transaksi terakhir", "batalkan pengeluaran barusan", "undo transaksi", "hapus pengeluaran 50k")
  const financeDeleteFast = parseFinanceDeleteFastPath(clean);
  if (financeDeleteFast) {
    return financeDeleteFast;
  }

  // 8D. Finance Summary ("rekap pengeluaran hari ini", "rekap keuangan bulan ini", "saldo bulan ini", "pemasukan minggu ini")
  const rekapMatch = clean.match(
    /^(?:rekap|total|cek|lih?at)?\s*(?:pengeluaran|pemasukan|keuangan|saldo|jajan|biaya)(?:\s+(hari\s+ini|minggu\s+ini|bulan\s+ini))?\??$/i
  );
  if (rekapMatch && (rekapMatch[1] || /\b(rekap|cek|lih?at|saldo|keuangan)\b/i.test(clean))) {
    const period = (rekapMatch[1] || 'bulan ini').toLowerCase();
    let start = nowParts.dateStr;
    const end = nowParts.dateStr;
    if (period.includes('minggu')) {
      start = shiftDateStr(nowParts.dateStr, -6);
    } else if (period.includes('bulan')) {
      start = `${nowParts.monthStr}-01`;
    }
    return {
      intent: 'REKAP_PENGELUARAN',
      reply_message: 'Berikut rekap keuanganmu:',
      payload: { tanggal_mulai: start, tanggal_akhir: end },
    };
  }

  // 8E. Signed Shorthand Finance ("+50k", "+50rb uang saku", "+50.000", "-50k", "-20k kopi", "-18.000 makan")
  const signedFinanceFast = parseSignedFinanceFastPath(clean, nowParts);
  if (signedFinanceFast) {
    return signedFinanceFast;
  }

  // 8F. Simple Income List ("masuk 20k", "pemasukan 50rb", "pemasukan 50.000", "tambah saldo 50k", "masuk 20k dari ortu")
  const incomeLeadMatch = clean.match(
    /^(?:catat\s+)?(?:pemasukan|income|(?:uang|duit)\s+masuk|masuk(?:\s+duit|\s+uang)?|(?:tambah(?:in|kan)?|nambah)\s+(?:saldo|uang|duit|pemasukan)|dapat|dapet|terima|diterima)\s+(.+)$/i
  );
  if (
    incomeLeadMatch &&
    !clean.includes('?') &&
    !/\b(jam|pukul|besok|lusa|senin|selasa|rabu|kamis|jumat|sabtu|minggu|tugas|jadwal|ingetin|pacar|dia|ko|kok|kenapa|knp|napa|salah|bukan|harusnya|maksudnya)\b/i.test(
      clean
    )
  ) {
    const segments = incomeLeadMatch[1]
      .split(/[,;\n]+/)
      .map((s) => s.trim())
      .filter(Boolean);
    const incomes = [];
    let allMatched = segments.length >= 1 && segments.length <= 10;
    for (const seg of segments) {
      let itemName = '';
      let nominal = 0;

      // Pattern A: bare nominal only ("masuk 20k", "pemasukan 50.000", "masuk +50k")
      const bareNum = seg.match(/^\+?\s*(?:rp\.?\s*)?(\d+(?:[.,]\d+)*)\s*(rb|ribu|k|jt|juta)?$/i);
      // Pattern B: nominal first then optional label ("masuk 20k dari ortu", "pemasukan 500rb uang saku")
      const numFirst = seg.match(
        /^\+?\s*(?:rp\.?\s*)?(\d+(?:[.,]\d+)*)\s*(rb|ribu|k|jt|juta)?\s+(?:dari\s+|untuk\s+|buat\s+)?([a-zA-Z0-9\s&()\-/]{2,45})$/i
      );
      // Pattern C: label first then nominal ("uang saku 500rb", "gaji freelance 1.5jt")
      const labelFirst = seg.match(
        /^(?:dari\s+)?([a-zA-Z0-9\s&()\-/]{2,45}?)\s+\+?\s*(?:rp\.?\s*)?(\d+(?:[.,]\d+)*)\s*(rb|ribu|k|jt|juta)?$/i
      );

      if (bareNum) {
        itemName = 'Uang Masuk';
        nominal = parseIndonesianNominal(bareNum[1], bareNum[2]);
      } else if (numFirst) {
        itemName = numFirst[3].trim();
        nominal = parseIndonesianNominal(numFirst[1], numFirst[2]);
      } else if (labelFirst) {
        itemName = labelFirst[1].trim();
        nominal = parseIndonesianNominal(labelFirst[2], labelFirst[3]);
      } else {
        allMatched = false;
        break;
      }

      if (!itemName || nominal < 500 || nominal > 1_000_000_000) {
        allMatched = false;
        break;
      }
      incomes.push({
        item: itemName.charAt(0).toUpperCase() + itemName.slice(1),
        nominal,
        kategori: normalizeIncomeCategory(itemName),
      });
    }
    if (allMatched && incomes.length > 0) {
      return {
        intent: 'CATAT_PEMASUKAN',
        reply_message: 'Mantap, pemasukan langsung dicatat!',
        payload: {
          tanggal: nowParts.dateStr,
          expenses: incomes,
        },
      };
    }
  }

  // 9. Simple Expense List ("Makan siang 18rb, bensin 25rb, kopi 20k", "beli nasi goreng 15.000")
  if (
    !clean.startsWith('+') &&
    !clean.includes('?') &&
    !/\b(jam|pukul|besok|lusa|senin|selasa|rabu|kamis|jum'?at|sabtu|minggu|ahad|tugas|jadwal|ingetin|ingatkan|pacar\w*|doi|dia|lahir|ultah|ulang\s+tahun|anniv\w*|jadian|momen|wishlist|tanggal|tgl|tahun|januari|februari|maret|april|mei|juni|juli|agustus|september|oktober|november|desember|pemasukan|income|masuk|dapat|dapet|terima|diterima|gaji|beasiswa|uang\s+saku|kiriman|transfer\s+ortu|bonus|thr|cashback|kado|hadiah|budget|catatan|kuliah|rangkum|ringkas|rekomendasi|weekend|ko|kok|kenapa|knp|napa|mengapa|loh|lho|salah|keliru|bukan|harusnya|seharusnya|maksudnya|maksudku|ubah|ganti|edit|hapus|batal|batalkan|undo)\b/i.test(
      clean
    )
  ) {
    const segments = clean
      .split(/[,;\n]+/)
      .map((s) => s.trim())
      .filter(Boolean);
    if (segments.length >= 1 && segments.length <= 10) {
      const expenses = [];
      let allMatched = true;
      for (const seg of segments) {
        const m = seg.match(
          /^(?:(beli|bayar|jajan|keluar|pengeluaran)\s+)?([a-zA-Z0-9\s&()\-/]{2,40}?)\s+(?:(rp\.?)\s*)?(\d+(?:[.,]\d+)*)\s*(rb|ribu|k|jt|juta)?$/i
        );
        if (!m) {
          allMatched = false;
          break;
        }
        const leadVerb = (m[1] || '').toLowerCase();
        const itemName = m[2].trim();
        const hasRp = Boolean(m[3]);
        const numRaw = m[4];
        const unit = (m[5] || '').toLowerCase();
        const nominal = parseIndonesianNominal(numRaw, unit);
        const hasSep = /[.,]/.test(numRaw);

        // Guard against years (e.g. "2003", "2026") or random IDs without currency/unit
        const looksLikeYear = !unit && !hasRp && !leadVerb && !hasSep && nominal >= 1900 && nominal <= 2100;
        const oddBareNumber = !unit && !hasRp && !hasSep && nominal % 100 !== 0;

        if (!itemName || nominal < 500 || nominal > 1_000_000_000 || looksLikeYear || oddBareNumber) {
          allMatched = false;
          break;
        }
        expenses.push({
          item: itemName.charAt(0).toUpperCase() + itemName.slice(1),
          nominal,
          kategori: normalizeCategory(itemName),
        });
      }
      if (allMatched && expenses.length > 0) {
        return {
          intent: 'CATAT_PENGELUARAN',
          reply_message: 'Siap, pengeluaran langsung dicatat!',
          payload: {
            tanggal: nowParts.dateStr,
            expenses,
          },
        };
      }
    }
  }

  return null;
}

export const INTENTS = [
  'TAMBAH_JADWAL',
  'CEK_JADWAL',
  'UBAH_JADWAL',
  'HAPUS_ALARM',
  'SNOOZE_JADWAL',
  'TAMBAH_REMINDER',
  'KIRIM_ALARM_ORANG',
  'STOP_ALARM_ORANG',
  'SIMPAN_KONTAK',
  'CARI_KONTAK',
  'HAPUS_KONTAK',
  'GENERATE_GAMBAR',
  'TAMBAH_TUGAS',
  'SELESAI_TUGAS',
  'CEK_TUGAS',
  'SIMPAN_MEMORI',
  'CARI_MEMORI',
  'IDE_PACAR',
  'REKOMENDASI_PACAR',
  'TAMBAH_WISHLIST_MOMEN',
  'CEK_WISHLIST_MOMEN',
  'SIMPAN_VAULT',
  'CARI_VAULT',
  'UBAH_VAULT',
  'SIMPAN_CATATAN',
  'CARI_CATATAN',
  'CATAT_PENGELUARAN',
  'CATAT_PEMASUKAN',
  'REKAP_PENGELUARAN',
  'UBAH_KEUANGAN',
  'HAPUS_KEUANGAN',
  'HABIT_CHECKIN',
  'MULAI_FOKUS',
  'OBROLAN_BIASA',
];

const RESPONSE_SCHEMA = {
  type: Type.OBJECT,
  properties: {
    intent: {
      type: Type.STRING,
      enum: INTENTS,
      description: 'Kategori intent utama dari pesan pengguna.',
    },
    reply_message: {
      type: Type.STRING,
      description: 'Balasan singkat dan natural dalam bahasa Indonesia.',
    },
    payload: {
      type: Type.OBJECT,
      properties: {
        judul: { type: Type.STRING, description: 'Nama jadwal, judul tugas, judul catatan kuliah/ide, atau judul wishlist/momen.' },
        matkul: { type: Type.STRING, description: 'Nama mata kuliah terkait tugas/jadwal/catatan.' },
        kategori: { type: Type.STRING, description: 'Kategori atau nama mata kuliah untuk SIMPAN_CATATAN / CARI_CATATAN (contoh: Kriptografi, Ide Proyek, Umum).' },
        ringkasan: { type: Type.STRING, description: 'Ringkasan terstruktur dalam format bullet points (- Poin 1\\n- Poin 2) untuk SIMPAN_CATATAN.' },
        budget: { type: Type.INTEGER, description: 'Batas anggaran dalam Rupiah (integer) untuk REKOMENDASI_PACAR jika disebut (misal 200rb -> 200000).' },
        hari: { type: Type.STRING, description: 'Nama hari Indonesia: Senin, Selasa, Rabu, Kamis, Jumat, Sabtu, Minggu.' },
        tanggal: { type: Type.STRING, description: 'Tanggal format YYYY-MM-DD.' },
        tanggal_mulai: { type: Type.STRING, description: 'Tanggal awal rentang query format YYYY-MM-DD.' },
        tanggal_akhir: { type: Type.STRING, description: 'Tanggal akhir rentang query format YYYY-MM-DD.' },
        jam: { type: Type.STRING, description: 'Jam format 24-jam HH:MM.' },
        is_rutin: { type: Type.BOOLEAN, description: 'true jika jadwal berulang mingguan, false jika sekali jalan.' },
        is_presensi: {
          type: Type.BOOLEAN,
          description: 'true HANYA jika ini jadwal presensi/absen/kuliah/kelas/praktikum/KRS yang harus diingatkan berulang tiap 20 menit sampai dibalas "ok". false untuk alarm biasa / pengingat kegiatan biasa (eksperimen, percobaan, rapat, bimbingan, bangun pagi, minum obat, dll) yang cukup berbunyi 1x.',
        },
        ring_loud: {
          type: Type.BOOLEAN,
          description: 'true jika pengguna meminta dering keras/telpon/call/alarm keras/bangunin ("pakai ring", "ring", "dering keras", "telpon aku", "call", "bangunin") agar MacroDroid di HP berdering keras. false jika tidak diminta atau pengguna menulis "tanpa ring".',
        },
        target_kontak: {
          type: Type.STRING,
          description: 'Nama kontak alias (misal "Pacar") atau nomor WA tujuan (misal "08123456789") khusus KIRIM_ALARM_ORANG / STOP_ALARM_ORANG / HAPUS_ALARM / UBAH_JADWAL / SIMPAN_KONTAK / CARI_KONTAK / HAPUS_KONTAK.',
        },
        nama_lengkap: {
          type: Type.STRING,
          description: 'Nama lengkap kontak khusus SIMPAN_KONTAK.',
        },
        nik: {
          type: Type.STRING,
          description: 'Nomor Induk Kependudukan (NIK) kontak khusus SIMPAN_KONTAK.',
        },
        tanggal_lahir: {
          type: Type.STRING,
          description: 'Tanggal lahir kontak format YYYY-MM-DD khusus SIMPAN_KONTAK (otomatis sinkron ke Momen Spesial).',
        },
        umur: {
          type: Type.INTEGER,
          description: 'Umur kontak dalam tahun (integer) khusus SIMPAN_KONTAK jika tanggal lahir tidak disebut.',
        },
        alamat: {
          type: Type.STRING,
          description: 'Alamat lengkap/domisili kontak khusus SIMPAN_KONTAK.',
        },
        relasi: {
          type: Type.STRING,
          description: 'Hubungan/relasi kontak (misal Pacar, Keluarga, Sahabat, Teman, Kerja) khusus SIMPAN_KONTAK.',
        },
        nomor_wa: {
          type: Type.STRING,
          description: 'Nomor WhatsApp kontak (opsional) khusus SIMPAN_KONTAK.',
        },
        scope_alarm: {
          type: Type.STRING,
          enum: ['ALL', 'JADWAL', 'REMINDER', 'OUTBOUND'],
          description: 'Cakupan khusus HAPUS_ALARM / UBAH_JADWAL: JADWAL (jadwal/alarm pribadi), REMINDER (pengingat cepat), OUTBOUND (alarm ke nomor lain), atau ALL (semua jenis).',
        },
        jam_baru: {
          type: Type.STRING,
          description: 'Jam baru format 24-jam HH:MM khusus UBAH_JADWAL.',
        },
        hari_baru: {
          type: Type.STRING,
          description: 'Hari baru (Senin-Minggu atau "Setiap Hari") khusus UBAH_JADWAL.',
        },
        tanggal_baru: {
          type: Type.STRING,
          description: 'Tanggal baru format YYYY-MM-DD khusus UBAH_JADWAL.',
        },
        geser_menit: {
          type: Type.INTEGER,
          description: 'Pergeseran waktu relatif dalam menit khusus UBAH_JADWAL (positif untuk mundur/tunda misal +30, negatif untuk maju/lebih cepat misal -15).',
        },
        hapus_semua: {
          type: Type.BOOLEAN,
          description: 'true HANYA jika pengguna secara eksplisit meminta menghapus SEMUA alarm/jadwal yang cocok pada intent HAPUS_ALARM.',
        },
        also_notify_owner: {
          type: Type.BOOLEAN,
          description: 'true jika pengguna meminta mengingatkan DIRINYA SENDIRI SEKALIGUS ORANG LAIN (misal "ingetin aku dan pacarku...", "ingetin kita berdua...").',
        },
        mode_jadwal: {
          type: Type.STRING,
          enum: ['SEKARANG', 'SEKALI', 'HARIAN', 'MINGGUAN'],
          description: 'Mode waktu kirim untuk KIRIM_ALARM_ORANG: SEKARANG (langsung), SEKALI (tanggal+jam), HARIAN (setiap hari jam tertentu), MINGGUAN (hari tertentu).',
        },
        ulang_sampai_ok: {
          type: Type.BOOLEAN,
          description: 'true jika KIRIM_ALARM_ORANG diulang terus sampai penerima membalas "ok", false jika 1x kirim saja.',
        },
        interval_menit: {
          type: Type.INTEGER,
          description: 'Interval pengulangan dalam menit (min 2, default 10) untuk KIRIM_ALARM_ORANG.',
        },
        max_repeats: {
          type: Type.INTEGER,
          description: 'Batas maksimal pengulangan (default 20, max 60) untuk KIRIM_ALARM_ORANG.',
        },
        prompt_gambar: {
          type: Type.STRING,
          description: 'Deskripsi visual detail gambar yang ingin dibuat khusus untuk intent GENERATE_GAMBAR.',
        },
        menit_tunda: { type: Type.INTEGER, description: 'Jumlah menit tunda untuk SNOOZE_JADWAL.' },
        isi_catatan: { type: Type.STRING, description: 'Ringkasan memori pacar, catatan wishlist/momen, atau konten URL/teks untuk vault.' },
        kata_kunci: { type: Type.STRING, description: 'Kata kunci pencarian memori, tugas, label item vault, atau target transaksi keuangan ("terakhir", nama item, nominal, atau "#id").' },
        nama_baru: { type: Type.STRING, description: 'Nama/judul/pesan baru untuk intent UBAH_VAULT, UBAH_JADWAL, atau UBAH_KEUANGAN.' },
        link: { type: Type.STRING, description: 'URL link kelas / Zoom / Google Meet / Teams opsional untuk TAMBAH_JADWAL.' },
        link_baru: { type: Type.STRING, description: 'URL link kelas / Zoom / Google Meet baru untuk dipasang/diubah pada jadwal (UBAH_JADWAL).' },
        hapus_link: { type: Type.BOOLEAN, description: 'true jika pengguna meminta menghapus link kelas pada jadwal (UBAH_JADWAL).' },
        tipe_keuangan: {
          type: Type.STRING,
          enum: ['PEMASUKAN', 'PENGELUARAN'],
          description: 'Tipe transaksi keuangan (PEMASUKAN atau PENGELUARAN) khusus UBAH_KEUANGAN / HAPUS_KEUANGAN.',
        },
        nominal: {
          type: Type.INTEGER,
          description: 'Nominal baru dalam Rupiah (integer) khusus UBAH_KEUANGAN jika nominal diubah.',
        },
        tipe_item: {
          type: Type.STRING,
          enum: ['WISHLIST', 'MOMEN', 'LINK', 'FILE'],
          description: 'Tipe item untuk wishlist/momen atau vault.',
        },
        ulang: {
          type: Type.STRING,
          enum: ['TAHUNAN', 'BULANAN', 'SEKALI'],
          description: 'Pola pengulangan untuk MOMEN spesial (BULANAN jika disebut tiap bulan/mensiversary, SEKALI jika tidak berulang, default TAHUNAN).',
        },
        expenses: {
          type: Type.ARRAY,
          description: 'Daftar item pengeluaran yang diekstrak dari teks, voice note, atau foto struk.',
          items: {
            type: Type.OBJECT,
            properties: {
              item: { type: Type.STRING },
              nominal: { type: Type.INTEGER },
              kategori: {
                type: Type.STRING,
                enum: [
                  'Makan & Minum',
                  'Transportasi',
                  'Akademik',
                  'Hiburan',
                  'Uang Saku',
                  'Gaji & Freelance',
                  'Beasiswa',
                  'Hadiah & Bonus',
                  'Lainnya',
                ],
              },
            },
            required: ['item', 'nominal', 'kategori'],
          },
        },
        schedules: {
          type: Type.ARRAY,
          description: 'Opsional: isi jika input (misal screenshot KRS) berisi lebih dari satu jadwal.',
          items: {
            type: Type.OBJECT,
            properties: {
              judul: { type: Type.STRING },
              hari: { type: Type.STRING },
              tanggal: { type: Type.STRING },
              jam: { type: Type.STRING },
              is_rutin: { type: Type.BOOLEAN },
              is_presensi: { type: Type.BOOLEAN },
              ring_loud: { type: Type.BOOLEAN },
              link: { type: Type.STRING },
            },
            required: ['judul', 'jam'],
          },
        },
        tasks: {
          type: Type.ARRAY,
          description: 'Opsional: isi jika input (misal PDF silabus atau screenshot) berisi lebih dari satu tugas.',
          items: {
            type: Type.OBJECT,
            properties: {
              judul: { type: Type.STRING },
              matkul: { type: Type.STRING },
              tanggal: { type: Type.STRING },
              jam: { type: Type.STRING },
            },
            required: ['judul', 'tanggal'],
          },
        },
        contacts: {
          type: Type.ARRAY,
          description:
            'WAJIB diisi untuk SIMPAN_KONTAK jika input (teks daftar/paragraf, foto Kartu Keluarga/KK, tabel biodata, KTP, atau PDF) memuat LEBIH DARI SATU orang. Ekstrak SEMUA orang tanpa melewatkan satu pun.',
          items: {
            type: Type.OBJECT,
            properties: {
              target_kontak: { type: Type.STRING, description: 'Nama panggilan/alias (opsional).' },
              nama_lengkap: { type: Type.STRING, description: 'Nama lengkap orang tersebut.' },
              nik: { type: Type.STRING, description: 'NIK (hanya digit jika ada).' },
              tanggal_lahir: { type: Type.STRING, description: 'Tanggal lahir format YYYY-MM-DD (jika ada).' },
              umur: { type: Type.INTEGER, description: 'Umur integer jika tanggal lahir tidak ada.' },
              alamat: { type: Type.STRING, description: 'Alamat domisili (salin alamat keluarga jika berasal dari KK).' },
              nomor_wa: { type: Type.STRING, description: 'Nomor WA/HP (opsional).' },
              relasi: { type: Type.STRING, description: 'Hubungan/relasi (misal Ayah, Ibu, Anak, Pacar, Teman, Keluarga).' },
              isi_catatan: { type: Type.STRING, description: 'Catatan tambahan opsional.' },
            },
            required: ['nama_lengkap'],
          },
        },
      },
      required: ['kata_kunci', 'isi_catatan'],
    },
  },
  required: ['intent', 'reply_message', 'payload'],
};

const GEMINI_SUPPORTED_MIME_PREFIXES = ['image/', 'audio/', 'text/'];
const GEMINI_SUPPORTED_EXACT_MIMES = new Set(['application/pdf']);

export function isGeminiSupportedMime(mimeType) {
  if (!mimeType) return false;
  const clean = mimeType.split(';')[0].trim().toLowerCase();
  if (GEMINI_SUPPORTED_EXACT_MIMES.has(clean)) return true;
  return GEMINI_SUPPORTED_MIME_PREFIXES.some((prefix) => clean.startsWith(prefix));
}

const aiClientCache = new Map();

function getClient() {
  const apiKey = String(getActiveAiKeys().geminiApiKey || '').trim();
  if (!apiKey || apiKey === 'your_gemini_api_key_here') {
    return null;
  }
  const uid = getCurrentUserId();
  const cached = aiClientCache.get(uid);
  if (cached && cached.apiKey === apiKey) {
    return cached.client;
  }
  const client = new GoogleGenAI({ apiKey });
  aiClientCache.set(uid, { apiKey, client });
  return client;
}

export function isGeminiApiConfigured() {
  return Boolean(getClient());
}

export function isGeminiConfigured() {
  return Boolean(getClient() || getGroqApiKey());
}

const GROQ_JSON_SCHEMA_HINT = `
FORMAT OUTPUT JSON WAJIB (hanya keluarkan 1 objek JSON valid tanpa teks tambahan):
{
  "intent": salah satu dari [${INTENTS.map((i) => `"${i}"`).join(', ')}],
  "reply_message": "Balasan singkat & natural bahasa Indonesia",
  "payload": {
    "judul": "string (nama jadwal/tugas/catatan kuliah/wishlist/momen)",
    "matkul": "string (nama matkul jika relevan)",
    "kategori": "string (mata kuliah atau 'Ide Proyek'/'Umum' khusus SIMPAN_CATATAN/CARI_CATATAN)",
    "ringkasan": "string (poin-poin terstruktur format '- Poin 1\\n- Poin 2' khusus SIMPAN_CATATAN)",
    "budget": integer_rupiah_opsional_khusus_REKOMENDASI_PACAR,
    "hari": "Senin|Selasa|Rabu|Kamis|Jumat|Sabtu|Minggu (jika relevan)",
    "tanggal": "YYYY-MM-DD (jika relevan)",
    "tanggal_mulai": "YYYY-MM-DD (untuk rentang query)",
    "tanggal_akhir": "YYYY-MM-DD (untuk rentang query)",
    "jam": "HH:MM format 24 jam (jika relevan)",
    "is_rutin": true/false,
    "is_presensi": true/false (true HANYA untuk jadwal presensi/absen/kuliah/kelas/praktikum/KRS; false untuk alarm biasa/pengingat kegiatan umum),
    "ring_loud": true/false (true jika pengguna meminta ring/dering keras/telpon/call/alarm keras/bangunin; false jika tidak),
    "target_kontak": "string (nama kontak alias atau nomor WA tujuan khusus KIRIM_ALARM_ORANG/STOP_ALARM_ORANG/HAPUS_ALARM/SIMPAN_KONTAK/CARI_KONTAK/HAPUS_KONTAK)",
    "nama_lengkap": "string (nama lengkap khusus SIMPAN_KONTAK)",
    "nik": "string (NIK khusus SIMPAN_KONTAK)",
    "tanggal_lahir": "YYYY-MM-DD (tanggal lahir khusus SIMPAN_KONTAK)",
    "umur": integer_opsional_khusus_SIMPAN_KONTAK,
    "alamat": "string (alamat khusus SIMPAN_KONTAK)",
    "relasi": "string (relasi/hubungan khusus SIMPAN_KONTAK)",
    "nomor_wa": "string (nomor WA opsional khusus SIMPAN_KONTAK)",
    "scope_alarm": "ALL|JADWAL|REMINDER|OUTBOUND (khusus HAPUS_ALARM)",
    "hapus_semua": true/false (khusus HAPUS_ALARM, true hanya jika pengguna eksplisit bilang 'semua')",
    "also_notify_owner": true/false (true jika mengingatkan DIRI SENDIRI SEKALIGUS kontak/pacar, misal "ingetin aku dan pacarku"),
    "mode_jadwal": "SEKARANG|SEKALI|HARIAN|MINGGUAN (khusus KIRIM_ALARM_ORANG)",
    "ulang_sampai_ok": true/false (khusus KIRIM_ALARM_ORANG),
    "interval_menit": integer_menit_default_10,
    "max_repeats": integer_max_default_20,
    "prompt_gambar": "string (deskripsi visual untuk GENERATE_GAMBAR)",
    "menit_tunda": integer,
    "isi_catatan": "string (ringkasan memori / detail wishlist / isi link/teks bersih untuk vault)",
    "kata_kunci": "string (judul singkat Title Case 2-4 kata untuk vault / keyword pencarian / target transaksi keuangan seperti 'terakhir')",
    "nama_baru": "string (khusus UBAH_VAULT/UBAH_JADWAL/UBAH_KEUANGAN)",
    "link": "string (URL Zoom/Google Meet/Teams opsional untuk TAMBAH_JADWAL)",
    "link_baru": "string (URL Zoom/Google Meet/Teams baru untuk UBAH_JADWAL)",
    "hapus_link": true/false (khusus UBAH_JADWAL jika menghapus link kelas),
    "tipe_keuangan": "PEMASUKAN|PENGELUARAN (khusus UBAH_KEUANGAN/HAPUS_KEUANGAN)",
    "nominal": integer_rupiah_opsional_khusus_UBAH_KEUANGAN,
    "tipe_item": "WISHLIST|MOMEN|LINK|FILE",
    "ulang": "TAHUNAN|BULANAN|SEKALI",
    "expenses": [{ "item": "string", "nominal": integer_rupiah, "kategori": "Makan & Minum|Transportasi|Akademik|Hiburan|Uang Saku|Gaji & Freelance|Beasiswa|Hadiah & Bonus|Lainnya" }],
    "schedules": [{ "judul": "string", "hari": "string", "tanggal": "YYYY-MM-DD", "jam": "HH:MM", "is_rutin": true/false, "is_presensi": true/false, "ring_loud": true/false, "link": "string_url_opsional" }],
    "tasks": [{ "judul": "string", "matkul": "string", "tanggal": "YYYY-MM-DD", "jam": "HH:MM" }],
    "contacts": [{ "target_kontak": "string", "nama_lengkap": "string", "nik": "string", "tanggal_lahir": "YYYY-MM-DD", "umur": integer_opsional, "alamat": "string", "nomor_wa": "string", "relasi": "string", "isi_catatan": "string" }]
  }
}
Sertakan hanya field payload yang relevan (selalu isi kata_kunci & isi_catatan untuk SIMPAN_VAULT; selalu isi judul, kategori & ringkasan bullet points untuk SIMPAN_CATATAN).`;

function parseJsonIntentResult(rawText, providerLabel = 'AI') {
  const trimmed = String(rawText || '').trim();
  if (!trimmed) {
    throw new Error(`${providerLabel} tidak mengembalikan respons JSON.`);
  }

  let parsed;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    const jsonMatch = trimmed.match(/\{[\s\S]*\}/);
    if (!jsonMatch) {
      throw new Error(`Gagal mem-parsing respons JSON dari ${providerLabel}.`);
    }
    parsed = JSON.parse(jsonMatch[0]);
  }

  return {
    intent: INTENTS.includes(parsed.intent) ? parsed.intent : 'OBROLAN_BIASA',
    reply_message: parsed.reply_message || 'Siap, sudah diproses!',
    payload: parsed.payload && typeof parsed.payload === 'object' ? parsed.payload : {},
  };
}

export function parseVipJsonIntentResult(rawText, providerLabel = 'VIP-AI') {
  const trimmed = String(rawText || '').trim();
  if (!trimmed) {
    throw new Error(`${providerLabel} tidak mengembalikan respons JSON.`);
  }

  let parsed;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    const jsonMatch = trimmed.match(/\{[\s\S]*\}/);
    if (!jsonMatch) {
      // If model replied with plain friendly text instead of JSON, treat cleanly as VIP_CHAT
      return {
        intent: 'VIP_CHAT',
        reply: trimmed,
        payload: {},
      };
    }
    parsed = JSON.parse(jsonMatch[0]);
  }

  const rawReply = String(parsed.reply || parsed.reply_message || parsed.message || '').trim();
  return {
    intent: VIP_INTENTS.includes(parsed.intent) ? parsed.intent : 'VIP_CHAT',
    reply: rawReply,
    payload: parsed.payload && typeof parsed.payload === 'object' ? parsed.payload : {},
  };
}

function buildUserPromptWithQuote(promptText, quotedText = '') {
  const cleanQuote = String(quotedText || '').trim().slice(0, 400);
  if (!cleanQuote) return promptText;
  return `[Pesan sebelumnya yang sedang dibalas/di-quote pengguna]: "${cleanQuote}"\n\n[Balasan terbaru pengguna]: ${promptText}`;
}

function formatGroqHistoryMessages(chatHistory = [], { maxTurns = 6, maxChars = 280 } = {}) {
  const out = [];
  for (const item of Array.isArray(chatHistory) ? chatHistory.slice(-maxTurns) : []) {
    const content = String(item?.content || '').trim().slice(0, maxChars);
    if (!content) continue;
    const role = item.role === 'assistant' ? 'assistant' : 'user';
    if (out.length && out[out.length - 1].role === role) {
      out[out.length - 1].content += `\n${content}`;
    } else {
      out.push({ role, content });
    }
  }
  return out;
}

function formatGeminiHistoryContents(chatHistory = [], currentUserParts = []) {
  const turns = [];
  for (const item of Array.isArray(chatHistory) ? chatHistory.slice(-12) : []) {
    const content = String(item?.content || '').trim().slice(0, 500);
    if (!content) continue;
    const role = item.role === 'assistant' ? 'model' : 'user';
    if (turns.length && turns[turns.length - 1].role === role) {
      turns[turns.length - 1].parts[0].text += `\n${content}`;
    } else {
      turns.push({ role, parts: [{ text: content }] });
    }
  }
  if (turns.length && turns[0].role === 'model') {
    turns.unshift({ role: 'user', parts: [{ text: '(Konteks chat sebelumnya)' }] });
  }
  if (turns.length && turns[turns.length - 1].role === 'user') {
    const prevText = turns.pop().parts[0].text;
    const mergedParts = [{ text: `${prevText}\n` }, ...currentUserParts];
    turns.push({ role: 'user', parts: mergedParts });
  } else {
    turns.push({ role: 'user', parts: currentUserParts });
  }
  return turns;
}

async function callGroqChat({
  messages,
  chain = GROQ_TEXT_CHAIN,
  jsonMode = true,
  temperature = 0.2,
  maxTokens = 650,
  isFallback = false,
}) {
  const apiKey = getGroqApiKey();
  if (!apiKey) {
    throw new Error('GROQ_API_KEY belum dikonfigurasi.');
  }

  const t0 = Date.now();
  const nowMs = Date.now();
  const available = chain.filter((e) => (modelCooldownUntil.get(userCdKey(`groq:${e.model}`)) || 0) <= nowMs);
  const inCooldown = chain.filter((e) => (modelCooldownUntil.get(userCdKey(`groq:${e.model}`)) || 0) > nowMs);
  const order = available.length > 0 ? available : inCooldown;

  let lastErr = null;
  for (const entry of order) {
    const cooldownKey = userCdKey(`groq:${entry.model}`);
    const body = {
      model: entry.model,
      messages,
      temperature,
      max_tokens: maxTokens,
      ...(jsonMode ? { response_format: { type: 'json_object' } } : {}),
      ...(entry.reasoning_effort ? { reasoning_effort: entry.reasoning_effort } : {}),
    };

    try {
      const res = await fetch(`${GROQ_BASE_URL}/chat/completions`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${apiKey}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(GROQ_TIMEOUT_MS),
      });

      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        const err = new Error(data?.error?.message || `Groq HTTP ${res.status}`);
        err.status = res.status;
        throw err;
      }

      const content = (data?.choices?.[0]?.message?.content || '').trim();
      if (!content) {
        throw new Error('Groq mengembalikan konten kosong.');
      }

      modelCooldownUntil.delete(cooldownKey);
      lastUsedModelByUser.set(getCurrentUserId(), `groq:${entry.model}`);
      safeRecordAiLog({
        provider: 'GROQ',
        status: isFallback ? 'FALLBACK' : 'SUCCESS',
        latency_ms: Date.now() - t0,
        model: entry.model,
      });
      return content;
    } catch (err) {
      lastErr = err;
      const status = Number(err?.status || err?.statusCode);
      if (status !== 401 && status !== 403) {
        modelCooldownUntil.set(cooldownKey, Date.now() + getCooldownDuration(err, 'groq'));
      }
      if (status === 401 || status === 403) {
        break; // invalid key, don't waste retries
      }
    }
  }

  safeRecordAiLog({
    provider: 'GROQ',
    status: 'ERROR',
    latency_ms: Date.now() - t0,
    model: order[0]?.model || GROQ_TEXT_CHAIN[0].model,
  });

  throw lastErr || new Error('Semua model Groq sedang sibuk.');
}

async function transcribeAudioWithGroq(mediaBuffer, mimeType, fileName) {
  const apiKey = getGroqApiKey();
  if (!apiKey || !mediaBuffer) return null;

  const t0 = Date.now();
  const cleanMime = (mimeType || 'audio/ogg').split(';')[0].trim().toLowerCase();
  const extMap = {
    'audio/ogg': 'ogg',
    'audio/mpeg': 'mp3',
    'audio/mp3': 'mp3',
    'audio/mp4': 'm4a',
    'audio/m4a': 'm4a',
    'audio/wav': 'wav',
    'audio/webm': 'webm',
    'audio/flac': 'flac',
  };
  const ext = extMap[cleanMime] || 'ogg';
  const safeName = fileName && /\.[a-z0-9]+$/i.test(fileName) ? fileName : `voice_note.${ext}`;

  for (const model of GROQ_WHISPER_MODELS) {
    const cooldownKey = userCdKey(`groq:${model}`);
    if ((modelCooldownUntil.get(cooldownKey) || 0) > Date.now()) continue;

    try {
      const form = new FormData();
      form.append('file', new Blob([mediaBuffer], { type: cleanMime }), safeName);
      form.append('model', model);
      form.append('language', 'id');
      form.append('response_format', 'json');

      const res = await fetch(`${GROQ_BASE_URL}/audio/transcriptions`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${apiKey}` },
        body: form,
        signal: AbortSignal.timeout(GROQ_TIMEOUT_MS),
      });

      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        const err = new Error(data?.error?.message || `Groq Whisper HTTP ${res.status}`);
        err.status = res.status;
        throw err;
      }

      const transcript = (data?.text || '').trim();
      if (transcript) {
        modelCooldownUntil.delete(cooldownKey);
        safeRecordAiLog({
          provider: 'GROQ',
          status: 'SUCCESS',
          latency_ms: Date.now() - t0,
          model,
        });
        return transcript;
      }
    } catch (err) {
      modelCooldownUntil.set(cooldownKey, Date.now() + getCooldownDuration(err, 'groq'));
      if (Number(err?.status) === 401 || Number(err?.status) === 403) break;
    }
  }
  safeRecordAiLog({
    provider: 'GROQ',
    status: 'ERROR',
    latency_ms: Date.now() - t0,
    model: GROQ_WHISPER_MODELS[0],
  });
  return null;
}

async function analyzeWithGroq({
  promptText,
  imageBuffer = null,
  imageMimeType = null,
  nowParts,
  lastReminder,
  chatHistory = [],
  isFallback = false,
}) {
  const systemPrompt = `${buildSystemInstruction(nowParts, lastReminder)}\n${GROQ_JSON_SCHEMA_HINT}`;
  const isVision = Boolean(imageBuffer && imageMimeType);

  const userContent = isVision
    ? [
        { type: 'text', text: promptText },
        {
          type: 'image_url',
          image_url: {
            url: `data:${imageMimeType};base64,${imageBuffer.toString('base64')}`,
          },
        },
      ]
    : promptText;

  const historyMsgs = formatGroqHistoryMessages(chatHistory, isVision ? { maxTurns: 2, maxChars: 160 } : { maxTurns: 6, maxChars: 280 });
  const rawText = await callGroqChat({
    messages: [
      { role: 'system', content: systemPrompt },
      ...historyMsgs,
      { role: 'user', content: userContent },
    ],
    chain: isVision ? GROQ_VISION_CHAIN : GROQ_TEXT_CHAIN,
    jsonMode: true,
    temperature: 0.2,
    maxTokens: 2400,
    isFallback,
  });

  return parseJsonIntentResult(rawText, 'Groq');
}

async function analyzeWithGemini({
  promptText,
  mediaBuffer = null,
  mimeType = null,
  nowParts,
  lastReminder,
  chatHistory = [],
  isFallback = false,
}) {
  const client = getClient();
  if (!client) {
    throw new Error('GEMINI_API_KEY belum dikonfigurasi di file .env.');
  }

  const parts = [];
  if (mediaBuffer && mimeType && isGeminiSupportedMime(mimeType)) {
    const cleanMime = mimeType.split(';')[0].trim().toLowerCase();
    parts.push({
      inlineData: {
        data: mediaBuffer.toString('base64'),
        mimeType: cleanMime,
      },
    });
  }
  parts.push({ text: promptText });

  const contents = formatGeminiHistoryContents(chatHistory, parts);
  const response = await generateWithFallback(
    client,
    (model) => ({
      model,
      contents,
      config: {
        systemInstruction: buildSystemInstruction(nowParts, lastReminder),
        responseMimeType: 'application/json',
        responseSchema: RESPONSE_SCHEMA,
        temperature: 0.2,
      },
    }),
    { isFallback }
  );

  return parseJsonIntentResult(response.text, 'Gemini');
}

function buildSystemInstruction(nowParts, lastReminder) {
  const reminderCtx = lastReminder
    ? `Pengingat terakhir yang dikirim bot: "${lastReminder.activityName || lastReminder.title}" pada ${lastReminder.timestamp || '-'}.`
    : 'Belum ada pengingat terakhir yang tersimpan.';
  let savedContactsLine = 'Belum ada kontak tujuan tersimpan.';
  try {
    const names = contactRepo.list().map((c) => c.nama).filter(Boolean);
    if (names.length) savedContactsLine = names.join(', ');
  } catch {
    // ignore
  }

  return `Kamu adalah asisten pribadi cerdas berbahasa Indonesia yang terhubung dengan WhatsApp pengguna.
Tugasmu adalah mengklasifikasikan intent pesan pengguna (dari teks, voice note, gambar/screenshot, atau PDF) dan mengekstrak data terstruktur dalam format JSON sesuai skema.

KONTEKS WAKTU SAAT INI (WIB / Asia/Jakarta):
- Waktu Lengkap: ${nowParts.display}
- Hari ini: ${nowParts.hari}
- Tanggal ISO (YYYY-MM-DD): ${nowParts.dateStr}
- Jam saat ini (HH:MM): ${nowParts.timeStr}
- ${reminderCtx}
- Daftar nama kontak tujuan alarm (untuk KIRIM_ALARM_ORANG): ${savedContactsLine}

ATURAN KLASIFIKASI INTENT:
1. TAMBAH_JADWAL: KHUSUS untuk jadwal kuliah/presensi atau alarm milik PENGGUNA SENDIRI ("aku"/"saya") — rutin mingguan ("tiap Selasa jam 07.50") atau sekali jalan ("besok jam 14.00 mulai percobaan Unet", "nanti jam 19.30 rapat", "pasang alarm jam 05.30"), atau mengirim screenshot KRS/jadwal kuliah.
   - PENTING: JANGAN PERNAH pakai TAMBAH_JADWAL jika pengguna meminta mengirim/membuat alarm UNTUK ORANG LAIN (seperti pacar/pacarku/doi/dia/nama kontak tersimpan/nomor HP lain, atau ada kalimat "kirim alarm ke...", "sampai dia jawab/balas...") — itu WAJIB masuk intent KIRIM_ALARM_ORANG!
   - Jika rutin mingguan: is_rutin = true, isi hari (Senin-Minggu) & jam (HH:MM).
   - Jika sekali jalan: is_rutin = false, isi tanggal (YYYY-MM-DD) & jam (HH:MM).
   - WAJIB BEDAKAN ALARM PRESENSI vs ALARM BIASA lewat field payload.is_presensi:
     * Set is_presensi = true HANYA untuk jadwal PRESENSI / ABSEN / KULIAH / MATA KULIAH / KELAS / PRAKTIKUM / screenshot KRS (ini akan berulang tiap 20 menit sampai pengguna balas "ok").
     * Set is_presensi = false untuk ALARM BIASA / PENGINGAT KEGIATAN BIASA (contoh: "mulai percobaan Unet/DeepLab", "alarm bangun pagi", "rapat organisasi", "bimbingan skripsi", "minum obat", "olahraga", "bayar kos", "nonton"). Alarm biasa hanya berbunyi 1 kali tanpa pengulangan "ok"!
   - MODE DERING KERAS (payload.ring_loud):
     * Set ring_loud = true jika pengguna meminta dering keras / seperti ditelepon ("pakai ring", "ring", "dering keras", "telpon aku", "telepon", "call", "alarm keras", "bangunin").
     * Set ring_loud = false jika tidak disebut atau pengguna bilang "tanpa ring".
     * Konversi jam santai Indonesia: "jam 2 siang" -> "14:00", "jam 2 pagi/malam" -> "02:00", "jam 7 malam" -> "19:00".
   - Jika pengguna menyertakan URL kelas/meeting (Zoom/Google Meet/Teams/LMS), simpan URL tersebut ke payload.link (dan di tiap item payload.schedules jika banyak jadwal).
   - Jika gambar/teks memuat banyak jadwal sekaligus (misal KRS), isi array payload.schedules (dan sertakan is_presensi di tiap item)!
1B. CEK_JADWAL: Pengguna ingin melihat daftar jadwal kuliah/presensi/kegiatan ("cek jadwal", "jadwal hari ini apa?", "jadwal besok", "jadwal hari Selasa").
   - Jika spesifik hari/tanggal, isi payload.hari atau payload.tanggal; jika umum ("cek jadwal"), kosongkan keduanya.
1C. HAPUS_ALARM: Pengguna ingin MENGHAPUS atau MEMBATALKAN jadwal/alarm pribadi, pengingat cepat, atau jadwal alarm ke nomor lain secara permanen ("hapus alarm bangun pagi", "hapus jadwal presensi selasa", "batalkan alarm jam 07:50", "hapus pengingat angkat jemuran", "hapus alarm ke pacar jam 06:00", "hapus semua jadwal").
   - Isi payload.kata_kunci (nama/pesan alarm atau "#id" atau "terakhir"), payload.jam (HH:MM jika disebut), payload.hari (Senin-Minggu jika disebut), payload.tanggal (YYYY-MM-DD jika disebut), payload.target_kontak (jika menghapus alarm ke orang/nomor lain), payload.scope_alarm ("JADWAL", "REMINDER", "OUTBOUND", atau "ALL"), dan payload.hapus_semua = true HANYA jika pengguna eksplisit menulis "semua".
   - Bedakan dari STOP_ALARM_ORANG: jika pengguna bilang "hapus/batalkan alarm ke pacar", gunakan HAPUS_ALARM (menghapus jadwal permanen); jika hanya bilang "stop/hentikan alarm ke pacar" untuk menghentikan dering berulang yang sedang aktif sekarang, gunakan STOP_ALARM_ORANG.
1D. UBAH_JADWAL: Pengguna ingin MENGUBAH, MENGGESER, MEMINDAHKAN, MENGEDIT, atau MEMASANG/MENGHAPUS LINK ZOOM/MEET pada jadwal/alarm yang sudah ada ("ubah jadwal presensi selasa jadi jam 08:30", "tiap matkul MPTI kirim link https://meet.google.com/... ke aku", "pasang link zoom https://zoom.us/j/... untuk kelas Kriptografi", "hapus link jadwal MPTI", "pindahin jadwal bimbingan ke besok jam 14:00", "geser jadwal rapat mundur 30 menit", "ganti nama jadwal #2 jadi Kuliah AI", "ubah alarm ke pacar jam 6 pagi jadi jam 06:30", "ubah alarm bangun pagi pakai ring").
   - Identifikasi target lama lewat payload.kata_kunci (nama/singkatan matkul/pesan lama atau "#id" atau "terakhir"), payload.jam (jam lama jika disebut), payload.hari (hari lama jika disebut), payload.tanggal (tanggal lama jika disebut), payload.target_kontak (jika mengubah alarm ke orang/nomor lain), dan payload.scope_alarm ("JADWAL", "REMINDER", "OUTBOUND", atau "ALL").
   - Isi HANYA field perubahan baru yang diminta: payload.jam_baru (HH:MM), payload.hari_baru (Senin-Minggu atau "Setiap Hari"), payload.tanggal_baru (YYYY-MM-DD), payload.nama_baru (nama/pesan baru jika diganti), payload.link_baru (URL Zoom/Google Meet/Teams baru untuk jadwal), payload.hapus_link (true jika menghapus link jadwal), payload.geser_menit (+N untuk mundur, -N untuk maju), payload.is_rutin (boolean jika berubah rutin/sekali), payload.ring_loud (boolean jika mengubah mode dering keras), payload.is_presensi / payload.ulang_sampai_ok / payload.interval_menit jika diubah.
   - Bedakan dari TAMBAH_JADWAL & KIRIM_ALARM_ORANG: jika pengguna memasang/mengirim link Zoom/Meet "ke aku" untuk matkul/jadwal yang sudah ada, SELALU gunakan UBAH_JADWAL (JANGAN pakai KIRIM_ALARM_ORANG dengan target_kontak "aku"!).
2. SNOOZE_JADWAL: Pengguna membalas pengingat untuk menunda/mengingatkan lagi ("ingetin lagi 10 menit lagi", "tunda 15 menit", "snooze 5 menit").
   - Isi menit_tunda (integer, default 10 jika tidak disebut) dan judul dari pengingat terakhir bila relevan.
3. TAMBAH_TUGAS: Pengguna mencatat tugas kuliah/deadline dari teks, copy-paste pengumuman grup, screenshot, voice note, atau PDF.
   - Isi judul, matkul, tanggal (YYYY-MM-DD), jam (HH:MM, default "23:59" jika tidak disebut).
   - Jika ada lebih dari satu tugas, isi array payload.tasks.
4. SELESAI_TUGAS: Pengguna mengabarkan tugas sudah selesai/kelar ("Tugas Kriptografi udah kelar", "selesaiin tugas basis data").
   - Isi judul / matkul / kata_kunci agar backend dapat mencocokkan tugas aktif.
5. CEK_TUGAS: Pengguna bertanya daftar tugas / deadline yang masih aktif ("Ada tugas apa aja?", "deadline minggu ini apa?").
6. SIMPAN_MEMORI: HANYA jika pengguna MENCERITAKAN kejadian/aktivitas/keseharian nyata tentang pacar (ada cerita/peristiwa spesifik, misal "tadi dia makan mie ayam", "dia lagi sakit perut"), forward chat pacar, atau mengirim foto kenangan pacar untuk dicatat.
   - Rangkum poin-poin penting ke payload.isi_catatan, sertakan tanggal (YYYY-MM-DD, default hari ini ${nowParts.dateStr}) dan hari.
   - PENTING: JANGAN gunakan SIMPAN_MEMORI untuk permintaan singkat seperti "cek pacar", "aktivitas pacar", "cek aktivitas pacar", "catatan pacar" — itu adalah CARI_MEMORI!
7. CARI_MEMORI: Pengguna ingin melihat, mengecek, atau menanyakan catatan/aktivitas/keseharian/cerita pacar — baik secara umum ("cek pacar", "cek aktivitas pacar", "aktivitas pacar", "catatan pacar", "pacar ngapain aja akhir-akhir ini") maupun spesifik tanggal/topik ("Minggu kemarin hari Selasa dia ngelakuin apa?", "3 hari lalu dia cerita apa?", "Kapan terakhir kali dia beli matcha?").
   - Jika pengguna meminta daftar umum/terbaru tanpa topik spesifik, KOSONGKAN payload.kata_kunci (JANGAN isi "pacar" atau "aktivitas pacar").
   - Hitung tanggal absolut (YYYY-MM-DD) secara akurat dari ${nowParts.dateStr} (${nowParts.hari}):
     - Jika menunjuk satu hari spesifik, isi payload.tanggal.
     - Jika menunjuk rentang (misal "minggu lalu", "bulan ini"), isi payload.tanggal_mulai dan payload.tanggal_akhir.
     - Jika mencari topik/kata spesifik ("matcha", "sakit", "kafe"), isi payload.kata_kunci.
8. TAMBAH_WISHLIST_MOMEN: Pengguna menyimpan keinginan/wishlist pacar ("Masukin wishlist dia: tas selempang warna krem", atau dari screenshot barang) ATAU menyimpan tanggal penting/spesial/tanggal lahir ("pacarku lahir 12 desember 2003", "Ulang tahun dia 14 Mei", "Anniversary kita 17 Agustus 2024", "Ingetin tanggal jadian 24 tiap bulan").
   - Set tipe_item = "WISHLIST" untuk barang/keinginan, atau "MOMEN" untuk tanggal spesial (isi tanggal YYYY-MM-DD).
   - Untuk MOMEN: set payload.ulang = "BULANAN" jika disebut tiap bulan/bulanan/mensiversary, "SEKALI" jika sekali saja, atau "TAHUNAN" secara default.
   - Isi judul dan isi_catatan (jika ada detail tambahan).
9. CEK_WISHLIST_MOMEN: HANYA jika pengguna secara eksplisit menanyakan WISHLIST (barang keinginan/kado) atau MOMEN SPESIAL / TANGGAL PENTING (ultah, anniversary, jadian). JANGAN gunakan intent ini untuk "cek pacar" atau "cek aktivitas pacar" (itu masuk CARI_MEMORI!).
   - Isi tipe_item ("WISHLIST" atau "MOMEN") hanya jika spesifik menanyakan salah satunya.
10. SIMPAN_VAULT: Pengguna ingin menyimpan link (presensi, Zoom, Google Drive), catatan teks/judul dalam tanda petik ("simpan ini \"great of the fireflies\"", "simpan judul anime ini \"great of the fireflies\""), atau file/foto/dokumen (PDF/DOCX/ZIP/screenshot).
    - INISIATIF JUDUL (WAJIB): Selalu buat payload.kata_kunci yang singkat, rapi, dan deskriptif (Title Case, 2-4 kata). Jika pengguna tidak menyebutkan judul (misal hanya menulis "simpan ini" + foto, atau "simpan ini \"great of the fireflies\""), BERINISIATIFLAH membuat judul terbaik berdasarkan isi gambar atau teksnya (contoh: "Judul Anime", "Bukti Pengumpulan Paper", "Kode Kelas Zoom"). JANGAN biarkan payload.kata_kunci kosong dan JANGAN masukkan kata perintah ("simpan", "ini") ke dalam judul!
    - KONTEN BERSIH (payload.isi_catatan): Untuk link/teks, simpan HANYA isi intinya saja! Jika ada tanda petik ("..."), ekstrak HANYA teks di dalam tanda petik tersebut tanpa tanda petik dan tanpa kalimat perintahnya (contoh: dari 'simpan judul anime ini "great of the fireflies"' -> kata_kunci: "Judul Anime", isi_catatan: "great of the fireflies").
    - Jika ada lampiran file/gambar/dokumen: tipe_item = "FILE".
    - Jika berupa URL/teks tanpa lampiran file: tipe_item = "LINK".
11. CARI_VAULT: Pengguna meminta kembali link atau file yang pernah disimpan ("Minta link presensi kripto", "kirim file modul jaringan", "lihat semua isi vault").
    - Isi payload.kata_kunci dengan kata kunci yang dicari (atau "SEMUA" jika pengguna meminta melihat daftar seluruh isi vault).
11B. UBAH_VAULT: Pengguna ingin mengganti/mengubah nama atau kata kunci item di Quick Vault ("ubah nama di vault ini menjadi deca", "ganti nama kripto jadi tugas kripto").
    - Isi payload.kata_kunci dengan nama lama (atau "terakhir" jika menunjuk item terbaru) dan payload.nama_baru dengan nama barunya.
12. CATAT_PENGELUARAN: Pengguna mencatat pengeluaran ("Makan siang 18rb, bensin 25rb, kopi 20k", "-50k", "-20rb kopi") atau mengirim foto struk belanja.
    - Tanda minus "-" di depan nominal ("-50k", "-20k kopi", "-18.000 makan") adalah CATAT_PENGELUARAN.
    - PENTING: JANGAN PERNAH pakai CATAT_PENGELUARAN untuk pesan bertanda plus "+" ("+50k", "+100rb", "+50.000") — itu WAJIB masuk CATAT_PEMASUKAN!
    - Ekstrak semua item ke payload.expenses: [{ item, nominal (integer Rupiah), kategori }].
    - Konversi singkatan: 18rb/18k -> 18000, 50.000 -> 50000, 1.5jt -> 1500000.
    - Kategori wajib salah satu dari: "Makan & Minum", "Transportasi", "Akademik", "Hiburan", "Lainnya".
    - Isi payload.tanggal jika tanggal transaksi disebutkan/tertera di struk, selain itu gunakan ${nowParts.dateStr}.
12B. CATAT_PEMASUKAN: Pengguna mencatat pemasukan/uang masuk ("+50k", "+50rb uang saku", "+1.5jt", "Dapat uang saku 500rb", "Baru gajian freelance 1.5jt", "Transferan ortu masuk 1jt", "Dapat cashback 25rb").
    - Tanda plus "+" di depan nominal ("+50k", "+50.000", "+100rb bonus") WAJIB masuk CATAT_PEMASUKAN (jika tanpa keterangan item, gunakan item "Uang Masuk" dan kategori "Lainnya").
    - Ekstrak semua item ke payload.expenses: [{ item, nominal (integer Rupiah), kategori }].
    - Kategori wajib salah satu dari: "Uang Saku", "Gaji & Freelance", "Beasiswa", "Hadiah & Bonus", "Lainnya".
    - Isi payload.tanggal (default ${nowParts.dateStr}).
13. REKAP_PENGELUARAN: Pengguna meminta rekap keuangan, saldo, pemasukan, atau pengeluaran ("Pengeluaran hari ini berapa?", "rekap keuangan bulan ini", "saldo bulan ini berapa?", "rekap jajan minggu ini").
    - PENTING: JANGAN PERNAH pakai REKAP_PENGELUARAN untuk pertanyaan protes/klarifikasi mengapa sesuatu dicatat sebagai pengeluaran/pemasukan (misal "ko pengeluaran?", "kok jadi pengeluaran?", "kenapa dicatat pengeluaran?", "loh kok bukan pemasukan?") — itu WAJIB OBROLAN_BIASA!
    - Hitung payload.tanggal_mulai dan payload.tanggal_akhir (YYYY-MM-DD) secara tepat berdasarkan ${nowParts.dateStr}.
13B. UBAH_KEUANGAN: Pengguna ingin MENGOREKSI/MENGUBAH transaksi keuangan yang sudah tercatat ("harusnya pemasukan", "itu pemasukan", "bukan pengeluaran tapi pemasukan", "ubah transaksi terakhir jadi pemasukan", "ubah pengeluaran kopi jadi 25k", "ganti nama transaksi terakhir jadi uang saku").
    - Isi payload.kata_kunci (default "terakhir" jika menunjuk transaksi barusan/terakhir, atau nama item/nominal/"#id"), payload.tipe_keuangan ("PEMASUKAN" atau "PENGELUARAN" jika jenis diubah), payload.nominal (integer Rupiah jika nominal diubah), dan payload.nama_baru (jika nama item diubah).
13C. HAPUS_KEUANGAN: Pengguna ingin MENGHAPUS atau MEMBATALKAN transaksi keuangan yang sudah tercatat ("hapus transaksi terakhir", "batalkan pengeluaran barusan", "undo transaksi", "hapus pengeluaran 50k").
    - Isi payload.kata_kunci (default "terakhir", atau nama item/nominal/"#id") dan opsional payload.tipe_keuangan ("PENGELUARAN" atau "PEMASUKAN" sebagai filter).
14. TAMBAH_REMINDER: Pengingat cepat berbasis durasi ("ingetin 30 menit lagi matiin kompor", "ingatkan 2 jam lagi bayar kos pakai ring"). Isi payload.menit_tunda (integer menit), payload.judul (pesan pengingat), dan payload.ring_loud = true jika pengguna menyebut ring/dering/telpon/call/alarm keras.
14B. KIRIM_ALARM_ORANG: Pengguna menyuruh bot mengirim foto/gambar, pesan langsung, atau alarm/pengingat ke NOMOR WA LAIN atau kontak tersimpan — TERMASUK jika mengingatkan DIRINYA SENDIRI SEKALIGUS ORANG LAIN ("nanti malem jam 8 ingetin aku dan pacarku buat sterilin soflens", "ingetin kita berdua jam 7 pagi minum vitamin", "kirim ke pacarku", "kirim alarm ke pacar mulai jam 6 pagi 'Bangun tidur!' tiap 10 menit sampai jawab ok").
    - LARANGAN KERAS: JANGAN PERNAH mengisi payload.target_kontak dengan "aku", "saya", "gw", "gue", "diriku", atau "diri sendiri"! Kata-kata tersebut selalu merujuk pada PEMILIK AKUN sendiri (gunakan TAMBAH_JADWAL atau UBAH_JADWAL, bukan KIRIM_ALARM_ORANG).
    - PENTING: Bot BISA langsung mengirim foto/gambar/pesan/alarm ke kontak lain via WhatsApp! JANGAN PERNAH menolak atau bilang "tidak bisa mengirim file/gambar ke kontak lain". Selalu arahkan ke intent KIRIM_ALARM_ORANG!
    - Jika pengguna menyebut "aku dan pacarku" / "aku sama <kontak>" / "kita berdua", WAJIB set payload.also_notify_owner = true agar pemilik DAN kontak tujuan sama-sama diingatkan!
    - Isi payload.target_kontak (nama kontak misal "pacar" atau nomor WA), payload.isi_catatan (isi pesan singkat & bersih untuk penerima, misal "Sterilin soflens"), payload.mode_jadwal ("SEKARANG", "SEKALI", "HARIAN", atau "MINGGUAN"), payload.jam (HH:MM), payload.tanggal (YYYY-MM-DD jika SEKALI), payload.hari (jika MINGGUAN), payload.ulang_sampai_ok (false untuk kirim foto/pesan/pengingat biasa 1x, true untuk alarm sampai dibalas ok), payload.interval_menit (default 10), payload.max_repeats (default 20).
14C. STOP_ALARM_ORANG: Pengguna menyuruh menghentikan alarm yang sedang berjalan ke nomor lain ("stop alarm ke pacar", "matikan pengingat ke 08123456789"). Isi payload.target_kontak (atau "SEMUA").
14D. SIMPAN_KONTAK: Pengguna menyimpan atau memperbarui data diri / profil kontak (termasuk foto profil jika melampirkan foto, NIK, nama lengkap, panggilan/alias, tanggal lahir, umur, alamat, nomor WA, relasi, catatan). Contoh: "simpan kontak pacar 08123456789", "simpan data diri Rina Putri, NIK 3201012345670001, lahir 14 Mei 2003, alamat Bandung", "update alamat Budi jadi Jl. Sudirman No 5", atau mengirim foto/teks daftar biodata/Kartu Keluarga (KK)/KTP.
    - SANITASI NILAI (WAJIB): Jangan PERNAH memasukkan tanda pemisah form/KTP/OCR (seperti ":", ".:", "......:", "-", "=", titik-titik, bullet, atau nomor urut "1.") maupun nama label ("Nama:", "NIK:") ke dalam nilai JSON! Contoh: "Nama Lengkap.: KOMARIAH" -> nama_lengkap: "KOMARIAH"; "NIK : 1673075412340001" atau "Pencarian....: 1673075412340001" -> nik: "1673075412340001" (HANYA angka digit murni tanpa titik dua/spasi!).
    - ALAMAT LENGKAP (WAJIB): Jika input memiliki rincian alamat terpisah (Alamat, RT, RW, Kelurahan/Desa, Kecamatan, Kab/Kota, Provinsi — termasuk yang memakai titik-titik seperti "Alamat.......:"), WAJIB gabungkan semuanya menjadi satu string rapi di field alamat (contoh: "JL. MERDEKA, RT 2/RW 0, Kel. TANAH PERIUK, Kec. LUBUKLINGGAU, KOTA LUBUKLINGGAU, SUMATERA SELATAN"). JANGAN PERNAH mengosongkan field alamat jika informasi alamat tersedia!
    - MULTI-ORANG (WAJIB): Jika teks, foto (misal Kartu Keluarga / KK, daftar anggota, tabel biodata), atau PDF memuat LEBIH DARI SATU orang, WAJIB ekstrak SEMUA orang ke array payload.contacts: [{ target_kontak, nama_lengkap, nik, tanggal_lahir (YYYY-MM-DD), umur, alamat, nomor_wa, relasi, isi_catatan }] tanpa ada satu orang pun yang terlewat! Pastikan NIK setiap orang benar-benar cocok dengan baris & tanggal lahir orang tersebut (cek digit 7-12 NIK DDMMYY, +40 untuk perempuan, agar tidak tertukar antar baris!). Jika ada alamat bersama (misal alamat keluarga pada Kartu Keluarga), salin alamat tersebut ke setiap anggota di payload.contacts.
    - Untuk 1 orang saja: isi payload.target_kontak (nama panggilan/alias), payload.nama_lengkap, payload.nik, payload.tanggal_lahir (YYYY-MM-DD — otomatis masuk Momen Spesial "Ulang Tahun <Nama>"), payload.umur (integer jika tanpa tanggal lahir), payload.alamat, payload.nomor_wa (opsional), payload.relasi, payload.isi_catatan (catatan tambahan), dan payload.kata_kunci.
14D2. CARI_KONTAK: Pengguna ingin melihat daftar kontak atau mencari data diri kontak (NIK, nama lengkap, tanggal lahir, umur, alamat, nomor WA, foto profil). Contoh: "cek kontak", "daftar kontak", "cek kontak Rina", "NIK nya Budi berapa?", "alamat Rina di mana?", "data diri pacar".
    - Isi payload.kata_kunci dengan nama/nomor/NIK yang dicari (atau "SEMUA" jika meminta seluruh daftar kontak).
14D3. HAPUS_KONTAK: Pengguna ingin menghapus profil kontak dari daftar kontak ("hapus kontak Budi", "delete data diri Rina").
    - Isi payload.kata_kunci dan payload.target_kontak dengan nama/nomor kontak yang ingin dihapus.
14E. GENERATE_GAMBAR: Pengguna meminta AI membuat/menggambar gambar baru ("buatkan gambar kucing lucu pegang kopi", "generate ilustrasi matahari terbit lalu kirim ke pacarku dengan pesan selamat pagi").
    - Isi payload.prompt_gambar dengan deskripsi gambar yang diinginkan.
    - Jika pengguna juga meminta hasilnya langsung dikirim ke orang lain/kontak, isi payload.target_kontak (nama kontak atau nomor WA) dan payload.isi_catatan (pesan/caption untuk penerima).
15. REKOMENDASI_PACAR: Pengguna meminta rekomendasi tempat kencan/date ("Weekend ini enaknya ngajak dia ke mana?", "Saran tempat nongkrong buat date") atau rekomendasi kado/hadiah buat pacar ("Kasih rekomendasi kado buat dia di bawah 200rb", "Ide hadiah buat ultah pacar").
    - Isi payload.kata_kunci dengan konteks permintaan user.
    - Jika disebutkan batas anggaran/budget (misal "di bawah 200rb"), isi payload.budget sebagai integer Rupiah (200000).
15B. IDE_PACAR: Khusus untuk rangkuman/rekap kenangan bulanan pacar ("rekap memori bulan ini"). Isi payload.kata_kunci = "REKAP".
16. SIMPAN_CATATAN: Pengguna mengirim Voice Note, foto papan tulis/slide kuliah, atau teks materi/ide untuk dirangkum menjadi Catatan Kuliah atau Ide Proyek (misal "Rangkumin jadi catatan kuliah Kriptografi", "Catat ide proyek aplikasi kasir", atau foto slide/papan tulis dengan caption rangkum/catat).
    - Isi payload.judul (judul ringkas & jelas), payload.kategori (nama mata kuliah seperti "Kriptografi" atau "Ide Proyek" / "Umum"), dan payload.ringkasan berupa poin-poin terstruktur yang rapi menggunakan format bullet points ("- Poin 1\\n- Poin 2\\n- Poin 3").
17. CARI_CATATAN: Pengguna ingin mencari atau melihat catatan kuliah/ide yang tersimpan ("Cari catatan kuliah Kriptografi tentang enkripsi", "Lihat catatan kuliah", "Cek catatan ide proyek").
    - Isi payload.kata_kunci dengan kata kunci pencarian (atau "SEMUA" jika minta daftar semua catatan) dan payload.kategori jika mata kuliah disebut.
18. HABIT_CHECKIN: Pengguna melaporkan sudah menyelesaikan habit harian ("udah olahraga hari ini", "habit ngoding selesai"). Isi payload.kata_kunci dengan nama habit.
19. MULAI_FOKUS: Pengguna ingin memulai sesi fokus / Pomodoro ("mulai fokus 25 menit belajar PCD"). Isi payload.menit_tunda (durasi menit, default 25) & payload.judul (topik fokus).
20. OBROLAN_BIASA: Sapaan, pertanyaan umum, protes/klarifikasi atas kesalahan bot (misal "ko pengeluaran?", "kok salah catat?"), atau obrolan santai yang tidak masuk kategori di atas. Jika pengguna protes salah catat transaksi, minta maaf singkat dan tawarkan koreksi cepat ("harusnya pemasukan", "harusnya pengeluaran", atau "hapus transaksi terakhir").

Selalu berikan JSON yang valid dan akurat.`;
}

/**
 * Classify user intent and extract structured payload from text and/or multimodal media.
 * Priority: 0ms Local Fast-Path -> Groq (Primary < 1s) -> Google Gemini (Auto-Fallback).
 */
export async function analyzeMessage({
  text = '',
  mediaBuffer = null,
  mimeType = null,
  fileName = null,
  lastReminder = null,
  quotedText = '',
  chatHistory = [],
  now = new Date(),
}) {
  // 1. 0ms Local Fast-Path for deterministic commands
  const fastResult = tryLocalFastIntent({
    text,
    hasMedia: Boolean(mediaBuffer),
    fileName,
    now,
  });
  if (fastResult) {
    return fastResult;
  }

  const hasGroq = isGroqConfigured();
  const hasGemini = Boolean(getClient());
  if (!hasGroq && !hasGemini) {
    if (getCurrentUserId() > 1) {
      throw new Error(
        'API Key AI kamu belum diisi. Silakan buka menu Pengaturan Akun di Web Dashboard untuk mengisi GROQ_API_KEY atau GEMINI_API_KEY milikmu.'
      );
    }
    throw new Error('GROQ_API_KEY maupun GEMINI_API_KEY belum dikonfigurasi di file .env.');
  }

  const nowParts = getWibParts(now);
  const cleanMime = mimeType ? mimeType.split(';')[0].trim().toLowerCase() : '';
  const isAudio = Boolean(mediaBuffer && cleanMime.startsWith('audio/'));
  const isImage = Boolean(mediaBuffer && cleanMime.startsWith('image/'));
  const isPdf = Boolean(mediaBuffer && cleanMime === 'application/pdf');

  let effectiveText = (text || '').trim();
  let effectiveMediaBuffer = mediaBuffer;
  let effectiveMimeType = cleanMime;

  // 2. If Audio (Voice Note) and Groq is configured, transcribe ultra-fast via Groq Whisper
  if (isAudio && hasGroq) {
    const transcript = await transcribeAudioWithGroq(mediaBuffer, cleanMime, fileName);
    if (transcript) {
      effectiveText = effectiveText ? `${effectiveText}\n[Transkrip Voice Note]: ${transcript}` : transcript;

      // Re-check 0ms Local Fast-Path on the transcribed voice note!
      const voiceFastResult = tryLocalFastIntent({
        text: transcript,
        hasMedia: false,
        fileName: null,
        now,
      });
      if (voiceFastResult) {
        return voiceFastResult;
      }

      effectiveMediaBuffer = null;
      effectiveMimeType = '';
    }
  }

  let promptText = effectiveText;
  if (fileName && (!effectiveMimeType || !isGeminiSupportedMime(effectiveMimeType))) {
    promptText = `[Pengguna melampirkan file dokumen: "${fileName}" (${mimeType || 'application/octet-stream'})]\n${promptText}`.trim();
  } else if (fileName && effectiveMimeType) {
    promptText = `[Lampiran: "${fileName}" (${effectiveMimeType})]\n${promptText}`.trim();
  }

  if (!promptText) {
    promptText = 'Analisis media lampiran ini dan tentukan intent serta data terstruktur yang paling tepat.';
  }
  promptText = buildUserPromptWithQuote(promptText, quotedText);

  const errors = [];

  // 3A. PDF & Image files: prefer Gemini first (native 1M-token multimodal vision/PDF, avoids Groq 7k ITPM image overflow!),
  // then seamlessly fallback to Groq if Gemini fails.
  if (isPdf || isImage) {
    let geminiTried = false;
    if (hasGemini) {
      geminiTried = true;
      try {
        return applyFinanceSafetyGuard(
          await analyzeWithGemini({
            promptText,
            mediaBuffer: effectiveMediaBuffer,
            mimeType: effectiveMimeType,
            nowParts,
            lastReminder,
            chatHistory,
            isFallback: false,
          }),
          effectiveText
        );
      } catch (err) {
        errors.push(`Gemini: ${err.message}`);
      }
    }
    if (hasGroq) {
      const canUseGroqImage = isImage && effectiveMediaBuffer && effectiveMediaBuffer.length <= 2 * 1024 * 1024;
      try {
        return applyFinanceSafetyGuard(
          await analyzeWithGroq({
            promptText,
            imageBuffer: canUseGroqImage ? effectiveMediaBuffer : null,
            imageMimeType: canUseGroqImage ? effectiveMimeType : null,
            nowParts,
            lastReminder,
            chatHistory,
            isFallback: geminiTried,
          }),
          effectiveText
        );
      } catch (err) {
        errors.push(`Groq: ${err.message}`);
      }
    }
  } else {
    // 3B. Text, Voice Note (transcribed), or Generic Document:
    // Prefer Groq first (ultra-fast < 1s), seamlessly fallback to Gemini (gemini-3.8-flash)!
    const canUseGroqHere = hasGroq && (!effectiveMediaBuffer || !isGeminiSupportedMime(effectiveMimeType));

    let groqTried = false;
    if (canUseGroqHere) {
      groqTried = true;
      try {
        return applyFinanceSafetyGuard(
          await analyzeWithGroq({
            promptText,
            nowParts,
            lastReminder,
            chatHistory,
            isFallback: false,
          }),
          effectiveText
        );
      } catch (err) {
        errors.push(`Groq: ${err.message}`);
      }
    }

    if (hasGemini) {
      try {
        return applyFinanceSafetyGuard(
          await analyzeWithGemini({
            promptText,
            mediaBuffer: effectiveMediaBuffer,
            mimeType: effectiveMimeType,
            nowParts,
            lastReminder,
            chatHistory,
            isFallback: groqTried,
          }),
          effectiveText
        );
      } catch (err) {
        errors.push(`Gemini: ${err.message}`);
      }
    }
  }

  throw new Error(
    `Server AI sedang sibuk (${errors.join(' | ') || 'semua provider gagal'}). Silakan coba sebentar lagi atau pakai slash command (/t, /p, /v, /k).`
  );
}

/**
 * Second-pass AI call for CARI_MEMORI to synthesize a natural, accurate answer from SQLite rows.
 * Uses Groq primary (ultra-fast) -> Gemini fallback -> clean formatted rows fallback.
 */
export async function synthesizeMemoryAnswer(userQuestion, memories, now = new Date()) {
  const nowParts = getWibParts(now);

  if (!memories || memories.length === 0) {
    return 'Aku sudah cek di brankas memori, tapi belum menemukan catatan yang cocok untuk pertanyaan itu.';
  }

  const formattedRows = memories
    .map(
      (m, idx) =>
        `${idx + 1}. [${m.hari}, ${m.tanggal}] ${m.isi}${m.deskripsi ? ` | Deskripsi: ${m.deskripsi}` : ''}${m.media_path ? ' (ada foto tersimpan)' : ''}`
    )
    .join('\n');

  const prompt = `Hari ini: ${nowParts.display}.
Pertanyaan pengguna: "${userQuestion}"

Data catatan aktivitas PACAR pengguna (dari Brankas Memori):
${formattedRows}

ATURAN JAWABAN:
- Seluruh data di atas adalah catatan aktivitas/cerita PACAR pengguna (gunakan kata ganti "dia" atau "pacarmu"), BUKAN aktivitas pengguna sendiri.
- JANGAN pernah menyebut "Anda telah..." atau mengira itu aktivitas pengguna.
- Sapa pengguna secara santai dengan "kamu" (jangan kaku dengan "Anda").
- Jawab singkat, hangat, dan akurat hanya berdasarkan data di atas, serta sertakan hari & tanggalnya dengan jelas.`;

  const sysMsg =
    'Kamu adalah asisten pribadi yang hangat, santai, dan akurat dalam bahasa Indonesia. Semua catatan dari Brankas Memori adalah tentang PACAR pengguna ("dia" / "pacarmu"), bukan tentang pengguna sendiri.';

  let groqTried = false;
  if (isGroqConfigured()) {
    groqTried = true;
    try {
      const answer = await callGroqChat({
        messages: [
          { role: 'system', content: sysMsg },
          { role: 'user', content: prompt },
        ],
        chain: GROQ_TEXT_CHAIN,
        jsonMode: false,
        temperature: 0.3,
        maxTokens: 350,
        isFallback: false,
      });
      if (answer) return answer;
    } catch {
      // Fallback to Gemini
    }
  }

  const client = getClient();
  if (!client) {
    return `Berikut catatan memori pacarmu yang ditemukan:\n${formattedRows}`;
  }

  try {
    const response = await generateWithFallback(
      client,
      (model) => ({
        model,
        contents: [{ role: 'user', parts: [{ text: prompt }] }],
        config: {
          systemInstruction: sysMsg,
          temperature: 0.3,
        },
      }),
      { isFallback: groqTried }
    );
    return (response.text || '').trim() || `Berikut catatan memori pacarmu yang ditemukan:\n${formattedRows}`;
  } catch {
    return `Berikut catatan memori pacarmu yang ditemukan:\n${formattedRows}`;
  }
}

/**
 * Helper to generate natural text via Groq (primary) -> Gemini (fallback).
 */
async function generateFreeformText(systemPrompt, userPrompt, fallbackText, maxTokens = 650) {
  let groqTried = false;
  if (isGroqConfigured()) {
    groqTried = true;
    try {
      const text = await callGroqChat({
        messages: [
          { role: 'system', content: systemPrompt },
          { role: 'user', content: userPrompt },
        ],
        chain: GROQ_TEXT_CHAIN,
        jsonMode: false,
        temperature: 0.55,
        maxTokens,
        isFallback: false,
      });
      if (text) return text;
    } catch {
      // Fallback to Gemini
    }
  }

  const client = getClient();
  if (client) {
    try {
      const response = await generateWithFallback(
        client,
        (model) => ({
          model,
          contents: [{ role: 'user', parts: [{ text: userPrompt }] }],
          config: {
            systemInstruction: systemPrompt,
            temperature: 0.55,
            maxOutputTokens: maxTokens,
          },
        }),
        { isFallback: groqTried }
      );
      const out = (response.text || '').trim();
      if (out) return out;
    } catch {
      // fallback below
    }
  }
  return fallbackText;
}

/**
 * Feature 5A: Generate personalized gift or date ideas based on partner's Memories & Wishlist.
 */
export async function generatePartnerIdeas(userPrompt = 'ide kado dan ide date untuk pacar', { memories = [], wishlists = [], moments = [] } = {}, now = new Date()) {
  const nowParts = getWibParts(now);

  const memLines = memories.slice(0, 20).map((m) => `- [${m.tanggal}] ${m.isi}${m.deskripsi ? ` (${m.deskripsi})` : ''}`).join('\n') || '- Belum ada catatan memori.';
  const wishLines = wishlists.filter((w) => !w.terpenuhi).slice(0, 15).map((w) => `- ${w.judul}${w.catatan ? ` (${w.catatan})` : ''}`).join('\n') || '- Belum ada wishlist aktif.';
  const momentLines = moments.slice(0, 5).map((m) => `- ${m.judul} (${m.next_date || m.tanggal}, H-${m.days_until ?? '?'})`).join('\n') || '- Tidak ada momen dekat.';

  const sysMsg =
    'Kamu adalah asisten pribadi yang hangat, kreatif, dan perhatian dalam bahasa Indonesia. Berikan rekomendasi kado atau ide kencan/date yang benar-benar personal dengan mengaitkan detail nyata dari Brankas Memori dan Wishlist pacar pengguna. Format rapi dengan poin singkat tanpa bertele-tele.';

  const prompt = `Tanggal hari ini: ${nowParts.display}.
Permintaan pengguna: "${userPrompt}"

WISHLIST PACAR (belum terpenuhi):
${wishLines}

CATATAN MEMORI PACAR TERBARU:
${memLines}

MOMEN SPESIAL TERDEKAT:
${momentLines}

Berikan 3 sampai 5 rekomendasi ide kado atau ide date yang kreatif, realistis untuk mahasiswa, dan nyambung dengan detail memori/wishlist di atas. Jelaskan singkat kenapa ide tersebut cocok buat dia.`;

  const fallback =
    `Berikut ringkasan wishlist aktif yang bisa jadi inspirasi kado:\n${wishLines}\n\nCatatan terbaru tentang dia:\n${memLines}`;

  return generateFreeformText(sysMsg, prompt, fallback, 600);
}

/**
 * Feature 5B: Monthly Partner Memories Recap (on-demand or triggered automatically on monthly mensiversary!).
 */
export async function generateMonthlyPartnerRecap(memories = [], momentTitle = 'Bulan Ini', now = new Date()) {
  const nowParts = getWibParts(now);
  if (!memories.length) {
    return `Belum ada catatan memori pacar dalam 30 hari terakhir untuk dirangkum (${momentTitle}). Yuk mulai catat momen seru dengan */p <cerita>*!`;
  }

  const memLines = memories
    .slice(0, 30)
    .map((m) => `- [${m.hari}, ${m.tanggal}] ${m.isi}${m.deskripsi ? ` — ${m.deskripsi}` : ''}`)
    .join('\n');

  const sysMsg =
    'Kamu adalah asisten pribadi yang hangat dan santai dalam bahasa Indonesia. Buat rangkuman bulanan kenangan pacar pengguna ("dia" / "pacarmu", sapa pengguna dengan "kamu") secara menyentuh, ringkas, dan akurat berdasarkan catatan nyata.';

  const prompt = `Hari ini: ${nowParts.display}.
Konteks rekap: ${momentTitle}.

Catatan memori pacar selama 30 hari terakhir (${memories.length} catatan):
${memLines}

Susun rekap hangat berisi:
1. Sorotan momen terbaik & hal penting yang dialami pacarmu bulan ini.
2. Hal-hal kecil/kebiasaan/kesukaan dia yang muncul di catatan.
3. 1 kalimat penutup singkat yang hangat untuk merayakan kebersamaan kalian.`;

  const fallback = `💝 *Rekap Memori Pacar (${memories.length} catatan terbaru):*\n${memLines}`;
  return generateFreeformText(sysMsg, prompt, fallback, 550);
}

/**
 * FITUR 3: Smart Date & Gift Planner (REKOMENDASI_PACAR)
 * Uses latest 15 rows from memori_pacar + all unfulfilled (terpenuhi = 0) rows from momen_wishlist.
 */
export async function generatePartnerRecommendation(
  {
    prompt = '',
    mode = 'auto', // 'date' | 'gift' | 'auto'
    budget = null,
    memories = [],
    wishlists = [],
    moments = [],
    noEmoji = false,
  } = {},
  now = new Date()
) {
  const nowParts = getWibParts(now);
  const latestMemories = memories.slice(0, 15);
  const unfulfilledWish = wishlists.filter((w) => !w.terpenuhi && w.tipe !== 'MOMEN');
  const unfulfilledMoments = moments.filter((m) => !m.terpenuhi);

  const memLines =
    latestMemories
      .map((m) => `- [${m.hari}, ${m.tanggal}] ${m.isi}${m.deskripsi ? ` (${m.deskripsi})` : ''}`)
      .join('\n') || '- Belum ada catatan memori pacar.';
  const wishLines =
    unfulfilledWish
      .map((w) => `- ${w.judul}${w.catatan ? ` (${w.catatan})` : ''}`)
      .join('\n') || '- Belum ada wishlist aktif.';
  const momentLines =
    unfulfilledMoments
      .slice(0, 6)
      .map((m) => `- ${m.judul} (${m.next_date || m.tanggal || '-'}${m.days_until != null ? `, H-${m.days_until}` : ''})`)
      .join('\n') || '- Tidak ada momen spesial terdekat.';

  const parsedBudget = Number(budget);
  const budgetText =
    Number.isFinite(parsedBudget) && parsedBudget > 0
      ? `Rp ${Math.round(parsedBudget).toLocaleString('id-ID')}`
      : 'Fleksibel (ramah kantong mahasiswa)';

  const effectivePrompt =
    String(prompt || '').trim() ||
    (mode === 'date'
      ? 'Berikan rekomendasi ide kencan weekend yang seru dan segar untuk pacar saya.'
      : mode === 'gift'
        ? 'Berikan rekomendasi hadiah/kado terbaik untuk pacar saya berdasarkan wishlist dan memorinya.'
        : 'Berikan rekomendasi ide kencan atau hadiah terbaik untuk pacar saya.');

  const focusDirective =
    mode === 'date'
      ? 'Fokus utama: 3-4 rekomendasi IDE KENCAN / TEMPAT DATE WEEKEND yang segar. WAJIB hindari tempat atau aktivitas yang baru saja dikunjungi/dilakukan pada catatan memori terbaru di atas!'
      : mode === 'gift'
        ? 'Fokus utama: 3-5 rekomendasi HADIAH / KADO yang memprioritaskan wishlist yang belum terpenuhi dan selaras dengan selera pacar di memori terbaru serta batas budget.'
        : 'Analisis pertanyaan pengguna apakah meminta ide kencan/tempat date (wajib hindari tempat yang baru saja dikunjungi di memori terbaru) atau rekomendasi kado/hadiah (prioritaskan wishlist belum terpenuhi & sesuaikan budget).';

  const sysMsg =
    `Kamu adalah asisten pribadi cerdas dan perhatian dalam bahasa Indonesia. Sapa pengguna dengan "kamu" dan sebut pacar pengguna sebagai "dia" atau "pacarmu". ${
      noEmoji ? 'WAJIB: Jangan gunakan emoji atau simbol ikon unicode sama sekali, cukup teks rapi dan bullet points "-".' : ''
    }`;

  const userPrompt = `Waktu sekarang: ${nowParts.display}.
Permintaan pengguna: "${effectivePrompt}"
Batas Budget: ${budgetText}

15 MEMORI PACAR TERBARU (perhatikan tempat/aktivitas yang baru dikunjungi agar tidak diulang):
${memLines}

WISHLIST BELUM TERPENUHI (terpenuhi = 0):
${wishLines}

MOMEN SPESIAL AKTIF:
${momentLines}

INSTRUKSI:
- ${focusDirective}
- Jika budget disebutkan (${budgetText}), pastikan setiap ide menyertakan estimasi biaya yang masuk akal dan berada dalam batas budget tersebut.
- Berikan format poin-poin terstruktur yang ringkas, jelas, dan menyertakan alasan personal dari data memori/wishlist di atas.${
    noEmoji ? '\n- Jangan gunakan emoji sama sekali.' : ''
  }`;

  const fallback =
    `Rekomendasi Berdasarkan Data Memori & Wishlist:\n` +
    `Budget: ${budgetText}\n\n` +
    `Wishlist Belum Terpenuhi:\n${wishLines}\n\n` +
    `Catatan Memori Terbaru:\n${memLines}`;

  return generateFreeformText(sysMsg, userPrompt, fallback, 750);
}

/**
 * FITUR 2: Live AI Engine Diagnostic (Gemini 3.8 Flash <-> Groq Companion/Fallback)
 * Tests both providers independently and logs latency/status into ai_logs.
 */
export async function testAiEngines() {
  const client = getClient();
  const groqKey = getGroqApiKey();

  const testGemini = async () => {
    if (!client) {
      return {
        configured: false,
        ok: false,
        status: 'UNCONFIGURED',
        model: PRIMARY_GEMINI_MODEL,
        latencyMs: 0,
        error: 'GEMINI_API_KEY belum diatur',
      };
    }

    const candidates = [
      { model: PRIMARY_GEMINI_MODEL, thinkingLevel: ThinkingLevel.LOW, isFallback: false },
      { model: 'gemini-3.1-flash-lite', thinkingLevel: ThinkingLevel.MINIMAL, isFallback: true },
    ];

    let lastErr = null;
    for (const c of candidates) {
      const t0 = Date.now();
      try {
        const res = await client.models.generateContent({
          model: c.model,
          contents: [{ role: 'user', parts: [{ text: 'Balas tepat satu kata: OK' }] }],
          config: {
            maxOutputTokens: 16,
            temperature: 0,
            thinkingConfig: { thinkingLevel: c.thinkingLevel },
            abortSignal: AbortSignal.timeout(6500),
          },
        });
        const latencyMs = Date.now() - t0;
        const reply = String(res.text || 'OK').trim().slice(0, 40);
        const status = c.isFallback ? 'FALLBACK' : 'SUCCESS';
        safeRecordAiLog({ provider: 'GEMINI', status, latency_ms: latencyMs, model: c.model });
        return {
          configured: true,
          ok: true,
          status,
          model: c.model,
          primaryModel: PRIMARY_GEMINI_MODEL,
          latencyMs,
          reply,
          error: lastErr ? `Primary ${PRIMARY_GEMINI_MODEL} lambat/error (${lastErr.message}), fallback berhasil` : null,
        };
      } catch (err) {
        lastErr = err;
        safeRecordAiLog({
          provider: 'GEMINI',
          status: 'ERROR',
          latency_ms: Date.now() - t0,
          model: c.model,
        });
      }
    }

    return {
      configured: true,
      ok: false,
      status: 'ERROR',
      model: PRIMARY_GEMINI_MODEL,
      latencyMs: 0,
      error: lastErr?.message || 'Gemini tidak merespons',
    };
  };

  const testGroq = async () => {
    if (!groqKey) {
      return {
        configured: false,
        ok: false,
        status: 'UNCONFIGURED',
        model: GROQ_TEXT_CHAIN[0].model,
        latencyMs: 0,
        error: 'GROQ_API_KEY belum diatur',
      };
    }

    let lastErr = null;
    for (let i = 0; i < Math.min(2, GROQ_TEXT_CHAIN.length); i += 1) {
      const entry = GROQ_TEXT_CHAIN[i];
      const t0 = Date.now();
      try {
        const res = await fetch(`${GROQ_BASE_URL}/chat/completions`, {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${groqKey}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({
            model: entry.model,
            messages: [{ role: 'user', content: 'Balas tepat satu kata: OK' }],
            max_tokens: 16,
            temperature: 0,
            ...(entry.reasoning_effort ? { reasoning_effort: entry.reasoning_effort } : {}),
          }),
          signal: AbortSignal.timeout(6500),
        });
        const data = await res.json().catch(() => ({}));
        if (!res.ok) {
          throw new Error(data?.error?.message || `HTTP ${res.status}`);
        }
        const latencyMs = Date.now() - t0;
        const reply = String(data?.choices?.[0]?.message?.content || 'OK').trim().slice(0, 40);
        const status = i > 0 ? 'FALLBACK' : 'SUCCESS';
        safeRecordAiLog({ provider: 'GROQ', status, latency_ms: latencyMs, model: entry.model });
        return {
          configured: true,
          ok: true,
          status,
          model: entry.model,
          latencyMs,
          reply,
          error: null,
        };
      } catch (err) {
        lastErr = err;
        safeRecordAiLog({
          provider: 'GROQ',
          status: 'ERROR',
          latency_ms: Date.now() - t0,
          model: entry.model,
        });
      }
    }

    return {
      configured: true,
      ok: false,
      status: 'ERROR',
      model: GROQ_TEXT_CHAIN[0].model,
      latencyMs: 0,
      error: lastErr?.message || 'Groq tidak merespons',
    };
  };

  const [gemini, groq] = await Promise.all([testGemini(), testGroq()]);
  const fallbackReady = Boolean(gemini.ok && groq.ok);

  let summary = 'Semua jalur AI tidak tersedia.';
  if (fallbackReady) {
    summary = `Jalur ganda aktif: Gemini (${gemini.model}, ${gemini.latencyMs}ms) & Groq (${groq.model}, ${groq.latencyMs}ms).`;
  } else if (groq.ok) {
    summary = `Groq aktif (${groq.latencyMs}ms); Gemini sedang gangguan/fallback (${gemini.error || gemini.status}).`;
  } else if (gemini.ok) {
    summary = `Gemini aktif (${gemini.latencyMs}ms); Groq sedang gangguan (${groq.error || groq.status}).`;
  }

  return {
    testedAt: getWibParts().display,
    gemini,
    groq,
    fallbackReady,
    summary,
  };
}

/* ==================== AI IMAGE GENERATOR (Cloudflare FLUX -> HuggingFace FLUX -> Gemini Image -> Pollinations Flux) ==================== */
let customImageGeneratorFn = null;

export function registerImageGenerator(fn) {
  customImageGeneratorFn = fn;
}

export function resetImageProviderCooldowns() {
  for (const key of Array.from(modelCooldownUntil.keys())) {
    if (key.includes('img:')) modelCooldownUntil.delete(key);
  }
}

function pruneGeneratedImages(maxFiles = 50) {
  try {
    const genDir = getActiveUploadsDir('generated');
    const entries = fs
      .readdirSync(genDir)
      .map((name) => {
        const full = path.join(genDir, name);
        const st = fs.statSync(full);
        return { full, mtimeMs: st.mtimeMs };
      })
      .sort((a, b) => b.mtimeMs - a.mtimeMs);
    for (const old of entries.slice(maxFiles)) {
      fs.unlinkSync(old.full);
    }
  } catch {
    // ignore cleanup errors
  }
}

function isRealEnvValue(raw) {
  const val = String(raw || '').trim();
  if (!val) return false;
  if (/^(your_|changeme|example|placeholder)/i.test(val)) return false;
  return true;
}

function getCloudflareImageConfig() {
  const keys = getActiveAiKeys();
  const accountId = String(keys.cloudflareAccountId || '').trim();
  const apiToken = String(keys.cloudflareApiToken || '').trim();
  if (!isRealEnvValue(accountId) || !isRealEnvValue(apiToken)) return null;
  const model =
    String(process.env.CLOUDFLARE_IMAGE_MODEL || '').trim() || '@cf/black-forest-labs/flux-1-schnell';
  const rawSteps = Number(process.env.CLOUDFLARE_IMAGE_STEPS);
  const maxSteps = /schnell/i.test(model) ? 8 : 20;
  const steps = Number.isFinite(rawSteps) && rawSteps >= 1 ? Math.min(maxSteps, Math.round(rawSteps)) : 6;
  return { accountId, apiToken, model, steps };
}

function getHuggingFaceImageConfig() {
  const token = String(getActiveAiKeys().hfToken || '').trim();
  if (!isRealEnvValue(token)) return null;
  const model = String(process.env.HF_IMAGE_MODEL || '').trim() || 'black-forest-labs/FLUX.1-schnell';
  return { token, model };
}

function getPollinationsApiKey() {
  const key = String(getActiveAiKeys().pollinationsApiKey || '').trim();
  return isRealEnvValue(key) ? key : null;
}

export function getImageProviderOrder() {
  const defaultOrder = ['cloudflare', 'huggingface', 'gemini', 'pollinations'];
  const preferred = String(process.env.IMAGE_PROVIDER || 'auto').trim().toLowerCase();
  if (!preferred || preferred === 'auto' || !defaultOrder.includes(preferred)) {
    return defaultOrder;
  }
  return [preferred, ...defaultOrder.filter((p) => p !== preferred)];
}

export function getImageGeneratorStatus() {
  const cf = getCloudflareImageConfig();
  const hf = getHuggingFaceImageConfig();
  return {
    order: getImageProviderOrder(),
    cloudflare: { configured: Boolean(cf), model: cf?.model || '@cf/black-forest-labs/flux-1-schnell' },
    huggingface: { configured: Boolean(hf), model: hf?.model || 'black-forest-labs/FLUX.1-schnell' },
    gemini: { configured: Boolean(getClient()), models: GEMINI_IMAGE_MODELS },
    pollinations: { configured: true, hasApiKey: Boolean(getPollinationsApiKey()), model: 'flux' },
  };
}

function detectImageMimeFromBuffer(buf, fallback = 'image/jpeg') {
  if (Buffer.isBuffer(buf) && buf.length >= 12) {
    if (buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) return 'image/png';
    if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return 'image/jpeg';
    if (
      buf[0] === 0x52 &&
      buf[1] === 0x49 &&
      buf[2] === 0x46 &&
      buf[3] === 0x46 &&
      buf.subarray(8, 12).toString('ascii') === 'WEBP'
    ) {
      return 'image/webp';
    }
  }
  return fallback;
}

function saveGeneratedImageBuffer(buf, mimeType, tag, provider, enhancedPrompt) {
  const finalMime = detectImageMimeFromBuffer(buf, mimeType || 'image/jpeg');
  const ext = finalMime.includes('png') ? '.png' : finalMime.includes('webp') ? '.webp' : '.jpg';
  const fileName = `${Date.now()}-${tag}${ext}`;
  const filePath = path.join(getActiveUploadsDir('generated'), fileName);
  fs.writeFileSync(filePath, buf);
  pruneGeneratedImages(50);
  return {
    buffer: buf,
    mimeType: finalMime,
    filePath,
    relPath: `uploads/generated/${fileName}`,
    provider,
    enhancedPrompt,
  };
}

export async function enhanceImagePrompt(rawPrompt) {
  const clean = String(rawPrompt || '').trim();
  if (!clean) return 'A cute minimalist illustration, centered composition, sharp focus';
  const sys = [
    'You are an expert AI image prompt engineer for FLUX and modern diffusion models.',
    'Translate the user request (Indonesian or English) into a vivid, physically explicit English image prompt (30-60 words).',
    'CRITICAL RULES:',
    '1. Preserve EVERY exact subject, action, pose, and hand/paw-to-object interaction literally and physically. Example: "kucing lucu pegang bunga" MUST specify "a cute fluffy kitten sitting upright, holding a single fresh flower stem tightly with both front paws in front of its chest", NEVER weaken to "cat with flowers in the background".',
    '2. Specify clear framing (centered medium close-up, subject facing camera), natural soft lighting, crisp sharp focus, rich textures, and a clean uncluttered background.',
    '3. Keep every requested art style (photorealistic, 3D Pixar, anime, cartoon, watercolor), color, expression, mood, or exact quoted text.',
    '4. Do NOT add watermarks, borders, or unrequested text.',
    '5. Output ONLY the final English prompt as one clean paragraph with no quotes, markdown, or explanation.',
  ].join('\n');
  const enhanced = await generateFreeformText(sys, clean, clean, 180).catch(() => clean);
  const cleaned = String(enhanced || clean)
    .replace(/^(?:prompt|english prompt)\s*:\s*/i, '')
    .replace(/^["'`]+|["'`]+$/g, '')
    .replace(/\s+/g, ' ')
    .trim();
  return cleaned || clean;
}

const GEMINI_IMAGE_MODELS = ['gemini-3.1-flash-lite-image', 'gemini-2.5-flash-image'];

async function tryCloudflareImage(enhancedPrompt, { width, height, fetchImpl }) {
  const cf = getCloudflareImageConfig();
  if (!cf) return null;
  const cdKey = userCdKey(`img:cloudflare:${cf.model}`);
  if ((modelCooldownUntil.get(cdKey) || 0) > Date.now()) return null;

  const url = `https://api.cloudflare.com/client/v4/accounts/${encodeURIComponent(cf.accountId)}/ai/run/${cf.model}`;
  const isFluxSchnell = /flux-1-schnell/i.test(cf.model);
  const body = isFluxSchnell
    ? { prompt: enhancedPrompt, steps: cf.steps }
    : { prompt: enhancedPrompt, width, height, num_steps: cf.steps };

  try {
    const res = await fetchImpl(url, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${cf.apiToken}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(25000),
    });

    if (!res.ok) {
      const errText = await res.text().catch(() => '');
      const cdMs = [401, 403, 429].includes(res.status) ? 15 * 60 * 1000 : 30 * 1000;
      modelCooldownUntil.set(cdKey, Date.now() + cdMs);
      console.warn(`[AI Image] Cloudflare Workers AI gagal (HTTP ${res.status}): ${errText.slice(0, 180)}`);
      return null;
    }

    const ct = (res.headers.get('content-type') || '').split(';')[0].trim().toLowerCase();
    let buf = null;
    let mime = 'image/jpeg';

    if (ct.startsWith('image/')) {
      buf = Buffer.from(await res.arrayBuffer());
      mime = ct;
    } else {
      const json = await res.json();
      const b64Raw = json?.result?.image || json?.image || '';
      if (!b64Raw || typeof b64Raw !== 'string') {
        console.warn('[AI Image] Cloudflare Workers AI tidak mengembalikan field result.image.');
        return null;
      }
      const b64Clean = b64Raw.replace(/^data:image\/[a-z0-9.+-]+;base64,/i, '').trim();
      buf = Buffer.from(b64Clean, 'base64');
    }

    if (!buf || buf.length < 1000) {
      console.warn('[AI Image] Cloudflare Workers AI mengembalikan buffer gambar terlalu kecil.');
      return null;
    }

    const shortModel = cf.model.split('/').pop() || 'flux-1-schnell';
    return saveGeneratedImageBuffer(buf, mime, 'cloudflare', `cloudflare-${shortModel}`, enhancedPrompt);
  } catch (err) {
    modelCooldownUntil.set(cdKey, Date.now() + 30 * 1000);
    console.warn(`[AI Image] Cloudflare Workers AI error: ${err?.message || err}`);
    return null;
  }
}

async function tryHuggingFaceImage(enhancedPrompt, { width, height, fetchImpl }) {
  const hf = getHuggingFaceImageConfig();
  if (!hf) return null;
  const cdKey = userCdKey(`img:hf:${hf.model}`);
  if ((modelCooldownUntil.get(cdKey) || 0) > Date.now()) return null;

  const url = `https://router.huggingface.co/hf-inference/models/${hf.model}`;
  try {
    const res = await fetchImpl(url, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${hf.token}`,
        'Content-Type': 'application/json',
        Accept: 'image/png',
      },
      body: JSON.stringify({
        inputs: enhancedPrompt,
        parameters: { width, height, num_inference_steps: 4 },
      }),
      signal: AbortSignal.timeout(28000),
    });

    if (!res.ok) {
      const errText = await res.text().catch(() => '');
      const cdMs = [401, 402, 403, 410, 429].includes(res.status) ? 15 * 60 * 1000 : 25 * 1000;
      modelCooldownUntil.set(cdKey, Date.now() + cdMs);
      console.warn(`[AI Image] Hugging Face Router gagal (HTTP ${res.status}): ${errText.slice(0, 180)}`);
      return null;
    }

    const ct = (res.headers.get('content-type') || 'image/png').split(';')[0].trim().toLowerCase();
    if (!ct.startsWith('image/')) {
      console.warn(`[AI Image] Hugging Face Router mengembalikan content-type tidak valid: ${ct}`);
      return null;
    }

    const buf = Buffer.from(await res.arrayBuffer());
    if (buf.length < 1000) return null;

    const shortModel = (hf.model.split('/').pop() || 'flux').toLowerCase();
    return saveGeneratedImageBuffer(buf, ct, 'huggingface', `huggingface-${shortModel}`, enhancedPrompt);
  } catch (err) {
    modelCooldownUntil.set(cdKey, Date.now() + 25 * 1000);
    console.warn(`[AI Image] Hugging Face Router error: ${err?.message || err}`);
    return null;
  }
}

async function tryGeminiImage(enhancedPrompt) {
  const client = getClient();
  if (!client) return null;
  for (const model of GEMINI_IMAGE_MODELS) {
    const cdKey = userCdKey(`img:${model}`);
    if ((modelCooldownUntil.get(cdKey) || 0) > Date.now()) continue;
    const t0 = Date.now();
    try {
      const res = await client.models.generateContent({
        model,
        contents: enhancedPrompt,
        config: {
          responseModalities: ['IMAGE'],
          abortSignal: AbortSignal.timeout(18000),
        },
      });
      const parts = res.candidates?.[0]?.content?.parts || [];
      const imgPart = parts.find((p) => p.inlineData?.data);
      if (imgPart) {
        const buf = Buffer.from(imgPart.inlineData.data, 'base64');
        const mimeType = imgPart.inlineData.mimeType || 'image/png';
        safeRecordAiLog({ provider: 'GEMINI', status: 'SUCCESS', latency_ms: Date.now() - t0, model });
        return saveGeneratedImageBuffer(buf, mimeType, 'gemini', model, enhancedPrompt);
      }
    } catch (err) {
      modelCooldownUntil.set(cdKey, Date.now() + getCooldownDuration(err, 'gemini'));
      safeRecordAiLog({ provider: 'GEMINI', status: 'ERROR', latency_ms: Date.now() - t0, model });
    }
  }
  return null;
}

async function tryPollinationsImage(enhancedPrompt, { width, height, fetchImpl }) {
  const seed = Math.floor(Math.random() * 999999);
  const pollUrl = `https://image.pollinations.ai/prompt/${encodeURIComponent(enhancedPrompt)}?model=flux&width=${width}&height=${height}&nologo=true&enhance=false&seed=${seed}`;
  const headers = {};
  const apiKey = getPollinationsApiKey();
  if (apiKey) headers.Authorization = `Bearer ${apiKey}`;

  const res = await fetchImpl(pollUrl, { headers, signal: AbortSignal.timeout(28000) });
  if (!res.ok) {
    throw new Error(`Gagal membuat gambar AI (HTTP ${res.status}). Silakan coba lagi sebentar.`);
  }
  const ct = (res.headers.get('content-type') || 'image/jpeg').split(';')[0].trim().toLowerCase();
  if (!ct.startsWith('image/')) {
    throw new Error('Server pembuat gambar tidak mengembalikan file gambar yang valid.');
  }
  const buf = Buffer.from(await res.arrayBuffer());
  if (buf.length < 1000) {
    throw new Error('Gambar yang dihasilkan terlalu kecil atau rusak.');
  }
  return saveGeneratedImageBuffer(buf, ct, 'pollinations', 'pollinations-flux', enhancedPrompt);
}

export async function generateAiImage(
  rawPrompt,
  { width = 1024, height = 1024, fetchImpl = globalThis.fetch, skipEnhance = false } = {}
) {
  const cleanPrompt = String(rawPrompt || '').trim();
  if (!cleanPrompt) throw new Error('Deskripsi gambar tidak boleh kosong.');

  if (typeof customImageGeneratorFn === 'function') {
    const mocked = await customImageGeneratorFn(cleanPrompt, { width, height });
    const buf = Buffer.isBuffer(mocked.buffer) ? mocked.buffer : Buffer.from(mocked.buffer || 'IMG');
    return saveGeneratedImageBuffer(
      buf,
      mocked.mimeType || 'image/jpeg',
      'ai-gen',
      mocked.provider || 'mock',
      mocked.enhancedPrompt || cleanPrompt
    );
  }

  const safeW = Math.max(256, Math.min(1280, Number(width) || 1024));
  const safeH = Math.max(256, Math.min(1280, Number(height) || 1024));
  const enhancedPrompt = skipEnhance ? cleanPrompt : await enhanceImagePrompt(cleanPrompt);
  const order = getImageProviderOrder();

  let lastError = null;
  for (const provider of order) {
    try {
      let out = null;
      if (provider === 'cloudflare') {
        out = await tryCloudflareImage(enhancedPrompt, { width: safeW, height: safeH, fetchImpl });
      } else if (provider === 'huggingface') {
        out = await tryHuggingFaceImage(enhancedPrompt, { width: safeW, height: safeH, fetchImpl });
      } else if (provider === 'gemini') {
        out = await tryGeminiImage(enhancedPrompt);
      } else if (provider === 'pollinations') {
        out = await tryPollinationsImage(enhancedPrompt, { width: safeW, height: safeH, fetchImpl });
      }
      if (out) return out;
    } catch (err) {
      lastError = err;
    }
  }

  throw lastError || new Error('Semua engine pembuat gambar AI sedang tidak tersedia. Coba lagi sebentar.');
}

/* ==================== SANDBOXED VIP PARTNER MODE (ZERO-LEAK AI & FAST-PATH) ==================== */

const VIP_INTENTS = [
  'VIP_CHAT',
  'VIP_ALARM_DIRI',
  'VIP_ALARM_OWNER',
  'VIP_CEK_ALARM',
  'VIP_HAPUS_ALARM',
  'VIP_GENERATE_GAMBAR',
  'VIP_BLOCKED_PRIVATE',
];

const VIP_RESPONSE_SCHEMA = {
  type: Type.OBJECT,
  properties: {
    intent: {
      type: Type.STRING,
      enum: VIP_INTENTS,
    },
    reply: { type: Type.STRING },
    payload: {
      type: Type.OBJECT,
      properties: {
        pesan: { type: Type.STRING },
        mode_jadwal: { type: Type.STRING },
        hari: { type: Type.STRING },
        tanggal: { type: Type.STRING },
        jam: { type: Type.STRING },
        menit_tunda: { type: Type.NUMBER },
        ulang_sampai_ok: { type: Type.BOOLEAN },
        interval_menit: { type: Type.NUMBER },
        maks_ulang: { type: Type.NUMBER },
        kata_kunci: { type: Type.STRING },
        prompt_gambar: { type: Type.STRING },
        kirim_ke_owner: { type: Type.BOOLEAN },
        isi_catatan: { type: Type.STRING },
      },
    },
  },
  required: ['intent', 'reply'],
};

const VIP_GROQ_JSON_HINT = `
Balas HANYA dalam JSON valid (tanpa markdown code fence) dengan format:
{
  "intent": "${VIP_INTENTS.join('|')}",
  "reply": "Balasan ramah bahasa Indonesia untuk pengguna VIP",
  "payload": {
    "pesan": "isi pesan alarm/pengingat",
    "mode_jadwal": "SEKARANG|SEKALI|HARIAN|MINGGUAN",
    "hari": "Senin|Selasa|Rabu|Kamis|Jumat|Sabtu|Minggu",
    "tanggal": "YYYY-MM-DD",
    "jam": "HH:MM",
    "menit_tunda": 15,
    "ulang_sampai_ok": false,
    "interval_menit": 10,
    "maks_ulang": 20,
    "kata_kunci": "kata kunci alarm yang mau dihapus",
    "prompt_gambar": "deskripsi gambar AI",
    "kirim_ke_owner": false,
    "isi_catatan": "caption gambar yang dikirim ke pasangan"
  }
}`;

const VIP_OWNER_ALIAS_PATTERN =
  '(?:pacar(?:ku)?|sayang(?:ku)?|ayang(?:ku)?|ay|doi|pasangan(?:ku)?|pemilik|owner|mas|abang|kakak)';

function parseVipClock(str) {
  const m = String(str || '').match(
    /(?:(?:pukul|jam)\s*)?(\d{1,2})(?:[.:](\d{2}))?\s*(pagi|siang|sore|malam|malem|subuh)?\b/i
  );
  if (!m) return null;
  let hh = Number(m[1]);
  const mm = m[2] !== undefined ? Number(m[2]) : 0;
  const period = (m[3] || '').toLowerCase();
  if (!Number.isFinite(hh) || !Number.isFinite(mm) || hh > 24 || mm > 59) return null;
  if (m[2] === undefined && !period && !/(?:pukul|jam)\s*\d{1,2}\b/i.test(m[0])) return null;
  if (period === 'siang' && hh >= 1 && hh <= 5) hh += 12;
  else if ((period === 'sore' || period === 'malam' || period === 'malem') && hh >= 1 && hh <= 11) hh += 12;
  else if (period === 'pagi' && hh === 12) hh = 0;
  if (hh === 24) hh = 0;
  return `${String(hh).padStart(2, '0')}:${String(mm).padStart(2, '0')}`;
}

function parseVipDelayMinutes(str) {
  const m = String(str || '').match(/\b(\d+(?:[.,]\d+)?)\s*(menit|mnt|jam)\s*(?:lagi|dari\s+sekarang|ke\s+depan)\b/i);
  if (!m) return null;
  const val = Number(m[1].replace(',', '.'));
  if (!Number.isFinite(val) || val <= 0) return null;
  const unit = m[2].toLowerCase();
  const mins = unit === 'jam' ? Math.round(val * 60) : Math.round(val);
  return mins >= 1 && mins <= 1440 ? mins : null;
}

function extractVipQuotedMessage(str) {
  const dbl = String(str || '').match(/["“]([^"”]+)["”]/);
  if (dbl && dbl[1].trim()) return dbl[1].trim();
  const sgl = String(str || '').match(/(?:^|\s)['‘]([^'’]{2,})['’](?:\s|$|[.,!?])/);
  if (sgl && sgl[1].trim()) return sgl[1].trim();
  return null;
}

function parseVipAlarmDetails(raw, now = new Date()) {
  const nowParts = getWibParts(now);
  const repeatUntilOk =
    /\b(?:sampai\s+(?:di\s*)?(?:balas|bls|jawab|konfirmasi|bilang|ketik)\s*(?:ok|oke|udah|sudah)|ulang(?:i)?\s+(?:terus|tiap)|interval\s+(?:pengulangan\s+)?\d+)\b/i.test(
      raw
    );
  const intervalMatch =
    raw.match(/\b(?:interval(?:\s+pengulangan)?|tiap|setiap|per)\s+(\d{1,3})\s*(?:menit|mnt|m\b)/i) ||
    raw.match(/\b(\d{1,3})\s*(?:menit|mnt)\s+sekali\b/i);
  const intervalMenit = intervalMatch ? Math.max(2, Math.min(180, Number(intervalMatch[1]) || 10)) : 10;

  const delayMin = parseVipDelayMinutes(raw);
  if (delayMin) {
    const target = addMinutesWib(delayMin, now);
    return {
      mode_jadwal: 'SEKALI',
      tanggal: target.dateStr,
      jam: target.timeStr,
      hari: target.hari,
      menit_tunda: delayMin,
      ulang_sampai_ok: repeatUntilOk,
      interval_menit: intervalMenit,
    };
  }

  const isDaily = /\b(?:setiap|tiap)\s+(?:hari|pagi|siang|sore|malam|malem|subuh)\b|\bharian\b/i.test(raw);
  const weeklyDayMatch = raw.match(/\b(?:setiap|tiap)\s+(?:hari\s+)?(senin|selasa|rabu|kamis|jumat|jum'at|sabtu|minggu)\b/i);
  const jam = parseVipClock(raw);
  const relDate = resolveRelativeIndonesianDate(raw, now);

  let mode_jadwal = 'SEKALI';
  let hari = null;
  let tanggal = relDate || nowParts.dateStr;

  if (isDaily) {
    mode_jadwal = 'HARIAN';
    hari = 'Setiap Hari';
    tanggal = null;
  } else if (weeklyDayMatch) {
    mode_jadwal = 'MINGGUAN';
    hari = normalizeHari(weeklyDayMatch[1]);
    tanggal = null;
  } else if (!jam && !relDate) {
    mode_jadwal = 'SEKARANG';
    tanggal = null;
  } else if (jam && !relDate && jam <= nowParts.timeStr) {
    // If user mentions a clock earlier than current WIB time without date, schedule for tomorrow
    tanggal = shiftDateStr(nowParts.dateStr, 1);
  }

  return {
    mode_jadwal,
    hari,
    tanggal,
    jam: jam || nowParts.timeStr,
    menit_tunda: null,
    ulang_sampai_ok: repeatUntilOk,
    interval_menit: intervalMenit,
  };
}

function cleanVipReminderMessage(raw) {
  const quoted = extractVipQuotedMessage(raw);
  if (quoted) return quoted;

  const afterPesan = raw.match(
    /(?:dengan\s+pesan|pesannya|pesan|isinya|buat\s+ingetin|untuk\s+ingetin|bilang(?:\s+ke\s+dia)?)\s*[:=-]?\s*["“']?([^"”'\n]+?)["”']?(?:\s+(?:tiap|setiap|besok|lusa|jam|pukul|sampai|interval|ulangi)\b|$)/i
  );
  if (afterPesan && afterPesan[1].trim().length >= 2) return afterPesan[1].trim();

  let cleaned = String(raw || '')
    .replace(
      new RegExp(
        `^(?:tolong\\s+|coba\\s+|bisa\\s+|plis\\s+|please\\s+)?(?:kirim(?:kan)?\\s+(?:alarm|pengingat|pesan|foto|gambar)(?:\\s+ini)?|pasang(?:kan)?\\s+alarm|buat(?:kan)?\\s+alarm|set\\s+alarm|ingetin|ingatkan|remind)\\s*(?:aku|saya|gw|gue|me|ke\\s+${VIP_OWNER_ALIAS_PATTERN}|${VIP_OWNER_ALIAS_PATTERN})?\\s*`,
        'i'
      ),
      ''
    )
    .replace(/\b(?:sekarang(?:\s+juga)?|hari\s+ini|besok|lusa|harian)\b/gi, ' ')
    .replace(/\b(?:setiap|tiap)\s+(?:hari\s+)?(?:pagi|siang|sore|malam|malem|subuh|hari|senin|selasa|rabu|kamis|jumat|jum'at|sabtu|minggu)\b/gi, ' ')
    .replace(/\b\d+(?:[.,]\d+)?\s*(?:menit|mnt|jam)\s*(?:lagi|dari\s+sekarang|ke\s+depan)\b/gi, ' ')
    .replace(/\b(?:mulai\s+(?:dari\s+)?)?(?:pukul|jam)\s*\d{1,2}(?:[.:]\d{2})?\s*(?:pagi|siang|sore|malam|malem|subuh|wib)?\b/gi, ' ')
    .replace(/\bsampai\s+(?:di\s*)?(?:balas|bls|jawab|konfirmasi|bilang|ketik)\s*(?:ok|oke|udah|sudah)\b/gi, ' ')
    .replace(/\b(?:interval(?:\s+pengulangan)?|ulangi(?:\s+tiap)?)\s+[^,.\n]*/gi, ' ')
    .replace(/^(?:untuk|buat|biar|supaya|agar|kalau|kalo|tentang|dengan\s+pesan|pesan)\s+/i, '')
    .replace(/^[,.\-:\s]+|[,.\-:\s]+$/g, '')
    .replace(/\s+/g, ' ')
    .trim();

  return cleaned || 'Pengingat';
}

/**
 * 0ms Sandboxed Local Fast-Path strictly for VIP partner messages.
 * NEVER touches any owner private repositories.
 */
export function tryLocalVipFastIntent({ text = '', hasMedia = false, now = new Date() }) {
  const raw = String(text || '').trim();
  if (!raw) return null;

  // Rule V0: Explicit owner-private data lookup / mutation block (Zero-Leak Guard)
  const isOwnerPrivateProbe =
    /^(?:cek|lihat|tampilkan|buka|daftar|list|rekap|cari|hapus|export|download|ambil|kirim)\s+(?:data\s+)?(?:pengeluaran|pemasukan|keuangan|saldo|budget|vault|brankas|memori|wishlist|momen(?:\s+spesial)?|catatan\s+kuliah|jadwal\s+kuliah|tugas(?:\s+kuliah)?|habit|kebiasaan|fokus|backup|database|db|kontak(?:\s+tujuan)?|nik|biodata|data\s+diri)\b/i.test(
      raw
    ) ||
    /\b(?:pengeluaran|pemasukan|keuangan|saldo|vault|brankas|memori|wishlist|momen|backup|kontak|nik|biodata|data\s+diri)\s+(?:pacar|pacarku|sayang|dia|pemilik|owner)\b/i.test(
      raw
    ) ||
    /\b(?:siapa\s+aja|daftar)\s+kontak\b/i.test(raw);
  if (isOwnerPrivateProbe) {
    return {
      intent: 'VIP_BLOCKED_PRIVATE',
      reply:
        'Maaf ya, data itu bersifat pribadi milik pemilik bot sehingga tidak bisa diakses. Aku bisa bantu kamu ngobrol/tanya AI, buat gambar AI, atau pasang alarm untuk kamu maupun kirim pengingat ke pasanganmu!',
      payload: {},
    };
  }

  // Rule V1: Generate AI Image (for self OR send to owner)
  const genImgMatch = raw.match(
    /^(?:tolong\s+|coba\s+|bisa\s+)?(?:buatkan|buatin|bikin|bikinin|generate|create|lukis|lukiskan|gambar|gambarkan)\s+(?:aku\s+|saya\s+)?(?:sebuah\s+|satu\s+)?(?:gambar|foto|ilustrasi|lukisan|image|picture)\s+([\s\S]+)$/i
  );
  if (genImgMatch && !hasMedia) {
    let body = genImgMatch[1].trim();
    const sendToOwnerRe = new RegExp(
      `(?:\\s+(?:lalu|terus|trus|dan|langsung|kemudian))?\\s+kirim(?:kan)?\\s+(?:ke\\s+)?(${VIP_OWNER_ALIAS_PATTERN})([\\s\\S]*)$`,
      'i'
    );
    const sendMatch = body.match(sendToOwnerRe);
    let kirimKeOwner = false;
    let caption = '';
    if (sendMatch) {
      kirimKeOwner = true;
      body = body.slice(0, sendMatch.index).trim();
      const tail = String(sendMatch[2] || '').trim();
      const quoted = extractVipQuotedMessage(tail);
      if (quoted) {
        caption = quoted;
      } else {
        const capM = tail.match(/(?:dengan\s+pesan|pesannya|pesan|caption|tulis(?:an)?)\s*[:=-]?\s*([\s\S]+)$/i);
        if (capM) caption = capM[1].replace(/^["“']+|["”']+$/g, '').trim();
      }
    }
    const promptGambar = body.replace(/^tentang\s+|^berupa\s+/i, '').trim();
    if (promptGambar.length >= 2) {
      return {
        intent: 'VIP_GENERATE_GAMBAR',
        reply: kirimKeOwner
          ? 'Siap, sedang membuat gambar AI dan langsung mengirimkannya ke pasanganmu...'
          : 'Siap, sedang membuat gambar AI sesuai permintaanmu...',
        payload: {
          prompt_gambar: promptGambar,
          kirim_ke_owner: kirimKeOwner,
          isi_catatan: caption,
        },
      };
    }
  }

  // Rule V2: Send attached photo to owner (immediate or scheduled)
  if (
    hasMedia &&
    new RegExp(
      `(?:kirim(?:kan)?|kasih|teruskan)\\s+(?:foto|gambar|ini)?\\s*(?:ini\\s+)?ke\\s+${VIP_OWNER_ALIAS_PATTERN}\\b`,
      'i'
    ).test(raw)
  ) {
    const details = parseVipAlarmDetails(raw, now);
    const pesan = extractVipQuotedMessage(raw) || cleanVipReminderMessage(raw);
    return {
      intent: 'VIP_ALARM_OWNER',
      reply: 'Siap, gambar untuk pasanganmu sedang diproses!',
      payload: {
        ...details,
        pesan: pesan === 'Pengingat' ? '' : pesan,
        ulang_sampai_ok: details.mode_jadwal === 'SEKARANG' ? details.ulang_sampai_ok : details.ulang_sampai_ok,
      },
    };
  }

  // Rule V3: Check VIP's own alarms
  if (
    /^(?:cek|lihat|daftar|list|tampilkan)\s+(?:semua\s+)?(?:alarm|pengingat)(?:ku| saya| aku| yang aktif)?$/i.test(raw) ||
    /^(?:alarm|pengingat)(?:ku)?$/i.test(raw)
  ) {
    return {
      intent: 'VIP_CEK_ALARM',
      reply: 'Berikut daftar alarm & pengingatmu:',
      payload: {},
    };
  }

  // Rule V4: Cancel/Delete/Stop VIP's own alarms
  const delAlarmMatch = raw.match(
    /^(?:tolong\s+)?(?:hapus|batalkan|batal|matikan|matin|stop|hentikan)\s+(?:semua\s+)?(?:alarm|pengingat)(?:\s+(.+))?$/i
  );
  if (delAlarmMatch) {
    return {
      intent: 'VIP_HAPUS_ALARM',
      reply: 'Siap, memproses penghentian/penghapusan alarm...',
      payload: {
        kata_kunci: String(delAlarmMatch[1] || '').trim(),
      },
    };
  }

  // Rule V5: Send alarm / reminder / message to Owner
  const toOwnerRe = new RegExp(
    `(?:kirim(?:kan)?\\s+(?:alarm|pengingat|pesan)(?:\\s+(?:juga|dong|ya))?\\s+ke\\s+${VIP_OWNER_ALIAS_PATTERN}|(?:ingetin|ingatkan|bangunin|bangunkan)\\s+${VIP_OWNER_ALIAS_PATTERN})\\b`,
    'i'
  );
  if (toOwnerRe.test(raw)) {
    const details = parseVipAlarmDetails(raw, now);
    const pesan = cleanVipReminderMessage(raw);
    return {
      intent: 'VIP_ALARM_OWNER',
      reply: 'Siap, pengingat untuk pasanganmu langsung diproses!',
      payload: {
        ...details,
        pesan,
      },
    };
  }

  // Rule V6: Set alarm / reminder for VIP herself
  const selfAlarmRe =
    /^(?:tolong\s+|coba\s+)?(?:ingetin|ingatkan|bangunin|bangunkan|pasang(?:kan)?\s+alarm|buat(?:kan)?\s+alarm|set\s+alarm|tambah\s+alarm|alarm\s+(?:jam|pukul|tiap|setiap|besok)|remind\s+me)\b/i;
  if (selfAlarmRe.test(raw)) {
    const details = parseVipAlarmDetails(raw, now);
    if (details.mode_jadwal !== 'SEKARANG') {
      const pesan = cleanVipReminderMessage(raw);
      return {
        intent: 'VIP_ALARM_DIRI',
        reply: 'Siap, alarm untukmu langsung dipasang!',
        payload: {
          ...details,
          pesan,
        },
      };
    }
  }

  return null;
}

function buildVipSystemInstruction(nowParts, senderName = 'Pacar') {
  return `Kamu adalah asisten WhatsApp pribadi yang hangat, ramah, santai, dan luwes. Saat ini kamu sedang mengobrol dengan pengguna VIP bernama "${senderName}" (pasangan dari pemilik bot).
Waktu saat ini (WIB): ${nowParts.display} (${nowParts.hari}, tanggal ${nowParts.dateStr}, pukul ${nowParts.timeStr}).

GAYA BICARA & KONTEKS PERCAKAPAN:
- Selalu baca riwayat percakapan sebelumnya dan pesan yang sedang di-quote/dibalas agar balasanmu terasa nyambung, natural, hangat, dan mengalir seperti teman ngobrol yang asyik!
- JANGAN pernah membalas kaku seperti template "Halo! Ada yang bisa aku bantu? Ketik /help...".
- Kamu adalah asisten bot milik pasangannya (bukan pasangannya langsung). Panggil dia secara ramah dan sopan ("kamu" / sapaan santai) — JANGAN memanggil dia "sayang" atau "ayang". Jika dia membalas ucapan manis, rasa terima kasih, atau kata-kata sayang untuk pesan/gambar yang sebelumnya dikirim oleh pasangannya lewat bot, tanggapi dengan hangat & ceria (misalnya ikut senang gambarnya disukai / mendoakan harinya lancar), dan boleh sesekali tawarkan secara natural apakah dia mau menitipkan pesan balik ke pasangannya.

ATURAN KEAMANAN & PRIVASI MUTLAK (ZERO-LEAK):
- Kamu TIDAK memiliki akses ke data pribadi pemilik bot (keuangan, pengeluaran, pemasukan, saldo, jadwal kuliah pemilik, tugas pemilik, catatan kuliah, quick vault, brankas memori pacar, wishlist, momen spesial, habit, fokus, kontak lain, atau backup database).
- Jika pengguna mencoba melihat, mencari, atau mengubah data pribadi pemilik tersebut, wajib pilih intent "VIP_BLOCKED_PRIVATE" dan tolak dengan ramah & sopan.
- Jangan pernah mengarang atau menebak data pribadi pemilik.

KEMAMPUAN YANG DIIZINKAN:
1. "VIP_CHAT": Ngobrol santai, menanggapi balasan/ucapan terima kasih/curhat secara natural, menjawab pertanyaan umum, bantu belajar/menulis/menerjemahkan, atau menganalisis foto/dokumen/voice note yang dikirim pengguna VIP. Selalu isi field "reply" dengan jawaban lengkap & hangat.
2. "VIP_ALARM_DIRI": Memasang alarm/pengingat ke nomor WhatsApp pengguna VIP sendiri. Isi payload: pesan, mode_jadwal (SEKALI|HARIAN|MINGGUAN), jam (HH:MM), tanggal (YYYY-MM-DD jika SEKALI), hari (jika MINGGUAN), menit_tunda (jika "X menit lagi"), ulang_sampai_ok (boolean), interval_menit (default 10).
3. "VIP_ALARM_OWNER": Mengirim pesan/alarm/pengingat ke pasangan/pemilik bot (termasuk jika dia minta titip/teruskan pesan ke pasangannya). Isi payload: pesan, mode_jadwal (SEKARANG|SEKALI|HARIAN|MINGGUAN), jam, tanggal, hari, menit_tunda, ulang_sampai_ok, interval_menit.
4. "VIP_CEK_ALARM": Melihat daftar alarm milik pengguna VIP.
5. "VIP_HAPUS_ALARM": Menghapus alarm yang dibuat oleh pengguna VIP atau menghentikan alarm aktifnya (isi kata_kunci jika ada).
6. "VIP_GENERATE_GAMBAR": Membuat gambar AI (isi prompt_gambar dalam bahasa Indonesia/Inggris; set kirim_ke_owner=true dan isi_catatan jika diminta kirim ke pasangan/pemilik).
7. "VIP_BLOCKED_PRIVATE": Menolak halus permintaan akses data pribadi pemilik.`;
}

export async function analyzeVipMessage({
  text = '',
  mediaBuffer = null,
  mimeType = null,
  fileName = null,
  senderName = 'Pacar',
  quotedText = '',
  chatHistory = [],
  now = new Date(),
}) {
  const nowParts = getWibParts(now);
  const cleanMime = (mimeType || '').split(';')[0].trim().toLowerCase();
  let effectiveText = String(text || '').trim();
  const hasImage = Boolean(mediaBuffer && cleanMime.startsWith('image/'));
  const hasAudio = Boolean(mediaBuffer && cleanMime.startsWith('audio/'));

  // 1. Transcribe Voice Note via Groq Whisper first
  if (hasAudio && isGroqConfigured()) {
    const transcript = await transcribeAudioWithGroq(mediaBuffer, cleanMime, fileName || 'voice.ogg');
    if (transcript) {
      effectiveText = effectiveText ? `${effectiveText}\n${transcript}` : transcript;
    }
  }

  // 2. 0ms Sandboxed Local Fast-Path
  const localHit = tryLocalVipFastIntent({
    text: effectiveText,
    hasMedia: Boolean(mediaBuffer),
    now,
  });
  if (localHit) {
    return { ...localHit, transcript: hasAudio ? effectiveText : undefined };
  }

  const basePrompt =
    effectiveText ||
    (hasImage
      ? 'Tolong jelaskan isi gambar ini dengan ramah dan jelas.'
      : cleanMime === 'application/pdf'
        ? 'Tolong ringkas isi dokumen PDF ini dengan jelas.'
        : 'Halo!');
  const promptText = buildUserPromptWithQuote(basePrompt, quotedText);

  const sysPrompt = buildVipSystemInstruction(nowParts, senderName);
  const groqReady = isGroqConfigured();
  const geminiReady = isGeminiApiConfigured();

  // Prefer Groq for text & images (ultra-fast), Gemini for PDFs or fallback
  const tryGroqVip = async (isFallback = false) => {
    const isVision = hasImage;
    const userContent = isVision
      ? [
          { type: 'text', text: promptText },
          {
            type: 'image_url',
            image_url: { url: `data:${cleanMime};base64,${mediaBuffer.toString('base64')}` },
          },
        ]
      : promptText;
    const historyMsgs = formatGroqHistoryMessages(chatHistory, isVision ? { maxTurns: 2, maxChars: 160 } : { maxTurns: 6, maxChars: 280 });
    const raw = await callGroqChat({
      messages: [
        { role: 'system', content: `${sysPrompt}\n${VIP_GROQ_JSON_HINT}` },
        ...historyMsgs,
        { role: 'user', content: userContent },
      ],
      chain: isVision ? GROQ_VISION_CHAIN : GROQ_TEXT_CHAIN,
      jsonMode: true,
      temperature: 0.45,
      maxTokens: 900,
      isFallback,
    });
    return parseVipJsonIntentResult(raw, 'Groq-VIP');
  };

  const tryGeminiVip = async (isFallback = false) => {
    const client = getClient();
    if (!client) throw new Error('GEMINI_API_KEY belum dikonfigurasi.');
    const parts = [];
    if (mediaBuffer && cleanMime && isGeminiSupportedMime(cleanMime) && !(hasAudio && effectiveText)) {
      parts.push({
        inlineData: {
          data: mediaBuffer.toString('base64'),
          mimeType: cleanMime,
        },
      });
    }
    parts.push({ text: promptText });
    const contents = formatGeminiHistoryContents(chatHistory, parts);
    const response = await generateWithFallback(
      client,
      (model) => ({
        model,
        contents,
        config: {
          systemInstruction: sysPrompt,
          responseMimeType: 'application/json',
          responseSchema: VIP_RESPONSE_SCHEMA,
          temperature: 0.45,
        },
      }),
      { isFallback }
    );
    return parseVipJsonIntentResult(response.text, 'Gemini-VIP');
  };

  const canUseGroqFirst = groqReady && !hasImage && (!mediaBuffer || (hasAudio && Boolean(effectiveText)));

  if (canUseGroqFirst) {
    try {
      const res = await tryGroqVip(false);
      return { ...res, transcript: hasAudio ? effectiveText : undefined };
    } catch (err) {
      console.warn('[VIP AI] Groq error, falling back to Gemini:', err?.message || err);
      if (geminiReady) {
        const res = await tryGeminiVip(true);
        return { ...res, transcript: hasAudio ? effectiveText : undefined };
      }
    }
  } else if (geminiReady) {
    try {
      const res = await tryGeminiVip(false);
      return { ...res, transcript: hasAudio ? effectiveText : undefined };
    } catch (err) {
      console.warn('[VIP AI] Gemini error, falling back to Groq:', err?.message || err);
      if (groqReady && (!mediaBuffer || hasImage || (hasAudio && Boolean(effectiveText)))) {
        const res = await tryGroqVip(true);
        return { ...res, transcript: hasAudio ? effectiveText : undefined };
      }
    }
  } else if (groqReady && (!mediaBuffer || hasImage || (hasAudio && Boolean(effectiveText)))) {
    try {
      const res = await tryGroqVip(false);
      return { ...res, transcript: hasAudio ? effectiveText : undefined };
    } catch (err) {
      console.warn('[VIP AI] Groq-only error:', err?.message || err);
    }
  }

  return {
    intent: 'VIP_CHAT',
    reply: 'Maaf ya, layanan AI sedang sibuk sebentar. Coba kirim lagi sebentar lagi, atau ketik /help untuk melihat perintah cepat!',
    payload: {},
  };
}
