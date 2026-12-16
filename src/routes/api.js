import crypto from 'node:crypto';
import express from 'express';
import fs from 'node:fs';
import multer from 'multer';
import os from 'node:os';
import path from 'node:path';
import {
  ALLOWED_CATEGORIES,
  INCOME_CATEGORIES,
  PROJECT_ROOT,
  aiLogRepo,
  auditRepo,
  budgetRepo,
  catatanRepo,
  closeUserDb,
  contactRepo,
  createConsistentBackup,
  focusRepo,
  getActiveDbPath,
  getActiveUploadsDir,
  getCalendarFeedToken,
  getDatabaseStats,
  globalSearch,
  habitRepo,
  jadwalRepo,
  memoriRepo,
  outboundAlarmRepo,
  outboundPendingRepo,
  pengeluaranRepo,
  presensiPendingRepo,
  pushRepo,
  reminderRepo,
  resolveUploadPath,
  settingsRepo,
  tugasRepo,
  vaultRepo,
  wishlistRepo,
} from '../config/db.js';
import {
  checkUserStorageQuota,
  getMaxUsersLimit,
  inviteRepo,
  isInviteCodeRequired,
  sessionRepo,
  userRepo,
} from '../config/masterDb.js';
import { getCurrentUserId, runWithUserContext } from '../config/userContext.js';
import { verifyPassword } from '../services/crypto.js';
import { recordAccessEvent } from '../services/audit.js';
import {
  checkRateLimit,
  clearRateLimit,
  formatRetryWait,
  getClientIp,
  recordRateLimitHit,
} from '../services/rateLimit.js';
import { checkBudgetThresholds } from '../services/budget.js';
import { generateCalendarIcs } from '../services/calendar.js';
import { emitDataChange, onDataChange } from '../services/events.js';
import {
  PRIMARY_GEMINI_MODEL,
  generateAiImage,
  generateMonthlyPartnerRecap,
  generatePartnerIdeas,
  generatePartnerRecommendation,
  getActiveModelName,
  isGeminiApiConfigured,
  isGeminiConfigured,
  isGroqConfigured,
  testAiEngines,
} from '../services/gemini.js';
import {
  isWebPushConfigured,
  sendDualNotification,
  sendRingTestNotification,
  sendWhatsAppImageToTarget,
} from '../services/notifier.js';
import {
  reloadScheduler,
  runMorningBriefing,
  runWeeklyBackup,
  triggerOutboundAlarmNow,
} from '../services/scheduler.js';
import {
  checkSharedVipPhoneConflict,
  getWhatsAppStatus,
  initWhatsApp,
  logoutWhatsApp,
  notifyAdminSharedWaRequest,
  notifyUserSharedWaApproved,
  stopWhatsAppSession,
} from '../services/whatsapp.js';
import { addMinutesWib, formatCountdown, getWibParts, shiftDateStr } from '../utils/time.js';

const router = express.Router();

/* ==================== MULTI-USER AUTH & OPTIONAL WEB_PIN ==================== */
function getConfiguredPin() {
  return String(process.env.WEB_PIN || '').trim();
}

function derivePinToken(pin) {
  return crypto.createHash('sha256').update(`assistant-pin::${pin}`).digest('hex');
}

function safeEqual(a, b) {
  const bufA = Buffer.from(String(a));
  const bufB = Buffer.from(String(b));
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

function parseCookies(cookieHeader = '') {
  const result = {};
  for (const part of String(cookieHeader).split(';')) {
    const idx = part.indexOf('=');
    if (idx === -1) continue;
    const key = part.slice(0, idx).trim();
    const val = decodeURIComponent(part.slice(idx + 1).trim());
    if (key) result[key] = val;
  }
  return result;
}

function resolveRequestAuth(req) {
  const cookies = parseCookies(req.headers.cookie);

  // 1. Multi-user session cookie (preferred)
  if (cookies.assistant_session) {
    const sess = sessionRepo.findValidByToken(cookies.assistant_session);
    if (sess) {
      return {
        authorized: true,
        via: 'session',
        user: {
          id: sess.user_id,
          username: sess.username,
          display_name: sess.display_name,
          role: sess.role,
        },
      };
    }
  }

  // 2. Admin WEB_PIN header or legacy PIN cookie -> User #1 (Admin)
  const pin = getConfiguredPin();
  const adminUser = userRepo.getById(1) || { id: 1, username: 'admin', display_name: 'Pemilik Utama', role: 'ADMIN' };
  const safeAdmin = {
    id: adminUser.id,
    username: adminUser.username,
    display_name: adminUser.display_name,
    role: adminUser.role,
  };

  if (pin) {
    const headerPin = req.headers['x-web-pin'];
    if (headerPin !== undefined && String(headerPin).trim() !== '') {
      const clientIp = getClientIp(req);
      const rl = checkRateLimit('pin', clientIp);
      if (!rl.allowed) {
        return { authorized: false, via: null, user: null, rateLimited: rl };
      }
      if (safeEqual(headerPin, pin)) {
        clearRateLimit('pin', clientIp);
        return { authorized: true, via: 'pin', user: safeAdmin };
      }
      recordRateLimitHit('pin', clientIp);
      return { authorized: false, via: null, user: null, invalidHeaderPin: true };
    }
    const expectedToken = derivePinToken(pin);
    if (cookies.assistant_auth && safeEqual(cookies.assistant_auth, expectedToken)) {
      return { authorized: true, via: 'pin', user: safeAdmin };
    }
    return { authorized: false, via: null, user: null };
  }

  // 3. When no WEB_PIN is configured and only Admin exists (local dev / tests) -> auto-authorize Admin #1
  if (userRepo.countAll() <= 1) {
    return { authorized: true, via: 'open', user: safeAdmin };
  }

  return { authorized: false, via: null, user: null };
}

export function isRequestAuthorized(req) {
  return resolveRequestAuth(req).authorized;
}

export function requirePinMiddleware(req, res, next) {
  const auth = resolveRequestAuth(req);
  if (auth.rateLimited) {
    res.setHeader('Retry-After', String(auth.rateLimited.retryAfterSec));
    return res.status(429).json({
      error: `Terlalu banyak percobaan PIN salah. Coba lagi dalam ${formatRetryWait(auth.rateLimited.retryAfterSec)}.`,
      retryAfterSec: auth.rateLimited.retryAfterSec,
    });
  }
  if (auth.authorized && auth.user) {
    req.user = auth.user;
    return runWithUserContext(auth.user.id, () => next());
  }
  if (auth.invalidHeaderPin) {
    runWithUserContext(1, () => recordAccessEvent(req, 'PIN_SALAH', { notifyOnFail: true }));
  } else {
    runWithUserContext(1, () => recordAccessEvent(req, 'AKSES_DITOLAK'));
  }
  return res.status(401).json({ error: 'Login atau PIN diperlukan untuk mengakses dashboard.' });
}

function isAdminUser(req) {
  return Boolean(req.user && req.user.role === 'ADMIN');
}

function requireAdminMiddleware(req, res, next) {
  if (!isAdminUser(req)) {
    return res.status(403).json({ error: 'Akses khusus Admin.' });
  }
  return next();
}

function appendSessionCookie(res, token) {
  res.setHeader(
    'Set-Cookie',
    `assistant_session=${encodeURIComponent(token)}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${60 * 60 * 24 * 30}`
  );
}

// Public auth endpoints
router.get('/auth/status', (req, res) => {
  const pin = getConfiguredPin();
  const authRequired = Boolean(pin) || userRepo.countAll() > 1;
  const auth = resolveRequestAuth(req);
  res.json({
    required: authRequired,
    authenticated: auth.authorized,
    guestMode: Boolean(authRequired && !auth.authorized),
    pinEnabled: Boolean(pin),
    inviteRequired: isInviteCodeRequired(),
    maxUsers: getMaxUsersLimit(),
    user: auth.user,
  });
});

// Admin quick PIN login (backward-compatible, brute-force rate-limited)
router.post('/auth/verify', (req, res) => {
  const pin = getConfiguredPin();
  const adminUser = userRepo.getById(1);
  if (!pin) {
    return res.json({
      authenticated: true,
      user: adminUser ? { id: adminUser.id, username: adminUser.username, display_name: adminUser.display_name, role: adminUser.role } : null,
    });
  }
  const clientIp = getClientIp(req);
  const rl = checkRateLimit('pin', clientIp);
  if (!rl.allowed) {
    res.setHeader('Retry-After', String(rl.retryAfterSec));
    return res.status(429).json({
      error: `Terlalu banyak percobaan PIN salah. Coba lagi dalam ${formatRetryWait(rl.retryAfterSec)}.`,
      retryAfterSec: rl.retryAfterSec,
    });
  }
  const submitted = String(req.body?.pin || '').trim();
  if (!submitted || !safeEqual(submitted, pin)) {
    const hit = recordRateLimitHit('pin', clientIp);
    runWithUserContext(1, () => recordAccessEvent(req, 'PIN_SALAH', { notifyOnFail: true }));
    const suffix =
      hit.remaining > 0
        ? ` (sisa ${hit.remaining} percobaan)`
        : ` Akses PIN dibatasi sementara selama ${formatRetryWait(hit.retryAfterSec)}.`;
    return res.status(401).json({ error: `PIN salah. Silakan coba lagi.${suffix}` });
  }
  clearRateLimit('pin', clientIp);
  const token = derivePinToken(pin);
  const sess = sessionRepo.create(1, { ip: req.ip, userAgent: req.headers['user-agent'] });
  res.setHeader('Set-Cookie', [
    `assistant_auth=${encodeURIComponent(token)}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${60 * 60 * 24 * 30}`,
    `assistant_session=${encodeURIComponent(sess.token)}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${60 * 60 * 24 * 30}`,
  ]);
  runWithUserContext(1, () => recordAccessEvent(req, 'LOGIN_BERHASIL'));
  return res.json({
    authenticated: true,
    user: adminUser ? { id: adminUser.id, username: adminUser.username, display_name: adminUser.display_name, role: adminUser.role } : null,
  });
});

// Multi-user Username + Password login (brute-force rate-limited)
router.post('/auth/login', (req, res) => {
  const clientIp = getClientIp(req);
  const rl = checkRateLimit('login', clientIp);
  if (!rl.allowed) {
    res.setHeader('Retry-After', String(rl.retryAfterSec));
    return res.status(429).json({
      error: `Terlalu banyak percobaan login gagal. Coba lagi dalam ${formatRetryWait(rl.retryAfterSec)}.`,
      retryAfterSec: rl.retryAfterSec,
    });
  }
  const username = String(req.body?.username || '').trim();
  const password = String(req.body?.password || '');
  if (!username || !password) {
    return res.status(400).json({ error: 'Username dan password wajib diisi.' });
  }
  const user = userRepo.authenticate(username, password);
  if (!user) {
    const hit = recordRateLimitHit('login', clientIp);
    const suffix =
      hit.remaining > 0
        ? ` (sisa ${hit.remaining} percobaan)`
        : ` Login dibatasi sementara selama ${formatRetryWait(hit.retryAfterSec)}.`;
    return res.status(401).json({ error: `Username atau password salah (atau akun dinonaktifkan).${suffix}` });
  }
  clearRateLimit('login', clientIp);
  const sess = sessionRepo.create(user.id, { ip: req.ip, userAgent: req.headers['user-agent'] });
  appendSessionCookie(res, sess.token);
  runWithUserContext(user.id, () => recordAccessEvent(req, 'LOGIN_BERHASIL'));
  return res.json({
    authenticated: true,
    user: { id: user.id, username: user.username, display_name: user.display_name, role: user.role },
  });
});

// Multi-user Registration (with Invite Code when REQUIRE_INVITE_CODE=true, rate-limited)
router.post('/auth/register', (req, res) => {
  const clientIp = getClientIp(req);
  const rl = checkRateLimit('register', clientIp);
  if (!rl.allowed) {
    res.setHeader('Retry-After', String(rl.retryAfterSec));
    return res.status(429).json({
      error: `Terlalu banyak percobaan pendaftaran. Coba lagi dalam ${formatRetryWait(rl.retryAfterSec)}.`,
      retryAfterSec: rl.retryAfterSec,
    });
  }
  recordRateLimitHit('register', clientIp);
  try {
    const requestSharedWa = Boolean(req.body?.request_shared_wa ?? req.body?.requestSharedWa);
    const created = userRepo.register({
      username: req.body?.username,
      displayName: req.body?.display_name || req.body?.displayName,
      password: req.body?.password,
      nomorUtama: req.body?.nomor_utama || req.body?.nomorUtama || '',
      inviteCode: req.body?.invite_code || req.body?.inviteCode || '',
      requestSharedWa,
    });
    const sess = sessionRepo.create(created.id, { ip: req.ip, userAgent: req.headers['user-agent'] });
    appendSessionCookie(res, sess.token);
    if (created.wa_mode === 'SHARED_PENDING') {
      emitDataChange('status', 'api', { userId: 1 });
      notifyAdminSharedWaRequest(created).catch(() => {});
    }
    return res.status(201).json({
      authenticated: true,
      user: {
        id: created.id,
        username: created.username,
        display_name: created.display_name,
        role: created.role,
        wa_mode: created.wa_mode || 'OWN',
      },
    });
  } catch (err) {
    return res.status(400).json({ error: err.message });
  }
});

router.post('/auth/logout', (req, res) => {
  const cookies = parseCookies(req.headers.cookie);
  const auth = resolveRequestAuth(req);
  if (cookies.assistant_session) {
    sessionRepo.revokeByToken(cookies.assistant_session);
  }
  if (auth.user) {
    runWithUserContext(auth.user.id, () => recordAccessEvent(req, 'LOGOUT'));
  }
  res.setHeader('Set-Cookie', [
    'assistant_auth=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0',
    'assistant_session=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0',
  ]);
  res.json({ ok: true });
});

/* ==================== FITUR 4: PUBLIC / TOKEN-GATED ICS CALENDAR FEED (MULTI-USER) ==================== */
router.get('/calendar.ics', (req, res) => {
  const pin = getConfiguredPin();
  const suppliedToken = String(req.query.token || '').trim();
  const auth = resolveRequestAuth(req);

  let targetUserId = null;
  if (suppliedToken) {
    for (const u of userRepo.listActive()) {
      const tok = runWithUserContext(u.id, () => getCalendarFeedToken());
      if (tok && safeEqual(suppliedToken, tok)) {
        targetUserId = u.id;
        break;
      }
    }
  } else if (auth.authorized && auth.user) {
    targetUserId = auth.user.id;
  } else if (!pin && userRepo.countAll() <= 1) {
    targetUserId = 1;
  }

  if (!targetUserId) {
    return res.status(401).json({ error: 'Token kalender (.ics) tidak valid.' });
  }

  const icsBody = runWithUserContext(targetUserId, () => {
    const schedules = jadwalRepo.list({ aktif: 1 });
    const tasks = tugasRepo.list({ selesai: 0 });
    return generateCalendarIcs({ schedules, tasks });
  });

  res.setHeader('Content-Type', 'text/calendar; charset=utf-8');
  res.setHeader('Content-Disposition', 'inline; filename="personal-assistant.ics"');
  res.setHeader('Cache-Control', 'no-cache, max-age=0');
  return res.send(icsBody);
});

// Protect all remaining /api/* routes & inject AsyncLocalStorage user context
router.use(requirePinMiddleware);

/* ==================== MULTER STORAGE (PER-USER ISOLATED + QUOTA) ==================== */
function makeStorage(subDir) {
  return multer.diskStorage({
    destination: (req, _file, cb) => {
      const uid = req.user?.id || getCurrentUserId() || 1;
      const quota = checkUserStorageQuota(uid, Number(req.headers['content-length']) || 0);
      if (!quota.allowed) {
        return cb(new Error(`Kuota penyimpanan akun penuh (maks ${quota.limitMb} MB). Hapus file lama terlebih dahulu.`));
      }
      return cb(null, getActiveUploadsDir(subDir, uid));
    },
    filename: (_req, file, cb) => {
      const ext = path.extname(file.originalname || '').toLowerCase().replace(/[^a-z0-9.]/g, '');
      const base = path
        .basename(file.originalname || 'file', path.extname(file.originalname || ''))
        .replace(/[^a-zA-Z0-9_-]+/g, '_')
        .slice(0, 48);
      cb(null, `${Date.now()}-${base || 'upload'}${ext}`);
    },
  });
}

const SAFE_RASTER_IMAGE_MIMES = new Set([
  'image/jpeg',
  'image/jpg',
  'image/png',
  'image/webp',
  'image/gif',
  'image/bmp',
  'image/avif',
]);
const SAFE_RASTER_IMAGE_EXTS = new Set(['.jpg', '.jpeg', '.png', '.webp', '.gif', '.bmp', '.avif']);

function isSafeRasterImage(file) {
  const mime = String(file?.mimetype || '').toLowerCase();
  const ext = path.extname(file?.originalname || '').toLowerCase();
  if (!SAFE_RASTER_IMAGE_MIMES.has(mime)) return false;
  if (ext && !SAFE_RASTER_IMAGE_EXTS.has(ext)) return false;
  return true;
}

const uploadMemori = multer({
  storage: makeStorage('memori'),
  limits: { fileSize: 15 * 1024 * 1024 },
  fileFilter: (_req, file, cb) => {
    if (isSafeRasterImage(file)) {
      cb(null, true);
    } else {
      cb(new Error('Hanya file gambar raster (JPG, PNG, WEBP, GIF) yang diperbolehkan untuk foto memori.'));
    }
  },
});

const uploadVault = multer({
  storage: makeStorage('vault'),
  limits: { fileSize: 25 * 1024 * 1024 },
});

const uploadOutbound = multer({
  storage: makeStorage('outbound'),
  limits: { fileSize: 15 * 1024 * 1024 },
  fileFilter: (_req, file, cb) => {
    if (isSafeRasterImage(file)) {
      cb(null, true);
    } else {
      cb(new Error('Hanya file gambar raster (JPG, PNG, WEBP, GIF) yang diperbolehkan untuk lampiran alarm.'));
    }
  },
});

const uploadContactPhoto = multer({
  storage: makeStorage('contacts'),
  limits: { fileSize: 10 * 1024 * 1024 },
  fileFilter: (_req, file, cb) => {
    if (isSafeRasterImage(file)) {
      cb(null, true);
    } else {
      cb(new Error('Hanya file gambar raster (JPG, PNG, WEBP, GIF) yang diperbolehkan untuk foto profil kontak.'));
    }
  },
});

function optionalOutboundImageUpload(req, res, next) {
  if (req.is('multipart/form-data')) {
    return uploadOutbound.single('media')(req, res, next);
  }
  return next();
}

function optionalContactPhotoUpload(req, res, next) {
  if (req.is('multipart/form-data')) {
    return uploadContactPhoto.fields([
      { name: 'foto', maxCount: 1 },
      { name: 'media', maxCount: 1 },
    ])(req, res, next);
  }
  return next();
}

function getUploadedContactPhotoPath(req) {
  const file = req.file || req.files?.foto?.[0] || req.files?.media?.[0];
  return file ? `uploads/contacts/${file.filename}` : null;
}

/* ==================== STATUS & OVERVIEW ==================== */
router.get('/status', (req, res) => {
  const now = new Date();
  const parts = getWibParts(now);
  const ownerAdmin = isAdminUser(req);
  const rawStats = getDatabaseStats();
  const stats = ownerAdmin
    ? rawStats
    : {
        ...rawStats,
        memori_pacar: 0,
        momen_wishlist: 0,
        contacts: 0,
        total_records:
          rawStats.jadwal + rawStats.tugas + rawStats.vault + rawStats.catatan_kuliah + rawStats.pengeluaran,
      };
  const todaySchedules = jadwalRepo.getTodaySchedules(parts.hari, parts.dateStr);
  const activeTasks = tugasRepo.list({ selesai: 0 }).map((t) => ({
    ...t,
    countdown: formatCountdown(t.deadline, now),
  }));
  const upcomingMoments = ownerAdmin ? wishlistRepo.getUpcomingMoments(30, now) : [];
  const todayExpense = pengeluaranRepo.getSummary({
    tanggal_mulai: parts.dateStr,
    tanggal_akhir: parts.dateStr,
  });
  const monthExpense = pengeluaranRepo.getSummary({ month: parts.monthStr });
  const allTimeFinance = pengeluaranRepo.getAllTimeTotals();

  res.json({
    whatsapp: getWhatsAppStatus(),
    geminiConfigured: isGeminiConfigured(),
    geminiModel: getActiveModelName(),
    webPushConfigured: isWebPushConfigured(),
    pinEnabled: Boolean(getConfiguredPin()),
    notificationSettings: settingsRepo.getNotificationSettings(),
    serverTime: parts,
    stats,
    overview: {
      todaySchedules,
      pendingPresensi: presensiPendingRepo.listActive(),
      outboundPending: outboundPendingRepo.listActive(),
      urgentTasks: activeTasks.slice(0, 5),
      upcomingMoments: upcomingMoments.slice(0, 5),
      todayExpenseTotal: todayExpense.totalExpense,
      monthExpenseTotal: monthExpense.totalExpense,
      todayIncomeTotal: todayExpense.totalIncome,
      monthIncomeTotal: monthExpense.totalIncome,
      monthBalance: monthExpense.balance,
      totalBalance: allTimeFinance.balance,
      allTimeIncomeTotal: allTimeFinance.totalIncome,
      allTimeExpenseTotal: allTimeFinance.totalExpense,
      allTimeTransactionCount: allTimeFinance.count,
    },
  });
});

/* ==================== REAL-TIME SSE EVENTS ==================== */
router.get('/events', (req, res) => {
  res.setHeader('Content-Type', 'text/event-stream');
  res.setHeader('Cache-Control', 'no-cache, no-transform');
  res.setHeader('Connection', 'keep-alive');
  res.flushHeaders?.();

  const uid = req.user?.id || getCurrentUserId() || 1;
  res.write(`event: connected\ndata: ${JSON.stringify({ ok: true, userId: uid })}\n\n`);

  const unsubscribe = onDataChange((payload) => {
    if (Number(payload?.userId || 1) !== uid) return;
    res.write(`event: data-updated\ndata: ${JSON.stringify(payload)}\n\n`);
  });

  const keepAlive = setInterval(() => {
    res.write(': ping\n\n');
  }, 25000);

  req.on('close', () => {
    clearInterval(keepAlive);
    unsubscribe();
  });
});

/* ==================== NOTIFICATION SETTINGS ==================== */
router.get('/settings/notifications', (_req, res) => {
  res.json(settingsRepo.getNotificationSettings());
});

router.put('/settings/notifications', (req, res) => {
  try {
    const updated = settingsRepo.updateNotificationSettings(req.body || {});
    reloadScheduler();
    emitDataChange('settings', 'api');
    res.json(updated);
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

/* ==================== WHATSAPP CONTROLS (PER-USER MULTI-SESSION) ==================== */
router.post('/whatsapp/logout', async (req, res) => {
  const uid = req.user?.id || getCurrentUserId();
  const mode = userRepo.getWaMode(uid);
  if (uid > 1 && (mode === 'SHARED_APPROVED' || mode === 'SHARED_PENDING')) {
    return res.status(400).json({
      error: 'Akun ini menggunakan Bot WA Utama Admin. Untuk memakai WA sendiri, klik "Pindah ke WA Sendiri" di Pengaturan Akun.',
    });
  }
  await logoutWhatsApp(uid);
  return res.json({ ok: true, message: 'Sesi WhatsApp dihapus, memuat ulang QR Code...' });
});

router.post('/whatsapp/reconnect', async (req, res) => {
  const uid = req.user?.id || getCurrentUserId();
  const mode = userRepo.getWaMode(uid);
  if (uid > 1 && (mode === 'SHARED_APPROVED' || mode === 'SHARED_PENDING')) {
    return res.status(400).json({
      error:
        mode === 'SHARED_PENDING'
          ? 'Permintaan Bot WA Utama masih menunggu persetujuan Admin.'
          : 'Akun ini sudah terhubung via Bot WA Utama Admin (tidak perlu scan QR sendiri).',
    });
  }
  initWhatsApp({ userId: uid, resetBackoff: true }).catch(() => {});
  return res.json({ ok: true, message: 'Mencoba menghubungkan ulang WhatsApp...' });
});

/* ==================== ACCOUNT PROFILE & BYOK API KEYS ==================== */
router.get('/account/profile', (req, res) => {
  const profile = userRepo.getMaskedProfile(req.user?.id || getCurrentUserId());
  if (!profile) return res.status(404).json({ error: 'Profil akun tidak ditemukan.' });
  return res.json(profile);
});

router.put('/account/profile', (req, res) => {
  try {
    const uid = req.user?.id || getCurrentUserId();
    const body = req.body || {};
    const prevMode = userRepo.getWaMode(uid);
    if (body.new_password) {
      const existing = userRepo.getById(uid);
      if (existing?.password_hash) {
        if (!body.current_password || !verifyPassword(body.current_password, existing.password_hash)) {
          return res.status(400).json({ error: 'Password saat ini salah.' });
        }
      }
    }
    const updated = userRepo.updateProfile(uid, body);
    emitDataChange('status', 'api', { userId: uid });
    if (uid > 1 && prevMode === 'SHARED_APPROVED' && updated.wa_mode === 'SHARED_PENDING') {
      emitDataChange('status', 'api', { userId: 1 });
      notifyAdminSharedWaRequest(updated).catch(() => {});
    }
    return res.json(updated);
  } catch (err) {
    return res.status(400).json({ error: err.message });
  }
});

router.post('/account/shared-wa/request', async (req, res) => {
  try {
    const uid = req.user?.id || getCurrentUserId();
    if (uid === 1) {
      return res.status(400).json({ error: 'Akun Admin utama sudah menggunakan Bot WA Utama.' });
    }
    if (req.body?.nomor_utama !== undefined && String(req.body.nomor_utama).trim()) {
      userRepo.updateProfile(uid, { nomor_utama: req.body.nomor_utama });
    }
    const updated = userRepo.requestSharedWa(uid);
    await stopWhatsAppSession(uid, { clearAuth: false });
    emitDataChange('status', 'api', { userId: uid });
    emitDataChange('status', 'api', { userId: 1 });
    if (updated.wa_mode === 'SHARED_PENDING') {
      notifyAdminSharedWaRequest(updated).catch(() => {});
    }
    return res.json(updated);
  } catch (err) {
    return res.status(400).json({ error: err.message });
  }
});

router.post('/account/shared-wa/own', (req, res) => {
  try {
    const uid = req.user?.id || getCurrentUserId();
    const updated = userRepo.switchToOwnWa(uid);
    emitDataChange('status', 'api', { userId: uid });
    return res.json(updated);
  } catch (err) {
    return res.status(400).json({ error: err.message });
  }
});

/* ==================== ADMIN PANEL (INVITE CODES & USER MANAGEMENT) ==================== */
router.get('/admin/overview', requireAdminMiddleware, (_req, res) => {
  const users = userRepo.list().map((u) => {
    const profile = userRepo.getMaskedProfile(u.id);
    const wa = getWhatsAppStatus(u.id);
    return {
      ...profile,
      whatsappStatus: wa.status,
      whatsappPhone: wa.connectedPhone,
    };
  });
  return res.json({
    users,
    invites: inviteRepo.list(),
    maxUsers: getMaxUsersLimit(),
    inviteRequired: isInviteCodeRequired(),
  });
});

router.post('/admin/invites', requireAdminMiddleware, (req, res) => {
  try {
    const created = inviteRepo.create({
      label: req.body?.label || '',
      maxUses: req.body?.max_uses ?? req.body?.maxUses ?? 1,
      createdBy: req.user.id,
    });
    return res.status(201).json(created);
  } catch (err) {
    return res.status(400).json({ error: err.message });
  }
});

router.delete('/admin/invites/:id', requireAdminMiddleware, (req, res) => {
  const deleted = inviteRepo.remove(req.params.id);
  if (!deleted) return res.status(404).json({ error: 'Kode undangan tidak ditemukan.' });
  return res.json({ ok: true });
});

router.patch('/admin/users/:id', requireAdminMiddleware, async (req, res) => {
  try {
    const targetId = Number(req.params.id);
    if (req.body?.is_active !== undefined) {
      const active = Boolean(req.body.is_active);
      userRepo.setActive(targetId, active);
      if (!active) {
        await stopWhatsAppSession(targetId, { clearAuth: false });
      }
    }
    if (req.body?.max_storage_mb !== undefined) {
      userRepo.updateProfile(targetId, { max_storage_mb: req.body.max_storage_mb });
    }
    if (req.body?.wa_mode !== undefined) {
      const prevMode = userRepo.getWaMode(targetId);
      const updatedProfile = userRepo.setWaModeByAdmin(targetId, req.body.wa_mode);
      if (updatedProfile.wa_mode === 'SHARED_APPROVED') {
        await stopWhatsAppSession(targetId, { clearAuth: false });
        if (prevMode !== 'SHARED_APPROVED') {
          notifyUserSharedWaApproved(updatedProfile).catch(() => {});
        }
      }
      emitDataChange('status', 'api', { userId: targetId });
    }
    return res.json(userRepo.getMaskedProfile(targetId));
  } catch (err) {
    return res.status(400).json({ error: err.message });
  }
});

router.delete('/admin/users/:id', requireAdminMiddleware, async (req, res) => {
  try {
    const targetId = Number(req.params.id);
    await stopWhatsAppSession(targetId, { clearAuth: true });
    closeUserDb(targetId);
    const deleted = userRepo.removeUser(targetId);
    if (!deleted) return res.status(404).json({ error: 'Akun tidak ditemukan.' });
    return res.json({ ok: true });
  } catch (err) {
    return res.status(400).json({ error: err.message });
  }
});

/* ==================== WEB PUSH ==================== */
router.get('/push/vapid-key', (_req, res) => {
  res.json({
    publicKey: (process.env.VAPID_PUBLIC_KEY || '').trim(),
    configured: isWebPushConfigured(),
  });
});

router.post('/push/subscribe', (req, res) => {
  try {
    const subscription = req.body;
    const saved = pushRepo.upsert(subscription);
    res.status(201).json({ ok: true, id: saved.id });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

/* ==================== ACTIONS (TEST / BRIEFING / BACKUP) ==================== */
router.post('/actions/test-notification', async (_req, res) => {
  const parts = getWibParts();
  const result = await sendDualNotification(
    '🔔 Test Notifikasi Personal Assistant',
    `Dual-Channel Notification aktif pada ${parts.display}!`,
    '/',
    { recordForSnooze: true, activityName: 'Test Pengingat' }
  );
  res.json({ ok: true, result });
});

router.post('/actions/test-ring', async (req, res) => {
  const uid = req.user?.id || getCurrentUserId() || 1;
  const delaySec = Math.max(0, Math.min(30, Math.round(Number(req.body?.delaySeconds) || 0)));
  if (delaySec > 0) {
    const timer = setTimeout(() => {
      runWithUserContext(uid, () => sendRingTestNotification('Test Dering Keras HP (ntfy)')).catch(() => {});
    }, delaySec * 1000);
    timer.unref?.();
    return res.json({ ok: true, delayedSeconds: delaySec });
  }
  const result = await sendRingTestNotification('Test Dering Keras HP (ntfy)');
  return res.json({ ok: true, delayedSeconds: 0, result });
});

router.post('/actions/morning-briefing', async (_req, res) => {
  const result = await runMorningBriefing();
  res.json({ ok: true, result });
});

router.post('/actions/backup-wa', async (_req, res) => {
  try {
    const result = await runWeeklyBackup();
    res.json({ ok: true, result });
  } catch (err) {
    res.status(503).json({ error: err.message });
  }
});

router.get('/actions/backup-download', async (_req, res) => {
  const parts = getWibParts();
  const fileName = `assistant-backup-${parts.dateStr}.db`;
  const tempPath = path.join(os.tmpdir(), `dl-backup-${Date.now()}.db`);
  try {
    await createConsistentBackup(tempPath);
    res.download(tempPath, fileName, () => {
      if (fs.existsSync(tempPath)) {
        try {
          fs.unlinkSync(tempPath);
        } catch {
          // ignore
        }
      }
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

/* ==================== MODUL 1: JADWAL ==================== */
router.get('/jadwal/pending', (_req, res) => {
  res.json(presensiPendingRepo.listActive());
});

router.post('/jadwal/pending/ack', (req, res) => {
  const nowStr = getWibParts().dateTimeStr;
  const targetId = req.body?.id;
  if (targetId) {
    const acked = presensiPendingRepo.acknowledgeById(targetId, nowStr);
    if (!acked) return res.status(404).json({ error: 'Pengingat presensi aktif tidak ditemukan.' });
    emitDataChange('jadwal', 'api');
    return res.json({ ok: true, acknowledged: [acked] });
  }
  const ackedAll = presensiPendingRepo.acknowledgeAll(nowStr);
  emitDataChange('jadwal', 'api');
  return res.json({ ok: true, acknowledged: ackedAll });
});

router.get('/jadwal', (req, res) => {
  const data = jadwalRepo.list({
    aktif: req.query.aktif,
    is_rutin: req.query.is_rutin,
  });
  res.json(data);
});

router.post('/jadwal', (req, res) => {
  try {
    const created = jadwalRepo.create(req.body || {});
    res.status(201).json(created);
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

function handleJadwalUpdate(req, res) {
  try {
    const existing = jadwalRepo.getById(req.params.id);
    if (!existing) return res.status(404).json({ error: 'Jadwal tidak ditemukan.' });
    const updated = jadwalRepo.update(req.params.id, req.body || {});
    if (!updated) return res.status(404).json({ error: 'Jadwal tidak ditemukan.' });
    const scheduleChanged =
      existing.jam !== updated.jam ||
      existing.hari !== updated.hari ||
      existing.tanggal !== updated.tanggal ||
      Number(existing.is_rutin) !== Number(updated.is_rutin) ||
      Number(updated.aktif) === 0;
    if (scheduleChanged) {
      presensiPendingRepo.acknowledgeByJadwalId(existing.id, getWibParts().dateTimeStr);
    }
    emitDataChange('jadwal', 'api');
    return res.json(updated);
  } catch (err) {
    return res.status(400).json({ error: err.message });
  }
}

router.put('/jadwal/:id', handleJadwalUpdate);

router.patch('/jadwal/:id', handleJadwalUpdate);

router.delete('/jadwal/:id', (req, res) => {
  const existing = jadwalRepo.getById(req.params.id);
  if (!existing) return res.status(404).json({ error: 'Jadwal tidak ditemukan.' });
  const stoppedPending = presensiPendingRepo.acknowledgeByJadwalId(existing.id, getWibParts().dateTimeStr).length;
  jadwalRepo.remove(existing.id);
  emitDataChange('jadwal', 'api');
  return res.json({ ok: true, stoppedPending });
});

/* ==================== MODUL 2: TUGAS ==================== */
router.get('/tugas', (req, res) => {
  const now = new Date();
  const rows = tugasRepo.list({ selesai: req.query.selesai }).map((t) => ({
    ...t,
    countdown: formatCountdown(t.deadline, now),
  }));
  res.json(rows);
});

router.post('/tugas', (req, res) => {
  try {
    const created = tugasRepo.create(req.body || {});
    res.status(201).json({ ...created, countdown: formatCountdown(created.deadline) });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

router.patch('/tugas/:id', (req, res) => {
  try {
    const updated = tugasRepo.update(req.params.id, req.body || {});
    if (!updated) return res.status(404).json({ error: 'Tugas tidak ditemukan.' });
    return res.json({ ...updated, countdown: formatCountdown(updated.deadline) });
  } catch (err) {
    return res.status(400).json({ error: err.message });
  }
});

router.put('/tugas/:id', (req, res) => {
  try {
    const updated = tugasRepo.update(req.params.id, req.body || {});
    if (!updated) return res.status(404).json({ error: 'Tugas tidak ditemukan.' });
    return res.json({ ...updated, countdown: formatCountdown(updated.deadline) });
  } catch (err) {
    return res.status(400).json({ error: err.message });
  }
});

router.delete('/tugas/:id', (req, res) => {
  const deleted = tugasRepo.remove(req.params.id);
  if (!deleted) return res.status(404).json({ error: 'Tugas tidak ditemukan.' });
  return res.json({ ok: true });
});

/* ==================== MODUL 3A: MEMORI PACAR (OWNER/ADMIN ONLY) ==================== */
router.get('/memori', requireAdminMiddleware, (req, res) => {
  const rows = memoriRepo.list({
    tanggal: req.query.tanggal,
    tanggal_mulai: req.query.tanggal_mulai,
    tanggal_akhir: req.query.tanggal_akhir,
    q: req.query.q || req.query.keyword,
    limit: req.query.limit ? Number(req.query.limit) : 100,
  });
  res.json(rows);
});

router.post('/memori', requireAdminMiddleware, uploadMemori.single('media'), (req, res) => {
  try {
    const mediaPath = req.file ? `uploads/memori/${req.file.filename}` : null;
    const created = memoriRepo.create({
      tanggal: req.body?.tanggal,
      hari: req.body?.hari,
      isi: req.body?.isi,
      deskripsi: req.body?.deskripsi || '',
      media_path: mediaPath,
    });
    emitDataChange('memori', 'api');
    res.status(201).json(created);
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

function handleMemoriUpdate(req, res) {
  try {
    const patch = {
      tanggal: req.body?.tanggal,
      hari: req.body?.hari,
      isi: req.body?.isi,
      deskripsi: req.body?.deskripsi,
    };
    if (req.file) {
      patch.media_path = `uploads/memori/${req.file.filename}`;
    }
    const updated = memoriRepo.update(req.params.id, patch);
    if (!updated) return res.status(404).json({ error: 'Catatan memori tidak ditemukan.' });
    emitDataChange('memori', 'api');
    return res.json(updated);
  } catch (err) {
    return res.status(400).json({ error: err.message });
  }
}

router.put('/memori/:id', requireAdminMiddleware, uploadMemori.single('media'), handleMemoriUpdate);
router.patch('/memori/:id', requireAdminMiddleware, uploadMemori.single('media'), handleMemoriUpdate);

router.delete('/memori/:id', requireAdminMiddleware, (req, res) => {
  const deleted = memoriRepo.remove(req.params.id);
  if (!deleted) return res.status(404).json({ error: 'Catatan memori tidak ditemukan.' });
  emitDataChange('memori', 'api');
  return res.json({ ok: true });
});

/* ==================== MODUL 3B: WISHLIST & MOMEN (OWNER/ADMIN ONLY) ==================== */
router.get('/wishlist', requireAdminMiddleware, (req, res) => {
  res.json(wishlistRepo.list({ tipe: req.query.tipe }));
});

router.post('/wishlist', requireAdminMiddleware, (req, res) => {
  try {
    const created = wishlistRepo.create(req.body || {});
    emitDataChange('wishlist', 'api');
    res.status(201).json(created);
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

function handleWishlistUpdate(req, res) {
  try {
    const updated = wishlistRepo.update(req.params.id, req.body || {});
    if (!updated) return res.status(404).json({ error: 'Item tidak ditemukan.' });
    emitDataChange('wishlist', 'api');
    return res.json(updated);
  } catch (err) {
    return res.status(400).json({ error: err.message });
  }
}

router.patch('/wishlist/:id', requireAdminMiddleware, handleWishlistUpdate);
router.put('/wishlist/:id', requireAdminMiddleware, handleWishlistUpdate);

router.delete('/wishlist/:id', requireAdminMiddleware, (req, res) => {
  const deleted = wishlistRepo.remove(req.params.id);
  if (!deleted) return res.status(404).json({ error: 'Item tidak ditemukan.' });
  emitDataChange('wishlist', 'api');
  return res.json({ ok: true });
});

/* ==================== MODUL 5: QUICK VAULT ==================== */
const IMAGE_EXTS = new Set(['.jpg', '.jpeg', '.png', '.webp', '.gif']);
const TEXT_EXTS = new Set(['.txt', '.md', '.csv', '.json', '.js', '.ts', '.py', '.html', '.css', '.log', '.xml', '.sql']);
const AUDIO_EXTS = new Set(['.mp3', '.ogg', '.m4a', '.wav', '.opus']);

function enrichVaultItem(item) {
  if (!item) return item;
  if (item.tipe === 'FILE') {
    const absPath = resolveUploadPath(item.konten);
    const ext = path.extname(item.konten || '').toLowerCase();
    const extLabel = ext ? ext.slice(1).toUpperCase() : 'FILE';
    const fileName = path.basename(item.konten || 'file');

    let fileKind = 'DOC';
    if (IMAGE_EXTS.has(ext)) fileKind = 'IMAGE';
    else if (ext === '.pdf') fileKind = 'PDF';
    else if (TEXT_EXTS.has(ext)) fileKind = 'TEXT';
    else if (AUDIO_EXTS.has(ext)) fileKind = 'AUDIO';

    let fileSize = null;
    let previewSnippet = null;
    if (absPath && fs.existsSync(absPath)) {
      try {
        const stat = fs.statSync(absPath);
        fileSize = stat.size;
        if (fileKind === 'TEXT') {
          const fd = fs.openSync(absPath, 'r');
          try {
            const buf = Buffer.alloc(Math.min(stat.size, 600));
            const bytesRead = fs.readSync(fd, buf, 0, buf.length, 0);
            previewSnippet = buf.subarray(0, bytesRead).toString('utf8').replace(/\0/g, '').trim();
          } finally {
            fs.closeSync(fd);
          }
        }
      } catch {
        // ignore stat/read errors
      }
    }

    return {
      ...item,
      file_kind: fileKind,
      file_ext: extLabel,
      file_name: fileName,
      file_size: fileSize,
      preview_url: `/${String(item.konten || '').replace(/^\/+/, '')}`,
      preview_snippet: previewSnippet,
      domain: null,
    };
  }

  let domain = null;
  let fileKind = 'NOTE';
  try {
    const u = new URL(item.konten);
    if (u.protocol === 'http:' || u.protocol === 'https:') {
      domain = u.hostname.replace(/^www\./i, '');
      fileKind = 'URL';
    }
  } catch {
    // plain text note
  }

  return {
    ...item,
    file_kind: fileKind,
    file_ext: fileKind,
    file_name: null,
    file_size: null,
    preview_url: null,
    preview_snippet: null,
    domain,
  };
}

router.get('/vault', (req, res) => {
  const rows = vaultRepo.list({ tipe: req.query.tipe, q: req.query.q });
  res.json(rows.map(enrichVaultItem));
});

router.post('/vault', uploadVault.single('file'), (req, res) => {
  try {
    if (req.file) {
      const created = vaultRepo.create({
        kata_kunci: req.body?.kata_kunci || req.file.originalname,
        konten: `uploads/vault/${req.file.filename}`,
        tipe: 'FILE',
      });
      emitDataChange('vault', 'api');
      return res.status(201).json(enrichVaultItem(created));
    }

    const created = vaultRepo.create({
      kata_kunci: req.body?.kata_kunci,
      konten: req.body?.konten,
      tipe: 'LINK',
    });
    emitDataChange('vault', 'api');
    return res.status(201).json(enrichVaultItem(created));
  } catch (err) {
    return res.status(400).json({ error: err.message });
  }
});

router.get('/vault/:id/download', (req, res) => {
  const item = vaultRepo.getById(req.params.id);
  if (!item || item.tipe !== 'FILE') {
    return res.status(404).json({ error: 'File vault tidak ditemukan.' });
  }
  const absPath = resolveUploadPath(item.konten);
  const userVaultDir = path.resolve(getActiveUploadsDir('vault'));
  if (!absPath || !absPath.startsWith(userVaultDir) || !fs.existsSync(absPath)) {
    return res.status(404).json({ error: 'File fisik tidak tersedia di server.' });
  }
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Content-Security-Policy', "default-src 'none'; sandbox");
  return res.download(absPath, path.basename(absPath));
});

function handleVaultUpdate(req, res) {
  try {
    const updated = vaultRepo.update(req.params.id, req.body || {});
    if (!updated) return res.status(404).json({ error: 'Item vault tidak ditemukan.' });
    emitDataChange('vault', 'api');
    return res.json(updated);
  } catch (err) {
    return res.status(400).json({ error: err.message });
  }
}

router.put('/vault/:id', handleVaultUpdate);
router.patch('/vault/:id', handleVaultUpdate);

router.delete('/vault/:id', (req, res) => {
  const deleted = vaultRepo.remove(req.params.id);
  if (!deleted) return res.status(404).json({ error: 'Item vault tidak ditemukan.' });
  emitDataChange('vault', 'api');
  return res.json({ ok: true });
});

/* ==================== MODUL 6: KEUANGAN (PENGELUARAN & PEMASUKAN) ==================== */
router.get('/pengeluaran', (req, res) => {
  const parts = getWibParts();
  const month = req.query.month || (!req.query.tanggal_mulai && !req.query.tanggal_akhir ? parts.monthStr : undefined);

  const summary = pengeluaranRepo.getSummary({
    month,
    tanggal_mulai: req.query.tanggal_mulai,
    tanggal_akhir: req.query.tanggal_akhir,
  });

  const todaySummary = pengeluaranRepo.getSummary({
    tanggal_mulai: parts.dateStr,
    tanggal_akhir: parts.dateStr,
  });

  const weekStart = shiftDateStr(parts.dateStr, -6);
  const weekSummary = pengeluaranRepo.getSummary({
    tanggal_mulai: weekStart,
    tanggal_akhir: parts.dateStr,
  });

  const thisMonthSummary = pengeluaranRepo.getSummary({ month: parts.monthStr });
  const allTimeTotals = pengeluaranRepo.getAllTimeTotals();

  res.json({
    ...summary,
    selectedMonth: month || null,
    categories: ALLOWED_CATEGORIES,
    incomeCategories: INCOME_CATEGORIES,
    budget: budgetRepo.get(),
    todayTotal: todaySummary.totalExpense,
    todayIncome: todaySummary.totalIncome,
    weekTotal: weekSummary.totalExpense,
    weekIncome: weekSummary.totalIncome,
    monthTotal: thisMonthSummary.totalExpense,
    monthIncome: thisMonthSummary.totalIncome,
    monthBalance: thisMonthSummary.balance,
    allTimeBalance: allTimeTotals.balance,
    allTimeIncome: allTimeTotals.totalIncome,
    allTimeExpense: allTimeTotals.totalExpense,
    allTimeCount: allTimeTotals.count,
  });
});

router.get('/pengeluaran/export', (req, res) => {
  const parts = getWibParts();
  const month = req.query.month || (!req.query.tanggal_mulai && !req.query.tanggal_akhir ? parts.monthStr : undefined);
  const summary = pengeluaranRepo.getSummary({
    month,
    tanggal_mulai: req.query.tanggal_mulai,
    tanggal_akhir: req.query.tanggal_akhir,
  });
  const allTimeTotals = pengeluaranRepo.getAllTimeTotals();

  const csvEscape = (v) => {
    const s = String(v ?? '');
    return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
  };

  const rows = [
    ['Tanggal', 'Tipe', 'Item', 'Kategori', 'Nominal (Rp)'],
    ...summary.items.map((item) => [
      item.tanggal,
      item.tipe === 'PEMASUKAN' ? 'Pemasukan' : 'Pengeluaran',
      item.item,
      item.kategori,
      item.nominal,
    ]),
    [],
    ['RINGKASAN', 'Total Pemasukan Periode', '', '', summary.totalIncome],
    ['RINGKASAN', 'Total Pengeluaran Periode', '', '', summary.totalExpense],
    ['RINGKASAN', 'Selisih Periode', '', '', summary.balance],
    ['RINGKASAN', 'Saldo Bersih Keseluruhan (Semua Waktu)', '', '', allTimeTotals.balance],
  ];

  const csvBody = '\uFEFF' + rows.map((r) => r.map(csvEscape).join(',')).join('\r\n');
  const suffix = month || `${req.query.tanggal_mulai || parts.dateStr}_to_${req.query.tanggal_akhir || parts.dateStr}`;
  res.setHeader('Content-Type', 'text/csv; charset=utf-8');
  res.setHeader('Content-Disposition', `attachment; filename="keuangan-${suffix}.csv"`);
  res.send(csvBody);
});

router.post('/pengeluaran', (req, res) => {
  try {
    if (Array.isArray(req.body?.items)) {
      const created = pengeluaranRepo.createMany(req.body.items, req.body.tanggal, req.body.tipe);
      emitDataChange('pengeluaran', 'api');
      if (created.some((x) => x.tipe !== 'PEMASUKAN')) {
        const month = (created[0]?.tanggal || getWibParts().dateStr).slice(0, 7);
        checkBudgetThresholds(month).catch(() => {});
      }
      return res.status(201).json(created);
    }
    const created = pengeluaranRepo.create(req.body || {});
    emitDataChange('pengeluaran', 'api');
    if (created.tipe !== 'PEMASUKAN') {
      checkBudgetThresholds((created.tanggal || getWibParts().dateStr).slice(0, 7)).catch(() => {});
    }
    return res.status(201).json(created);
  } catch (err) {
    return res.status(400).json({ error: err.message });
  }
});

router.delete('/pengeluaran/:id', (req, res) => {
  const deleted = pengeluaranRepo.remove(req.params.id);
  if (!deleted) return res.status(404).json({ error: 'Catatan keuangan tidak ditemukan.' });
  emitDataChange('pengeluaran', 'api');
  return res.json({ ok: true });
});

/* ==================== BUDGET BULANAN ==================== */
router.get('/budgets', (_req, res) => {
  res.json(budgetRepo.get());
});

router.put('/budgets', (req, res) => {
  try {
    const updated = budgetRepo.update(req.body || {});
    emitDataChange('pengeluaran', 'api');
    res.json(updated);
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

/* ==================== GLOBAL SPOTLIGHT SEARCH ==================== */
router.get('/search', (req, res) => {
  const q = String(req.query.q || '').trim();
  const limit = Number(req.query.limit) || 6;
  const raw = globalSearch(q, limit);
  if (isAdminUser(req)) {
    return res.json(raw);
  }
  const filtered = {
    ...raw,
    memori: [],
    wishlist: [],
    contacts: [],
  };
  filtered.total =
    filtered.jadwal.length +
    filtered.tugas.length +
    filtered.vault.length +
    filtered.keuangan.length +
    filtered.habits.length +
    filtered.reminders.length +
    filtered.catatan.length;
  return res.json(filtered);
});

/* ==================== QUICK REMINDERS (/r) ==================== */
router.get('/reminders', (req, res) => {
  const selesai = req.query.selesai !== undefined ? req.query.selesai : 0;
  res.json(reminderRepo.list({ selesai }));
});

router.post('/reminders', (req, res) => {
  try {
    const pesan = String(req.body?.pesan || '').trim();
    let triggerAt = req.body?.trigger_at;
    if (!triggerAt && req.body?.menit) {
      const mins = Math.max(1, Math.min(1440, Math.round(Number(req.body.menit))));
      triggerAt = addMinutesWib(mins).dateTimeStr;
    }
    const created = reminderRepo.create({
      pesan,
      trigger_at: triggerAt,
      ring_loud: req.body?.ring_loud ? 1 : 0,
    });
    emitDataChange('reminder', 'api');
    res.status(201).json(created);
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

router.delete('/reminders/:id', (req, res) => {
  const deleted = reminderRepo.remove(req.params.id);
  if (!deleted) return res.status(404).json({ error: 'Pengingat tidak ditemukan.' });
  emitDataChange('reminder', 'api');
  res.json({ ok: true });
});

/* ==================== HABIT TRACKER & STREAK GRID ==================== */
router.get('/habits', (req, res) => {
  const days = Math.max(7, Math.min(90, Number(req.query.days) || 56));
  res.json(habitRepo.getDashboardData(days));
});

router.post('/habits', (req, res) => {
  try {
    const created = habitRepo.create(req.body || {});
    emitDataChange('habits', 'api');
    res.status(201).json(created);
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

router.post('/habits/:id/toggle', (req, res) => {
  const tanggal = req.body?.tanggal || getWibParts().dateStr;
  const result = habitRepo.toggleDate(req.params.id, tanggal);
  if (!result) return res.status(404).json({ error: 'Habit tidak ditemukan.' });
  emitDataChange('habits', 'api');
  res.json(result);
});

router.delete('/habits/:id', (req, res) => {
  const deleted = habitRepo.remove(req.params.id);
  if (!deleted) return res.status(404).json({ error: 'Habit tidak ditemukan.' });
  emitDataChange('habits', 'api');
  res.json({ ok: true });
});

/* ==================== FOCUS / POMODORO TIMER ==================== */
router.get('/focus', (_req, res) => {
  const now = new Date();
  const active = focusRepo.getActive();
  const stats = focusRepo.getTodayStats(now);
  res.json({
    active,
    stats,
    serverNowIso: now.toISOString(),
  });
});

router.post('/focus/start', (req, res) => {
  try {
    const session = focusRepo.start({
      label: req.body?.label || 'Sesi Fokus',
      durationMinutes: req.body?.durationMinutes || 25,
    });
    emitDataChange('focus', 'api');
    res.status(201).json({ active: session, stats: focusRepo.getTodayStats(), serverNowIso: new Date().toISOString() });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

router.post('/focus/stop', (_req, res) => {
  focusRepo.stop();
  emitDataChange('focus', 'api');
  res.json({ ok: true, active: null, stats: focusRepo.getTodayStats() });
});

/* ==================== AI PARTNER GIFT/DATE IDEAS & MONTHLY RECAP (OWNER/ADMIN ONLY) ==================== */
router.post('/memori/ai-ideas', requireAdminMiddleware, async (req, res) => {
  try {
    const prompt = String(req.body?.prompt || 'Berikan rekomendasi ide kado dan ide date untuk pacar saya').trim();
    const memories = memoriRepo.list({ limit: 25 });
    const wishlists = wishlistRepo.list({ tipe: 'WISHLIST' });
    const moments = wishlistRepo.getUpcomingMoments(60);
    const content = await generatePartnerIdeas(prompt, { memories, wishlists, moments });
    res.json({ content, memoriesUsed: memories.length, wishlistsUsed: wishlists.length });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

router.post('/memori/monthly-recap', requireAdminMiddleware, async (_req, res) => {
  try {
    const parts = getWibParts();
    const sinceDate = shiftDateStr(parts.dateStr, -30);
    const memories = memoriRepo.list({ tanggal_mulai: sinceDate, tanggal_akhir: parts.dateStr, limit: 35 });
    const content = await generateMonthlyPartnerRecap(memories, `30 Hari Terakhir (${sinceDate} s/d ${parts.dateStr})`);
    res.json({ content, count: memories.length });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

/* ==================== SECURITY & ACCESS AUDIT LOGS ==================== */
router.get('/audit-logs', (req, res) => {
  const limit = Number(req.query.limit) || 100;
  const event = req.query.event ? String(req.query.event).trim() : 'all';
  res.json({
    logs: auditRepo.list({ event, limit }),
    stats: auditRepo.getStats(),
  });
});

router.delete('/audit-logs', (_req, res) => {
  auditRepo.clear();
  emitDataChange('audit', 'api');
  res.json({ ok: true });
});

/* ==================== FITUR 1: CATATAN KULIAH & IDE (VOICE-TO-NOTES) ==================== */
router.get('/catatan', (req, res) => {
  const items = catatanRepo.list({
    kategori: req.query.kategori,
    q: req.query.q,
  });
  const categories = catatanRepo.getCategories();
  res.json({ items, categories, total: items.length });
});

router.post('/catatan', (req, res) => {
  try {
    const created = catatanRepo.create(req.body || {});
    emitDataChange('catatan', 'api');
    res.status(201).json(created);
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

function handleCatatanUpdate(req, res) {
  try {
    const updated = catatanRepo.update(req.params.id, req.body || {});
    if (!updated) return res.status(404).json({ error: 'Catatan tidak ditemukan.' });
    emitDataChange('catatan', 'api');
    return res.json(updated);
  } catch (err) {
    return res.status(400).json({ error: err.message });
  }
}

router.put('/catatan/:id', handleCatatanUpdate);
router.patch('/catatan/:id', handleCatatanUpdate);

router.delete('/catatan/:id', (req, res) => {
  const deleted = catatanRepo.remove(req.params.id);
  if (!deleted) return res.status(404).json({ error: 'Catatan tidak ditemukan.' });
  emitDataChange('catatan', 'api');
  return res.json({ ok: true });
});

/* ==================== FITUR 2: SYSTEM & AI TELEMETRY ==================== */
function getDbSizeBytes() {
  const activePath = getActiveDbPath();
  let total = 0;
  for (const p of [activePath, `${activePath}-wal`]) {
    try {
      if (fs.existsSync(p)) total += fs.statSync(p).size;
    } catch {
      // ignore stat errors
    }
  }
  return total;
}

function buildTelemetryPayload() {
  const aiToday = aiLogRepo.getTodayTelemetry();
  const mem = process.memoryUsage();
  return {
    ai: {
      ...aiToday,
      activeModel: getActiveModelName(),
      primaryGeminiModel: PRIMARY_GEMINI_MODEL,
      geminiConfigured: isGeminiApiConfigured(),
      groqConfigured: isGroqConfigured(),
    },
    server: {
      uptimeSeconds: Math.round(process.uptime()),
      ramRssBytes: mem.rss,
      ramHeapBytes: mem.heapUsed,
      ramHeapTotalBytes: mem.heapTotal,
      dbSizeBytes: getDbSizeBytes(),
      nodeVersion: process.version,
    },
  };
}

router.get('/telemetry', (_req, res) => {
  res.json(buildTelemetryPayload());
});

router.post('/telemetry/test-ai', async (_req, res) => {
  try {
    const test = await testAiEngines();
    emitDataChange('telemetry', 'api');
    res.json({
      test,
      telemetry: buildTelemetryPayload(),
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

/* ==================== FITUR 3: SMART DATE & GIFT PLANNER (OWNER/ADMIN ONLY) ==================== */
router.post('/pacar/rekomendasi', requireAdminMiddleware, async (req, res) => {
  try {
    const modeRaw = String(req.body?.mode || 'auto').toLowerCase();
    const mode = ['date', 'gift', 'auto'].includes(modeRaw) ? modeRaw : 'auto';
    const rawBudget = req.body?.budget !== undefined && req.body?.budget !== null && req.body?.budget !== ''
      ? Number(String(req.body.budget).replace(/[^\d]/g, ''))
      : null;
    const budget = Number.isFinite(rawBudget) && rawBudget > 0 ? rawBudget : null;
    const prompt = String(req.body?.prompt || '').trim();

    const memories = memoriRepo.list({ limit: 15 });
    const unfulfilledAll = wishlistRepo.list().filter((item) => !item.terpenuhi);
    const wishlists = unfulfilledAll.filter((item) => item.tipe === 'WISHLIST');
    const moments = unfulfilledAll.filter((item) => item.tipe === 'MOMEN');

    const content = await generatePartnerRecommendation({
      prompt,
      mode,
      budget,
      memories,
      wishlists,
      moments,
      noEmoji: true,
    });

    emitDataChange('telemetry', 'api');
    res.json({
      content,
      mode,
      budget,
      memoriesUsed: memories.length,
      wishlistsUsed: wishlists.length,
      momentsUsed: moments.length,
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

/* ==================== OUTBOUND ALARMS & CONTACTS (CONTACTS: OWNER/ADMIN ONLY) ==================== */
router.get('/contacts', requireAdminMiddleware, (req, res) => {
  res.json(
    contactRepo.list({
      q: req.query.q,
      relasi: req.query.relasi,
    })
  );
});

router.get('/contacts/:id', requireAdminMiddleware, (req, res) => {
  const item = contactRepo.getById(req.params.id);
  if (!item) return res.status(404).json({ error: 'Kontak tidak ditemukan.' });
  return res.json(item);
});

router.post('/contacts', requireAdminMiddleware, optionalContactPhotoUpload, (req, res) => {
  try {
    const body = { ...(req.body || {}) };
    const uploadedFoto = getUploadedContactPhotoPath(req);
    if (uploadedFoto) body.foto_path = uploadedFoto;
    const wantsVip = body.can_use_bot === true || String(body.can_use_bot) === 'true' || Number(body.can_use_bot) === 1;
    if (wantsVip && body.nomor) {
      checkSharedVipPhoneConflict(req.user?.id || getCurrentUserId(), body.nomor);
    }
    const { contact, action } = contactRepo.saveWithDedupe(body);
    if (action !== 'unchanged') {
      emitDataChange('contacts', 'api');
      emitDataChange('outbound', 'api');
      emitDataChange('wishlist', 'api');
    }
    res.status(action === 'created' ? 201 : 200).json({ ...contact, dedupeAction: action });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

function handleContactUpdate(req, res) {
  try {
    const body = { ...(req.body || {}) };
    const uploadedFoto = getUploadedContactPhotoPath(req);
    if (uploadedFoto) body.foto_path = uploadedFoto;
    const keys = Object.keys(body);
    if (!keys.length) {
      return res.status(400).json({ error: 'Tidak ada data yang diperbarui.' });
    }
    const wantsVip = body.can_use_bot === true || String(body.can_use_bot) === 'true' || Number(body.can_use_bot) === 1;
    if (wantsVip) {
      const existingContact = contactRepo.getById(req.params.id);
      const effectivePhone = body.nomor !== undefined ? body.nomor : existingContact?.nomor;
      if (effectivePhone) {
        checkSharedVipPhoneConflict(req.user?.id || getCurrentUserId(), effectivePhone);
      }
    }
    const updated =
      keys.length === 1 && keys[0] === 'can_use_bot'
        ? contactRepo.setVipAccess(req.params.id, body.can_use_bot)
        : contactRepo.update(req.params.id, body);
    if (!updated) return res.status(404).json({ error: 'Kontak tidak ditemukan.' });
    emitDataChange('contacts', 'api');
    emitDataChange('outbound', 'api');
    emitDataChange('wishlist', 'api');
    return res.json(updated);
  } catch (err) {
    return res.status(400).json({ error: err.message });
  }
}

router.put('/contacts/:id', requireAdminMiddleware, optionalContactPhotoUpload, handleContactUpdate);
router.patch('/contacts/:id', requireAdminMiddleware, optionalContactPhotoUpload, handleContactUpdate);

router.delete('/contacts/:id', requireAdminMiddleware, (req, res) => {
  const deleted = contactRepo.remove(req.params.id);
  if (!deleted) return res.status(404).json({ error: 'Kontak tidak ditemukan.' });
  emitDataChange('contacts', 'api');
  emitDataChange('outbound', 'api');
  emitDataChange('wishlist', 'api');
  return res.json({ ok: true });
});

router.get('/outbound', (req, res) => {
  res.json({
    alarms: outboundAlarmRepo.list(),
    pending: outboundPendingRepo.listActive(),
    contacts: isAdminUser(req) ? contactRepo.list() : [],
  });
});

router.post('/outbound', optionalOutboundImageUpload, async (req, res) => {
  try {
    const body = req.body || {};
    const mediaPath = req.file ? `uploads/outbound/${req.file.filename}` : String(body.media_path || '').trim();
    const rawMode = String(body.mode || 'SEKALI').trim().toUpperCase();
    if (rawMode === 'SEKARANG') {
      const outcome = await triggerOutboundAlarmNow({
        target_nama: body.target_nama,
        target_nomor: body.target_nomor,
        pesan: body.pesan || (mediaPath ? 'Foto untukmu' : ''),
        repeat_until_ok: body.repeat_until_ok !== undefined ? body.repeat_until_ok : 1,
        interval_menit: body.interval_menit || 10,
        max_repeats: body.max_repeats || 20,
        media_path: mediaPath,
      });
      return res.status(201).json({ ok: true, sentNow: true, hasImage: outcome.hasImage, pending: outcome.pending });
    }
    const created = outboundAlarmRepo.create({
      ...body,
      pesan: body.pesan || (mediaPath ? 'Foto pengingat' : ''),
      media_path: mediaPath,
    });
    emitDataChange('outbound', 'api');
    return res.status(201).json(created);
  } catch (err) {
    return res.status(400).json({ error: err.message });
  }
});

function handleOutboundUpdate(req, res) {
  try {
    const existing = outboundAlarmRepo.getById(req.params.id);
    if (!existing) return res.status(404).json({ error: 'Alarm nomor lain tidak ditemukan.' });
    const patch = { ...(req.body || {}) };
    if (req.file) {
      patch.media_path = `uploads/outbound/${req.file.filename}`;
    }
    const updated = outboundAlarmRepo.update(req.params.id, patch);
    if (!updated) return res.status(404).json({ error: 'Alarm nomor lain tidak ditemukan.' });
    const scheduleChanged =
      existing.jam !== updated.jam ||
      existing.mode !== updated.mode ||
      existing.hari !== updated.hari ||
      existing.tanggal !== updated.tanggal ||
      Number(updated.aktif) === 0;
    if (scheduleChanged) {
      outboundPendingRepo.acknowledgeByAlarmId(existing.id, getWibParts().dateTimeStr, 'OWNER');
    }
    emitDataChange('outbound', 'api');
    return res.json(updated);
  } catch (err) {
    return res.status(400).json({ error: err.message });
  }
}

router.put('/outbound/:id', optionalOutboundImageUpload, handleOutboundUpdate);
router.patch('/outbound/:id', optionalOutboundImageUpload, handleOutboundUpdate);

router.post('/outbound/:id/trigger', async (req, res) => {
  try {
    const item = outboundAlarmRepo.getById(req.params.id);
    if (!item) return res.status(404).json({ error: 'Alarm nomor lain tidak ditemukan.' });
    const outcome = await triggerOutboundAlarmNow({
      alarm_id: item.id,
      target_nama: item.target_nama,
      target_nomor: item.target_nomor,
      pesan: item.pesan,
      repeat_until_ok: item.repeat_until_ok,
      interval_menit: item.interval_menit,
      max_repeats: item.max_repeats,
      media_path: item.media_path || '',
    });
    return res.json({ ok: true, hasImage: outcome.hasImage, pending: outcome.pending });
  } catch (err) {
    return res.status(400).json({ error: err.message });
  }
});

router.post('/ai/generate-image', async (req, res) => {
  try {
    const prompt = String(req.body?.prompt || '').trim();
    if (!prompt) return res.status(400).json({ error: 'Deskripsi gambar wajib diisi.' });

    const img = await generateAiImage(prompt);
    const targetNomor = String(req.body?.target_nomor || '').trim();
    const caption = String(req.body?.caption || '').trim();
    let sentToTarget = false;

    if (targetNomor && req.body?.send_to_target) {
      await sendWhatsAppImageToTarget(targetNomor, img.filePath, caption);
      sentToTarget = true;
    }

    return res.json({
      ok: true,
      media_path: img.relPath,
      url: `/${img.relPath}`,
      provider: img.provider,
      enhancedPrompt: img.enhancedPrompt,
      sentToTarget,
    });
  } catch (err) {
    return res.status(500).json({ error: err.message });
  }
});

router.delete('/outbound/:id', (req, res) => {
  const existing = outboundAlarmRepo.getById(req.params.id);
  if (!existing) return res.status(404).json({ error: 'Alarm nomor lain tidak ditemukan.' });
  const stoppedPending = outboundPendingRepo.acknowledgeByAlarmId(
    existing.id,
    getWibParts().dateTimeStr,
    'OWNER'
  ).length;
  outboundAlarmRepo.remove(existing.id);
  emitDataChange('outbound', 'api');
  return res.json({ ok: true, stoppedPending });
});

router.post('/outbound/stop', (req, res) => {
  const nowStr = getWibParts().dateTimeStr;
  const targetId = req.body?.id;
  const targetNomor = req.body?.target_nomor;
  if (targetId) {
    const acked = outboundPendingRepo.acknowledgeById(targetId, nowStr, 'OWNER');
    if (!acked) return res.status(404).json({ error: 'Antrean alarm aktif tidak ditemukan.' });
    emitDataChange('outbound', 'api');
    return res.json({ ok: true, stopped: [acked] });
  }
  if (targetNomor) {
    const stopped = outboundPendingRepo.acknowledgeByPhone(targetNomor, nowStr, 'OWNER');
    emitDataChange('outbound', 'api');
    return res.json({ ok: true, stopped });
  }
  const stoppedAll = outboundPendingRepo.acknowledgeAll(nowStr, 'OWNER');
  emitDataChange('outbound', 'api');
  return res.json({ ok: true, stopped: stoppedAll });
});

/* ==================== FITUR 4: CALENDAR SYNC METADATA ==================== */
router.get('/calendar/info', (_req, res) => {
  const token = getCalendarFeedToken();
  const schedules = jadwalRepo.list({ aktif: 1 });
  const tasks = tugasRepo.list({ selesai: 0 });
  res.json({
    token,
    path: `/api/calendar.ics?token=${encodeURIComponent(token)}`,
    jadwalCount: schedules.length,
    tugasCount: tasks.length,
  });
});

/* ==================== API ERROR HANDLER ==================== */
router.use((err, _req, res, _next) => {
  if (err instanceof multer.MulterError) {
    return res.status(400).json({ error: `Upload gagal: ${err.message}` });
  }
  if (err) {
    return res.status(400).json({ error: err.message || 'Terjadi kesalahan pada server.' });
  }
  return res.status(500).json({ error: 'Internal Server Error' });
});

export default router;
