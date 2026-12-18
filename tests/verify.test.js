import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import Database from 'better-sqlite3';

// Isolate test database & uploads so tests NEVER touch the user's real assistant.db
const TEST_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'assistant-test-'));
process.env.DB_PATH = path.join(TEST_DIR, 'test-assistant.db');
process.env.UPLOADS_DIR = path.join(TEST_DIR, 'uploads');
process.env.NOMOR_UTAMA = '6281234567890';
process.env.WEB_PIN = '';
process.env.GEMINI_API_KEY = '';

let createApp;
let closeAllUserDbs;
let createConsistentBackup;
let db;
let masterDb;
let getDatabaseStats;
let jadwalRepo;
let memoriRepo;
let pushRepo;
let settingsRepo;
let tugasRepo;
let vaultRepo;
let getLastReminder;
let initWebPush;
let registerWhatsAppSender;
let checkSchedules;
let checkSpecialMoments;
let checkTaskDeadlines;
let runMorningBriefing;
let executeIntent;
let isAllowedSender;
let getWibParts;
let shiftDateStr;

describe('All-in-One Personal Assistant End-to-End Verification (Isolated Test DB)', () => {
  let server;
  let baseUrl;
  const sentWaMessages = [];
  const sentTargetMessages = [];
  const sentTargetImages = [];
  const sentNtfyPayloads = [];

  before(async () => {
    const appMod = await import('../src/app.js');
    const dbMod = await import('../src/config/db.js');
    const masterMod = await import('../src/config/masterDb.js');
    const notifMod = await import('../src/services/notifier.js');
    const schedMod = await import('../src/services/scheduler.js');
    const waMod = await import('../src/services/whatsapp.js');
    const timeMod = await import('../src/utils/time.js');

    createApp = appMod.createApp;
    masterDb = masterMod.masterDb;
    ({
      closeAllUserDbs,
      createConsistentBackup,
      db,
      getDatabaseStats,
      jadwalRepo,
      memoriRepo,
      pushRepo,
      settingsRepo,
      tugasRepo,
      vaultRepo,
    } = dbMod);
    ({ getLastReminder, initWebPush, registerWhatsAppSender } = notifMod);
    ({ checkSchedules, checkSpecialMoments, checkTaskDeadlines, runMorningBriefing } = schedMod);
    ({ executeIntent, isAllowedSender } = waMod);
    ({ getWibParts, shiftDateStr } = timeMod);

    initWebPush();
    registerWhatsAppSender(async (text) => {
      sentWaMessages.push(text);
    });
    notifMod.registerTargetWhatsAppSender(async (phone, text) => {
      sentTargetMessages.push({ phone, text });
    });
    notifMod.registerTargetWhatsAppImageSender(async (phone, imgPathOrBuf, caption) => {
      sentTargetImages.push({ phone, imgPathOrBuf, caption });
    });
    notifMod.registerNtfyPublisher(async (payload) => {
      sentNtfyPayloads.push(payload);
    });
    const gemMod = await import('../src/services/gemini.js');
    gemMod.registerImageGenerator(async (prompt) => ({
      buffer: Buffer.from('FAKE_JPEG_DATA_FOR_TEST_'.repeat(60)),
      mimeType: 'image/jpeg',
      provider: 'mock-flux',
      enhancedPrompt: `enhanced: ${prompt}`,
    }));

    const app = createApp();
    await new Promise((resolve) => {
      server = app.listen(0, '127.0.0.1', () => {
        const { port } = server.address();
        baseUrl = `http://127.0.0.1:${port}`;
        resolve();
      });
    });
  });

  after(async () => {
    if (server) {
      await new Promise((resolve) => server.close(resolve));
    }
    try {
      closeAllUserDbs?.();
    } catch {
      // ignore
    }
    try {
      masterDb?.close();
    } catch {
      // ignore
    }
    fs.rmSync(TEST_DIR, { recursive: true, force: true });
  });

  it('1. Strict Single-User Whitelist & Silent Drop (Zero-Leak Security)', () => {
    const owner = '6281234567890';
    assert.equal(
      isAllowedSender({ remoteJid: '6281234567890@s.whatsapp.net', fromMe: false }, owner),
      true
    );
    assert.equal(
      isAllowedSender({ remoteJid: '6281234567890@s.whatsapp.net', fromMe: true }, owner),
      false
    );
    assert.equal(
      isAllowedSender({ remoteJid: '6289999999999@s.whatsapp.net', fromMe: false }, owner),
      false
    );
    assert.equal(
      isAllowedSender({ remoteJid: '12036301234567@g.us', fromMe: false }, owner),
      false
    );
    assert.equal(
      isAllowedSender({ remoteJid: 'status@broadcast', fromMe: false }, owner),
      false
    );
    assert.equal(
      isAllowedSender(
        {
          remoteJid: '9988776655@lid',
          remoteJidAlt: '6281234567890@s.whatsapp.net',
          fromMe: false,
        },
        owner
      ),
      true
    );
    assert.equal(
      isAllowedSender(
        {
          remoteJid: '9988776655@lid',
          remoteJidAlt: '6289999999999@s.whatsapp.net',
          fromMe: false,
        },
        owner
      ),
      false
    );
  });

  it('2. Modul 1: Jadwal Kuliah, Presensi, Scheduler Trigger, Auto-Deactivate & Snooze', async () => {
    const fixedNow = new Date('2026-11-24T07:50:00+07:00');
    const wib = getWibParts(fixedNow);
    assert.equal(wib.hari, 'Selasa');

    const addRes = await executeIntent({
      result: {
        intent: 'TAMBAH_JADWAL',
        reply_message: 'Siap, jadwal dicatat!',
        payload: {
          schedules: [
            { judul: 'Presensi Sistem Terdistribusi', hari: 'Selasa', jam: '07:50', is_rutin: true },
            { judul: 'Bimbingan Skripsi', tanggal: '2026-11-24', jam: '07:50', is_rutin: false },
          ],
        },
      },
      now: fixedNow,
    });
    assert.match(addRes.text, /Jadwal Tersimpan \(2\)/);

    const beforeCount = sentWaMessages.length;
    assert.equal(await checkSchedules(fixedNow), 2);
    assert.equal(sentWaMessages.length, beforeCount + 2);
    assert.equal(await checkSchedules(fixedNow), 0);

    const allJadwal = jadwalRepo.list();
    assert.equal(allJadwal.find((j) => j.nama === 'Presensi Sistem Terdistribusi').aktif, 1);
    assert.equal(allJadwal.find((j) => j.nama === 'Bimbingan Skripsi').aktif, 0);

    assert.ok(getLastReminder()?.activityName);
    const snoozeRes = await executeIntent({
      result: {
        intent: 'SNOOZE_JADWAL',
        reply_message: 'Oke ditunda.',
        payload: { menit_tunda: 10 },
      },
      now: fixedNow,
    });
    assert.match(snoozeRes.text, /08:00 WIB/);
  });

  it('3. Modul 2: Task & Deadline Tracker (Anti-SKS H-24h & H-3h + Complete via WA)', async () => {
    const now = new Date('2026-11-24T10:00:00+07:00');

    await executeIntent({
      result: {
        intent: 'TAMBAH_TUGAS',
        reply_message: 'Dicatat!',
        payload: {
          judul: 'Laporan Kriptografi RSA',
          matkul: 'Kriptografi',
          tanggal: '2026-11-24',
          jam: '22:00',
        },
      },
      now,
    });

    await executeIntent({
      result: {
        intent: 'TAMBAH_TUGAS',
        reply_message: 'Dicatat!',
        payload: {
          judul: 'Quiz Jaringan Komputer',
          matkul: 'Jarkom',
          tanggal: '2026-11-24',
          jam: '12:00',
        },
      },
      now,
    });

    assert.equal(await checkTaskDeadlines(now), 2);
    assert.equal(await checkTaskDeadlines(now), 0);

    const doneRes = await executeIntent({
      result: {
        intent: 'SELESAI_TUGAS',
        reply_message: 'Keren!',
        payload: { matkul: 'Kriptografi' },
      },
      rawText: 'Tugas Kriptografi udah kelar',
      now,
    });
    assert.match(doneRes.text, /SELESAI/);

    const cekRes = await executeIntent({
      result: { intent: 'CEK_TUGAS', reply_message: '', payload: {} },
      now,
    });
    assert.match(cekRes.text, /Quiz Jaringan Komputer/);
    assert.doesNotMatch(cekRes.text, /Laporan Kriptografi RSA/);
  });

  it('4. Modul 3: Brankas Memori + Deskripsi, Wishlist, & Custom Notification Timing', async () => {
    const morningNow = new Date('2026-11-24T07:30:00+07:00');
    const eveningNow = new Date('2026-11-24T19:30:00+07:00');
    const todayStr = getWibParts(morningNow).dateStr;
    const inTenDays = shiftDateStr(todayStr, 10);

    // Save memory with deskripsi & edit via API
    const createdMem = await fetch(`${baseUrl}/api/memori`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        tanggal: '2026-11-21',
        isi: 'Menang lomba drama di sekolah',
        deskripsi: 'Suasananya meriah banget, dia dapat piala juara 1.',
      }),
    });
    assert.equal(createdMem.status, 201);
    const memObj = await createdMem.json();
    assert.equal(memObj.deskripsi, 'Suasananya meriah banget, dia dapat piala juara 1.');

    // Update deskripsi via PUT /api/memori/:id
    const updMem = await fetch(`${baseUrl}/api/memori/${memObj.id}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        deskripsi: 'Ditambah traktir es matcha setelah pengumuman juara 1.',
      }),
    });
    assert.equal(updMem.status, 200);
    assert.match((await updMem.json()).deskripsi, /es matcha/);

    // Search memori by keyword inside deskripsi
    const searchRes = await fetch(`${baseUrl}/api/memori?q=matcha`);
    const searchRows = await searchRes.json();
    assert.equal(searchRows.length, 1);

    // Create MOMEN with custom notif_days = [10, 1] and custom notif_jam = '19:30'
    const momenRes = await fetch(`${baseUrl}/api/wishlist`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        tipe: 'MOMEN',
        judul: 'Anniversary Spesial',
        tanggal: inTenDays,
        catatan: 'Booking makan malam romantis',
        notif_days: [10, 1],
        notif_jam: '19:30',
      }),
    });
    assert.equal(momenRes.status, 201);
    const momenObj = await momenRes.json();
    assert.deepEqual(momenObj.effective_notif_days, [10, 1]);
    assert.equal(momenObj.effective_notif_jam, '19:30');

    // At 07:30 WIB -> should NOT trigger because custom notif_jam is 19:30
    assert.equal(await checkSpecialMoments(morningNow), 0);
    // At 19:30 WIB -> SHOULD trigger H-10!
    assert.equal(await checkSpecialMoments(eveningNow), 1);
    // Deduplicated on second check
    assert.equal(await checkSpecialMoments(eveningNow), 0);

    // Monthly recurrence (BULANAN): Tanggal Pacaran 2026-09-24 -> on 2026-11-23 is H-1 (Bulan ke-2), rolls to 2026-12-24 on 2026-11-25
    const monthlyRes = await fetch(`${baseUrl}/api/wishlist`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        tipe: 'MOMEN',
        judul: 'Mensiversary Tanggal 24',
        tanggal: '2026-09-24',
        ulang: 'BULANAN',
        notif_days: [1, 0],
        notif_jam: '08:00',
      }),
    });
    assert.equal(monthlyRes.status, 201);
    const nov23Morning = new Date('2026-11-23T08:05:00+07:00');
    const nov25Morning = new Date('2026-11-25T08:05:00+07:00');
    const dec23Morning = new Date('2026-12-23T08:05:00+07:00');
    assert.equal(await checkSpecialMoments(nov23Morning), 1);
    assert.equal(await checkSpecialMoments(nov23Morning), 0); // deduplicated in Nov
    assert.equal(await checkSpecialMoments(nov25Morning), 0); // not yet H-1 for Dec
    assert.equal(await checkSpecialMoments(dec23Morning), 1); // fires again automatically next month!

    // Month-end clamping check: 31st in February 2026 -> 2026-02-28
    const { getDaysUntilMoment } = await import('../src/utils/time.js');
    const febCheck = getDaysUntilMoment('2026-01-31', new Date('2026-02-20T09:00:00+07:00'), 'BULANAN');
    assert.equal(febCheck.nextDate, '2026-02-28');
    assert.equal(febCheck.daysUntil, 8);

    // Update global notification settings via API
    const setRes = await fetch(`${baseUrl}/api/settings/notifications`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        momentDefaultDays: [14, 7, 3, 1, 0],
        momentDefaultTime: '09:15',
        morningBriefingEnabled: true,
        morningBriefingTime: '06:30',
        taskFirstReminderHours: 36,
        taskSecondReminderHours: 4,
        weeklyBackupEnabled: true,
        weeklyBackupDay: 6,
        weeklyBackupTime: '22:00',
      }),
    });
    assert.equal(setRes.status, 200);
    const savedSettings = await setRes.json();
    assert.deepEqual(savedSettings.momentDefaultDays, [14, 7, 3, 1, 0]);
    assert.equal(savedSettings.momentDefaultTime, '09:15');
    assert.equal(settingsRepo.getNotificationSettings().morningBriefingTime, '06:30');
  });

  it('5. Modul 4, 5, 6 & 7: Morning Briefing, Quick Vault, Expenses & DB Backup', async () => {
    const now = new Date('2026-11-24T06:00:00+07:00');
    const briefing = await runMorningBriefing(now);
    assert.match(briefing.title, /Morning Briefing/);

    await executeIntent({
      result: {
        intent: 'SIMPAN_VAULT',
        reply_message: 'Tersimpan!',
        payload: {
          tipe_item: 'LINK',
          kata_kunci: 'link presensi kripto',
          isi_catatan: 'https://presensi.kampus.ac.id/kripto',
        },
      },
      now,
    });

    const getLink = await executeIntent({
      result: { intent: 'CARI_VAULT', reply_message: '', payload: { kata_kunci: 'presensi kripto' } },
      now,
    });
    assert.match(getLink.text, /https:\/\/presensi\.kampus\.ac\.id\/kripto/);

    // Verify caption fallback when Gemini omits payload.kata_kunci for image vault upload
    const fakeJpg = Buffer.from([0xff, 0xd8, 0xff, 0xe0]);
    const imgVault = await executeIntent({
      result: { intent: 'SIMPAN_VAULT', reply_message: 'Tersimpan!', payload: {} },
      rawText: 'simpan ini, pengumpulan paper',
      mediaBuffer: fakeJpg,
      mediaType: 'image',
      mimeType: 'image/jpeg',
      now,
    });
    assert.match(imgVault.text, /pengumpulan paper/i);
    assert.doesNotMatch(imgVault.text, /Item Vault/);

    const fetchImgVault = await executeIntent({
      result: { intent: 'CARI_VAULT', reply_message: '', payload: { kata_kunci: 'pengumpulan paper' } },
      now,
    });
    assert.ok(fetchImgVault.imagePath && fs.existsSync(fetchImgVault.imagePath));

    const listAllVault = await executeIntent({
      result: { intent: 'CARI_VAULT', reply_message: '', payload: { kata_kunci: 'SEMUA' } },
      rawText: 'lihat semua isi vault',
      now,
    });
    assert.match(listAllVault.text, /Daftar Isi Quick Vault/);

    // Verify fast-path rename ("ubah nama di vault ini menjadi deca"), quoted content extraction, and AI title delegation
    const { tryLocalFastIntent } = await import('../src/services/gemini.js');

    // Bare "simpan ini" + media or 'simpan ini "..."' without title should return null so Gemini AI proactively invents a smart title
    assert.equal(tryLocalFastIntent({ text: 'simpan ini', hasMedia: true, now }), null);
    assert.equal(tryLocalFastIntent({ text: 'simpan ini "great of the fireflies"', hasMedia: false, now }), null);

    // Explicit title + quoted content should extract clean title & ONLY quoted content (0ms)
    const quotedFast = tryLocalFastIntent({
      text: 'simpan judul anime ini "great of the fireflies"',
      hasMedia: false,
      now,
    });
    assert.equal(quotedFast.intent, 'SIMPAN_VAULT');
    assert.equal(quotedFast.payload.kata_kunci, 'Judul Anime');
    assert.equal(quotedFast.payload.isi_catatan, 'great of the fireflies');

    // Even when Gemini leaves payload empty, executeIntent strips command words and extracts ONLY quoted content
    const quotedExec = await executeIntent({
      result: { intent: 'SIMPAN_VAULT', reply_message: 'Tersimpan!', payload: {} },
      rawText: 'simpan judul anime ini "great of the fireflies"',
      now,
    });
    assert.match(quotedExec.text, /\*Judul Anime\*/);
    const savedQuoteRow = vaultRepo.search('Judul Anime')[0];
    assert.equal(savedQuoteRow.kata_kunci, 'Judul Anime');
    assert.equal(savedQuoteRow.konten, 'great of the fireflies');

    // Add second "Anime" item and verify "liat anime" hits 0ms fast-path and lists BOTH items
    const secondAnime = tryLocalFastIntent({ text: 'simpan anime "kimi no nawa"', hasMedia: false, now });
    assert.equal(secondAnime.intent, 'SIMPAN_VAULT');
    await executeIntent({ result: secondAnime, rawText: 'simpan anime "kimi no nawa"', now });

    const liatAnimeFast = tryLocalFastIntent({ text: 'liat anime', hasMedia: false, now });
    assert.equal(liatAnimeFast.intent, 'CARI_VAULT');
    assert.equal(liatAnimeFast.payload.kata_kunci, 'anime');
    const liatAnimeRes = await executeIntent({ result: liatAnimeFast, rawText: 'liat anime', now });
    assert.match(liatAnimeRes.text, /kimi no nawa/i);
    assert.match(liatAnimeRes.text, /great of the fireflies/i);

    const renameFast = tryLocalFastIntent({ text: 'ubah nama di vault ini menjadi deca', hasMedia: false, now });
    assert.equal(renameFast.intent, 'UBAH_VAULT');
    assert.equal(renameFast.payload.nama_baru, 'deca');

    const renameRes = await executeIntent({ result: renameFast, rawText: 'ubah nama di vault ini menjadi deca', now });
    assert.match(renameRes.text, /berhasil diubah/i);
    assert.match(renameRes.text, /\*deca\*/);

    const renamedItem = vaultRepo.search('deca')[0];
    assert.ok(renamedItem);
    const apiRename = await fetch(`${baseUrl}/api/vault/${renamedItem.id}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ kata_kunci: 'deca_cantik' }),
    });
    assert.equal(apiRename.status, 200);
    assert.equal((await apiRename.json()).kata_kunci, 'deca_cantik');

    const expRes = await executeIntent({
      result: {
        intent: 'CATAT_PENGELUARAN',
        reply_message: 'Pengeluaran dicatat!',
        payload: {
          tanggal: '2026-11-24',
          expenses: [
            { item: 'Makan siang', nominal: 18000, kategori: 'Makan & Minum' },
            { item: 'Bensin', nominal: 25000, kategori: 'Transportasi' },
          ],
        },
      },
      now,
    });
    assert.match(expRes.text, /43\.000/);

    const backupFile = path.join(TEST_DIR, 'verify-backup.db');
    await createConsistentBackup(backupFile);
    assert.ok(fs.existsSync(backupFile));
    const checkDb = new Database(backupFile, { readonly: true });
    assert.equal(checkDb.prepare('SELECT COUNT(*) AS c FROM pengeluaran').get().c, 2);
    checkDb.close();
    assert.ok(getDatabaseStats().total_records >= 6);
  });

  it('6. Real-Time SSE Event Stream from WhatsApp + REST API + Optional WEB_PIN', async () => {
    // Open SSE connection and verify WhatsApp intent immediately pushes event
    const ac = new AbortController();
    const sseRes = await fetch(`${baseUrl}/api/events`, { signal: ac.signal });
    assert.equal(sseRes.status, 200);
    const reader = sseRes.body.getReader();
    const decoder = new TextDecoder();

    // Read initial connected event
    const firstChunk = await reader.read();
    assert.match(decoder.decode(firstChunk.value), /event: connected/);

    // Trigger WhatsApp intent
    await executeIntent({
      result: {
        intent: 'SIMPAN_MEMORI',
        reply_message: 'Tersimpan!',
        payload: { tanggal: '2026-11-23', isi_catatan: 'Tes sinkronisasi real-time WA ke Web' },
      },
    });

    const updateChunk = await reader.read();
    const updateText = decoder.decode(updateChunk.value);
    assert.match(updateText, /event: data-updated/);
    assert.match(updateText, /"module":"memori"/);
    assert.match(updateText, /"source":"whatsapp"/);
    ac.abort();

    // Push subscribe & VAPID
    const subRes = await fetch(`${baseUrl}/api/push/subscribe`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        endpoint: 'https://example.invalid/push/test-sub-1',
        keys: { p256dh: 'dGVzdA==', auth: 'dGVzdA==' },
      }),
    });
    assert.equal(subRes.status, 201);
    assert.equal(pushRepo.list().length, 1);

    // Optional WEB_PIN + Guest Preview Mode (Zero-Leak) + Security Audit Logs
    process.env.WEB_PIN = '2468';
    const guestAuthStatus = await (await fetch(`${baseUrl}/api/auth/status`)).json();
    assert.equal(guestAuthStatus.required, true);
    assert.equal(guestAuthStatus.authenticated, false);
    assert.equal(guestAuthStatus.guestMode, true);
    // Guest can view HTML shell, but EVERY database API & uploads route MUST return 401!
    const guestHtml = await fetch(`${baseUrl}/`);
    assert.equal(guestHtml.status, 200);
    assert.match(await guestHtml.text(), /guest-mode-banner/);
    for (const lockedPath of ['/api/status', '/api/jadwal', '/api/tugas', '/api/memori', '/api/vault', '/api/pengeluaran', '/api/events', '/uploads/nonexistent.png']) {
      assert.equal((await fetch(`${baseUrl}${lockedPath}`)).status, 401, `Expected 401 for ${lockedPath} in Guest Mode`);
    }
    const badPin = await fetch(`${baseUrl}/api/auth/verify`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'User-Agent': 'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 Chrome/130.0.0.0 Mobile Safari/537.36',
      },
      body: JSON.stringify({ pin: '9999' }),
    });
    assert.equal(badPin.status, 401);

    const rightPin = await fetch(`${baseUrl}/api/auth/verify`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'User-Agent': 'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 Chrome/130.0.0.0 Mobile Safari/537.36',
      },
      body: JSON.stringify({ pin: '2468' }),
    });
    assert.equal(rightPin.status, 200);
    const cookie = rightPin.headers.get('set-cookie').split(';')[0];
    assert.equal((await fetch(`${baseUrl}/api/status`, { headers: { Cookie: cookie } })).status, 200);

    const auditRes = await fetch(`${baseUrl}/api/audit-logs`, { headers: { Cookie: cookie } });
    assert.equal(auditRes.status, 200);
    const auditData = await auditRes.json();
    assert.ok(auditData.stats.failedCount >= 1);
    assert.ok(auditData.stats.successCount >= 1);
    const loginRow = auditData.logs.find((l) => l.event === 'LOGIN_BERHASIL');
    assert.ok(loginRow && /Android 14.*Chrome 130/i.test(loginRow.device));

    const { handleSlashCommand: runLogCmd } = await import('../src/services/commands.js');
    const logMsg = await runLogCmd({ text: '/log', now: new Date() });
    assert.match(logMsg.text, /Log Keamanan Web Dashboard/);
    assert.match(logMsg.text, /PIN Salah/);

    process.env.WEB_PIN = '';
  });

  it('7. 0ms WhatsApp Slash Commands (/p, /cp, /w, /m, /v, /rv, /j, /s, /t, /td, /k, /rk, /help)', async () => {
    const { handleSlashCommand } = await import('../src/services/commands.js');
    const now = new Date('2026-11-24T10:00:00+07:00');

    // Non-slash returns null so natural chat goes to AI
    assert.equal(await handleSlashCommand({ text: 'halo bot', now }), null);

    // /help
    const help = await handleSlashCommand({ text: '/help', now });
    assert.match(help.text, /Daftar Perintah Cepat/);

    // /p + /cp (Memori with deskripsi & custom date)
    const pRes = await handleSlashCommand({
      text: '/p 2026-11-20 Menang lomba pidato | Ditraktir gelato setelah acara',
      now,
    });
    assert.match(pRes.text, /Brankas Memori/);
    assert.match(pRes.text, /gelato/i);

    const cpRes = await handleSlashCommand({ text: '/cp gelato', now });
    assert.match(cpRes.text, /Menang lomba pidato/);

    // /w & /m (Wishlist & Monthly Momen)
    const wAdd = await handleSlashCommand({ text: '/w Parfum vanilla | botol 50ml', now });
    assert.match(wAdd.text, /Parfum vanilla/);
    const wList = await handleSlashCommand({ text: '/w', now });
    assert.match(wList.text, /Parfum vanilla/);

    const mAdd = await handleSlashCommand({ text: '/m 2026-09-24 Mensiversary Kita bulanan | Dinner bareng', now });
    assert.match(mAdd.text, /Tiap Bulan/);
    const mList = await handleSlashCommand({ text: '/m', now });
    assert.match(mList.text, /Mensiversary Kita/);

    // /v & /rv (Vault save, list, get, rename)
    const vSave = await handleSlashCommand({ text: '/v film | Interstellar', now });
    assert.match(vSave.text, /Interstellar/);
    const vGet = await handleSlashCommand({ text: '/v film', now });
    assert.match(vGet.text, /Interstellar/);
    const rvRes = await handleSlashCommand({ text: '/rv film | Film Favorit', now });
    assert.match(rvRes.text, /Film Favorit/);

    // /j & /s (Schedule & Snooze)
    const jAdd = await handleSlashCommand({ text: '/j kamis 08:30 Presensi AI', now });
    assert.match(jAdd.text, /Jadwal Rutin Tersimpan/);
    const sRes = await handleSlashCommand({ text: '/s 15', now });
    assert.match(sRes.text, /10:15 WIB/);

    // /t & /td (Task add, list, complete)
    const tAdd = await handleSlashCommand({ text: '/t 2026-11-29 22:00 Basis Data | ERD Toko Online', now });
    assert.match(tAdd.text, /ERD Toko Online/);
    const tDone = await handleSlashCommand({ text: '/td ERD Toko', now });
    assert.match(tDone.text, /SELESAI/);

    // /k, /pm & /rk (Expense, Income & Finance summary)
    const kAdd = await handleSlashCommand({ text: '/k bakso 22rb, es teh 5k', now });
    assert.match(kAdd.text, /27\.000/);
    const pmAdd = await handleSlashCommand({ text: '/pm uang saku 500rb, freelance 200k', now });
    assert.match(pmAdd.text, /700\.000/);
    const rkRes = await handleSlashCommand({ text: '/rk hari', now });
    assert.match(rkRes.text, /Rekap Keuangan/);
    assert.match(rkRes.text, /Pemasukan/);
    assert.match(rkRes.text, /Saldo Bersih/);

    // Verify natural Indonesian fast-path for Pemasukan (including bare "masuk 20k" & "masuk 20k dari ortu")
    const { tryLocalFastIntent: tryFastIncome } = await import('../src/services/gemini.js');
    const natInc = tryFastIncome({ text: 'dapat uang saku 350rb', hasMedia: false, now });
    assert.equal(natInc?.intent, 'CATAT_PEMASUKAN');
    assert.equal(natInc?.payload?.expenses?.[0]?.nominal, 350000);
    assert.equal(natInc?.payload?.expenses?.[0]?.kategori, 'Uang Saku');

    const bareInc = tryFastIncome({ text: 'masuk 20k', hasMedia: false, now });
    assert.equal(bareInc?.intent, 'CATAT_PEMASUKAN');
    assert.equal(bareInc?.payload?.expenses?.[0]?.nominal, 20000);
    assert.equal(bareInc?.payload?.expenses?.[0]?.item, 'Uang Masuk');

    const numFirstInc = tryFastIncome({ text: 'masuk 50rb dari ortu', hasMedia: false, now });
    assert.equal(numFirstInc?.intent, 'CATAT_PEMASUKAN');
    assert.equal(numFirstInc?.payload?.expenses?.[0]?.nominal, 50000);
    assert.equal(numFirstInc?.payload?.expenses?.[0]?.kategori, 'Uang Saku');

    // Unknown command
    const unk = await handleSlashCommand({ text: '/ngasal', now });
    assert.match(unk.text, /tidak dikenali/i);

    // Natural Indonesian fast-path for Tugas & Jadwal (immune to Gemini 503 outages)
    const { tryLocalFastIntent } = await import('../src/services/gemini.js');
    const mon = new Date('2026-11-23T20:51:00+07:00'); // Senin
    const natTask = tryLocalFastIntent({
      text: 'tugas matkul pcd mempelajari segmentasi hari kamis besok',
      hasMedia: false,
      now: mon,
    });
    assert.equal(natTask.intent, 'TAMBAH_TUGAS');
    assert.equal(natTask.payload.matkul, 'PCD');
    assert.equal(natTask.payload.tanggal, '2026-11-26');
    assert.match(natTask.payload.judul, /segmentasi/i);

    const natSched = tryLocalFastIntent({
      text: 'Ingetin presensi tiap Selasa jam 07.50 matkul Sistem Terdistribusi',
      hasMedia: false,
      now: mon,
    });
    assert.equal(natSched.intent, 'TAMBAH_JADWAL');
    assert.equal(natSched.payload.hari, 'Selasa');
    assert.equal(natSched.payload.jam, '07:50');
    assert.equal(natSched.payload.is_rutin, true);

    // Partner memory & schedule check queries must NOT be misrouted to CEK_WISHLIST_MOMEN or SIMPAN_MEMORI
    for (const q of ['cek pacar', 'cek aktivitas pacar', 'aktivitas pacar', 'cek memori pacar']) {
      const mIntent = tryLocalFastIntent({ text: q, hasMedia: false, now: mon });
      assert.equal(mIntent?.intent, 'CARI_MEMORI', `Expected CARI_MEMORI for "${q}"`);
      const mOut = await executeIntent({ result: mIntent, rawText: q, now: mon });
      assert.match(mOut.text, /Aktivitas & Memori Pacar/);
    }

    const schedIntent = tryLocalFastIntent({ text: 'cek jadwal', hasMedia: false, now: mon });
    assert.equal(schedIntent?.intent, 'CEK_JADWAL');
    const schedOut = await executeIntent({ result: schedIntent, rawText: 'cek jadwal', now: mon });
    assert.match(schedOut.text, /Jadwal/);
  });

  it('8. Power Features: Budget Alert + CSV Export, Quick Reminder (/r), Spotlight Search, Habits (/h), Focus (/fokus)', async () => {
    const { handleSlashCommand } = await import('../src/services/commands.js');
    const { checkBudgetThresholds } = await import('../src/services/budget.js');
    const { checkQuickReminders, checkFocusSessions } = await import('../src/services/scheduler.js');
    const { tryLocalFastIntent } = await import('../src/services/gemini.js');
    const { getWibParts } = await import('../src/utils/time.js');
    const todayStr = getWibParts().dateStr;
    const monthStr = getWibParts().monthStr;
    const now = new Date(`${todayStr}T14:00:00+07:00`);

    // 1. Budget limit + 80%/100% alert trigger + CSV Export
    const putBudget = await fetch(`${baseUrl}/api/budgets`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ monthlyLimit: 50000, byCategory: { 'Makan & Minum': 30000 } }),
    });
    assert.equal(putBudget.status, 200);
    const { pengeluaranRepo: expRepoTest, stateRepo: stRepoTest } = await import('../src/config/db.js');
    stRepoTest.setJson('budget_alerts_sent', {});
    expRepoTest.create({ tanggal: todayStr, item: 'Makan malam', nominal: 45000, kategori: 'Makan & Minum', tipe: 'PENGELUARAN' });
    const alerts = await checkBudgetThresholds(monthStr);
    assert.ok(alerts.some((a) => a.scope === 'total' && a.level >= 80));
    assert.ok(alerts.some((a) => a.scope === 'Makan & Minum' && a.level === 100));

    const csvRes = await fetch(`${baseUrl}/api/pengeluaran/export?month=${monthStr}`);
    assert.equal(csvRes.status, 200);
    const csvText = await csvRes.text();
    assert.match(csvText, /Tanggal,Tipe,Item,Kategori,Nominal/);
    assert.match(csvText, /Makan malam/);
    assert.match(csvText, /Saldo Bersih Keseluruhan/);

    // 1b. Verify cumulative All-Time Total Balance across different months (Saldo Bersih Keseluruhan)
    const beforeAll = expRepoTest.getAllTimeTotals();
    const pastInc = expRepoTest.create({
      tanggal: '2025-01-15',
      item: 'Tabungan Awal Lintas Bulan',
      nominal: 1000000,
      kategori: 'Uang Saku',
      tipe: 'PEMASUKAN',
    });
    const finApi = await (await fetch(`${baseUrl}/api/pengeluaran?month=${monthStr}`)).json();
    assert.equal(finApi.allTimeBalance, beforeAll.balance + 1000000);
    assert.equal(finApi.allTimeIncome, beforeAll.totalIncome + 1000000);
    assert.notEqual(finApi.allTimeBalance, finApi.balance); // all-time includes 2025-01, selected month does not

    const statusApi = await (await fetch(`${baseUrl}/api/status`)).json();
    assert.equal(statusApi.overview.totalBalance, finApi.allTimeBalance);

    const rkSemua = await handleSlashCommand({ text: '/rk semua', now });
    assert.match(rkSemua.text, /Saldo Bersih Keseluruhan/);
    expRepoTest.remove(pastInc.id);

    // 2. Quick Reminder (/r + natural fast-path + scheduler firing)
    const rCmd = await handleSlashCommand({ text: '/r 15m angkat jemuran', now });
    assert.match(rCmd.text, /14:15 WIB/);
    const natRem = tryLocalFastIntent({ text: 'ingetin 30 menit lagi matiin kompor', hasMedia: false, now });
    assert.equal(natRem?.intent, 'TAMBAH_REMINDER');
    assert.equal(natRem?.payload?.menit_tunda, 30);
    const firedRem = await checkQuickReminders(new Date(`${todayStr}T14:16:00+07:00`));
    assert.equal(firedRem, 1);

    // 3. Habit Tracker (/h + add, check-in, API 56-day streak grid)
    const hAdd = await handleSlashCommand({ text: '/h + Olahraga | 30 menit', now });
    assert.match(hAdd.text, /Olahraga/);
    const hCheck = await handleSlashCommand({ text: '/h olahraga', now });
    assert.match(hCheck.text, /Streak saat ini: \*1 hari/);
    const habitsApi = await (await fetch(`${baseUrl}/api/habits?days=56`)).json();
    assert.equal(habitsApi.grid.length, 56);
    assert.equal(habitsApi.summary.doneTodayCount, 1);

    // 4. Focus / Pomodoro Timer (/fokus + scheduler completion)
    const fStart = await handleSlashCommand({ text: '/fokus 25 belajar PCD', now });
    assert.match(fStart.text, /Mode Fokus Dimulai \(25 menit\)/);
    const fDone = await checkFocusSessions(new Date(`${todayStr}T14:26:00+07:00`));
    assert.equal(fDone, 1);
    const focusApi = await (await fetch(`${baseUrl}/api/focus`)).json();
    assert.equal(focusApi.stats.todaySessions, 1);
    assert.equal(focusApi.stats.todayMinutes, 25);

    // 5. Global Spotlight Search API
    const searchRes = await (await fetch(`${baseUrl}/api/search?q=olahraga`)).json();
    assert.ok(searchRes.total >= 1 && searchRes.habits.length >= 1);

    // 6. Natural fast-path for AI Partner Recommendations & Recap + ensure birthday/year is NOT hijacked as expense
    const ideaIntent = tryLocalFastIntent({ text: 'ide kado buat dia', hasMedia: false, now });
    assert.equal(ideaIntent?.intent, 'REKOMENDASI_PACAR');
    const recapIntent = tryLocalFastIntent({ text: 'rekap memori bulan ini', hasMedia: false, now });
    assert.equal(recapIntent?.intent, 'IDE_PACAR');
    assert.equal(recapIntent?.payload?.kata_kunci, 'REKAP');
    assert.equal(tryLocalFastIntent({ text: 'pacarku lahir 12 desember 2003', hasMedia: false, now }), null);
    assert.equal(tryLocalFastIntent({ text: 'ulang tahun ibu 5 mei 1978', hasMedia: false, now }), null);
  });

  it('9. New 4 Features: Study Notes (catatan_kuliah), AI Telemetry, Smart Date/Gift Planner, Calendar ICS Feed & Zero-Emoji Frontend', async () => {
    const { aiLogRepo, getCalendarFeedToken } = await import('../src/config/db.js');
    const { tryLocalFastIntent, PRIMARY_GEMINI_MODEL } = await import('../src/services/gemini.js');
    const { handleSlashCommand } = await import('../src/services/commands.js');
    const now = new Date('2026-11-25T10:00:00+07:00');

    // === FITUR 1: Catatan Kuliah & Ide ===
    assert.equal(PRIMARY_GEMINI_MODEL, 'gemini-3.8-flash');
    const noteSaveOutcome = await executeIntent({
      result: {
        intent: 'SIMPAN_CATATAN',
        reply_message: 'Siap, catatan kuliah sudah dirangkum!',
        payload: {
          judul: 'Enkripsi Simetris AES',
          kategori: 'Kriptografi',
          ringkasan: '- AES menggunakan ukuran blok 128-bit\n- Panjang kunci 128, 192, atau 256-bit\n- Terdiri dari SubBytes, ShiftRows, MixColumns, AddRoundKey',
        },
      },
      mediaType: 'audio',
      now,
    });
    assert.match(noteSaveOutcome.text, /Enkripsi Simetris AES/);
    assert.match(noteSaveOutcome.text, /VOICE/);

    // Fast-path CARI_CATATAN must NOT collide with CARI_VAULT or CARI_MEMORI
    const cariNoteIntent = tryLocalFastIntent({
      text: 'Cari catatan kuliah Kriptografi tentang enkripsi',
      hasMedia: false,
      now,
    });
    assert.equal(cariNoteIntent?.intent, 'CARI_CATATAN');
    const cariNoteOutcome = await executeIntent({ result: cariNoteIntent, rawText: 'Cari catatan kuliah Kriptografi tentang enkripsi', now });
    assert.match(cariNoteOutcome.text, /Enkripsi Simetris AES/);

    // /n slash command + REST API CRUD + Spotlight search
    const nAdd = await handleSlashCommand({ text: '/n Ide Proyek | Aplikasi Kasir | - Offline-first SQLite\n- Cetak struk thermal', now });
    assert.match(nAdd.text, /Aplikasi Kasir/);
    const nSearch = await handleSlashCommand({ text: '/n cari kasir', now });
    assert.match(nSearch.text, /Aplikasi Kasir/);

    const listCatatanRes = await (await fetch(`${baseUrl}/api/catatan`)).json();
    assert.ok(listCatatanRes.items.length >= 2);
    assert.ok(listCatatanRes.categories.includes('Kriptografi'));

    const postNote = await fetch(`${baseUrl}/api/catatan`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ judul: 'Raft Consensus', kategori: 'Sistem Terdistribusi', ringkasan: '- Leader election\n- Log replication', sumber_tipe: 'IMAGE' }),
    });
    assert.equal(postNote.status, 201);
    const createdNote = await postNote.json();
    assert.equal(createdNote.sumber_tipe, 'IMAGE');

    const spotNote = await (await fetch(`${baseUrl}/api/search?q=Enkripsi`)).json();
    assert.ok(spotNote.catatan.length >= 1);

    // === FITUR 2: AI Telemetry & Server Health ===
    aiLogRepo.record({ provider: 'GEMINI', status: 'SUCCESS', latency_ms: 420, model: 'gemini-3.8-flash' });
    aiLogRepo.record({ provider: 'GROQ', status: 'FALLBACK', latency_ms: 610, model: 'qwen/qwen3.8-27b' });

    const telRes = await fetch(`${baseUrl}/api/telemetry`);
    assert.equal(telRes.status, 200);
    const tel = await telRes.json();
    assert.equal(tel.ai.primaryGeminiModel, 'gemini-3.8-flash');
    assert.ok(tel.ai.gemini.todayRequests >= 1);
    assert.ok(tel.ai.groq.fallbackCount >= 1);
    assert.ok(tel.ai.lastFallback && tel.ai.lastFallback.provider === 'GROQ');
    assert.ok(tel.server.ramRssBytes > 0);
    assert.ok(tel.server.dbSizeBytes > 0);
    assert.ok(typeof tel.server.uptimeSeconds === 'number');

    // === FITUR 3: Smart Date & Gift Assistant ===
    const dateFast = tryLocalFastIntent({ text: 'Weekend ini enaknya ngajak dia ke mana?', hasMedia: false, now });
    assert.equal(dateFast?.intent, 'REKOMENDASI_PACAR');

    const giftFast = tryLocalFastIntent({ text: 'Kasih rekomendasi kado buat dia di bawah 200rb', hasMedia: false, now });
    assert.equal(giftFast?.intent, 'REKOMENDASI_PACAR');
    assert.equal(giftFast?.payload?.budget, 200000);

    // Ensure /api/pacar/rekomendasi works (temporarily clear keys so test runs deterministic offline without network flakiness)
    const savedGemKey = process.env.GEMINI_API_KEY;
    const savedGroqKey = process.env.GROQ_API_KEY;
    process.env.GEMINI_API_KEY = '';
    process.env.GROQ_API_KEY = '';
    try {
      const recRes = await fetch(`${baseUrl}/api/pacar/rekomendasi`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ mode: 'gift', budget: 200000 }),
      });
      assert.equal(recRes.status, 200);
      const recData = await recRes.json();
      assert.equal(recData.mode, 'gift');
      assert.equal(recData.budget, 200000);
      assert.ok(recData.memoriesUsed <= 15);
      assert.match(recData.content, /200\.000/);
    } finally {
      process.env.GEMINI_API_KEY = savedGemKey || '';
      process.env.GROQ_API_KEY = savedGroqKey || '';
    }

    // === FITUR 4: Calendar Sync (.ics Feed + Token Guard) ===
    // Ensure at least one active task exists for VEVENT verification
    await fetch(`${baseUrl}/api/tugas`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ judul: 'Presentasi Kriptografi', matkul: 'Kriptografi', deadline: '2026-12-01 15:00' }),
    });

    process.env.WEB_PIN = '121203';
    try {
      const unauthIcs = await fetch(`${baseUrl}/api/calendar.ics`);
      assert.equal(unauthIcs.status, 401);

      const infoRes = await fetch(`${baseUrl}/api/calendar/info`, {
        headers: { 'x-web-pin': '121203' },
      });
      assert.equal(infoRes.status, 200);
      const calInfo = await infoRes.json();
      assert.equal(calInfo.token, getCalendarFeedToken());
      assert.ok(calInfo.jadwalCount >= 1);
      assert.ok(calInfo.tugasCount >= 1);

      const icsRes = await fetch(`${baseUrl}${calInfo.path}`);
      assert.equal(icsRes.status, 200);
      assert.match(icsRes.headers.get('content-type') || '', /text\/calendar/i);
      const icsText = await icsRes.text();
      assert.match(icsText, /BEGIN:VCALENDAR/);
      assert.match(icsText, /TZID:Asia\/Jakarta/);
      assert.match(icsText, /RRULE:FREQ=WEEKLY;BYDAY=/);
      assert.match(icsText, /UID:jadwal-/);
      assert.match(icsText, /UID:tugas-/);
      assert.match(icsText, /END:VCALENDAR/);
    } finally {
      process.env.WEB_PIN = '';
    }

    // === ZERO EMOJI POLICY CHECK ON FRONTEND ===
    const emojiRe = /\p{Extended_Pictographic}/u;
    for (const rel of ['public/index.html', 'public/css/style.css', 'public/js/app.js']) {
      const content = fs.readFileSync(path.join(process.cwd(), rel), 'utf8');
      assert.equal(emojiRe.test(content), false, `Found prohibited emoji in ${rel}`);
    }
  });

  it('10. Repeating Presensi Reminder every 20 minutes until user replies "ok" (WA + API)', async () => {
    const { jadwalRepo, presensiPendingRepo } = await import('../src/config/db.js');
    const { checkSchedules, checkPendingPresensi } = await import('../src/services/scheduler.js');
    const { tryAcknowledgePendingPresensi } = await import('../src/services/whatsapp.js');
    const { handleSlashCommand } = await import('../src/services/commands.js');

    // Clear any prior pending items from earlier tests
    presensiPendingRepo.acknowledgeAll('2026-11-25 00:00');

    // Create a routine class schedule on Rabu 12:30 (defaults to repeat_until_ok=1, repeat_interval_min=20)
    const sched = jadwalRepo.create({
      nama: 'Presensi Sistem Informasi',
      hari: 'Rabu',
      jam: '12:30',
      is_rutin: 1,
    });
    assert.equal(sched.repeat_until_ok, 1);
    assert.equal(sched.repeat_interval_min, 20);

    // 1. Trigger at 12:30 WIB -> creates pending presensi scheduled for 12:50
    const t0 = new Date('2026-11-25T12:30:00+07:00');
    const fired0 = await checkSchedules(t0);
    assert.ok(fired0 >= 1);
    const activeAfterStart = presensiPendingRepo.listActive();
    assert.equal(activeAfterStart.length, 1);
    assert.equal(activeAfterStart[0].next_trigger_at, '2026-11-25 12:50');
    assert.equal(activeAfterStart[0].repeat_count, 1);

    // 2. At 12:45 (+15m) -> should NOT fire yet
    const fired15 = await checkPendingPresensi(new Date('2026-11-25T12:45:00+07:00'));
    assert.equal(fired15, 0);

    // 3. At 12:50 (+20m) -> fires repeat #2 and reschedules to 13:10
    const fired20 = await checkPendingPresensi(new Date('2026-11-25T12:50:00+07:00'));
    assert.equal(fired20, 1);
    let current = presensiPendingRepo.listActive()[0];
    assert.equal(current.repeat_count, 2);
    assert.equal(current.next_trigger_at, '2026-11-25 13:10');

    // 4. At 13:10 (+40m) -> fires repeat #3 and reschedules to 13:30
    const fired40 = await checkPendingPresensi(new Date('2026-11-25T13:10:00+07:00'));
    assert.equal(fired40, 1);
    current = presensiPendingRepo.listActive()[0];
    assert.equal(current.repeat_count, 3);
    assert.equal(current.next_trigger_at, '2026-11-25 13:30');

    // 5. User replies "ok" via WhatsApp -> 0ms instant stop
    const ackReply = tryAcknowledgePendingPresensi('ok', new Date('2026-11-25T13:12:00+07:00'));
    assert.ok(ackReply && /Presensi Dikonfirmasi/.test(ackReply.text));
    assert.equal(presensiPendingRepo.listActive().length, 0);

    // 6. At 13:30 -> completely silent (0 fired)
    const fired60 = await checkPendingPresensi(new Date('2026-11-25T13:30:00+07:00'));
    assert.equal(fired60, 0);

    // 7. Replying "ok" when nothing is pending returns null (does not hijack normal chat)
    assert.equal(tryAcknowledgePendingPresensi('ok', new Date('2026-11-25T13:35:00+07:00')), null);

    // 8. Also test API /api/jadwal/pending & /api/jadwal/pending/ack + /ok slash command
    presensiPendingRepo.create({
      jadwal_id: sched.id,
      nama: sched.nama,
      tanggal: '2026-11-25',
      jam_awal: '12:30',
      interval_menit: 20,
      next_trigger_at: '2026-11-25 14:00',
    });
    const pendingApi = await (await fetch(`${baseUrl}/api/jadwal/pending`)).json();
    assert.equal(pendingApi.length, 1);
    const ackApi = await fetch(`${baseUrl}/api/jadwal/pending/ack`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({}),
    });
    assert.equal(ackApi.status, 200);
    assert.equal(presensiPendingRepo.listActive().length, 0);

    const slashOk = await handleSlashCommand({ text: '/ok', now: new Date('2026-11-25T14:05:00+07:00') });
    assert.match(slashOk.text, /Tidak ada pengingat presensi/);

    // 9. Distinguish Normal Alarm vs Presensi Alarm (normal alarm fires ONCE, NEVER repeats every 20m or asks "ok")
    const { tryLocalFastIntent } = await import('../src/services/gemini.js');
    const fri = new Date('2026-11-27T10:00:00+07:00');
    const normalAlarmIntent = tryLocalFastIntent({
      text: 'pasang alarm hari ini jam 14:00 Mulai Percobaan Unet/DeepLab',
      hasMedia: false,
      now: fri,
    });
    assert.equal(normalAlarmIntent?.intent, 'TAMBAH_JADWAL');
    assert.equal(normalAlarmIntent?.payload?.is_presensi, false);

    const normalExec = await executeIntent({
      result: normalAlarmIntent,
      rawText: 'pasang alarm hari ini jam 14:00 Mulai Percobaan Unet/DeepLab',
      now: fri,
    });
    assert.match(normalExec.text, /Alarm Biasa/);

    const normalRow = jadwalRepo.list().find((j) => /Unet\/DeepLab/i.test(j.nama));
    assert.ok(normalRow);
    assert.equal(normalRow.repeat_until_ok, 0);

    // Firing normal alarm at 14:00 sends 1x alarm message and creates ZERO presensi_pending
    const beforeNormalWa = sentWaMessages.length;
    const firedNormal = await checkSchedules(new Date('2026-11-27T14:00:00+07:00'));
    assert.equal(firedNormal, 1);
    assert.equal(presensiPendingRepo.listActive().length, 0);
    const lastNormalMsg = sentWaMessages[sentWaMessages.length - 1];
    assert.ok(sentWaMessages.length === beforeNormalWa + 1);
    assert.doesNotMatch(lastNormalMsg, /presensi|balas \*"ok"\*/i);
    assert.equal(await checkPendingPresensi(new Date('2026-11-27T14:20:00+07:00')), 0);

    // Explicit presensi one-shot still repeats until "ok"
    const presensiOneShot = jadwalRepo.create({
      nama: 'Presensi Pengganti Data Mining',
      tanggal: '2026-11-27',
      jam: '15:00',
      is_rutin: 0,
    });
    assert.equal(presensiOneShot.repeat_until_ok, 1);

    // Routine non-class personal alarm (e.g. "Alarm Bangun Pagi") defaults to normal alarm (repeat_until_ok = 0)
    const routinePersonalAlarm = jadwalRepo.create({
      nama: 'Alarm Bangun Pagi',
      hari: 'Senin',
      jam: '05:30',
      is_rutin: 1,
    });
    assert.equal(routinePersonalAlarm.repeat_until_ok, 0);
  });

  it('11. MacroDroid Loud Ring ([ALARM-RING]) per-alarm AI detection, /ring command & global settings', async () => {
    const { jadwalRepo, reminderRepo, settingsRepo } = await import('../src/config/db.js');
    const { tryLocalFastIntent } = await import('../src/services/gemini.js');
    const { handleSlashCommand } = await import('../src/services/commands.js');
    const { checkSchedules, checkQuickReminders } = await import('../src/services/scheduler.js');

    const morning = new Date('2026-11-28T09:00:00+07:00'); // Sabtu 09:00

    // 1. "ingatkan aku jam 2 siang pakai ring" -> 14:00 today, normal alarm (repeat=0), ring_loud=1
    const ringIntent = tryLocalFastIntent({
      text: 'ingatkan aku jam 2 siang pakai ring',
      hasMedia: false,
      now: morning,
    });
    assert.equal(ringIntent?.intent, 'TAMBAH_JADWAL');
    assert.equal(ringIntent?.payload?.jam, '14:00');
    assert.equal(ringIntent?.payload?.tanggal, '2026-11-28');
    assert.equal(ringIntent?.payload?.is_presensi, false);
    assert.equal(ringIntent?.payload?.ring_loud, true);

    const ringExec = await executeIntent({
      result: ringIntent,
      rawText: 'ingatkan aku jam 2 siang pakai ring',
      now: morning,
    });
    assert.match(ringExec.text, /Dering Keras \[RING\]/);

    // Fire at 14:00 -> MUST include [ALARM-RING] on WA AND publish priority 5 to ntfy
    const beforeFire = sentWaMessages.length;
    const beforeNtfy = sentNtfyPayloads.length;
    await checkSchedules(new Date('2026-11-28T14:00:00+07:00'));
    assert.equal(sentWaMessages.length, beforeFire + 1);
    assert.ok(sentWaMessages[sentWaMessages.length - 1].startsWith('[ALARM-RING]\n'));
    assert.equal(sentNtfyPayloads.length, beforeNtfy + 1);
    assert.equal(sentNtfyPayloads[sentNtfyPayloads.length - 1].priority, 5);
    assert.match(sentNtfyPayloads[sentNtfyPayloads.length - 1].topic, /^pa-ring-[a-f0-9]{16}$/);

    // 2. Normal alarm WITHOUT ring ("ingatkan aku jam 3 siang baca jurnal") -> ring_loud=0 -> NO [ALARM-RING] and NO ntfy
    const silentIntent = tryLocalFastIntent({
      text: 'ingatkan aku jam 3 siang baca jurnal',
      hasMedia: false,
      now: morning,
    });
    assert.equal(silentIntent?.intent, 'TAMBAH_JADWAL');
    assert.equal(silentIntent?.payload?.jam, '15:00');
    assert.equal(silentIntent?.payload?.ring_loud, false);
    await executeIntent({ result: silentIntent, rawText: 'ingatkan aku jam 3 siang baca jurnal', now: morning });
    const ntfyBeforeSilent = sentNtfyPayloads.length;
    await checkSchedules(new Date('2026-11-28T15:00:00+07:00'));
    assert.doesNotMatch(sentWaMessages[sentWaMessages.length - 1], /\[ALARM-RING\]/);
    assert.equal(sentNtfyPayloads.length, ntfyBeforeSilent);

    // 3. Quick reminder with ring ("ingetin 30 menit lagi matiin kompor pakai ring" + "/r 10m cek oven ring")
    const qRemIntent = tryLocalFastIntent({
      text: 'ingetin 30 menit lagi matiin kompor pakai ring',
      hasMedia: false,
      now: morning,
    });
    assert.equal(qRemIntent?.intent, 'TAMBAH_REMINDER');
    assert.equal(qRemIntent?.payload?.ring_loud, true);
    assert.equal(qRemIntent?.payload?.judul, 'matiin kompor');

    const rSlash = await handleSlashCommand({ text: '/r 10m cek oven ring', now: morning });
    assert.match(rSlash.text, /Dering Keras \[RING\]/);
    const remRow = reminderRepo.list({ selesai: 0 }).find((r) => r.pesan === 'cek oven');
    assert.ok(remRow && remRow.ring_loud === 1);

    await checkQuickReminders(new Date('2026-11-28T09:11:00+07:00'));
    assert.ok(sentWaMessages[sentWaMessages.length - 1].startsWith('[ALARM-RING]\n'));

    // 4. /ring immediate & /ring 5 delayed + POST /api/actions/test-ring
    const beforeTestRing = sentWaMessages.length;
    const ringCmdNow = await handleSlashCommand({ text: '/ring', now: morning });
    assert.equal(ringCmdNow?.skipReply, true);
    assert.equal(sentWaMessages.length, beforeTestRing + 1);
    assert.ok(sentWaMessages[sentWaMessages.length - 1].startsWith('[ALARM-RING]\n'));

    const ringCmdDelay = await handleSlashCommand({ text: '/ring 5', now: morning });
    assert.match(ringCmdDelay.text, /5 detik/);

    const apiRing = await fetch(`${baseUrl}/api/actions/test-ring`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ delaySeconds: 0 }),
    });
    assert.equal(apiRing.status, 200);
    const apiRingJson = await apiRing.json();
    assert.equal(apiRingJson.ok, true);
    assert.equal(apiRingJson.result?.ringLoud, true);

    // 5. /ntfy command + Global settings toggle persists cleanly via API
    const ntfyCmd = await handleSlashCommand({ text: '/ntfy', now: morning });
    const currentTopic = settingsRepo.getNotificationSettings().ntfyTopic;
    assert.ok(ntfyCmd?.text.includes(currentTopic));

    const putSet = await fetch(`${baseUrl}/api/settings/notifications`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ ringOnNormalAlarm: true, ntfyTopic: 'pa-custom-topic-01' }),
    });
    assert.equal(putSet.status, 200);
    assert.equal(settingsRepo.getNotificationSettings().ringOnNormalAlarm, true);
    assert.equal(settingsRepo.getNotificationSettings().ntfyTopic, 'pa-custom-topic-01');
    settingsRepo.updateNotificationSettings({ ringOnNormalAlarm: false, ntfyTopic: currentTopic });

    // Confirm jadwalRepo stores ring_loud=1 when created directly
    const jDirect = jadwalRepo.create({ nama: 'Telpon Bangun', tanggal: '2026-11-29', jam: '05:00', is_rutin: 0, ring_loud: 1 });
    assert.equal(jDirect.ring_loud, 1);
  });

  it('12. Outbound Alarm to Another Number (Daily 06:00 -> repeats until target replies "ok", Zero-Leak Security)', async () => {
    const { contactRepo, outboundAlarmRepo, outboundPendingRepo } = await import('../src/config/db.js');
    const { tryLocalFastIntent } = await import('../src/services/gemini.js');
    const { handleSlashCommand } = await import('../src/services/commands.js');
    const { checkOutboundAlarms, checkOutboundPending } = await import('../src/services/scheduler.js');
    const { handleTargetOkReply } = await import('../src/services/whatsapp.js');

    const now = new Date('2026-11-28T20:00:00+07:00');

    // 1. Save contact alias via natural fast-path ("simpan kontak pacar 081299988877")
    const contactIntent = tryLocalFastIntent({ text: 'simpan kontak pacar 081299988877', hasMedia: false, now });
    assert.equal(contactIntent?.intent, 'SIMPAN_KONTAK');
    const contactExec = await executeIntent({ result: contactIntent, rawText: 'simpan kontak pacar 081299988877', now });
    assert.match(contactExec.text, /6281299988877/);
    assert.equal(contactRepo.findByNameOrNumber('pacar')?.nomor, '6281299988877');

    // 2. Schedule daily 06:00 repeating outbound alarm via natural fast-path
    const outText = 'Setiap hari mulai jam 6 pagi kirim alarm ke pacar "Bangun kuliah!" tiap 10 menit sampai balas ok';
    const outIntent = tryLocalFastIntent({ text: outText, hasMedia: false, now });
    assert.equal(outIntent?.intent, 'KIRIM_ALARM_ORANG');
    assert.equal(outIntent?.payload?.mode_jadwal, 'HARIAN');
    assert.equal(outIntent?.payload?.jam, '06:00');
    assert.equal(outIntent?.payload?.interval_menit, 10);
    assert.equal(outIntent?.payload?.ulang_sampai_ok, true);

    const outExec = await executeIntent({ result: outIntent, rawText: outText, now });
    assert.match(outExec.text, /Alarm Nomor Lain Tersimpan/);
    assert.match(outExec.text, /Setiap Hari mulai pukul \*06:00 WIB\*/);

    // 2B. Natural Indonesian "tiap pagi jam 6" + possessive "pacarku" & contact catatan match
    contactRepo.upsert({ nama: 'Yuna', nomor: '081277766655', catatan: 'pacar kesayangan' });
    const pagiText = "kirim alarm ke pacarku dengan pesan 'bangun' tiap pagi jam 6 sampai dia balas ok";
    const pagiIntent = tryLocalFastIntent({ text: pagiText, hasMedia: false, now });
    assert.equal(pagiIntent?.intent, 'KIRIM_ALARM_ORANG');
    assert.equal(pagiIntent?.payload?.mode_jadwal, 'HARIAN');
    assert.equal(pagiIntent?.payload?.jam, '06:00');
    assert.equal(pagiIntent?.payload?.judul, 'Bangun');
    assert.equal(pagiIntent?.payload?.ulang_sampai_ok, true);
    assert.equal(contactRepo.findByNameOrNumber('pacarku')?.nama, 'Pacar');

    // Regression: exact user phrasing starting with "kirim alarm ke pacarku ..." + "interval pengulangan 15 menit" MUST NOT be hijacked by CARI_VAULT!
    const exactUserMsg =
      'kirim alarm ke pacarku dengan pesan "SAYAAANGGGG APIIIII" tiap pagi mulai dari jam 6 sampai dibalas ok, ulangi tiap pagi jam segitu, interval pengulangan 15 menit';
    const exactIntent = tryLocalFastIntent({ text: exactUserMsg, hasMedia: false, now });
    assert.equal(exactIntent?.intent, 'KIRIM_ALARM_ORANG');
    assert.equal(exactIntent?.payload?.mode_jadwal, 'HARIAN');
    assert.equal(exactIntent?.payload?.jam, '06:00');
    assert.equal(exactIntent?.payload?.judul, 'SAYAAANGGGG APIIIII');
    assert.equal(exactIntent?.payload?.interval_menit, 15);
    assert.equal(exactIntent?.payload?.ulang_sampai_ok, true);

    // Regression 2: "kirim alarm juga ke pacarku tiap jam 20.00 setiap hari ... pesannya ..." MUST NOT be hijacked by Rule 6C TAMBAH_JADWAL!
    const exactUserMsg2 =
      'kirim alarm juga ke pacarku tiap jam 20.00 setiap hari, hanya untuk memastikan aja dia udah hidupin api atau belum, alarm mati sampai dia jawab udah, pesannya "Sayaanggg apinya udah kamu hidupin belum sayaanggg?"';
    const exactIntent2 = tryLocalFastIntent({ text: exactUserMsg2, hasMedia: false, now });
    assert.equal(exactIntent2?.intent, 'KIRIM_ALARM_ORANG');
    assert.equal(exactIntent2?.payload?.mode_jadwal, 'HARIAN');
    assert.equal(exactIntent2?.payload?.jam, '20:00');
    assert.equal(exactIntent2?.payload?.judul, 'Sayaanggg apinya udah kamu hidupin belum sayaanggg?');
    assert.equal(exactIntent2?.payload?.ulang_sampai_ok, true);

    // Regression 3: Conversational outbound phrasing to saved contact ("Yuna") must NEVER be hijacked as personal TAMBAH_JADWAL
    const convOutbound = tryLocalFastIntent({
      text: 'tolong dong nanti tiap malam jam 20.00 kirimin pengingat buat yuna supaya dia minum vitamin sampai dia jawab udah',
      hasMedia: false,
      now,
    });
    assert.notEqual(convOutbound?.intent, 'TAMBAH_JADWAL');

    // 3. Fire at 06:00 WIB next morning -> sends #1 to target & queues repeat for 06:10
    const beforeTarget = sentTargetMessages.length;
    const fired0600 = await checkOutboundAlarms(new Date('2026-11-29T06:00:00+07:00'));
    assert.equal(fired0600, 1);
    assert.equal(sentTargetMessages.length, beforeTarget + 1);
    assert.equal(sentTargetMessages[sentTargetMessages.length - 1].phone, '6281299988877');
    assert.match(sentTargetMessages[sentTargetMessages.length - 1].text, /Bangun kuliah!/);
    assert.equal(outboundPendingRepo.listActiveByPhone('6281299988877').length, 1);

    // 4. Fire repeat #2 at 06:10 WIB -> target gets Pengingat #2
    const fired0610 = await checkOutboundPending(new Date('2026-11-29T06:10:00+07:00'));
    assert.equal(fired0610, 1);
    assert.match(sentTargetMessages[sentTargetMessages.length - 1].text, /Pengingat #2/);

    // 5. ZERO-LEAK CHECK: Random stranger replying "ok" -> SILENT DROP (null) & does NOT stop target's alarm
    const strangerAck = handleTargetOkReply(
      { remoteJid: '6289999999999@s.whatsapp.net', fromMe: false },
      'ok',
      new Date('2026-11-29T06:11:00+07:00')
    );
    assert.equal(strangerAck, null);
    assert.equal(outboundPendingRepo.listActiveByPhone('6281299988877').length, 1);

    // 6. ZERO-LEAK CHECK: Target sending unrelated text ("siapa nih") -> SILENT DROP & alarm stays active
    const targetOther = handleTargetOkReply(
      { remoteJid: '6281299988877@s.whatsapp.net', fromMe: false },
      'siapa nih',
      new Date('2026-11-29T06:12:00+07:00')
    );
    assert.equal(targetOther, null);
    assert.equal(outboundPendingRepo.listActiveByPhone('6281299988877').length, 1);

    // 7. Target replies "ok" -> stops immediately + polite target reply + owner report!
    const targetAck = handleTargetOkReply(
      { remoteJid: '6281299988877@s.whatsapp.net', fromMe: false },
      'ok',
      new Date('2026-11-29T06:13:00+07:00')
    );
    assert.ok(targetAck);
    assert.match(targetAck.targetReply, /dihentikan/i);
    assert.match(targetAck.ownerReport, /6281299988877/);
    assert.equal(outboundPendingRepo.listActiveByPhone('6281299988877').length, 0);

    // 8. At 06:20 -> completely silent (0 fired)
    assert.equal(await checkOutboundPending(new Date('2026-11-29T06:20:00+07:00')), 0);

    // 9. Slash commands (/kontak, /kirim sekarang, /stopkirim) + REST API (/api/outbound, /api/contacts)
    const kNow = await handleSlashCommand({ text: '/kirim pacar sekarang | Jangan lupa minum obat | 5', now });
    assert.match(kNow.text, /Alarm Terkirim Sekarang/);
    assert.equal(outboundPendingRepo.listActiveByPhone('6281299988877').length, 1);

    const stopRes = await handleSlashCommand({ text: '/stopkirim pacar', now });
    assert.match(stopRes.text, /dihentikan/i);
    assert.equal(outboundPendingRepo.listActiveByPhone('6281299988877').length, 0);

    const outApi = await (await fetch(`${baseUrl}/api/outbound`)).json();
    assert.ok(outApi.alarms.length >= 1 && outApi.contacts.length >= 1);
    assert.ok(outboundAlarmRepo.list().length >= 1);

    // 10. Dual-recipient natural command ("nanti malem jam 8 ingetin aku dan pacarku buat steril in soflens") at 07:00 AM
    const morningNow = new Date('2026-12-04T07:00:00+07:00');
    const dualText = 'nanti malem jam 8 ingetin aku dan pacarku buat steril in soflens';
    const dualIntent = tryLocalFastIntent({ text: dualText, hasMedia: false, now: morningNow });
    assert.equal(dualIntent?.intent, 'KIRIM_ALARM_ORANG');
    assert.equal(dualIntent?.payload?.also_notify_owner, true);
    assert.equal(dualIntent?.payload?.target_kontak, 'pacarku');
    assert.equal(dualIntent?.payload?.jam, '20:00');
    assert.equal(dualIntent?.payload?.tanggal, '2026-12-04');
    assert.equal(dualIntent?.payload?.judul, 'Steril in soflens');
    assert.equal(dualIntent?.payload?.ulang_sampai_ok, false);

    const dualExec = await executeIntent({ result: dualIntent, rawText: dualText, now: morningNow });
    assert.match(dualExec.text, /Pengingat Ganda Tersimpan/i);
    assert.match(dualExec.text, /Steril in soflens/);

    const ownerDualRow = jadwalRepo.list().find((j) => j.nama === 'Steril in soflens' && j.jam === '20:00');
    const targetDualRow = outboundAlarmRepo.list().find((a) => a.pesan === 'Steril in soflens' && a.jam === '20:00');
    assert.ok(ownerDualRow, 'Owner schedule should be created for dual-recipient reminder');
    assert.ok(targetDualRow, 'Outbound alarm for pacar should be created for dual-recipient reminder');
    assert.equal(targetDualRow.target_nomor, '6281299988877');

    // Verify both owner and target fire at 20:00 WIB
    const beforeOwnerMsgs = sentWaMessages.length;
    const beforeTargetMsgs = sentTargetMessages.length;
    const fireTime = new Date('2026-12-04T20:00:00+07:00');
    await checkSchedules(fireTime);
    await checkOutboundAlarms(fireTime);
    assert.ok(sentWaMessages.length > beforeOwnerMsgs, 'Owner should be notified at 20:00');
    assert.ok(sentTargetMessages.length > beforeTargetMsgs, 'Target contact should be notified at 20:00');
    assert.match(sentTargetMessages[sentTargetMessages.length - 1].text, /Steril in soflens/);

    // Verify self-only "nanti malem jam 8 ingetin aku buat minum obat" at 07:00 AM also parses 20:00 + clean title
    const selfMalem = tryLocalFastIntent({
      text: 'nanti malem jam 8 ingetin aku buat minum obat',
      hasMedia: false,
      now: morningNow,
    });
    assert.equal(selfMalem?.intent, 'TAMBAH_JADWAL');
    assert.equal(selfMalem?.payload?.jam, '20:00');
    assert.equal(selfMalem?.payload?.judul, 'Minum obat');

    // Re-verify Zero-Emoji Policy on all frontend files after adding Outbound UI
    const emojiRe = /\p{Extended_Pictographic}/u;
    for (const rel of ['public/index.html', 'public/css/style.css', 'public/js/app.js']) {
      const content = fs.readFileSync(path.join(process.cwd(), rel), 'utf8');
      assert.equal(emojiRe.test(content), false, `Found prohibited emoji in ${rel}`);
    }
  });

  it('13. Outbound Image Sending & AI Image Generation (WA Natural, /gambar, & REST API)', async () => {
    const { outboundAlarmRepo, outboundPendingRepo } = await import('../src/config/db.js');
    const { tryLocalFastIntent } = await import('../src/services/gemini.js');
    const { handleSlashCommand } = await import('../src/services/commands.js');
    const { checkOutboundAlarms } = await import('../src/services/scheduler.js');

    const now = new Date('2026-11-29T12:00:00+07:00');
    const fakePhoto = Buffer.from('FAKE_PNG_IMAGE_BYTES_'.repeat(30));

    // 1. Send attached photo directly to saved contact ("kirim foto ini ke pacar dengan pesan 'Selamat pagi sayang'") -> 1x image send, NOT repeating
    const imgSendText = "kirim foto ini ke pacar dengan pesan 'Selamat pagi sayang'";
    const imgSendIntent = tryLocalFastIntent({ text: imgSendText, hasMedia: true, now });
    assert.equal(imgSendIntent?.intent, 'KIRIM_ALARM_ORANG');
    assert.equal(imgSendIntent?.payload?.mode_jadwal, 'SEKARANG');
    assert.equal(imgSendIntent?.payload?.ulang_sampai_ok, false);

    const beforeImgs = sentTargetImages.length;
    const imgSendExec = await executeIntent({
      result: imgSendIntent,
      rawText: imgSendText,
      mediaBuffer: fakePhoto,
      mediaType: 'image',
      mimeType: 'image/png',
      fileName: 'pagi.png',
      now,
    });
    assert.match(imgSendExec.text, /Gambar & Pesan Terkirim Sekarang/);
    assert.equal(sentTargetImages.length, beforeImgs + 1);
    assert.equal(sentTargetImages[sentTargetImages.length - 1].phone, '6281299988877');
    assert.equal(sentTargetImages[sentTargetImages.length - 1].caption, 'Selamat pagi sayang');
    assert.equal(outboundPendingRepo.listActiveByPhone('6281299988877').length, 0);

    // 1b. Regression: short image caption "kirim ke pacarku" (without word "foto"/"gambar") hits 0ms fast-path & sends clean photo
    const shortImgIntent = tryLocalFastIntent({ text: 'kirim ke pacarku', hasMedia: true, now });
    assert.equal(shortImgIntent?.intent, 'KIRIM_ALARM_ORANG');
    assert.equal(shortImgIntent?.payload?.target_kontak, 'pacarku');
    assert.equal(shortImgIntent?.payload?.mode_jadwal, 'SEKARANG');
    assert.equal(shortImgIntent?.payload?.ulang_sampai_ok, false);

    const beforeShortImg = sentTargetImages.length;
    const shortImgExec = await executeIntent({
      result: shortImgIntent,
      rawText: 'kirim ke pacarku',
      mediaBuffer: fakePhoto,
      mediaType: 'image',
      mimeType: 'image/png',
      fileName: 'coding-stats.png',
      now,
    });
    assert.match(shortImgExec.text, /Gambar & Pesan Terkirim Sekarang/);
    assert.equal(sentTargetImages.length, beforeShortImg + 1);
    assert.equal(sentTargetImages[sentTargetImages.length - 1].phone, '6281299988877');
    assert.equal(sentTargetImages[sentTargetImages.length - 1].caption, '');

    // Non-contact destination like "kirim ke vault" MUST NOT trigger KIRIM_ALARM_ORANG
    const nonContactCheck = tryLocalFastIntent({ text: 'kirim ke vault', hasMedia: true, now });
    assert.notEqual(nonContactCheck?.intent, 'KIRIM_ALARM_ORANG');

    // Follow-up text-only "kirim ke pacarku" helper + recent image cache
    const { cacheRecentOwnerImage, getRecentOwnerImage, isShortMediaForwardText } = await import('../src/services/whatsapp.js');
    assert.equal(isShortMediaForwardText('kirim ke pacarku'), true);
    assert.equal(isShortMediaForwardText('kirim ke vault'), false);
    cacheRecentOwnerImage(1, { buffer: fakePhoto, mimeType: 'image/png', fileName: 'recent.png' });
    const cachedImg = getRecentOwnerImage(1);
    assert.ok(cachedImg && Buffer.isBuffer(cachedImg.buffer));

    // 2. Schedule attached photo with daily outbound alarm -> fires image + caption at 06:05
    const imgSchedText = "kirim foto ini ke pacar tiap pagi jam 06:05 dengan pesan 'Bangun!' sampai dibalas ok";
    const imgSchedIntent = tryLocalFastIntent({ text: imgSchedText, hasMedia: true, now });
    assert.equal(imgSchedIntent?.intent, 'KIRIM_ALARM_ORANG');
    assert.equal(imgSchedIntent?.payload?.mode_jadwal, 'HARIAN');
    assert.equal(imgSchedIntent?.payload?.jam, '06:05');
    assert.equal(imgSchedIntent?.payload?.ulang_sampai_ok, true);

    await executeIntent({
      result: imgSchedIntent,
      rawText: imgSchedText,
      mediaBuffer: fakePhoto,
      mediaType: 'image',
      mimeType: 'image/png',
      fileName: 'bangun.png',
      now,
    });
    const savedImgAlarm = outboundAlarmRepo.list().find((a) => a.jam === '06:05');
    assert.ok(savedImgAlarm && savedImgAlarm.media_path.startsWith('uploads/outbound/'));

    const beforeSchedImg = sentTargetImages.length;
    await checkOutboundAlarms(new Date('2026-11-30T06:05:00+07:00'));
    assert.equal(sentTargetImages.length, beforeSchedImg + 1);
    assert.match(sentTargetImages[sentTargetImages.length - 1].caption, /Bangun!/);
    outboundPendingRepo.acknowledgeAll('2026-11-30 06:06', 'OWNER');

    // 3. Natural AI Image Generation for self ("buatkan gambar kucing oren lucu pegang kopi")
    const genSelfIntent = tryLocalFastIntent({
      text: 'buatkan gambar kucing oren lucu pegang kopi',
      hasMedia: false,
      now,
    });
    assert.equal(genSelfIntent?.intent, 'GENERATE_GAMBAR');
    assert.equal(genSelfIntent?.payload?.prompt_gambar, 'kucing oren lucu pegang kopi');
    const genSelfOut = await executeIntent({ result: genSelfIntent, rawText: 'buatkan gambar kucing oren lucu pegang kopi', now });
    assert.ok(genSelfOut.imagePath && fs.existsSync(genSelfOut.imagePath));

    // 4. Natural AI Image Generation + direct send to contact!
    const genSendText = "buatkan gambar bunga mawar romantis lalu kirim ke pacar dengan pesan 'Selamat pagi sayang'";
    const genSendIntent = tryLocalFastIntent({ text: genSendText, hasMedia: false, now });
    assert.equal(genSendIntent?.intent, 'GENERATE_GAMBAR');
    assert.equal(genSendIntent?.payload?.target_kontak, 'pacar');
    assert.equal(genSendIntent?.payload?.isi_catatan, 'Selamat pagi sayang');

    const beforeGenSend = sentTargetImages.length;
    const genSendOut = await executeIntent({ result: genSendIntent, rawText: genSendText, now });
    assert.equal(sentTargetImages.length, beforeGenSend + 1);
    assert.equal(sentTargetImages[sentTargetImages.length - 1].phone, '6281299988877');
    assert.equal(sentTargetImages[sentTargetImages.length - 1].caption, 'Selamat pagi sayang');
    assert.ok(genSendOut.imagePath && fs.existsSync(genSendOut.imagePath));

    // 5. /gambar slash command (self + target) & REST API /api/ai/generate-image
    const slashGen = await handleSlashCommand({ text: '/gambar kucing lucu tidur', now });
    assert.ok(slashGen.imagePath && fs.existsSync(slashGen.imagePath));

    const beforeSlashTarget = sentTargetImages.length;
    const slashGenTo = await handleSlashCommand({ text: '/gambar ke pacar | pemandangan matahari terbit | Halo pagi!', now });
    assert.equal(sentTargetImages.length, beforeSlashTarget + 1);
    assert.equal(sentTargetImages[sentTargetImages.length - 1].caption, 'Halo pagi!');
    assert.ok(slashGenTo.imagePath);

    const apiGen = await fetch(`${baseUrl}/api/ai/generate-image`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ prompt: 'sunrise over mountains', target_nomor: '6281299988877', caption: 'Dari Web', send_to_target: true }),
    });
    assert.equal(apiGen.status, 200);
    const apiGenJson = await apiGen.json();
    assert.equal(apiGenJson.ok, true);
    assert.equal(apiGenJson.sentToTarget, true);
    assert.ok(apiGenJson.url.startsWith('/uploads/generated/'));

    // Re-verify Zero-Emoji Policy on all frontend files
    const emojiRe = /\p{Extended_Pictographic}/u;
    for (const rel of ['public/index.html', 'public/css/style.css', 'public/js/app.js']) {
      const content = fs.readFileSync(path.join(process.cwd(), rel), 'utf8');
      assert.equal(emojiRe.test(content), false, `Found prohibited emoji in ${rel}`);
    }
  });

  it('14. Multi-Provider AI Image Generator Chain (Cloudflare FLUX -> HuggingFace FLUX -> Pollinations model=flux)', async () => {
    const {
      generateAiImage,
      registerImageGenerator,
      resetImageProviderCooldowns,
      getImageProviderOrder,
      getImageGeneratorStatus,
    } = await import('../src/services/gemini.js');

    // Save & restore env + mock generator safely
    const savedEnv = {
      CLOUDFLARE_ACCOUNT_ID: process.env.CLOUDFLARE_ACCOUNT_ID,
      CLOUDFLARE_API_TOKEN: process.env.CLOUDFLARE_API_TOKEN,
      CLOUDFLARE_IMAGE_MODEL: process.env.CLOUDFLARE_IMAGE_MODEL,
      HF_TOKEN: process.env.HF_TOKEN,
      POLLINATIONS_API_KEY: process.env.POLLINATIONS_API_KEY,
      IMAGE_PROVIDER: process.env.IMAGE_PROVIDER,
    };

    const fakeJpeg = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(1500, 0x41)]);
    const fakePng = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(1500, 0x42)]);

    try {
      // Disable global custom mock so the real provider chain executes with our mock fetchImpl
      registerImageGenerator(null);
      resetImageProviderCooldowns();

      // 1. Default provider order & override
      delete process.env.IMAGE_PROVIDER;
      assert.deepEqual(getImageProviderOrder(), ['cloudflare', 'huggingface', 'gemini', 'pollinations']);
      process.env.IMAGE_PROVIDER = 'huggingface';
      assert.equal(getImageProviderOrder()[0], 'huggingface');
      delete process.env.IMAGE_PROVIDER;

      // 2. Cloudflare Workers AI FLUX success (JSON base64 -> detects JPEG & saves file)
      process.env.CLOUDFLARE_ACCOUNT_ID = 'cf-acc-123';
      process.env.CLOUDFLARE_API_TOKEN = 'cf-tok-xyz';
      delete process.env.HF_TOKEN;

      const statusCf = getImageGeneratorStatus();
      assert.equal(statusCf.cloudflare.configured, true);
      assert.equal(statusCf.huggingface.configured, false);

      const seenCalls = [];
      const cfFetch = async (url, init) => {
        seenCalls.push({ url, init });
        return new Response(
          JSON.stringify({ success: true, result: { image: fakeJpeg.toString('base64') } }),
          { status: 200, headers: { 'content-type': 'application/json' } }
        );
      };

      const cfRes = await generateAiImage('cute fluffy kitten holding a flower in both paws', {
        fetchImpl: cfFetch,
        skipEnhance: true,
      });
      assert.equal(cfRes.provider, 'cloudflare-flux-1-schnell');
      assert.equal(cfRes.mimeType, 'image/jpeg');
      assert.ok(fs.existsSync(cfRes.filePath));
      assert.match(seenCalls[0].url, /api\.cloudflare\.com\/client\/v4\/accounts\/cf-acc-123\/ai\/run\/@cf\/black-forest-labs\/flux-1-schnell/);
      assert.equal(seenCalls[0].init.headers.Authorization, 'Bearer cf-tok-xyz');
      const cfBody = JSON.parse(seenCalls[0].init.body);
      assert.equal(cfBody.steps, 6);

      // 3. Fallback chain: Cloudflare 429 -> Hugging Face Router FLUX success (binary PNG)
      resetImageProviderCooldowns();
      process.env.HF_TOKEN = 'hf_test_token_123';
      const fallbackUrls = [];
      const hfFallbackFetch = async (url, init) => {
        fallbackUrls.push({ url, auth: init?.headers?.Authorization });
        if (url.includes('api.cloudflare.com')) {
          return new Response(JSON.stringify({ errors: [{ message: 'rate limited' }] }), { status: 429 });
        }
        if (url.includes('router.huggingface.co')) {
          return new Response(fakePng, { status: 200, headers: { 'content-type': 'image/png' } });
        }
        return new Response('unexpected', { status: 500 });
      };

      const hfRes = await generateAiImage('cute kitten holding rose', {
        fetchImpl: hfFallbackFetch,
        skipEnhance: true,
      });
      assert.equal(hfRes.provider, 'huggingface-flux.1-schnell');
      assert.equal(hfRes.mimeType, 'image/png');
      assert.ok(fallbackUrls.some((c) => c.url.includes('api.cloudflare.com')));
      assert.ok(
        fallbackUrls.some(
          (c) =>
            c.url.includes('router.huggingface.co/hf-inference/models/black-forest-labs/FLUX.1-schnell') &&
            c.auth === 'Bearer hf_test_token_123'
        )
      );

      // 4. Fallback to Pollinations with explicit model=flux&enhance=false&nologo=true
      resetImageProviderCooldowns();
      delete process.env.CLOUDFLARE_ACCOUNT_ID;
      delete process.env.CLOUDFLARE_API_TOKEN;
      delete process.env.HF_TOKEN;
      let pollCapturedUrl = '';
      const pollFetch = async (url) => {
        pollCapturedUrl = url;
        return new Response(fakeJpeg, { status: 200, headers: { 'content-type': 'image/jpeg' } });
      };
      const pollRes = await generateAiImage('cute kitten holding a red rose tightly in both front paws', {
        width: 768,
        height: 768,
        fetchImpl: pollFetch,
        skipEnhance: true,
      });
      assert.equal(pollRes.provider, 'pollinations-flux');
      assert.match(pollCapturedUrl, /image\.pollinations\.ai\/prompt\//);
      assert.match(pollCapturedUrl, /[?&]model=flux(&|$)/);
      assert.match(pollCapturedUrl, /[?&]enhance=false(&|$)/);
      assert.match(pollCapturedUrl, /[?&]nologo=true(&|$)/);
      assert.match(pollCapturedUrl, /[?&]width=768(&|$)/);
    } finally {
      resetImageProviderCooldowns();
      for (const [k, v] of Object.entries(savedEnv)) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
      registerImageGenerator(async (prompt) => ({
        buffer: fakePng,
        mimeType: 'image/png',
        provider: 'mock-test',
        enhancedPrompt: `enhanced: ${prompt}`,
      }));
    }
  });

  it('15. Mode Pacar VIP Terbatas: Sandboxed AI, Image Gen, Self/Owner Alarms, Bidirectional OK, & Zero-Leak Isolation', async () => {
    const { contactRepo, outboundAlarmRepo, outboundPendingRepo } = await import('../src/config/db.js');
    const {
      isAllowedSender,
      isVipSender,
      handleVipMessageInput,
      tryAcknowledgeOwnerOutboundPending,
    } = await import('../src/services/whatsapp.js');
    const { handleSlashCommand } = await import('../src/services/commands.js');
    const { checkOutboundAlarms } = await import('../src/services/scheduler.js');

    const now = new Date('2026-11-30T10:00:00+07:00');
    const vipPhone = '6281299988877'; // contact 'pacar' created in Test 12
    const ownerPhone = process.env.NOMOR_UTAMA;
    const vipKey = { remoteJid: `${vipPhone}@s.whatsapp.net`, fromMe: false };
    const strangerKey = { remoteJid: '6289990001112@s.whatsapp.net', fromMe: false };
    const groupKey = { remoteJid: '120363000111@g.us', fromMe: false };
    const fromMeVipKey = { remoteJid: `${vipPhone}@s.whatsapp.net`, fromMe: true };

    // 1. Before enabling VIP: both owner whitelist and VIP check MUST reject pacar, stranger, group, fromMe
    assert.equal(isAllowedSender(vipKey), false);
    assert.equal(isVipSender(vipKey), false);
    assert.equal(await handleVipMessageInput({ msgKey: vipKey, text: '/help', now }), null);

    // 2. Owner enables VIP via /vip pacar on (and verify PATCH /api/contacts/:id works too)
    const vipOn = await handleSlashCommand({ text: '/vip pacar on', now });
    assert.match(vipOn.text, /Akses Bot VIP Diaktifkan/i);
    assert.equal(isAllowedSender(vipKey), false); // Owner whitelist stays STRICT!
    assert.equal(isVipSender(vipKey), true);
    assert.equal(isVipSender(strangerKey), false);
    assert.equal(isVipSender(groupKey), false);
    assert.equal(isVipSender(fromMeVipKey), false);

    // 3. VIP /help shows ONLY VIP features (never exposes owner private commands like /backup or /rk)
    const vipHelp = await handleVipMessageInput({ msgKey: vipKey, text: '/help', now });
    assert.match(vipHelp.text, /Generate Gambar AI/i);
    assert.doesNotMatch(vipHelp.text, /\/backup|\/rk|\/vault/i);

    // 4. ZERO-LEAK GUARD: VIP trying owner slash commands or private data queries MUST be strictly blocked
    for (const privateCmd of ['/rk', '/v', '/p', '/backup', '/kontak', '/vip pacar off', '/t', '/j']) {
      const res = await handleVipMessageInput({ msgKey: vipKey, text: privateCmd, now });
      assert.match(res.text, /khusus untuk pemilik bot/i, `Expected block for ${privateCmd}`);
    }
    for (const privateProbe of [
      'cek pengeluaran pacarku',
      'lihat memori pacar',
      'cek wishlist',
      'cek vault',
      'daftar kontak tujuan',
    ]) {
      const res = await handleVipMessageInput({ msgKey: vipKey, text: privateProbe, now });
      assert.match(res.text, /bersifat pribadi milik pemilik bot/i, `Expected zero-leak refusal for "${privateProbe}"`);
    }

    // 5. VIP sets self-alarm ("ingetin aku 15 menit lagi minum vitamin sampai dibalas ok") -> created_by=vipPhone
    const selfSet = await handleVipMessageInput({
      msgKey: vipKey,
      text: 'ingetin aku 15 menit lagi minum vitamin sampai dibalas ok',
      now,
    });
    assert.match(selfSet.text, /Alarm Untukmu Dipasang/i);
    assert.match(selfSet.text, /10:15 WIB/);

    const vipSelfAlarm = outboundAlarmRepo
      .listForVip(vipPhone)
      .find((a) => a.target_nomor === vipPhone && a.created_by === vipPhone && a.jam === '10:15');
    assert.ok(vipSelfAlarm, 'VIP self-alarm should exist with created_by=vipPhone');

    // Fire VIP self-alarm at 10:15 -> delivered to vipPhone -> VIP replies "ok" -> stops WITHOUT spamming owner (notifyOwner=false)
    const beforeTargetTexts = sentTargetMessages.length;
    await checkOutboundAlarms(new Date('2026-11-30T10:15:00+07:00'));
    assert.ok(sentTargetMessages.length > beforeTargetTexts);
    assert.equal(sentTargetMessages[sentTargetMessages.length - 1].phone, vipPhone);
    assert.match(sentTargetMessages[sentTargetMessages.length - 1].text, /minum vitamin/i);

    const vipSelfOk = await handleVipMessageInput({
      msgKey: vipKey,
      text: 'ok',
      now: new Date('2026-11-30T10:16:00+07:00'),
    });
    assert.match(vipSelfOk.text, /dihentikan/i);
    assert.equal(vipSelfOk.notifyOwner, false, 'VIP self-alarm OK should not spam owner');
    assert.equal(outboundPendingRepo.listActiveByPhone(vipPhone).length, 0);

    // 6. VIP sends repeating alarm TO OWNER ("ingetin pacarku sekarang 'Jangan lupa makan siang' sampai dibalas ok")
    const beforeOwnerAlarmTexts = sentTargetMessages.length;
    const toOwnerRes = await handleVipMessageInput({
      msgKey: vipKey,
      text: "ingetin pacarku sekarang 'Jangan lupa makan siang' sampai dibalas ok",
      now,
    });
    assert.match(toOwnerRes.text, /Pengingat Langsung Terkirim ke Pasanganmu/i);
    assert.ok(sentTargetMessages.length > beforeOwnerAlarmTexts);
    assert.equal(sentTargetMessages[sentTargetMessages.length - 1].phone, ownerPhone);
    assert.match(sentTargetMessages[sentTargetMessages.length - 1].text, /Jangan lupa makan siang/);
    assert.equal(outboundPendingRepo.listActiveByPhone(ownerPhone).length, 1);

    // Owner replies "ok" -> stops pending & returns notification back to VIP creator!
    const ownerAck = tryAcknowledgeOwnerOutboundPending('ok', new Date('2026-11-30T10:02:00+07:00'));
    assert.ok(ownerAck);
    assert.match(ownerAck.text, /dihentikan/i);
    assert.equal(ownerAck.notifyCreators.length, 1);
    assert.equal(ownerAck.notifyCreators[0].phone, vipPhone);
    assert.equal(outboundPendingRepo.listActiveByPhone(ownerPhone).length, 0);

    // 7. VIP generates AI image and sends directly to owner!
    const beforeVipGenImgs = sentTargetImages.length;
    const vipGenSend = await handleVipMessageInput({
      msgKey: vipKey,
      text: "buatkan gambar bunga matahari cerah lalu kirim ke pacarku dengan pesan 'Semangat ya!'",
      now,
    });
    assert.ok(vipGenSend.imagePath && fs.existsSync(vipGenSend.imagePath));
    assert.equal(sentTargetImages.length, beforeVipGenImgs + 1);
    assert.equal(sentTargetImages[sentTargetImages.length - 1].phone, ownerPhone);
    assert.match(sentTargetImages[sentTargetImages.length - 1].caption, /Semangat ya!/);

    // 8. Isolation check: VIP CANNOT delete an alarm created by OWNER, CAN delete her own created alarm
    const ownerCreatedForVip = outboundAlarmRepo.create({
      target_nama: 'pacar',
      target_nomor: vipPhone,
      pesan: 'Alarm Rahasia Owner',
      mode: 'HARIAN',
      jam: '07:07',
      created_by: 'OWNER',
    });
    const vipCreatedOwn = outboundAlarmRepo.create({
      target_nama: 'pacar',
      target_nomor: vipPhone,
      pesan: 'Alarm Skincare Malam',
      mode: 'HARIAN',
      jam: '21:21',
      created_by: vipPhone,
    });

    const tryDelOwner = await handleVipMessageInput({
      msgKey: vipKey,
      text: 'hapus alarm Alarm Rahasia Owner',
      now,
    });
    assert.match(tryDelOwner.text, /tidak bisa dihapus/i);
    assert.ok(outboundAlarmRepo.getById(ownerCreatedForVip.id), 'Owner alarm must still exist');

    const tryDelOwn = await handleVipMessageInput({
      msgKey: vipKey,
      text: 'hapus alarm Alarm Skincare Malam',
      now,
    });
    assert.match(tryDelOwn.text, /Jadwal dihapus/i);
    assert.equal(outboundAlarmRepo.getById(vipCreatedOwn.id), undefined, 'VIP own alarm should be deleted');

    // 9. Owner revokes VIP via PATCH /api/contacts/:id -> immediately Silent Drop again!
    const pacarContact = contactRepo.findByNameOrNumber(vipPhone);
    const patchOff = await fetch(`${baseUrl}/api/contacts/${pacarContact.id}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ can_use_bot: 0 }),
    });
    assert.equal(patchOff.status, 200);
    assert.equal(isVipSender(vipKey), false);
    assert.equal(await handleVipMessageInput({ msgKey: vipKey, text: '/help', now }), null);

    // 10. Regression checks: parseVipJsonIntentResult, quoted message extraction, & isolated per-user chat_history
    const { parseVipJsonIntentResult } = await import('../src/services/gemini.js');
    const { extractMessagePayload } = await import('../src/services/whatsapp.js');
    const { chatHistoryRepo } = await import('../src/config/db.js');

    const parsedVipChat = parseVipJsonIntentResult(
      JSON.stringify({ intent: 'VIP_CHAT', reply: 'Sama-sama yaa! Seneng deh kalau gambarnya bikin mood kamu naik lagi!' }),
      'Groq-VIP'
    );
    assert.equal(parsedVipChat.intent, 'VIP_CHAT');
    assert.match(parsedVipChat.reply, /Sama-sama yaa/i);

    const parsedVipAlarm = parseVipJsonIntentResult(
      JSON.stringify({ intent: 'VIP_ALARM_DIRI', reply: 'Siap dipasang!', payload: { jam: '07:00', pesan: 'Minum air' } }),
      'Gemini-VIP'
    );
    assert.equal(parsedVipAlarm.intent, 'VIP_ALARM_DIRI');
    assert.equal(parsedVipAlarm.payload.jam, '07:00');

    const quotedImgMsg = extractMessagePayload({
      message: {
        extendedTextMessage: {
          text: 'makasii yaa',
          contextInfo: {
            quotedMessage: {
              imageMessage: { caption: 'Jangan sedih ya, lihat gambar lucu ini biar seneng lagi!' },
            },
          },
        },
      },
    });
    assert.equal(quotedImgMsg.text, 'makasii yaa');
    assert.equal(quotedImgMsg.quotedText, '[Foto] Jangan sedih ya, lihat gambar lucu ini biar seneng lagi!');

    // Strict history isolation between owner and VIP
    chatHistoryRepo.clear('owner');
    chatHistoryRepo.clear(`vip:${vipPhone}`);
    chatHistoryRepo.append('owner', 'user', 'Data rahasia pengeluaran 500rb');
    chatHistoryRepo.append(`vip:${vipPhone}`, 'assistant', '[Gambar yang dikirim bot]: Jangan sedih ya!');
    chatHistoryRepo.append(`vip:${vipPhone}`, 'user', 'makasii yaa');
    const vipHist = chatHistoryRepo.getRecent(`vip:${vipPhone}`);
    assert.equal(vipHist.length, 2);
    assert.equal(vipHist.some((h) => h.content.includes('500rb')), false);
    assert.match(vipHist[0].content, /Jangan sedih ya/);

    // 11. Re-verify Zero-Emoji Policy across all frontend files after adding VIP Dashboard UI
    const emojiRe = /\p{Extended_Pictographic}/u;
    for (const rel of ['public/index.html', 'public/css/style.css', 'public/js/app.js']) {
      const content = fs.readFileSync(path.join(process.cwd(), rel), 'utf8');
      assert.equal(emojiRe.test(content), false, `Found prohibited emoji in ${rel}`);
    }
  });

  it('16. Multi-User BYOK Accounts: Invite Codes, AES-256-GCM Keys, Strict Zero-Fallback, Physical DB/Upload Isolation & Admin Controls', async () => {
    const {
      getUserDbPath,
      getUserUploadsDir,
      masterDb: mdb,
      userRepo,
    } = await import('../src/config/masterDb.js');
    const { runWithUserContext } = await import('../src/config/userContext.js');
    const { isGeminiApiConfigured, isGeminiConfigured, isGroqConfigured } = await import('../src/services/gemini.js');

    const savedEnv = {
      WEB_PIN: process.env.WEB_PIN,
      REQUIRE_INVITE_CODE: process.env.REQUIRE_INVITE_CODE,
      MAX_USERS: process.env.MAX_USERS,
      GEMINI_API_KEY: process.env.GEMINI_API_KEY,
      GROQ_API_KEY: process.env.GROQ_API_KEY,
    };

    const extractCookies = (res) => {
      const raw = typeof res.headers.getSetCookie === 'function' ? res.headers.getSetCookie() : [res.headers.get('set-cookie')].filter(Boolean);
      return raw.map((c) => c.split(';')[0]).join('; ');
    };

    try {
      process.env.WEB_PIN = '998877';
      process.env.REQUIRE_INVITE_CODE = 'true';
      process.env.MAX_USERS = '3';
      process.env.GEMINI_API_KEY = 'AIzaAdminSecretEnvKey123456';
      process.env.GROQ_API_KEY = 'gsk_AdminSecretEnvKey123456';

      // 1. Unauthenticated visitor sees Guest Mode & 401 on protected endpoints
      const authStatusGuest = await fetch(`${baseUrl}/api/auth/status`).then((r) => r.json());
      assert.equal(authStatusGuest.required, true);
      assert.equal(authStatusGuest.authenticated, false);
      assert.equal(authStatusGuest.guestMode, true);
      assert.equal(authStatusGuest.pinEnabled, true);
      assert.equal(authStatusGuest.inviteRequired, true);
      assert.equal(authStatusGuest.maxUsers, 3);

      const blockedStatus = await fetch(`${baseUrl}/api/status`);
      assert.equal(blockedStatus.status, 401);

      // Registration without invite code MUST be rejected
      const noInvRes = await fetch(`${baseUrl}/api/auth/register`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ username: 'raka', display_name: 'Raka', password: 'password123' }),
      });
      assert.equal(noInvRes.status, 400);

      // 2. Admin logs in with WEB_PIN and creates a 1-use invite code
      const adminPinRes = await fetch(`${baseUrl}/api/auth/verify`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ pin: '998877' }),
      });
      assert.equal(adminPinRes.status, 200);
      const adminCookie = extractCookies(adminPinRes);
      assert.match(adminCookie, /assistant_session=/);

      const invRes = await fetch(`${baseUrl}/api/admin/invites`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
        body: JSON.stringify({ label: 'Untuk Raka', max_uses: 1 }),
      });
      assert.equal(invRes.status, 201);
      const invite = await invRes.json();
      assert.match(invite.code, /^INV-/);

      // 3. Friend registers with valid invite code
      const regRes = await fetch(`${baseUrl}/api/auth/register`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          username: 'raka',
          display_name: 'Raka Pratama',
          password: 'RakaStrongPassword1',
          nomor_utama: '081355556666',
          invite_code: invite.code,
        }),
      });
      assert.equal(regRes.status, 201);
      const regData = await regRes.json();
      const user2Id = regData.user.id;
      assert.ok(user2Id > 1);
      assert.equal(regData.user.role, 'USER');

      // Reusing exhausted 1-use invite code MUST fail
      const reuseInvRes = await fetch(`${baseUrl}/api/auth/register`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          username: 'budi',
          display_name: 'Budi',
          password: 'BudiStrongPassword1',
          invite_code: invite.code,
        }),
      });
      assert.equal(reuseInvRes.status, 400);

      // Login with wrong password fails; login with correct username + password succeeds
      const badLogin = await fetch(`${baseUrl}/api/auth/login`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ username: 'raka', password: 'wrongpassword' }),
      });
      assert.equal(badLogin.status, 401);

      const okLogin = await fetch(`${baseUrl}/api/auth/login`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ username: 'raka', password: 'RakaStrongPassword1' }),
      });
      assert.equal(okLogin.status, 200);
      const user2Cookie = extractCookies(okLogin);
      assert.match(user2Cookie, /assistant_session=/);

      // 4. STRICT BYOK: Admin inherits .env keys, while User #2 gets ZERO fallback before adding own keys
      runWithUserContext(1, () => {
        assert.equal(isGeminiConfigured(), true);
        assert.equal(isGeminiApiConfigured(), true);
        assert.equal(isGroqConfigured(), true);
      });
      runWithUserContext(user2Id, () => {
        assert.equal(isGeminiConfigured(), false);
        assert.equal(isGeminiApiConfigured(), false);
        assert.equal(isGroqConfigured(), false);
      });

      // User #2 saves own BYOK keys -> encrypted AES-256-GCM at rest & masked in response
      const putProfileRes = await fetch(`${baseUrl}/api/account/profile`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json', Cookie: user2Cookie },
        body: JSON.stringify({
          display_name: 'Raka BYOK',
          groq_api_key: 'gsk_RakaPrivateKey987654321',
          gemini_api_key: 'AIzaRakaPrivateKey987654321',
        }),
      });
      assert.equal(putProfileRes.status, 200);
      const maskedProfile = await putProfileRes.json();
      assert.equal(maskedProfile.display_name, 'Raka BYOK');
      assert.equal(maskedProfile.nomor_utama, '6281355556666');
      assert.equal(maskedProfile.keys.groqConfigured, true);
      assert.equal(maskedProfile.keys.geminiConfigured, true);
      assert.equal(maskedProfile.keys.groqMasked.includes('987654321'), false);

      // Verify raw master.db stores AES-256-GCM ciphertext (never plaintext)
      const rawUserRow = mdb.prepare('SELECT groq_key_enc, gemini_key_enc FROM users WHERE id = ?').get(user2Id);
      assert.match(rawUserRow.groq_key_enc, /^enc:v1:/);
      assert.match(rawUserRow.gemini_key_enc, /^enc:v1:/);
      assert.equal(rawUserRow.groq_key_enc.includes('RakaPrivateKey'), false);

      // Verify User #2's AI context now uses ONLY User #2's keys (isolated from Admin)
      const u2Keys = userRepo.getDecryptedAiKeys(user2Id);
      assert.equal(u2Keys.groqApiKey, 'gsk_RakaPrivateKey987654321');
      assert.equal(u2Keys.geminiApiKey, 'AIzaRakaPrivateKey987654321');
      assert.equal(u2Keys.isAdminFallback, false);
      runWithUserContext(user2Id, () => {
        assert.equal(isGroqConfigured(), true);
        assert.equal(isGeminiApiConfigured(), true);
      });

      // 5. Physical SQLite DB & Upload Isolation + Admin RBAC
      const adminSchedRes = await fetch(`${baseUrl}/api/jadwal`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
        body: JSON.stringify({ nama: 'Jadwal Rahasia Admin #1', is_rutin: 1, hari: 'Senin', jam: '08:00' }),
      });
      assert.equal(adminSchedRes.status, 201);

      const u2SchedRes = await fetch(`${baseUrl}/api/jadwal`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: user2Cookie },
        body: JSON.stringify({ nama: 'Jadwal Pribadi Raka #2', is_rutin: 1, hari: 'Selasa', jam: '09:30' }),
      });
      assert.equal(u2SchedRes.status, 201);

      const adminList = await fetch(`${baseUrl}/api/jadwal`, { headers: { Cookie: adminCookie } }).then((r) => r.json());
      const u2List = await fetch(`${baseUrl}/api/jadwal`, { headers: { Cookie: user2Cookie } }).then((r) => r.json());
      assert.equal(adminList.some((j) => j.nama === 'Jadwal Rahasia Admin #1'), true);
      assert.equal(adminList.some((j) => j.nama === 'Jadwal Pribadi Raka #2'), false);
      assert.equal(u2List.some((j) => j.nama === 'Jadwal Pribadi Raka #2'), true);
      assert.equal(u2List.some((j) => j.nama === 'Jadwal Rahasia Admin #1'), false);

      // Verify separate physical SQLite file for User #2
      const u2DbPath = getUserDbPath(user2Id);
      assert.notEqual(u2DbPath, getUserDbPath(1));
      assert.equal(fs.existsSync(u2DbPath), true);

      // Verify isolated /uploads serving
      fs.writeFileSync(path.join(getUserUploadsDir(1), 'vault', 'admin-only-secret.txt'), 'ADMIN_SECRET');
      fs.writeFileSync(path.join(getUserUploadsDir(user2Id), 'vault', 'raka-own-file.txt'), 'RAKA_OWN');

      const guestUpload = await fetch(`${baseUrl}/uploads/vault/admin-only-secret.txt`);
      assert.equal(guestUpload.status, 401);
      const u2StealAdmin = await fetch(`${baseUrl}/uploads/vault/admin-only-secret.txt`, { headers: { Cookie: user2Cookie } });
      assert.equal(u2StealAdmin.status, 404);
      const u2ReadOwn = await fetch(`${baseUrl}/uploads/vault/raka-own-file.txt`, { headers: { Cookie: user2Cookie } });
      assert.equal(u2ReadOwn.status, 200);
      assert.equal(await u2ReadOwn.text(), 'RAKA_OWN');

      // Non-admin trying Admin Panel MUST receive 403 Forbidden
      const u2AdminForbidden = await fetch(`${baseUrl}/api/admin/overview`, { headers: { Cookie: user2Cookie } });
      assert.equal(u2AdminForbidden.status, 403);

      const adminOverview = await fetch(`${baseUrl}/api/admin/overview`, { headers: { Cookie: adminCookie } }).then((r) => r.json());
      assert.ok(adminOverview.users.some((u) => u.username === 'raka'));

      // 6. Admin deactivates User #2 -> immediately revokes session cookie -> 401
      const disableRes = await fetch(`${baseUrl}/api/admin/users/${user2Id}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
        body: JSON.stringify({ is_active: false }),
      });
      assert.equal(disableRes.status, 200);

      const u2AfterDisable = await fetch(`${baseUrl}/api/status`, { headers: { Cookie: user2Cookie } });
      assert.equal(u2AfterDisable.status, 401);

      // Admin deletes User #2 -> removes account & isolated folder
      const delRes = await fetch(`${baseUrl}/api/admin/users/${user2Id}`, {
        method: 'DELETE',
        headers: { Cookie: adminCookie },
      });
      assert.equal(delRes.status, 200);
      assert.equal(userRepo.getById(user2Id), null);
      assert.equal(fs.existsSync(u2DbPath), false);

      // 7. Re-verify Zero-Emoji Policy across all frontend files after Multi-User UI changes
      const emojiRe = /\p{Extended_Pictographic}/u;
      for (const rel of ['public/index.html', 'public/css/style.css', 'public/js/app.js']) {
        const content = fs.readFileSync(path.join(process.cwd(), rel), 'utf8');
        assert.equal(emojiRe.test(content), false, `Found prohibited emoji in ${rel}`);
      }
    } finally {
      for (const [k, v] of Object.entries(savedEnv)) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
    }
  });

  it('17. High-Risk Web Security Hardening: Auth Brute-Force Rate Limiting (PIN, x-web-pin, Login, Register) & /uploads Stored XSS Protection', async () => {
    const { resetAllRateLimits } = await import('../src/services/rateLimit.js');
    const { getUserUploadsDir } = await import('../src/config/masterDb.js');

    const savedEnv = {
      WEB_PIN: process.env.WEB_PIN,
      REQUIRE_INVITE_CODE: process.env.REQUIRE_INVITE_CODE,
    };

    try {
      resetAllRateLimits();
      process.env.WEB_PIN = '774411';
      process.env.REQUIRE_INVITE_CODE = 'true';

      // 1. PIN Brute-Force Protection on /api/auth/verify (5 failed attempts -> 6th blocked with 429)
      for (let i = 1; i <= 5; i += 1) {
        const badPin = await fetch(`${baseUrl}/api/auth/verify`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ pin: `00000${i}` }),
        });
        assert.equal(badPin.status, 401, `Attempt ${i} should return 401`);
      }

      // 6th attempt MUST return 429 even if submitting the REAL PIN while locked
      const lockedPinRes = await fetch(`${baseUrl}/api/auth/verify`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ pin: '774411' }),
      });
      assert.equal(lockedPinRes.status, 429);
      assert.ok(Number(lockedPinRes.headers.get('retry-after')) > 0);

      // x-web-pin header MUST NOT bypass PIN lockout
      const headerBypassRes = await fetch(`${baseUrl}/api/status`, {
        headers: { 'x-web-pin': '774411' },
      });
      assert.equal(headerBypassRes.status, 429);

      // Reset -> verify 5 wrong x-web-pin headers also trigger 429 lockout
      resetAllRateLimits();
      for (let i = 1; i <= 5; i += 1) {
        const badHdr = await fetch(`${baseUrl}/api/status`, {
          headers: { 'x-web-pin': `99999${i}` },
        });
        assert.equal(badHdr.status, 401);
      }
      const lockedHdr = await fetch(`${baseUrl}/api/status`, {
        headers: { 'x-web-pin': '774411' },
      });
      assert.equal(lockedHdr.status, 429);

      // 2. Login Brute-Force Protection on /api/auth/login (8 failed -> 9th returns 429)
      resetAllRateLimits();
      for (let i = 1; i <= 8; i += 1) {
        const badLogin = await fetch(`${baseUrl}/api/auth/login`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ username: 'nonexistent', password: `wrong${i}` }),
        });
        assert.equal(badLogin.status, 401);
      }
      const lockedLogin = await fetch(`${baseUrl}/api/auth/login`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ username: 'nonexistent', password: 'wrong9' }),
      });
      assert.equal(lockedLogin.status, 429);
      assert.ok(Number(lockedLogin.headers.get('retry-after')) > 0);

      // 3. Register / Invite-Code Brute-Force Protection on /api/auth/register (5 attempts -> 6th returns 429)
      for (let i = 1; i <= 5; i += 1) {
        const badReg = await fetch(`${baseUrl}/api/auth/register`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            username: `attacker${i}`,
            display_name: 'Attacker',
            password: 'password123',
            invite_code: `INV-0000-000${i}`,
          }),
        });
        assert.equal(badReg.status, 400);
      }
      const lockedReg = await fetch(`${baseUrl}/api/auth/register`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          username: 'attacker6',
          display_name: 'Attacker',
          password: 'password123',
          invite_code: 'INV-0000-0006',
        }),
      });
      assert.equal(lockedReg.status, 429);

      // 4. Stored XSS Protection on /uploads (.html and .svg forced to sandboxed attachment download)
      resetAllRateLimits();
      const vaultDir = path.join(getUserUploadsDir(1), 'vault');
      fs.writeFileSync(path.join(vaultDir, 'evil.html'), '<script>alert(1)</script>');
      fs.writeFileSync(path.join(vaultDir, 'evil.svg'), '<svg onload="alert(1)"></svg>');
      fs.writeFileSync(path.join(vaultDir, 'safe.png'), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));

      for (const dangerousFile of ['evil.html', 'evil.svg']) {
        const res = await fetch(`${baseUrl}/uploads/vault/${dangerousFile}`, {
          headers: { 'x-web-pin': '774411' },
        });
        assert.equal(res.status, 200);
        assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
        assert.match(String(res.headers.get('content-disposition') || ''), /^attachment;/i);
        assert.match(String(res.headers.get('content-type') || ''), /application\/octet-stream/i);
        assert.match(String(res.headers.get('content-security-policy') || ''), /sandbox/i);
        assert.match(String(res.headers.get('content-security-policy') || ''), /default-src 'none'/i);
      }

      // Safe raster PNG stays inline for lightbox/image rendering while setting nosniff & default-src 'none'
      const pngRes = await fetch(`${baseUrl}/uploads/vault/safe.png`, {
        headers: { 'x-web-pin': '774411' },
      });
      assert.equal(pngRes.status, 200);
      assert.equal(pngRes.headers.get('x-content-type-options'), 'nosniff');
      assert.equal(pngRes.headers.get('content-disposition'), null);
      assert.match(String(pngRes.headers.get('content-security-policy') || ''), /default-src 'none'/i);

      // 5. SVG upload to /api/memori MUST be rejected by raster-only image filter (clean 400 JSON)
      const svgForm = new FormData();
      svgForm.append('isi', 'Test SVG upload block');
      svgForm.append('media', new Blob(['<svg onload="alert(1)"></svg>'], { type: 'image/svg+xml' }), 'payload.svg');
      const svgUploadRes = await fetch(`${baseUrl}/api/memori`, {
        method: 'POST',
        headers: { 'x-web-pin': '774411' },
        body: svgForm,
      });
      assert.equal(svgUploadRes.status, 400);
      const svgErr = await svgUploadRes.json();
      assert.match(svgErr.error, /gambar raster/i);
    } finally {
      resetAllRateLimits();
      for (const [k, v] of Object.entries(savedEnv)) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
    }
  });

  it('18. Owner Alarm Deletion via WhatsApp Chat (/ha, /hj, /hr, /hk, Natural Language HAPUS_ALARM & Linked Pending Stop)', async () => {
    const { handleSlashCommand } = await import('../src/services/commands.js');
    const { tryLocalFastIntent } = await import('../src/services/gemini.js');
    const { handleVipMessageInput } = await import('../src/services/whatsapp.js');
    const {
      contactRepo,
      outboundAlarmRepo,
      outboundPendingRepo,
      presensiPendingRepo,
      reminderRepo,
    } = await import('../src/config/db.js');

    const now = new Date('2026-12-05T09:00:00+07:00');

    // Clean active alarms from earlier tests so assertions are 100% deterministic
    for (const j of jadwalRepo.list()) jadwalRepo.remove(j.id);
    for (const r of reminderRepo.list()) reminderRepo.remove(r.id);
    for (const a of outboundAlarmRepo.list()) outboundAlarmRepo.remove(a.id);
    presensiPendingRepo.acknowledgeAll('2026-12-05 09:00');
    outboundPendingRepo.acknowledgeAll('2026-12-05 09:00', 'OWNER');

    // Ensure saved contact "Pacar" exists
    contactRepo.upsert({ nama: 'Pacar', nomor: '6281299988877', can_use_bot: 1 });

    // Seed alarms across all 3 stores
    const j1 = jadwalRepo.create({
      nama: 'Presensi Sistem Terdistribusi',
      hari: 'Selasa',
      jam: '07:50',
      is_rutin: 1,
      aktif: 1,
      repeat_until_ok: 1,
    });
    const j2 = jadwalRepo.create({
      nama: 'Presensi Kecerdasan Buatan',
      hari: 'Kamis',
      jam: '08:30',
      is_rutin: 1,
      aktif: 1,
      repeat_until_ok: 1,
    });
    const j3 = jadwalRepo.create({
      nama: 'Minum Obat Malam',
      tanggal: '2026-12-05',
      jam: '21:00',
      is_rutin: 0,
      aktif: 1,
      repeat_until_ok: 0,
    });
    // Active repeating presensi pending linked to j1
    presensiPendingRepo.create({
      jadwal_id: j1.id,
      nama: j1.nama,
      tanggal: '2026-12-05',
      jam_awal: '07:50',
      interval_menit: 20,
      next_trigger_at: '2026-12-05 09:20',
    });

    const r1 = reminderRepo.create({ pesan: 'Angkat jemuran', trigger_at: '2026-12-05 10:30' });
    const r2 = reminderRepo.create({ pesan: 'Matiin kompor', trigger_at: '2026-12-05 11:00' });

    const o1 = outboundAlarmRepo.create({
      target_nama: 'Pacar',
      target_nomor: '6281299988877',
      pesan: 'Bangun kuliah!',
      mode: 'HARIAN',
      jam: '06:00',
      repeat_until_ok: 1,
    });
    const o2 = outboundAlarmRepo.create({
      target_nama: 'Pacar',
      target_nomor: '6281299988877',
      pesan: 'Jangan lupa makan malam',
      mode: 'HARIAN',
      jam: '19:00',
      repeat_until_ok: 1,
    });
    // Active repeating outbound pending linked to o1
    outboundPendingRepo.create({
      alarm_id: o1.id,
      target_nama: o1.target_nama,
      target_nomor: o1.target_nomor,
      pesan: o1.pesan,
      tanggal: '2026-12-05',
      jam_awal: '06:00',
      interval_menit: 10,
      next_trigger_at: '2026-12-05 09:10',
    });

    // 1. /help includes new alarm deletion commands
    const helpRes = await handleSlashCommand({ text: '/help', now });
    assert.match(helpRes.text, /\/hj/);
    assert.match(helpRes.text, /\/ha/);
    assert.match(helpRes.text, /\/hr/);
    assert.match(helpRes.text, /\/hk/);

    // 2. Empty /ha lists all active alarms with IDs without deleting anything
    const haList = await handleSlashCommand({ text: '/ha', now });
    assert.match(haList.text, /Daftar Alarm Aktif/);
    assert.match(haList.text, new RegExp(`#${j1.id}`));
    assert.match(haList.text, new RegExp(`#${r1.id}`));
    assert.match(haList.text, new RegExp(`#${o1.id}`));
    assert.equal(jadwalRepo.list({ aktif: 1 }).length, 3);

    // 3. Ambiguous match ("/hj presensi") safely disambiguates instead of deleting both
    const ambig = await handleSlashCommand({ text: '/hj presensi', now });
    assert.match(ambig.text, /Ditemukan 2 alarm yang cocok/);
    assert.ok(jadwalRepo.getById(j1.id));
    assert.ok(jadwalRepo.getById(j2.id));

    // 4. Delete by specific day+time ("/hj selasa 07:50") deletes j1 AND auto-stops linked presensi_pending!
    const delJ1 = await handleSlashCommand({ text: '/hj selasa 07:50', now });
    assert.match(delJ1.text, /1 Alarm Berhasil Dihapus/);
    assert.match(delJ1.text, /Presensi Sistem Terdistribusi/);
    assert.match(delJ1.text, /otomatis dihentikan/i);
    assert.equal(jadwalRepo.getById(j1.id), undefined);
    assert.equal(presensiPendingRepo.listActive().length, 0, 'Linked presensi_pending must stop when jadwal is deleted');

    // 5. Delete jadwal by #ID via subcommand "/j hapus #<id>"
    const delJ2 = await handleSlashCommand({ text: `/j hapus #${j2.id}`, now });
    assert.match(delJ2.text, /Jadwal \/ Alarm Dihapus/);
    assert.equal(jadwalRepo.getById(j2.id), undefined);

    // 6. Natural language fast-path: "hapus alarm buat minum obat" MUST NOT mistake "minum" as outbound contact!
    const natSelf = tryLocalFastIntent({ text: 'hapus alarm buat minum obat', hasMedia: false, now });
    assert.equal(natSelf?.intent, 'HAPUS_ALARM');
    assert.equal(natSelf?.payload?.scope_alarm, 'ALL');
    assert.equal(natSelf?.payload?.target_kontak, undefined);
    assert.equal(natSelf?.payload?.kata_kunci, 'minum obat');
    const execSelf = await executeIntent({ result: natSelf, rawText: 'hapus alarm buat minum obat', now });
    assert.match(execSelf.text, /1 Alarm Berhasil Dihapus/);
    assert.equal(jadwalRepo.getById(j3.id), undefined);

    // 7. Quick reminder deletion via natural language + slash command (/hr)
    const natRem = tryLocalFastIntent({ text: 'hapus pengingat angkat jemuran', hasMedia: false, now });
    assert.equal(natRem?.intent, 'HAPUS_ALARM');
    const execRem = await executeIntent({ result: natRem, rawText: 'hapus pengingat angkat jemuran', now });
    assert.match(execRem.text, /Angkat jemuran/);
    assert.equal(reminderRepo.getById(r1.id), undefined);

    const delR2 = await handleSlashCommand({ text: '/hr terakhir', now });
    assert.match(delR2.text, /Matiin kompor/);
    assert.equal(reminderRepo.getById(r2.id), undefined);

    // 8. Outbound alarm deletion via natural language ("hapus alarm ke pacar jam 6 pagi") deletes o1 AND auto-stops linked outbound_pending!
    const natOut = tryLocalFastIntent({ text: 'hapus alarm ke pacar jam 6 pagi', hasMedia: false, now });
    assert.equal(natOut?.intent, 'HAPUS_ALARM');
    assert.equal(natOut?.payload?.scope_alarm, 'OUTBOUND');
    assert.equal(natOut?.payload?.target_kontak, 'pacar');
    assert.equal(natOut?.payload?.jam, '06:00');
    const execOut = await executeIntent({ result: natOut, rawText: 'hapus alarm ke pacar jam 6 pagi', now });
    assert.match(execOut.text, /Bangun kuliah!/);
    assert.match(execOut.text, /otomatis dihentikan/i);
    assert.equal(outboundAlarmRepo.getById(o1.id), undefined);
    assert.equal(outboundPendingRepo.listActive().length, 0, 'Linked outbound_pending must stop when outbound alarm is deleted');

    // 9. Delete remaining outbound alarm via /hk subcommand "/kirim hapus pacar"
    const delO2 = await handleSlashCommand({ text: '/kirim hapus pacar', now });
    assert.match(delO2.text, /Jangan lupa makan malam/);
    assert.equal(outboundAlarmRepo.getById(o2.id), undefined);

    // 10. Dual-recipient alarm pair ("Steril soflens" at 20:00 in both jadwal & outbound) deleted together cleanly
    const dualJ = jadwalRepo.create({
      nama: 'Steril soflens',
      tanggal: '2026-12-05',
      jam: '20:00',
      is_rutin: 0,
      aktif: 1,
    });
    const dualO = outboundAlarmRepo.create({
      target_nama: 'Pacar',
      target_nomor: '6281299988877',
      pesan: 'Steril soflens',
      mode: 'SEKALI',
      tanggal: '2026-12-05',
      jam: '20:00',
      repeat_until_ok: 0,
    });
    const delDual = await handleSlashCommand({ text: '/ha steril soflens', now });
    assert.match(delDual.text, /2 Alarm Berhasil Dihapus/);
    assert.equal(jadwalRepo.getById(dualJ.id), undefined);
    assert.equal(outboundAlarmRepo.getById(dualO.id), undefined);

    // 11. Explicit "hapus semua jadwal" deletes only jadwal without touching quick_reminders
    const bulkJ1 = jadwalRepo.create({ nama: 'Alarm Pagi 1', hari: 'Senin', jam: '05:00', is_rutin: 1 });
    const bulkJ2 = jadwalRepo.create({ nama: 'Alarm Pagi 2', hari: 'Selasa', jam: '05:30', is_rutin: 1 });
    const keepRem = reminderRepo.create({ pesan: 'Tetap ada', trigger_at: '2026-12-05 15:00' });
    const natBulk = tryLocalFastIntent({ text: 'hapus semua jadwal', hasMedia: false, now });
    assert.equal(natBulk?.intent, 'HAPUS_ALARM');
    assert.equal(natBulk?.payload?.scope_alarm, 'JADWAL');
    assert.equal(natBulk?.payload?.hapus_semua, true);
    const execBulk = await executeIntent({ result: natBulk, rawText: 'hapus semua jadwal', now });
    assert.match(execBulk.text, /2 Alarm Berhasil Dihapus/);
    assert.equal(jadwalRepo.getById(bulkJ1.id), undefined);
    assert.equal(jadwalRepo.getById(bulkJ2.id), undefined);
    assert.ok(reminderRepo.getById(keepRem.id), 'hapus semua jadwal must NOT delete quick_reminders');
    reminderRepo.remove(keepRem.id);

    // 12. Safety checks on fast-path distinctions
    // "matikan alarm jam 06:00" -> HAPUS_ALARM (NOT STOP_ALARM_ORANG!)
    const matikanSelf = tryLocalFastIntent({ text: 'matikan alarm jam 06:00', hasMedia: false, now });
    assert.equal(matikanSelf?.intent, 'HAPUS_ALARM');
    assert.equal(matikanSelf?.payload?.jam, '06:00');
    // "stop alarm ke pacar" -> remains STOP_ALARM_ORANG
    const stopOut = tryLocalFastIntent({ text: 'stop alarm ke pacar', hasMedia: false, now });
    assert.equal(stopOut?.intent, 'STOP_ALARM_ORANG');
    assert.equal(stopOut?.payload?.target_kontak, 'pacar');
    // Bare "hapus alarm" lists safely instead of deleting
    const bareDel = tryLocalFastIntent({ text: 'hapus alarm', hasMedia: false, now });
    assert.equal(bareDel?.intent, 'HAPUS_ALARM');
    assert.equal(bareDel?.payload?.hapus_semua, false);
    // "hapus tugas kriptografi" MUST NOT be hijacked as HAPUS_ALARM
    assert.equal(tryLocalFastIntent({ text: 'hapus tugas kriptografi', hasMedia: false, now }), null);
    // Conversational deletion phrasing MUST NOT be hijacked as TAMBAH_JADWAL
    assert.notEqual(
      tryLocalFastIntent({ text: 'alarm jam 8 besok hapus aja dong', hasMedia: false, now })?.intent,
      'TAMBAH_JADWAL'
    );

    // 13. Web API DELETE /api/jadwal/:id & /api/outbound/:id also stop linked active repeating queues
    const apiJ = jadwalRepo.create({ nama: 'Presensi Web Del', hari: 'Jumat', jam: '09:00', is_rutin: 1, repeat_until_ok: 1 });
    presensiPendingRepo.create({
      jadwal_id: apiJ.id,
      nama: apiJ.nama,
      tanggal: '2026-12-05',
      jam_awal: '09:00',
      interval_menit: 20,
      next_trigger_at: '2026-12-05 09:20',
    });
    const apiDelJ = await fetch(`${baseUrl}/api/jadwal/${apiJ.id}`, { method: 'DELETE' });
    assert.equal(apiDelJ.status, 200);
    assert.equal((await apiDelJ.json()).stoppedPending, 1);
    assert.equal(presensiPendingRepo.listActive().length, 0);

    const apiO = outboundAlarmRepo.create({
      target_nama: 'Pacar',
      target_nomor: '6281299988877',
      pesan: 'Outbound Web Del',
      mode: 'HARIAN',
      jam: '09:15',
      repeat_until_ok: 1,
    });
    outboundPendingRepo.create({
      alarm_id: apiO.id,
      target_nama: apiO.target_nama,
      target_nomor: apiO.target_nomor,
      pesan: apiO.pesan,
      tanggal: '2026-12-05',
      jam_awal: '09:15',
      interval_menit: 10,
      next_trigger_at: '2026-12-05 09:25',
    });
    const apiDelO = await fetch(`${baseUrl}/api/outbound/${apiO.id}`, { method: 'DELETE' });
    assert.equal(apiDelO.status, 200);
    assert.equal((await apiDelO.json()).stoppedPending, 1);
    assert.equal(outboundPendingRepo.listActive().length, 0);

    // 14. VIP Zero-Leak guard: owner alarm deletion slash commands remain strictly blocked for VIP users
    const vipKey = { remoteJid: '6281299988877@s.whatsapp.net', fromMe: false };
    for (const ownerDelCmd of ['/ha', '/hj', '/hr', '/hk', '/hapusalarm']) {
      const vipRes = await handleVipMessageInput({ msgKey: vipKey, text: ownerDelCmd, now });
      assert.match(vipRes.text, /khusus untuk pemilik bot/i, `VIP must be blocked from ${ownerDelCmd}`);
    }
  });

  it('19. Owner Schedule & Alarm Editing via WhatsApp Chat (/uj, /ua, /ur, /uk, Natural Language UBAH_JADWAL & Pending Sync)', async () => {
    const { handleSlashCommand } = await import('../src/services/commands.js');
    const { tryLocalFastIntent } = await import('../src/services/gemini.js');
    const { handleVipMessageInput } = await import('../src/services/whatsapp.js');
    const {
      contactRepo,
      outboundAlarmRepo,
      outboundPendingRepo,
      presensiPendingRepo,
      reminderRepo,
    } = await import('../src/config/db.js');

    const now = new Date('2026-12-05T09:00:00+07:00');

    // Reset active alarms so assertions are 100% deterministic
    for (const j of jadwalRepo.list()) jadwalRepo.remove(j.id);
    for (const r of reminderRepo.list()) reminderRepo.remove(r.id);
    for (const a of outboundAlarmRepo.list()) outboundAlarmRepo.remove(a.id);
    presensiPendingRepo.acknowledgeAll('2026-12-05 09:00');
    outboundPendingRepo.acknowledgeAll('2026-12-05 09:00', 'OWNER');

    contactRepo.upsert({ nama: 'Pacar', nomor: '6281299988877', can_use_bot: 1 });

    const j1 = jadwalRepo.create({
      nama: 'Presensi Sistem Terdistribusi',
      hari: 'Selasa',
      jam: '07:50',
      is_rutin: 1,
      aktif: 1,
      repeat_until_ok: 1,
    });
    const j2 = jadwalRepo.create({
      nama: 'Presensi Kecerdasan Buatan',
      hari: 'Kamis',
      jam: '08:30',
      is_rutin: 1,
      aktif: 1,
      repeat_until_ok: 1,
    });
    const j3 = jadwalRepo.create({
      nama: 'Minum Obat Malam',
      tanggal: '2026-12-05',
      jam: '21:00',
      is_rutin: 0,
      aktif: 1,
      repeat_until_ok: 0,
      ring_loud: 1,
    });
    presensiPendingRepo.create({
      jadwal_id: j1.id,
      nama: j1.nama,
      tanggal: '2026-12-05',
      jam_awal: '07:50',
      interval_menit: 20,
      next_trigger_at: '2026-12-05 09:20',
    });

    const r1 = reminderRepo.create({ pesan: 'Angkat jemuran', trigger_at: '2026-12-05 10:30' });
    const o1 = outboundAlarmRepo.create({
      target_nama: 'Pacar',
      target_nomor: '6281299988877',
      pesan: 'Bangun kuliah!',
      mode: 'HARIAN',
      jam: '06:00',
      repeat_until_ok: 1,
    });
    outboundPendingRepo.create({
      alarm_id: o1.id,
      target_nama: o1.target_nama,
      target_nomor: o1.target_nomor,
      pesan: o1.pesan,
      tanggal: '2026-12-05',
      jam_awal: '06:00',
      interval_menit: 10,
      next_trigger_at: '2026-12-05 09:10',
    });

    // 1. /help includes new edit commands
    const helpRes = await handleSlashCommand({ text: '/help', now });
    assert.match(helpRes.text, /\/uj/);
    assert.match(helpRes.text, /\/ua/);
    assert.match(helpRes.text, /\/ur/);
    assert.match(helpRes.text, /\/uk/);

    // 2. Empty /uj safely lists active schedules without changing anything
    const listRes = await handleSlashCommand({ text: '/uj', now });
    assert.match(listRes.text, /Daftar Alarm Aktif untuk Diubah/);
    assert.match(listRes.text, new RegExp(`#${j1.id}`));
    assert.equal(jadwalRepo.getById(j1.id).jam, '07:50');

    // 3. Ambiguous edit ("/uj presensi | 09:00") safely disambiguates without overwriting either
    const ambigRes = await handleSlashCommand({ text: '/uj presensi | 09:00', now });
    assert.match(ambigRes.text, /Ditemukan 2 jadwal\/alarm yang cocok/);
    assert.equal(jadwalRepo.getById(j1.id).jam, '07:50');
    assert.equal(jadwalRepo.getById(j2.id).jam, '08:30');

    // 4. Pipe edit by #ID ("/uj #<j1> | rabu 09:00") updates day + time AND stops stale presensi_pending!
    const editJ1 = await handleSlashCommand({ text: `/uj #${j1.id} | rabu 09:00`, now });
    assert.match(editJ1.text, /Berhasil Diubah/);
    assert.match(editJ1.text, /Rabu 09:00 WIB/);
    assert.match(editJ1.text, /ikut dihentikan/i);
    const updatedJ1 = jadwalRepo.getById(j1.id);
    assert.equal(updatedJ1.hari, 'Rabu');
    assert.equal(updatedJ1.jam, '09:00');
    assert.equal(updatedJ1.is_rutin, 1);
    assert.equal(presensiPendingRepo.listActive().length, 0, 'Stale presensi_pending must stop when schedule time changes');

    // 5. Direct ID shorthand + subcommand "/j ubah" to "setiap hari 05:30 ring"
    const editJ1Daily = await handleSlashCommand({ text: `/j ubah #${j1.id} setiap hari 05:30 ring`, now });
    assert.match(editJ1Daily.text, /Setiap Hari 05:30 WIB/);
    const updatedJ1Daily = jadwalRepo.getById(j1.id);
    assert.equal(updatedJ1Daily.hari, 'Setiap Hari');
    assert.equal(updatedJ1Daily.jam, '05:30');
    assert.equal(updatedJ1Daily.is_rutin, 1);
    assert.equal(updatedJ1Daily.ring_loud, 1);

    // 6. Natural language fast-path: "ubah jadwal presensi kecerdasan buatan jadi jam 10:15"
    const natTime = tryLocalFastIntent({
      text: 'ubah jadwal presensi kecerdasan buatan jadi jam 10:15',
      hasMedia: false,
      now,
    });
    assert.equal(natTime?.intent, 'UBAH_JADWAL');
    assert.equal(natTime?.payload?.scope_alarm, 'JADWAL');
    const execNatTime = await executeIntent({
      result: natTime,
      rawText: 'ubah jadwal presensi kecerdasan buatan jadi jam 10:15',
      now,
    });
    assert.match(execNatTime.text, /10:15 WIB/);
    assert.equal(jadwalRepo.getById(j2.id).jam, '10:15');
    assert.equal(jadwalRepo.getById(j2.id).hari, 'Kamis');

    // 7. Natural language reschedule to tomorrow + ring toggle ("pindahin jadwal minum obat ke besok jam 20:30" & "tanpa ring")
    const natMove = tryLocalFastIntent({
      text: 'pindahin jadwal minum obat ke besok jam 20:30',
      hasMedia: false,
      now,
    });
    assert.equal(natMove?.intent, 'UBAH_JADWAL');
    const execNatMove = await executeIntent({
      result: natMove,
      rawText: 'pindahin jadwal minum obat ke besok jam 20:30',
      now,
    });
    assert.match(execNatMove.text, /2026-12-06 20:30 WIB/);
    const movedJ3 = jadwalRepo.getById(j3.id);
    assert.equal(movedJ3.tanggal, '2026-12-06');
    assert.equal(movedJ3.jam, '20:30');
    assert.equal(movedJ3.is_rutin, 0);

    const natNoRing = tryLocalFastIntent({ text: 'ubah jadwal minum obat tanpa ring', hasMedia: false, now });
    assert.equal(natNoRing?.intent, 'UBAH_JADWAL');
    await executeIntent({ result: natNoRing, rawText: 'ubah jadwal minum obat tanpa ring', now });
    assert.equal(jadwalRepo.getById(j3.id).ring_loud, 0);

    // 8. Explicit rename containing a weekday word ("ganti nama jadwal #<j2> jadi Rapat Senin Pagi") must NOT change hari!
    const natRename = tryLocalFastIntent({
      text: `ganti nama jadwal #${j2.id} jadi Rapat Senin Pagi`,
      hasMedia: false,
      now,
    });
    assert.equal(natRename?.intent, 'UBAH_JADWAL');
    assert.equal(natRename?.payload?.nama_baru, 'Rapat Senin Pagi');
    await executeIntent({
      result: natRename,
      rawText: `ganti nama jadwal #${j2.id} jadi Rapat Senin Pagi`,
      now,
    });
    const renamedJ2 = jadwalRepo.getById(j2.id);
    assert.equal(renamedJ2.nama, 'Rapat Senin Pagi');
    assert.equal(renamedJ2.hari, 'Kamis', 'Explicit rename containing weekday word must keep original hari');

    // 9. Relative time shift: mundur 30 menit (10:15 -> 10:45) and majukan 15 menit (10:45 -> 10:30)
    const natShiftDown = tryLocalFastIntent({
      text: 'geser jadwal rapat senin pagi mundur 30 menit',
      hasMedia: false,
      now,
    });
    assert.equal(natShiftDown?.intent, 'UBAH_JADWAL');
    await executeIntent({
      result: natShiftDown,
      rawText: 'geser jadwal rapat senin pagi mundur 30 menit',
      now,
    });
    assert.equal(jadwalRepo.getById(j2.id).jam, '10:45');

    const natShiftUp = tryLocalFastIntent({
      text: 'majukan jadwal rapat senin pagi 15 menit',
      hasMedia: false,
      now,
    });
    assert.equal(natShiftUp?.intent, 'UBAH_JADWAL');
    await executeIntent({
      result: natShiftUp,
      rawText: 'majukan jadwal rapat senin pagi 15 menit',
      now,
    });
    assert.equal(jadwalRepo.getById(j2.id).jam, '10:30');

    // 10. Quick reminder editing via natural language & /ur relative duration
    const natRemEdit = tryLocalFastIntent({
      text: 'ubah pengingat angkat jemuran jadi jam 11:45',
      hasMedia: false,
      now,
    });
    assert.equal(natRemEdit?.intent, 'UBAH_JADWAL');
    await executeIntent({
      result: natRemEdit,
      rawText: 'ubah pengingat angkat jemuran jadi jam 11:45',
      now,
    });
    assert.equal(reminderRepo.getById(r1.id).trigger_at, '2026-12-05 11:45');

    const slashRemEdit = await handleSlashCommand({ text: `/ur #${r1.id} | 45m`, now });
    assert.match(slashRemEdit.text, /2026-12-05 09:45 WIB/);
    assert.equal(reminderRepo.getById(r1.id).trigger_at, '2026-12-05 09:45');

    // 11. Outbound alarm editing via natural language ("ubah alarm ke pacar jam 6 pagi jadi jam 06:30") stops stale outbound_pending!
    const natOutEdit = tryLocalFastIntent({
      text: 'ubah alarm ke pacar jam 6 pagi jadi jam 06:30',
      hasMedia: false,
      now,
    });
    assert.equal(natOutEdit?.intent, 'UBAH_JADWAL');
    assert.equal(natOutEdit?.payload?.scope_alarm, 'OUTBOUND');
    assert.equal(natOutEdit?.payload?.target_kontak, 'pacar');
    const execOutEdit = await executeIntent({
      result: natOutEdit,
      rawText: 'ubah alarm ke pacar jam 6 pagi jadi jam 06:30',
      now,
    });
    assert.match(execOutEdit.text, /06:30 WIB/);
    assert.match(execOutEdit.text, /ikut dihentikan/i);
    assert.equal(outboundAlarmRepo.getById(o1.id).jam, '06:30');
    assert.equal(outboundPendingRepo.listActive().length, 0, 'Stale outbound_pending must stop when outbound schedule changes');

    // Outbound message + day edit via /uk pipe
    const ukEdit = await handleSlashCommand({ text: `/uk #${o1.id} | senin 07:00 | Semangat kuliah sayang!`, now });
    assert.match(ukEdit.text, /Tiap Senin 07:00 WIB/);
    const updatedO1 = outboundAlarmRepo.getById(o1.id);
    assert.equal(updatedO1.mode, 'MINGGUAN');
    assert.equal(updatedO1.hari, 'Senin');
    assert.equal(updatedO1.jam, '07:00');
    assert.equal(updatedO1.pesan, 'Semangat kuliah sayang!');

    // 12. Dual-recipient pair updated together cleanly via /ua
    const dualJ = jadwalRepo.create({
      nama: 'Steril soflens',
      tanggal: '2026-12-05',
      jam: '20:00',
      is_rutin: 0,
      aktif: 1,
    });
    const dualO = outboundAlarmRepo.create({
      target_nama: 'Pacar',
      target_nomor: '6281299988877',
      pesan: 'Steril soflens',
      mode: 'SEKALI',
      tanggal: '2026-12-05',
      jam: '20:00',
      repeat_until_ok: 0,
    });
    const dualEdit = await handleSlashCommand({ text: '/ua steril soflens | 21:15', now });
    assert.match(dualEdit.text, /2 Jadwal \/ Alarm Berhasil Diubah/);
    assert.equal(jadwalRepo.getById(dualJ.id).jam, '21:15');
    assert.equal(outboundAlarmRepo.getById(dualO.id).jam, '21:15');

    // 13. Structured LLM UBAH_JADWAL payload execution
    const aiEdit = await executeIntent({
      result: {
        intent: 'UBAH_JADWAL',
        reply_message: 'Siap diubah!',
        payload: {
          scope_alarm: 'JADWAL',
          kata_kunci: `#${j3.id}`,
          hari_baru: 'Jumat',
          jam_baru: '19:45',
          is_rutin: true,
          ring_loud: true,
        },
      },
      rawText: 'jadwal minum obat jadi rutin tiap jumat jam 19:45 pakai ring',
      now,
    });
    assert.match(aiEdit.text, /Tiap Jumat 19:45 WIB/);
    const aiJ3 = jadwalRepo.getById(j3.id);
    assert.equal(aiJ3.is_rutin, 1);
    assert.equal(aiJ3.hari, 'Jumat');
    assert.equal(aiJ3.tanggal, null);
    assert.equal(aiJ3.jam, '19:45');
    assert.equal(aiJ3.ring_loud, 1);

    // 14. Fast-path safety distinctions
    // Vault rename remains UBAH_VAULT
    assert.equal(
      tryLocalFastIntent({ text: 'ubah nama vault kripto jadi tugas kripto', hasMedia: false, now })?.intent,
      'UBAH_VAULT'
    );
    // "ubah tugas ..." MUST NOT be hijacked as UBAH_JADWAL
    assert.equal(tryLocalFastIntent({ text: 'ubah tugas kriptografi jadi besok', hasMedia: false, now }), null);
    // Passive conversational edit MUST NOT be hijacked as TAMBAH_JADWAL
    assert.notEqual(
      tryLocalFastIntent({ text: 'jadwal selasa jam 8 diganti jadi jam 9 dong', hasMedia: false, now })?.intent,
      'TAMBAH_JADWAL'
    );
    // Bare "ubah jadwal" lists safely without modifying anything
    const bareEdit = tryLocalFastIntent({ text: 'ubah jadwal', hasMedia: false, now });
    assert.equal(bareEdit?.intent, 'UBAH_JADWAL');
    const bareEditExec = await executeIntent({ result: bareEdit, rawText: 'ubah jadwal', now });
    assert.match(bareEditExec.text, /Daftar Alarm Aktif untuk Diubah/);

    // 15. Web API PATCH /api/jadwal/:id & PATCH /api/outbound/:id stop stale pending queues on time change
    presensiPendingRepo.create({
      jadwal_id: j1.id,
      nama: 'Presensi Test API Edit',
      tanggal: '2026-12-05',
      jam_awal: '05:30',
      interval_menit: 20,
      next_trigger_at: '2026-12-05 09:20',
    });
    const apiPatchJ = await fetch(`${baseUrl}/api/jadwal/${j1.id}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ jam: '06:15' }),
    });
    assert.equal(apiPatchJ.status, 200);
    assert.equal(presensiPendingRepo.listActive().length, 0);

    outboundPendingRepo.create({
      alarm_id: o1.id,
      target_nama: o1.target_nama,
      target_nomor: o1.target_nomor,
      pesan: o1.pesan,
      tanggal: '2026-12-05',
      jam_awal: '07:00',
      interval_menit: 10,
      next_trigger_at: '2026-12-05 09:10',
    });
    const apiPatchO = await fetch(`${baseUrl}/api/outbound/${o1.id}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ jam: '07:30' }),
    });
    assert.equal(apiPatchO.status, 200);
    assert.equal(outboundPendingRepo.listActive().length, 0);

    // 16. VIP Zero-Leak guard: owner edit slash commands remain strictly blocked for VIP users
    const vipKey = { remoteJid: '6281299988877@s.whatsapp.net', fromMe: false };
    for (const ownerEditCmd of ['/uj', '/ej', '/ua', '/ur', '/uk', '/ubahjadwal']) {
      const vipRes = await handleVipMessageInput({ msgKey: vipKey, text: ownerEditCmd, now });
      assert.match(vipRes.text, /khusus untuk pemilik bot/i, `VIP must be blocked from ${ownerEditCmd}`);
    }
  });

  it('20. Shared Bot WA Mode with Admin Approval, Physical DB Isolation, Full VIP & Outbound Support, and Anti-Hijack Guards', async () => {
    const { handleSlashCommand } = await import('../src/services/commands.js');
    const {
      handleTargetOkReply,
      handleVipMessageInput,
      resolveIncomingRouteOnSession,
    } = await import('../src/services/whatsapp.js');
    const { inviteRepo, userRepo } = await import('../src/config/masterDb.js');
    const { runWithUserContext } = await import('../src/config/userContext.js');
    const {
      closeUserDb,
      contactRepo,
      outboundAlarmRepo,
      outboundPendingRepo,
    } = await import('../src/config/db.js');

    const now = new Date('2026-12-05T10:00:00+07:00');
    const savedEnv = {
      WEB_PIN: process.env.WEB_PIN,
      REQUIRE_INVITE_CODE: process.env.REQUIRE_INVITE_CODE,
      NOMOR_PACAR: process.env.NOMOR_PACAR,
    };

    let friendId = null;
    try {
      process.env.WEB_PIN = '554433';
      process.env.REQUIRE_INVITE_CODE = 'true';
      process.env.NOMOR_PACAR = '6281299988877';

      // Ensure Admin #1 has an active VIP contact for conflict testing
      runWithUserContext(1, () => {
        contactRepo.upsert({ nama: 'Pacar Admin', nomor: '6281299988877', can_use_bot: 1 });
      });

      const invite = inviteRepo.create({ label: 'Teman Shared WA', maxUses: 2, createdBy: 1 });

      // 1. Registering with request_shared_wa=true without phone or with Admin's phone MUST fail
      const regNoPhone = await fetch(`${baseUrl}/api/auth/register`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          username: 'teman_nophone',
          display_name: 'Teman NoPhone',
          password: 'password123',
          nomor_utama: '',
          invite_code: invite.code,
          request_shared_wa: true,
        }),
      });
      assert.equal(regNoPhone.status, 400);

      const regAdminPhone = await fetch(`${baseUrl}/api/auth/register`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          username: 'teman_adminphone',
          display_name: 'Teman AdminPhone',
          password: 'password123',
          nomor_utama: process.env.NOMOR_UTAMA,
          invite_code: invite.code,
          request_shared_wa: true,
        }),
      });
      assert.equal(regAdminPhone.status, 400);

      // 2. Valid registration with request_shared_wa=true -> starts in SHARED_PENDING
      const friendPhone = '6285111222333';
      const regRes = await fetch(`${baseUrl}/api/auth/register`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          username: 'temanwa',
          display_name: 'Teman WA',
          password: 'password123',
          nomor_utama: friendPhone,
          invite_code: invite.code,
          request_shared_wa: true,
        }),
      });
      assert.equal(regRes.status, 201);
      const friendCookie = regRes.headers.get('set-cookie').split(';')[0];
      const regJson = await regRes.json();
      friendId = regJson.user.id;
      assert.equal(regJson.user.wa_mode, 'SHARED_PENDING');

      // Status API reports pending_approval and never leaks Admin's QR
      const statusPending = await fetch(`${baseUrl}/api/status`, { headers: { Cookie: friendCookie } });
      const statusPendingJson = await statusPending.json();
      assert.equal(statusPendingJson.whatsapp.status, 'pending_approval');
      assert.equal(statusPendingJson.whatsapp.waMode, 'SHARED_PENDING');
      assert.equal(statusPendingJson.whatsapp.qrCodeDataUrl, null);

      // Before Admin approval -> STRICT SILENT DROP on Admin session #1!
      const friendKey = { remoteJid: `${friendPhone}@s.whatsapp.net`, fromMe: false };
      assert.deepEqual(resolveIncomingRouteOnSession(1, friendKey, '/j'), {
        role: 'DROP',
        targetUserId: null,
      });

      // Friend cannot run Admin /acc or /tolak or logout Admin's WA
      const friendTryAcc = await runWithUserContext(friendId, () => handleSlashCommand({ text: '/acc temanwa', now }));
      assert.match(friendTryAcc.text, /khusus untuk Admin utama/i);
      const friendLogoutPending = await fetch(`${baseUrl}/api/whatsapp/logout`, {
        method: 'POST',
        headers: { Cookie: friendCookie },
      });
      assert.equal(friendLogoutPending.status, 400);

      // 3. Admin approves via WA /acc temanwa
      const adminListPending = await runWithUserContext(1, () => handleSlashCommand({ text: '/acc', now }));
      assert.match(adminListPending.text, /Menunggu Persetujuan/);
      assert.match(adminListPending.text, /@temanwa/);

      const adminApprove = await runWithUserContext(1, () => handleSlashCommand({ text: '/acc temanwa', now }));
      assert.match(adminApprove.text, /Akses Bot WA Utama Disetujui/);
      assert.equal(userRepo.getWaMode(friendId), 'SHARED_APPROVED');

      // Approved friend still cannot logout or reconnect Admin's session
      const friendLogoutApproved = await fetch(`${baseUrl}/api/whatsapp/logout`, {
        method: 'POST',
        headers: { Cookie: friendCookie },
      });
      assert.equal(friendLogoutApproved.status, 400);

      // 4. Incoming routing on Admin session #1 isolates Friend's DB completely from Admin's DB
      assert.deepEqual(resolveIncomingRouteOnSession(1, friendKey, '/j senin 08:00 Kuliah Teman'), {
        role: 'OWNER',
        targetUserId: friendId,
      });
      const adminKey = { remoteJid: `${process.env.NOMOR_UTAMA}@s.whatsapp.net`, fromMe: false };
      assert.deepEqual(resolveIncomingRouteOnSession(1, adminKey, '/j'), {
        role: 'OWNER',
        targetUserId: 1,
      });

      // Friend creates schedule, VIP contact, and outbound alarm strictly inside user_<friendId> DB
      const friendVipPhone = '6285999888777';
      const friendOutPhone = '6285777666555';
      await runWithUserContext(friendId, async () => {
        const addJ = await handleSlashCommand({ text: '/j senin 08:00 Kuliah Khusus Teman', now });
        assert.match(addJ.text, /Kuliah Khusus Teman/);

        // /vip empty must NEVER leak Admin's .env NOMOR_PACAR
        const emptyVip = await handleSlashCommand({ text: '/vip', now });
        assert.doesNotMatch(emptyVip.text, /6281299988877/);

        // VIP conflict guard: Friend cannot claim Admin's VIP or Admin's owner phone
        const hijackAdminVip = await handleSlashCommand({ text: '/vip 6281299988877 on', now });
        assert.match(hijackAdminVip.text, /sudah aktif sebagai VIP/i);
        const hijackAdminOwner = await handleSlashCommand({ text: `/vip ${process.env.NOMOR_UTAMA} on`, now });
        assert.match(hijackAdminOwner.text, /terdaftar sebagai akun Admin/i);

        // Owner-only guard: Friend cannot use /kontak, but can still enable VIP directly via phone number
        const blockedKontak = await handleSlashCommand({ text: `/kontak pacarteman ${friendVipPhone}`, now });
        assert.match(blockedKontak.text, /tidak tersedia pada akunmu/i);
        const vipOn = await handleSlashCommand({ text: `/vip ${friendVipPhone} on`, now });
        assert.match(vipOn.text, /Akses Bot VIP Diaktifkan/);

        const outAdded = outboundAlarmRepo.create({
          target_nama: 'Teman Lain',
          target_nomor: friendOutPhone,
          pesan: 'Kerja kelompok jam 3!',
          mode: 'SEKALI',
          tanggal: '2026-12-05',
          jam: '15:00',
          repeat_until_ok: 1,
        });
        outboundPendingRepo.create({
          alarm_id: outAdded.id,
          target_nama: outAdded.target_nama,
          target_nomor: outAdded.target_nomor,
          pesan: outAdded.pesan,
          tanggal: '2026-12-05',
          jam_awal: '15:00',
          interval_menit: 10,
          next_trigger_at: '2026-12-05 15:10',
        });
      });

      // Verify ZERO leak into Admin #1's DB
      const adminHasFriendSched = runWithUserContext(1, () =>
        jadwalRepo.list().some((j) => j.nama === 'Kuliah Khusus Teman')
      );
      assert.equal(adminHasFriendSched, false, 'Friend schedule must NEVER appear in Admin DB');

      // 5. Friend's VIP guest routes to Friend's DB (not Admin) and sends alerts to Friend's phone!
      const friendVipKey = { remoteJid: `${friendVipPhone}@s.whatsapp.net`, fromMe: false };
      assert.deepEqual(resolveIncomingRouteOnSession(1, friendVipKey, '/help'), {
        role: 'VIP',
        targetUserId: friendId,
      });

      // Admin's VIP still routes to Admin #1
      const adminVipKey = { remoteJid: '6281299988877@s.whatsapp.net', fromMe: false };
      assert.deepEqual(resolveIncomingRouteOnSession(1, adminVipKey, '/help'), {
        role: 'VIP',
        targetUserId: 1,
      });

      // Friend's VIP triggers "/kirim sekarang | Semangat kuliah!" -> sent to Friend's phone, NOT Admin!
      const beforeTargetLen = sentTargetMessages.length;
      const vipOut = await runWithUserContext(friendId, () =>
        handleVipMessageInput({
          msgKey: friendVipKey,
          text: '/kirim sekarang | Semangat kuliah!',
          now,
        })
      );
      assert.match(vipOut.text, /Terkirim ke Pasanganmu/i);
      const sentToFriend = sentTargetMessages.slice(beforeTargetLen);
      assert.equal(sentToFriend.length, 1);
      assert.equal(sentToFriend[0].phone, friendPhone, 'Friend VIP must message Friend phone, NEVER Admin phone');

      // 6. Friend's outbound target replying "ok" routes to Friend's DB and acknowledges cleanly
      const friendOutKey = { remoteJid: `${friendOutPhone}@s.whatsapp.net`, fromMe: false };
      assert.deepEqual(resolveIncomingRouteOnSession(1, friendOutKey, 'ok'), {
        role: 'TARGET_OK',
        targetUserId: friendId,
      });
      const okOutcome = runWithUserContext(friendId, () => handleTargetOkReply(friendOutKey, 'ok', now));
      assert.ok(okOutcome);
      assert.equal(okOutcome.ackedCount, 1);
      assert.equal(
        runWithUserContext(friendId, () => outboundPendingRepo.listActive().length),
        0
      );

      // 7. Anti-hijack guard: if approved friend changes nomor_utama, wa_mode resets to SHARED_PENDING!
      const newFriendPhone = '6285444555666';
      const changePhoneRes = await fetch(`${baseUrl}/api/account/profile`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json', Cookie: friendCookie },
        body: JSON.stringify({ nomor_utama: newFriendPhone }),
      });
      assert.equal(changePhoneRes.status, 200);
      const changedProfile = await changePhoneRes.json();
      assert.equal(changedProfile.wa_mode, 'SHARED_PENDING', 'Changing phone must require Admin re-approval');
      const newFriendKey = { remoteJid: `${newFriendPhone}@s.whatsapp.net`, fromMe: false };
      assert.deepEqual(resolveIncomingRouteOnSession(1, newFriendKey, '/j'), {
        role: 'DROP',
        targetUserId: null,
      });

      // 8. Admin re-approves via Web API PATCH /api/admin/users/:id
      const adminPinVerify = await fetch(`${baseUrl}/api/auth/verify`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ pin: '554433' }),
      });
      assert.equal(adminPinVerify.status, 200);
      const adminCookie = adminPinVerify.headers.get('set-cookie').split(';')[0];

      const apiApprove = await fetch(`${baseUrl}/api/admin/users/${friendId}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
        body: JSON.stringify({ wa_mode: 'SHARED_APPROVED' }),
      });
      assert.equal(apiApprove.status, 200);
      assert.equal((await apiApprove.json()).wa_mode, 'SHARED_APPROVED');
      assert.deepEqual(resolveIncomingRouteOnSession(1, newFriendKey, '/j'), {
        role: 'OWNER',
        targetUserId: friendId,
      });

      // 9. Admin revokes via WA /tolak temanwa -> both Friend & Friend's VIP immediately become DROP!
      const revokeRes = await runWithUserContext(1, () => handleSlashCommand({ text: '/tolak temanwa', now }));
      assert.match(revokeRes.text, /Ditolak \/ Dicabut/);
      assert.equal(userRepo.getWaMode(friendId), 'SHARED_REJECTED');
      assert.deepEqual(resolveIncomingRouteOnSession(1, newFriendKey, '/j'), {
        role: 'DROP',
        targetUserId: null,
      });
      assert.deepEqual(resolveIncomingRouteOnSession(1, friendVipKey, '/help'), {
        role: 'DROP',
        targetUserId: null,
      });

      // 10. Friend switches back to OWN mode via API
      const ownRes = await fetch(`${baseUrl}/api/account/shared-wa/own`, {
        method: 'POST',
        headers: { Cookie: friendCookie },
      });
      assert.equal(ownRes.status, 200);
      assert.equal((await ownRes.json()).wa_mode, 'OWN');
    } finally {
      if (friendId) {
        closeUserDb(friendId);
        userRepo.removeUser(friendId);
      }
      for (const [k, v] of Object.entries(savedEnv)) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
    }
  });

  it('21. Contact Profiles (Photo, NIK, Full Name, Age/DOB, Address) + Auto-Sync Birthday to Special Moments (API & WhatsApp)', async () => {
    const { contactRepo, wishlistRepo, resolveUploadPath } = await import('../src/config/db.js');
    const { handleSlashCommand } = await import('../src/services/commands.js');
    const { tryLocalFastIntent, tryLocalVipFastIntent } = await import('../src/services/gemini.js');

    const now = new Date('2026-12-07T10:00:00+07:00');

    // 1. Create full contact with profile photo via multipart POST /api/contacts
    const form = new FormData();
    form.append('nama_lengkap', 'Rina Putri Wijaya');
    form.append('nama', 'Rina');
    form.append('nik', '3201012345670001');
    form.append('tanggal_lahir', '2003-05-14');
    form.append('alamat', 'Jl. Merdeka No. 10, Bandung');
    form.append('relasi', 'Sahabat');
    form.append('nomor', '081234500099');
    form.append(
      'foto',
      new Blob([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])], { type: 'image/png' }),
      'rina.png'
    );

    const createRes = await fetch(`${baseUrl}/api/contacts`, { method: 'POST', body: form });
    assert.equal(createRes.status, 201);
    const created = await createRes.json();
    assert.equal(created.nama_lengkap, 'Rina Putri Wijaya');
    assert.equal(created.nik, '3201012345670001');
    assert.equal(created.tanggal_lahir, '2003-05-14');
    assert.equal(created.umur, 23);
    assert.equal(created.alamat, 'Jl. Merdeka No. 10, Bandung');
    assert.equal(created.nomor, '6281234500099');
    assert.match(created.foto_path, /^uploads\/contacts\//);

    // 2. Verify SVG upload to /api/contacts is rejected
    const badForm = new FormData();
    badForm.append('nama_lengkap', 'Bad Photo');
    badForm.append('foto', new Blob(['<svg onload="alert(1)"></svg>'], { type: 'image/svg+xml' }), 'bad.svg');
    const badRes = await fetch(`${baseUrl}/api/contacts`, { method: 'POST', body: badForm });
    assert.equal(badRes.status, 400);

    // 3. Verify birthday auto-synced into momen_wishlist as "Ulang Tahun Rina Putri Wijaya"
    const moments1 = wishlistRepo.list({ tipe: 'MOMEN' });
    const synced1 = moments1.find((m) => Number(m.contact_id) === Number(created.id));
    assert.ok(synced1, 'Birthday moment should be auto-created for contact');
    assert.equal(synced1.judul, 'Ulang Tahun Rina Putri Wijaya');
    assert.equal(synced1.tanggal, '2003-05-14');
    assert.equal(synced1.ulang, 'TAHUNAN');

    // 4. Spotlight search finds contact by NIK
    const searchNik = await (await fetch(`${baseUrl}/api/search?q=3201012345670001`)).json();
    assert.ok(searchNik.contacts.some((c) => c.id === created.id));

    // 5. Update contact name & birth date -> linked moment updates in-place (no duplicate!)
    const updRes = await fetch(`${baseUrl}/api/contacts/${created.id}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        nama_lengkap: 'Rina Wijaya',
        tanggal_lahir: '2003-06-20',
      }),
    });
    assert.equal(updRes.status, 200);
    const momentsAfterUpd = wishlistRepo.list({ tipe: 'MOMEN' }).filter((m) => Number(m.contact_id) === Number(created.id));
    assert.equal(momentsAfterUpd.length, 1);
    assert.equal(momentsAfterUpd[0].judul, 'Ulang Tahun Rina Wijaya');
    assert.equal(momentsAfterUpd[0].tanggal, '2003-06-20');

    // 6. Create contact WITHOUT phone number (nullable nomor) + verify VIP blocked without phone
    const noPhoneRes = await fetch(`${baseUrl}/api/contacts`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        nama_lengkap: 'Budi Santoso',
        nik: '3273011708010002',
        tanggal_lahir: '2001-08-17',
        alamat: 'Jl. Asia Afrika No. 5, Bandung',
      }),
    });
    assert.equal(noPhoneRes.status, 201);
    const budi = await noPhoneRes.json();
    assert.equal(budi.nomor, '');
    assert.equal(budi.can_use_bot, 0);
    const vipNoPhoneRes = await fetch(`${baseUrl}/api/contacts/${budi.id}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ can_use_bot: 1 }),
    });
    assert.equal(vipNoPhoneRes.status, 400);

    // 7. Delete contact via API -> removes synced birthday moment AND profile photo file on disk
    const absPhoto = resolveUploadPath(created.foto_path);
    assert.ok(absPhoto && fs.existsSync(absPhoto));
    const delRes = await fetch(`${baseUrl}/api/contacts/${created.id}`, { method: 'DELETE' });
    assert.equal(delRes.status, 200);
    assert.equal(fs.existsSync(absPhoto), false);
    const orphanMoments = wishlistRepo.list({ tipe: 'MOMEN' }).filter((m) => Number(m.contact_id) === Number(created.id));
    assert.equal(orphanMoments.length, 0);

    // 8. WhatsApp Natural Language: Save full contact profile -> auto-sync birthday moment
    const natText = 'simpan data diri Dinda Sari, NIK 3301015405020003, lahir 14 Mei 2002, alamat Jl. Kaliurang KM 5 Yogyakarta, WA 081399900011';
    const natIntent = tryLocalFastIntent({ text: natText, hasMedia: false, now });
    assert.equal(natIntent?.intent, 'SIMPAN_KONTAK');
    assert.equal(natIntent?.payload?.nama_lengkap, 'Dinda Sari');
    assert.equal(natIntent?.payload?.nik, '3301015405020003');
    assert.equal(natIntent?.payload?.tanggal_lahir, '2002-05-14');
    assert.equal(natIntent?.payload?.nomor_wa, '6281399900011');

    const saveExec = await executeIntent({ result: natIntent, rawText: natText, now });
    assert.match(saveExec.text, /Dinda Sari/);
    assert.match(saveExec.text, /3301015405020003/);
    assert.match(saveExec.text, /Ulang Tahun Dinda Sari/);

    const dinda = contactRepo.findByNameOrNumber('Dinda Sari', now);
    assert.ok(dinda);
    assert.ok(wishlistRepo.list({ tipe: 'MOMEN' }).some((m) => Number(m.contact_id) === Number(dinda.id)));

    // 9. WhatsApp Natural Language: Upload profile photo & search contact by NIK/name
    const photoIntent = tryLocalFastIntent({ text: 'simpan foto profil kontak Dinda Sari', hasMedia: true, now });
    assert.equal(photoIntent?.intent, 'SIMPAN_KONTAK');
    await executeIntent({
      result: photoIntent,
      rawText: 'simpan foto profil kontak Dinda Sari',
      mediaBuffer: Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
      mediaType: 'image',
      mimeType: 'image/png',
      fileName: 'dinda.png',
      now,
    });

    const askNikIntent = tryLocalFastIntent({ text: 'NIK nya Dinda berapa?', hasMedia: false, now });
    assert.equal(askNikIntent?.intent, 'CARI_KONTAK');
    const askNikExec = await executeIntent({ result: askNikIntent, rawText: 'NIK nya Dinda berapa?', now });
    assert.match(askNikExec.text, /3301015405020003/);
    assert.match(askNikExec.text, /Jl\. Kaliurang/);
    assert.ok(askNikExec.imagePath && fs.existsSync(askNikExec.imagePath));

    // 10. Slash commands: /kontak <nama> and /hapuskontak <nama>
    const slashLookup = await handleSlashCommand({ text: '/kontak Dinda', now });
    assert.match(slashLookup.text, /Dinda Sari/);
    assert.ok(slashLookup.imagePath);

    const slashDel = await handleSlashCommand({ text: '/hapuskontak Dinda Sari', now });
    assert.match(slashDel.text, /Kontak Dihapus/i);
    assert.equal(contactRepo.findByNameOrNumber('Dinda Sari'), null);
    assert.equal(
      wishlistRepo.list({ tipe: 'MOMEN' }).some((m) => Number(m.contact_id) === Number(dinda.id)),
      false
    );

    // 11. VIP Zero-Leak Guard blocks NIK / biodata / data diri queries
    const vipProbe = tryLocalVipFastIntent({ text: 'cek nik Budi', hasMedia: false, now });
    assert.equal(vipProbe?.intent, 'VIP_BLOCKED_PRIVATE');

    // Clean up Budi
    contactRepo.remove(budi.id);
  });

  it('22. Finance Shorthand (+/-), Thousand Dots, Protest-to-Recap Guard, and WA Transaction Edit/Undo (/ut, /ht)', async () => {
    const { handleSlashCommand } = await import('../src/services/commands.js');
    const { applyFinanceSafetyGuard, tryLocalFastIntent } = await import('../src/services/gemini.js');
    const { pengeluaranRepo } = await import('../src/config/db.js');
    const { parseIndonesianNominal } = await import('../src/utils/time.js');

    const now = new Date('2026-12-07T07:05:00+07:00');

    // Clean existing finance rows in test DB so balance checks are deterministic
    for (const row of pengeluaranRepo.list({})) {
      pengeluaranRepo.remove(row.id);
    }

    // 1. parseIndonesianNominal handles shorthand, decimal jt, and Indonesian thousand dots
    assert.equal(parseIndonesianNominal('50', 'k'), 50000);
    assert.equal(parseIndonesianNominal('50', 'rb'), 50000);
    assert.equal(parseIndonesianNominal('1.5', 'jt'), 1500000);
    assert.equal(parseIndonesianNominal('1,5', 'jt'), 1500000);
    assert.equal(parseIndonesianNominal('50.000', ''), 50000);
    assert.equal(parseIndonesianNominal('1.500.000', ''), 1500000);
    assert.equal(parseIndonesianNominal('Rp 50.000', ''), 50000);
    assert.equal(parseIndonesianNominal('50000', ''), 50000);

    // 2. Signed "+" shorthand -> CATAT_PEMASUKAN (0ms fast-path)
    const plusBare = tryLocalFastIntent({ text: '+50k', hasMedia: false, now });
    assert.equal(plusBare?.intent, 'CATAT_PEMASUKAN');
    assert.equal(plusBare?.payload?.expenses?.[0]?.nominal, 50000);
    assert.equal(plusBare?.payload?.expenses?.[0]?.item, 'Uang Masuk');
    const execPlusBare = await executeIntent({ result: plusBare, rawText: '+50k', now });
    assert.match(execPlusBare.text, /Pemasukan Tercatat/i);
    assert.match(execPlusBare.text, /\+Rp 50\.000/);

    const plusLabel = tryLocalFastIntent({ text: '+50rb uang saku', hasMedia: false, now });
    assert.equal(plusLabel?.intent, 'CATAT_PEMASUKAN');
    assert.equal(plusLabel?.payload?.expenses?.[0]?.nominal, 50000);
    assert.equal(plusLabel?.payload?.expenses?.[0]?.kategori, 'Uang Saku');

    const plusDots = tryLocalFastIntent({ text: '+50.000', hasMedia: false, now });
    assert.equal(plusDots?.intent, 'CATAT_PEMASUKAN');
    assert.equal(plusDots?.payload?.expenses?.[0]?.nominal, 50000);

    const plusRp = tryLocalFastIntent({ text: '+Rp 1.500.000 gaji', hasMedia: false, now });
    assert.equal(plusRp?.intent, 'CATAT_PEMASUKAN');
    assert.equal(plusRp?.payload?.expenses?.[0]?.nominal, 1500000);
    assert.equal(plusRp?.payload?.expenses?.[0]?.kategori, 'Gaji & Freelance');

    const plusMulti = tryLocalFastIntent({ text: '+50k, +25k cashback', hasMedia: false, now });
    assert.equal(plusMulti?.intent, 'CATAT_PEMASUKAN');
    assert.equal(plusMulti?.payload?.expenses?.length, 2);
    assert.equal(plusMulti?.payload?.expenses?.[1]?.nominal, 25000);

    // 3. Signed "-" shorthand -> CATAT_PENGELUARAN (0ms fast-path)
    const minusBare = tryLocalFastIntent({ text: '-50k', hasMedia: false, now });
    assert.equal(minusBare?.intent, 'CATAT_PENGELUARAN');
    assert.equal(minusBare?.payload?.expenses?.[0]?.nominal, 50000);
    assert.equal(minusBare?.payload?.expenses?.[0]?.item, 'Pengeluaran');

    const minusKopi = tryLocalFastIntent({ text: '-20k kopi', hasMedia: false, now });
    assert.equal(minusKopi?.intent, 'CATAT_PENGELUARAN');
    assert.equal(minusKopi?.payload?.expenses?.[0]?.nominal, 20000);
    assert.equal(minusKopi?.payload?.expenses?.[0]?.kategori, 'Makan & Minum');

    const minusDots = tryLocalFastIntent({ text: '-18.000 makan siang', hasMedia: false, now });
    assert.equal(minusDots?.intent, 'CATAT_PENGELUARAN');
    assert.equal(minusDots?.payload?.expenses?.[0]?.nominal, 18000);

    // 4. Thousand dots & tambah saldo in regular income/expense + REKAP_PENGELUARAN not hijacked by CARI_VAULT
    const masukDot = tryLocalFastIntent({ text: 'masuk 50.000', hasMedia: false, now });
    assert.equal(masukDot?.intent, 'CATAT_PEMASUKAN');
    assert.equal(masukDot?.payload?.expenses?.[0]?.nominal, 50000);

    const tambahSaldo = tryLocalFastIntent({ text: 'tambah saldo 75k', hasMedia: false, now });
    assert.equal(tambahSaldo?.intent, 'CATAT_PEMASUKAN');
    assert.equal(tambahSaldo?.payload?.expenses?.[0]?.nominal, 75000);

    const kopiDot = tryLocalFastIntent({ text: 'kopi 25.000', hasMedia: false, now });
    assert.equal(kopiDot?.intent, 'CATAT_PENGELUARAN');
    assert.equal(kopiDot?.payload?.expenses?.[0]?.nominal, 25000);

    assert.equal(tryLocalFastIntent({ text: 'cek pemasukan', hasMedia: false, now })?.intent, 'REKAP_PENGELUARAN');
    assert.equal(tryLocalFastIntent({ text: 'cek saldo', hasMedia: false, now })?.intent, 'REKAP_PENGELUARAN');
    assert.equal(tryLocalFastIntent({ text: 'lihat keuangan', hasMedia: false, now })?.intent, 'REKAP_PENGELUARAN');

    // 5. Safety guards: phone numbers, slang +1/-1, year bullets, mixed signs MUST NOT trigger finance
    assert.equal(tryLocalFastIntent({ text: '+6281234567890', hasMedia: false, now }), null);
    assert.equal(tryLocalFastIntent({ text: '+1', hasMedia: false, now }), null);
    assert.equal(tryLocalFastIntent({ text: '-1', hasMedia: false, now }), null);
    assert.equal(tryLocalFastIntent({ text: '+1 setuju', hasMedia: false, now }), null);
    assert.equal(tryLocalFastIntent({ text: '- Laporan praktikum 2026', hasMedia: false, now }), null);
    assert.equal(tryLocalFastIntent({ text: '+50k, -20k', hasMedia: false, now }), null);

    // 6. Protest / Clarification Guard ("ko pengeluaran?" MUST NOT trigger REKAP_PENGELUARAN!)
    // Seed a mistaken expense as latest transaction (matching screenshot scenario)
    const wrongExp = pengeluaranRepo.create({
      tanggal: '2026-12-07',
      item: 'Pengeluaran',
      nominal: 50000,
      kategori: 'Lainnya',
      tipe: 'PENGELUARAN',
    });

    for (const protestPhrase of ['ko pengeluaran?', 'kok jadi pengeluaran?', 'kenapa pengeluaran?', 'loh kok bukan pemasukan?']) {
      const res = tryLocalFastIntent({ text: protestPhrase, hasMedia: false, now });
      assert.equal(res?.intent, 'OBROLAN_BIASA', `"${protestPhrase}" must be OBROLAN_BIASA, not recap`);
      assert.match(res.reply_message, /harusnya pemasukan/i);
      assert.match(res.reply_message, /\/ut pemasukan/i);
    }

    // Post-LLM safety guard catches hallucinated REKAP/CATAT even if a message reaches Groq/Gemini
    const guardedProtest = applyFinanceSafetyGuard(
      { intent: 'REKAP_PENGELUARAN', reply_message: 'Berikut rekap:', payload: {} },
      'kok catatan tadi keliru ya?'
    );
    assert.equal(guardedProtest.intent, 'OBROLAN_BIASA');
    assert.match(guardedProtest.reply_message, /harusnya pemasukan/i);

    const guardedPlus = applyFinanceSafetyGuard(
      {
        intent: 'CATAT_PENGELUARAN',
        reply_message: 'Pengeluaran 50.000 sudah dicatat.',
        payload: { expenses: [{ item: 'Pengeluaran', nominal: 50000, kategori: 'Lainnya' }] },
      },
      '+50k'
    );
    assert.equal(guardedPlus.intent, 'CATAT_PEMASUKAN');
    assert.equal(guardedPlus.payload.expenses[0].item, 'Uang Masuk');

    const guardedMinus = applyFinanceSafetyGuard(
      {
        intent: 'CATAT_PEMASUKAN',
        reply_message: 'Pemasukan 50.000 sudah dicatat.',
        payload: { expenses: [{ item: 'Uang Masuk', nominal: 50000, kategori: 'Lainnya' }] },
      },
      '-50k'
    );
    assert.equal(guardedMinus.intent, 'CATAT_PENGELUARAN');
    assert.equal(guardedMinus.payload.expenses[0].item, 'Pengeluaran');

    // 7. Natural Language Correction (UBAH_KEUANGAN) & Undo/Delete (HAPUS_KEUANGAN)
    // "harusnya pemasukan" flips latest mistaken expense to PEMASUKAN & swaps generic "Pengeluaran" -> "Uang Masuk"
    const flipIntent = tryLocalFastIntent({ text: 'harusnya pemasukan', hasMedia: false, now });
    assert.equal(flipIntent?.intent, 'UBAH_KEUANGAN');
    assert.equal(flipIntent?.payload?.tipe_keuangan, 'PEMASUKAN');
    const flipExec = await executeIntent({ result: flipIntent, rawText: 'harusnya pemasukan', now });
    assert.match(flipExec.text, /Transaksi Keuangan Diperbarui/i);
    assert.match(flipExec.text, /Pemasukan.*Uang Masuk.*\+Rp 50\.000/i);
    const afterFlip = pengeluaranRepo.getById(wrongExp.id);
    assert.equal(afterFlip.tipe, 'PEMASUKAN');
    assert.equal(afterFlip.item, 'Uang Masuk');

    // "ubah transaksi terakhir jadi 75k" MUST NOT be hijacked by UBAH_VAULT!
    const editNomIntent = tryLocalFastIntent({ text: 'ubah transaksi terakhir jadi 75k', hasMedia: false, now });
    assert.equal(editNomIntent?.intent, 'UBAH_KEUANGAN');
    assert.equal(editNomIntent?.payload?.nominal, 75000);
    await executeIntent({ result: editNomIntent, rawText: 'ubah transaksi terakhir jadi 75k', now });
    assert.equal(pengeluaranRepo.getById(wrongExp.id).nominal, 75000);

    // "ganti nama transaksi terakhir jadi uang saku"
    const editNameIntent = tryLocalFastIntent({
      text: 'ganti nama transaksi terakhir jadi uang saku',
      hasMedia: false,
      now,
    });
    assert.equal(editNameIntent?.intent, 'UBAH_KEUANGAN');
    assert.equal(editNameIntent?.payload?.nama_baru, 'Uang saku');
    await executeIntent({ result: editNameIntent, rawText: 'ganti nama transaksi terakhir jadi uang saku', now });
    const afterRename = pengeluaranRepo.getById(wrongExp.id);
    assert.equal(afterRename.item, 'Uang saku');
    assert.equal(afterRename.kategori, 'Uang Saku');

    // "ubah jadi pengeluaran" flips back without being hijacked by UBAH_VAULT
    const flipBackIntent = tryLocalFastIntent({ text: 'ubah jadi pengeluaran', hasMedia: false, now });
    assert.equal(flipBackIntent?.intent, 'UBAH_KEUANGAN');
    assert.equal(flipBackIntent?.payload?.tipe_keuangan, 'PENGELUARAN');
    await executeIntent({ result: flipBackIntent, rawText: 'ubah jadi pengeluaran', now });
    assert.equal(pengeluaranRepo.getById(wrongExp.id).tipe, 'PENGELUARAN');

    // "hapus transaksi terakhir" deletes wrongExp
    const delLastIntent = tryLocalFastIntent({ text: 'hapus transaksi terakhir', hasMedia: false, now });
    assert.equal(delLastIntent?.intent, 'HAPUS_KEUANGAN');
    const delLastExec = await executeIntent({ result: delLastIntent, rawText: 'hapus transaksi terakhir', now });
    assert.match(delLastExec.text, /Transaksi Keuangan Dihapus/i);
    assert.equal(pengeluaranRepo.getById(wrongExp.id), null);

    // 8. Slash Commands: /pm 50k, /k 50.000, /ut, /ht, /help
    const slashPm = await handleSlashCommand({ text: '/pm 50k', now });
    assert.match(slashPm.text, /Pemasukan Tercatat/i);
    assert.match(slashPm.text, /\+Rp 50\.000/);

    const slashK = await handleSlashCommand({ text: '/k 50.000', now });
    assert.match(slashK.text, /Pengeluaran Tercatat/i);
    assert.match(slashK.text, /-Rp 50\.000/);
    const latestK = pengeluaranRepo.getLatest();
    assert.equal(latestK.tipe, 'PENGELUARAN');
    assert.equal(latestK.nominal, 50000);

    const slashUtList = await handleSlashCommand({ text: '/ut', now });
    assert.match(slashUtList.text, new RegExp(`#${latestK.id}`));

    const slashUtFlip = await handleSlashCommand({ text: '/ut pemasukan', now });
    assert.match(slashUtFlip.text, /Transaksi Keuangan Diperbarui/i);
    assert.equal(pengeluaranRepo.getById(latestK.id).tipe, 'PEMASUKAN');
    assert.equal(pengeluaranRepo.getById(latestK.id).item, 'Uang Masuk');

    const slashUtPipe = await handleSlashCommand({
      text: `/ut #${latestK.id} | pengeluaran | Bensin | 30.000`,
      now,
    });
    assert.match(slashUtPipe.text, /Bensin/);
    const afterPipe = pengeluaranRepo.getById(latestK.id);
    assert.equal(afterPipe.tipe, 'PENGELUARAN');
    assert.equal(afterPipe.item, 'Bensin');
    assert.equal(afterPipe.nominal, 30000);
    assert.equal(afterPipe.kategori, 'Transportasi');

    const slashHt = await handleSlashCommand({ text: '/ht', now });
    assert.match(slashHt.text, /Transaksi Keuangan Dihapus/i);
    assert.equal(pengeluaranRepo.getById(latestK.id), null);

    const helpText = await handleSlashCommand({ text: '/help', now });
    assert.match(helpText.text, /\+50k/);
    assert.match(helpText.text, /\/ut/);
    assert.match(helpText.text, /\/ht/);
  });

  it('23. Multi-Person Contact Batch Save (Text, TTL, KK/Photo AI Array) & Strict Anti-Duplicate Deduplication (WA, /kontak, API)', async () => {
    const { tryLocalFastIntent } = await import('../src/services/gemini.js');
    const { handleSlashCommand } = await import('../src/services/commands.js');
    const { contactRepo, wishlistRepo } = await import('../src/config/db.js');

    const now = new Date('2026-12-07T08:20:00+07:00');
    const baselineCount = contactRepo.list({}, now).length;

    // 1. Multi-person numbered list via 0ms fast-path -> extracts & saves ALL 3 people + syncs all 3 birthdays
    const numberedMsg = [
      'simpan data diri:',
      '1. Andi Pratama, NIK 3201110101000001, lahir 10 Januari 2000, alamat Jl. Merdeka No. 1 Bandung, WA 081211110001',
      '2. Sinta Lestari, NIK 3201110202010002, TTL: Jakarta, 22 Februari 2001, alamat Jl. Melati No. 2 Jakarta',
      '3. Bagas Wijaya, NIK 3201110303020003, lahir 03/03/2002, alamat Surabaya, relasi Teman',
    ].join('\n');

    const fastBatch = tryLocalFastIntent({ text: numberedMsg, hasMedia: false, now });
    assert.equal(fastBatch?.intent, 'SIMPAN_KONTAK');
    assert.equal(fastBatch?.payload?.contacts?.length, 3);
    assert.equal(fastBatch.payload.contacts[1].tanggal_lahir, '2001-02-22');

    const execBatch = await executeIntent({ result: fastBatch, rawText: numberedMsg, now });
    assert.match(execBatch.text, /3 Orang/i);
    assert.match(execBatch.text, /Baru:\s*\*3\*/);
    assert.equal(contactRepo.list({}, now).length, baselineCount + 3);

    const andi = contactRepo.findByNameOrNumber('3201110101000001', now);
    const sinta = contactRepo.findByNameOrNumber('3201110202010002', now);
    const bagas = contactRepo.findByNameOrNumber('3201110303020003', now);
    assert.ok(andi && sinta && bagas);
    assert.equal(sinta.tanggal_lahir, '2001-02-22');
    for (const person of [andi, sinta, bagas]) {
      const synced = wishlistRepo.list({ tipe: 'MOMEN' }).filter((m) => Number(m.contact_id) === Number(person.id));
      assert.equal(synced.length, 1, `Expected exactly 1 synced birthday moment for ${person.nama}`);
    }

    // 2. Anti-duplicate: Resending the EXACT SAME 3 people (different case & date format) creates ZERO duplicates!
    const exactRepeatMsg = [
      'simpan data diri:',
      'Nama: andi pratama',
      'NIK: 3201110101000001',
      'Tanggal Lahir: 10/01/2000',
      'Alamat: jl. merdeka no. 1 bandung',
      '',
      'Nama: Sinta Lestari',
      'NIK: 3201110202010002',
      'TTL: Jakarta, 2001-02-22',
      'Alamat: Jl. Melati No. 2 Jakarta',
      '',
      'Nama: Bagas Wijaya',
      'NIK: 3201110303020003',
      'Lahir: 3 Maret 2002',
      'Alamat: Surabaya',
    ].join('\n');

    const fastRepeat = tryLocalFastIntent({ text: exactRepeatMsg, hasMedia: false, now });
    assert.equal(fastRepeat?.intent, 'SIMPAN_KONTAK');
    assert.equal(fastRepeat?.payload?.contacts?.length, 3);

    const execRepeat = await executeIntent({ result: fastRepeat, rawText: exactRepeatMsg, now });
    assert.match(execRepeat.text, /Sudah sama.*\*3\*/i);
    assert.equal(contactRepo.list({}, now).length, baselineCount + 3, 'Must NOT duplicate existing identical contacts');
    // Andi's existing WA phone number MUST be preserved even though omitted in the repeated message!
    assert.equal(contactRepo.getById(andi.id, now).nomor, '6281211110001');

    // 3. Repeated "Nama:" blocks WITHOUT blank lines + partial merge update on existing person + 1 brand new person
    const noBlankMsg = [
      'simpan data diri',
      'Nama: Sinta Lestari',
      'NIK: 3201110202010002',
      'WA: 081222220002',
      'Nama: Citra Dewi',
      'NIK: 3201110404030004',
      'Lahir: 14 April 2003',
      'Alamat: Semarang',
    ].join('\n');

    const fastNoBlank = tryLocalFastIntent({ text: noBlankMsg, hasMedia: false, now });
    assert.equal(fastNoBlank?.intent, 'SIMPAN_KONTAK');
    assert.equal(fastNoBlank?.payload?.contacts?.length, 2);

    const execNoBlank = await executeIntent({ result: fastNoBlank, rawText: noBlankMsg, now });
    assert.match(execNoBlank.text, /Baru:\s*\*1\*/);
    assert.match(execNoBlank.text, /Diperbarui:\s*\*1\*/);
    assert.equal(contactRepo.list({}, now).length, baselineCount + 4);
    const sintaUpdated = contactRepo.getById(sinta.id, now);
    assert.equal(sintaUpdated.nomor, '6281222220002');
    assert.equal(sintaUpdated.alamat, 'Jl. Melati No. 2 Jakarta', 'Existing address must be preserved on partial update');
    const citra = contactRepo.findByNameOrNumber('3201110404030004', now);
    assert.ok(citra);

    // 4. Duplicate person inside the SAME batch (e.g. accidental double paste) + KK photo scan AI payload
    const kkAiResult = {
      intent: 'SIMPAN_KONTAK',
      reply_message: 'Semua anggota keluarga dari KK sudah diekstrak!',
      payload: {
        contacts: [
          {
            nama_lengkap: 'Hendra Kusuma',
            nik: '3201110505700005',
            tanggal_lahir: '1970-05-05',
            alamat: 'Jl. Kenanga No. 8, Depok',
            relasi: 'Ayah',
          },
          {
            nama_lengkap: 'Hendra Kusuma',
            nik: '3201110505700005',
            tanggal_lahir: '1970-05-05',
            alamat: 'Jl. Kenanga No. 8, Depok',
            relasi: 'Ayah',
          },
          {
            nama_lengkap: 'Dewi Kusuma',
            nik: '3201110606750006',
            tanggal_lahir: '1975-06-06',
            alamat: 'Jl. Kenanga No. 8, Depok',
            relasi: 'Ibu',
          },
        ],
      },
    };
    const execKk = await executeIntent({
      result: kkAiResult,
      rawText: 'simpan data diri dari foto kartu keluarga ini',
      mediaBuffer: Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
      mediaType: 'image',
      mimeType: 'image/png',
      fileName: 'kk.png',
      now,
    });
    assert.match(execKk.text, /Baru:\s*\*2\*/);
    assert.match(execKk.text, /Sudah sama.*\*1\*/i);
    assert.equal(contactRepo.list({}, now).length, baselineCount + 6);
    const hendra = contactRepo.findByNameOrNumber('3201110505700005', now);
    const dewi = contactRepo.findByNameOrNumber('3201110606750006', now);
    assert.equal(hendra.foto_path, '', 'Multi-person KK scan must NOT be saved as individual avatar photo');
    assert.equal(dewi.foto_path, '', 'Multi-person KK scan must NOT be saved as individual avatar photo');

    // 5. Two distinct people with identical name but DIFFERENT NIK must NOT collide
    const twinRes = contactRepo.saveWithDedupe(
      { nama_lengkap: 'Andi Pratama', nik: '3201119999990099', tanggal_lahir: '1999-09-09', alamat: 'Medan' },
      now
    );
    assert.equal(twinRes.action, 'created');
    assert.notEqual(twinRes.contact.id, andi.id);

    // 6. Web Dashboard POST /api/contacts deduplicates exact repeat (returns 200 + dedupeAction: 'unchanged')
    const dupApiRes = await fetch(`${baseUrl}/api/contacts`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        nama_lengkap: 'Citra Dewi',
        nik: '3201110404030004',
        tanggal_lahir: '2003-04-14',
        alamat: 'Semarang',
      }),
    });
    assert.equal(dupApiRes.status, 200);
    const dupApiJson = await dupApiRes.json();
    assert.equal(dupApiJson.id, citra.id);
    assert.equal(dupApiJson.dedupeAction, 'unchanged');

    // 7. Slash command /kontak + with identical data reports already exists without duplicating
    const slashDup = await handleSlashCommand({
      text: '/kontak + nama: Citra Dewi | nik: 3201110404030004 | lahir: 2003-04-14 | alamat: Semarang',
      now,
    });
    assert.match(slashDup.text, /Sudah Ada/i);
    assert.equal(contactRepo.list({}, now).length, baselineCount + 7);

    // 8. Free-form multi-person text delegates to AI (returns null from fast-path instead of overwriting into 1 person!)
    const messyMulti =
      'simpan data diri keluargaku:\n1. Ayahku bernama Eko lahir 1968 di Solo\n2. Ibuku bernama Yuni lahir 1972 di Klaten';
    assert.equal(tryLocalFastIntent({ text: messyMulti, hasMedia: false, now }), null);

    // 9. Strict sanitization of OCR/form punctuation (":", ".:", "Nama . :", "NIK : :") + auto-clean pre-existing dirty DB row
    const dirtyFormText = [
      'simpan data diri:',
      'Nama . : KOMARIAH SARI',
      'NIK : : 1673075412340001',
      'Lahir : 30-05-1998',
      'Alamat .: Jl. Merdeka No. 9',
    ].join('\n');
    const parsedDirty = tryLocalFastIntent({ text: dirtyFormText, hasMedia: false, now });
    assert.equal(parsedDirty?.intent, 'SIMPAN_KONTAK');
    assert.equal(parsedDirty?.payload?.nama_lengkap, 'KOMARIAH SARI');
    assert.equal(parsedDirty?.payload?.nik, '1673075412340001');
    assert.equal(parsedDirty?.payload?.alamat, 'Jl. Merdeka No. 9');

    // Simulate a legacy dirty row already stored in DB, then re-send -> auto-matches by NIK and cleans in-place without duplicating
    const dirtyInsert = db
      .prepare(
        `INSERT INTO target_contacts (nama, nama_lengkap, nik, tanggal_lahir, alamat)
         VALUES (?, ?, ?, ?, ?)`
      )
      .run('.: KOMARIAH SARI', '.: KOMARIAH SARI', ':1673075412340001', '1998-05-30', ': Jl. Merdeka No. 9');
    const dirtyRowId = Number(dirtyInsert.lastInsertRowid);

    const cleanedRes = contactRepo.saveWithDedupe(
      {
        nama: '.: KOMARIAH SARI',
        nama_lengkap: 'Nama .: KOMARIAH SARI',
        nik: ':1673075412340001',
        tanggal_lahir: '1998-05-30',
        alamat: ': Jl. Merdeka No. 9',
        relasi: ': Keluarga',
      },
      now
    );
    assert.equal(cleanedRes.action, 'updated');
    assert.equal(cleanedRes.contact.id, dirtyRowId, 'Must update existing dirty row in-place rather than duplicating');
    assert.equal(cleanedRes.contact.nama, 'KOMARIAH SARI');
    assert.equal(cleanedRes.contact.nama_lengkap, 'KOMARIAH SARI');
    assert.equal(cleanedRes.contact.nik, '1673075412340001');
    assert.equal(cleanedRes.contact.alamat, 'Jl. Merdeka No. 9');
    assert.equal(cleanedRes.contact.relasi, 'Keluarga');
    contactRepo.remove(dirtyRowId);

    // 10. Dotted-leader lookup biodata form WITHOUT "simpan data diri" prefix (Alamat.......: + RT/RW/Kel/Kec/Kab/Prov + Pencarian NIK + Penemuan HP)
    const dottedLookupForm = [
      'Permintaan...: NIK KE NO HP',
      'Waktu........: 17:59 WIB',
      'Tanggal......: 07-12-2026',
      'Pencarian....: 1673075412030001',
      'Nama Lengkap.: DESTY CANDRIATI',
      'Tanggal Lahir: 14 Desember 2003',
      'Umur.........: 22 TAHUN',
      'Jenis Kelamin: PEREMPUAN',
      'Alamat.......: JL. PAHLAWAN NO. 12',
      'RT...........: 2',
      'RW...........: 0',
      'Kelurahan....: TANAH PERIUK',
      'Kecamatan....: LUBUKLINGGAU SELATAN II',
      'Kab / Kota...: KOTA LUBUKLINGGAU',
      'Provinsi.....: SUMATERA SELATAN',
      'Penemuan.....: 1 Nomor',
      '1. 081234560099',
    ].join('\n');

    const parsedDotted = tryLocalFastIntent({ text: dottedLookupForm, hasMedia: false, now });
    assert.equal(parsedDotted?.intent, 'SIMPAN_KONTAK');
    assert.equal(parsedDotted?.payload?.nama_lengkap, 'DESTY CANDRIATI');
    assert.equal(parsedDotted?.payload?.nik, '1673075412030001');
    assert.equal(parsedDotted?.payload?.tanggal_lahir, '2003-12-14');
    assert.equal(parsedDotted?.payload?.nomor_wa, '6281234560099');
    assert.equal(
      parsedDotted?.payload?.alamat,
      'JL. PAHLAWAN NO. 12, RT 2/RW 0, Kel. TANAH PERIUK, Kec. LUBUKLINGGAU SELATAN II, KOTA LUBUKLINGGAU, SUMATERA SELATAN'
    );

    const execDotted = await executeIntent({ result: parsedDotted, rawText: dottedLookupForm, now });
    assert.match(execDotted.text, /DESTY CANDRIATI/);
    assert.match(execDotted.text, /JL\. PAHLAWAN NO\. 12, RT 2\/RW 0/);
    const destyRow = contactRepo.findByNameOrNumber('1673075412030001', now);
    assert.ok(destyRow);
    assert.equal(
      destyRow.alamat,
      'JL. PAHLAWAN NO. 12, RT 2/RW 0, Kel. TANAH PERIUK, Kec. LUBUKLINGGAU SELATAN II, KOTA LUBUKLINGGAU, SUMATERA SELATAN'
    );
    contactRepo.remove(destyRow.id);

    // 11. Multi-person "Penemuan.....: N DARI M" where NIK precedes Nama Lengkap (MUST produce exact N people with ZERO NIK shift!)
    const { alignBatchContactsNikByDob } = await import('../src/services/gemini.js');
    const penemuanBatchMsg = [
      'simpan data diri ini:',
      'Penemuan.....: 1 DARI 3',
      'NIK..........: 1673073012750001',
      'Nama Lengkap.: RUDIONO',
      'Tanggal Lahir: 30 DESEMBER 1975',
      'Umur.........: 50 TAHUN 9 BULAN',
      'Jenis Kelamin: LAKI-LAKI',
      'Penemuan.....: 2 DARI 3',
      'NIK..........: 1673076512760002',
      'Nama Lengkap.: SRI YANAH',
      'Tanggal Lahir: 25 DESEMBER 1976',
      'Umur.........: 49 TAHUN 9 BULAN',
      'Jenis Kelamin: PEREMPUAN',
      'Penemuan.....: 3 DARI 3',
      'NIK..........: 1673075811160001',
      'Nama Lengkap.: NABILA DINA SORAYA',
      'Tanggal Lahir: 18 NOVEMBER 2016',
      'Umur.........: 10 TAHUN',
      'Jenis Kelamin: PEREMPUAN',
    ].join('\n');

    const parsedPenBatch = tryLocalFastIntent({ text: penemuanBatchMsg, hasMedia: false, now });
    assert.equal(parsedPenBatch?.intent, 'SIMPAN_KONTAK');
    assert.equal(parsedPenBatch?.payload?.contacts?.length, 3, 'Must extract exactly 3 people, never a fake Penemuan header row');
    assert.equal(parsedPenBatch.payload.contacts[0].nama_lengkap, 'RUDIONO');
    assert.equal(parsedPenBatch.payload.contacts[0].nik, '1673073012750001');
    assert.equal(parsedPenBatch.payload.contacts[1].nama_lengkap, 'SRI YANAH');
    assert.equal(parsedPenBatch.payload.contacts[1].nik, '1673076512760002');
    assert.equal(parsedPenBatch.payload.contacts[2].nama_lengkap, 'NABILA DINA SORAYA');
    assert.equal(parsedPenBatch.payload.contacts[2].nik, '1673075811160001');

    // 12. NIK-before-Nama batch without Penemuan header also splits cleanly without shifting NIK
    const nikFirstMsg = [
      'simpan data diri:',
      'NIK: 1673073012750001',
      'Nama: RUDIONO',
      'Tanggal Lahir: 30-12-1975',
      'NIK: 1673076512760002',
      'Nama: SRI YANAH',
      'Tanggal Lahir: 25-12-1976',
    ].join('\n');
    const parsedNikFirst = tryLocalFastIntent({ text: nikFirstMsg, hasMedia: false, now });
    assert.equal(parsedNikFirst?.payload?.contacts?.length, 2);
    assert.equal(parsedNikFirst.payload.contacts[0].nik, '1673073012750001');
    assert.equal(parsedNikFirst.payload.contacts[1].nik, '1673076512760002');

    // 13. alignBatchContactsNikByDob auto-repairs a simulated Vision AI 1-row NIK shift while preserving non-colliding NIKs
    const shiftedBatch = alignBatchContactsNikByDob([
      { nama_lengkap: 'RUDIONO', nik: '1673076512760002', tanggal_lahir: '1975-12-30' },
      { nama_lengkap: 'SRI YANAH', nik: '1673075811160001', tanggal_lahir: '1976-12-25' },
      { nama_lengkap: 'NABILA DINA SORAYA', nik: '', tanggal_lahir: '2016-11-18' },
    ]);
    assert.equal(shiftedBatch[0].nik, '', 'Wrong Sri Yanah NIK must be cleared from Rudiono');
    assert.equal(shiftedBatch[1].nik, '1673076512760002', 'Sri Yanah recovers her exact NIK');
    assert.equal(shiftedBatch[2].nik, '1673075811160001', 'Nabila recovers her exact NIK');

    // 14. Special Moments (MOMEN) are automatically sorted by closest upcoming date (days_until ASC: H-0 -> H-7 -> H-23 -> far -> past SEKALI)
    const mFar = wishlistRepo.create({ tipe: 'MOMEN', judul: 'Ultah Jauh', tanggal: '2000-11-01', ulang: 'TAHUNAN' });
    const mToday = wishlistRepo.create({ tipe: 'MOMEN', judul: 'Ultah Hari Ini', tanggal: '2000-12-07', ulang: 'TAHUNAN' });
    const mSoon = wishlistRepo.create({ tipe: 'MOMEN', judul: 'Ultah H-7', tanggal: '2003-12-14', ulang: 'TAHUNAN' });
    const mPastOnce = wishlistRepo.create({ tipe: 'MOMEN', judul: 'Acara Sekali Lewat', tanggal: '2026-01-01', ulang: 'SEKALI' });
    const sortedMoments = wishlistRepo
      .list({ tipe: 'MOMEN' }, now)
      .filter((m) => [mFar.id, mToday.id, mSoon.id, mPastOnce.id].includes(m.id));
    assert.deepEqual(
      sortedMoments.map((m) => m.judul),
      ['Ultah Hari Ini', 'Ultah H-7', 'Ultah Jauh', 'Acara Sekali Lewat']
    );
    for (const m of [mFar, mToday, mSoon, mPastOnce]) wishlistRepo.remove(m.id);

    // Cleanup contacts created in Test 23
    for (const c of [andi, sinta, bagas, citra, hendra, dewi, twinRes.contact]) {
      contactRepo.remove(c.id);
    }
    assert.equal(contactRepo.list({}, now).length, baselineCount);
  });

  it('24. Schedule class/meeting link (Zoom/Meet): API XSS guard, acronym matching, self-pronoun guard, WA commands & auto-sending in reminders/briefing', async () => {
    const { tryLocalFastIntent } = await import('../src/services/gemini.js');
    const { handleSlashCommand } = await import('../src/services/commands.js');
    const { checkPendingPresensi } = await import('../src/services/scheduler.js');
    const { presensiPendingRepo } = await import('../src/config/db.js');

    const now = new Date('2026-12-07T08:00:00+07:00'); // Senin, 2026-12-07 08:00 WIB

    // 1. REST API: create with valid Google Meet link (bare domain auto-prefixed) & reject javascript: XSS link
    const badRes = await fetch(`${baseUrl}/api/jadwal`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        nama: 'Kelas XSS',
        hari: 'Senin',
        jam: '08:00',
        is_rutin: 1,
        link: 'javascript:alert(1)',
      }),
    });
    assert.equal(badRes.status, 400, 'Invalid/XSS schedule link must be rejected with HTTP 400');

    const createRes = await fetch(`${baseUrl}/api/jadwal`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        nama: 'Manajemen Proyek Teknologi Informasi',
        hari: 'Senin',
        jam: '08:00',
        is_rutin: 1,
        repeat_until_ok: 1,
        link: '',
      }),
    });
    assert.equal(createRes.status, 201);
    const mptiSched = await createRes.json();
    assert.equal(mptiSched.link, '');

    // 2. Exact user screenshot phrasing -> 0ms UBAH_JADWAL (NEVER KIRIM_ALARM_ORANG) & attaches link via acronym/atau match
    const screenshotMsg =
      'tiap matkul MPTI atau Manajemen Proyek Teknologi Informasi, kirim link https://meet.google.com/abc-defg-hij ke aku';
    const fastAttach = tryLocalFastIntent({ text: screenshotMsg, hasMedia: false, now });
    assert.equal(fastAttach?.intent, 'UBAH_JADWAL', 'Must route to UBAH_JADWAL, never KIRIM_ALARM_ORANG');
    assert.equal(fastAttach.payload.link_baru, 'https://meet.google.com/abc-defg-hij');

    const attachExec = await executeIntent({ result: fastAttach, rawText: screenshotMsg, now });
    assert.match(attachExec.text, /Manajemen Proyek Teknologi Informasi/);
    assert.match(attachExec.text, /https:\/\/meet\.google\.com\/abc-defg-hij/);
    assert.equal(jadwalRepo.getById(mptiSched.id).link, 'https://meet.google.com/abc-defg-hij');

    // Acronym-only update ("pasang link zoom untuk kelas MPTI") also matches full name!
    const acronymOnlyMsg = 'pasang link zoom.us/j/123456789 untuk matkul MPTI';
    const fastAcronym = tryLocalFastIntent({ text: acronymOnlyMsg, hasMedia: false, now });
    assert.equal(fastAcronym?.intent, 'UBAH_JADWAL');
    assert.equal(fastAcronym.payload.link_baru, 'https://zoom.us/j/123456789');
    await executeIntent({ result: fastAcronym, rawText: acronymOnlyMsg, now });
    assert.equal(jadwalRepo.getById(mptiSched.id).link, 'https://zoom.us/j/123456789');

    // Restore Meet link via PUT /api/jadwal/:id
    const putRes = await fetch(`${baseUrl}/api/jadwal/${mptiSched.id}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ link: 'meet.google.com/abc-defg-hij' }),
    });
    assert.equal(putRes.status, 200);
    const updatedMpti = await putRes.json();
    assert.equal(updatedMpti.link, 'https://meet.google.com/abc-defg-hij');

    // 3. Self-pronoun guard: "aku" must NEVER trigger KIRIM_ALARM_ORANG or "Kontak 'aku' belum terdaftar"
    const selfAlarmFast = tryLocalFastIntent({ text: 'kirim alarm ke aku jam 07:00 bangun pagi', hasMedia: false, now });
    assert.notEqual(selfAlarmFast?.intent, 'KIRIM_ALARM_ORANG');
    const selfOutboundGuard = await executeIntent({
      result: {
        intent: 'KIRIM_ALARM_ORANG',
        reply_message: 'ok',
        payload: { target_kontak: 'aku', isi_catatan: 'tes', mode_jadwal: 'SEKARANG' },
      },
      rawText: 'kirim ke aku',
      now,
    });
    assert.doesNotMatch(selfOutboundGuard.text, /belum terdaftar/i);
    assert.match(selfOutboundGuard.text, /dirimu sendiri/i);

    // 4. Scheduler notifications (checkSchedules, repeating checkPendingPresensi, runMorningBriefing) all include the class link!
    const beforeLen = sentWaMessages.length;
    await checkSchedules(now);
    const schedSent = sentWaMessages.slice(beforeLen).join('\n');
    assert.match(schedSent, /Manajemen Proyek Teknologi Informasi/);
    assert.match(schedSent, /https:\/\/meet\.google\.com\/abc-defg-hij/);

    // Repeating presensi 20 minutes later still sends the link!
    const pendingRows = presensiPendingRepo.listActive().filter((p) => p.jadwal_id === mptiSched.id);
    assert.ok(pendingRows.length >= 1, 'Presensi schedule must enqueue repeating reminder');
    const beforeRepeatLen = sentWaMessages.length;
    await checkPendingPresensi(new Date('2026-12-07T08:20:00+07:00'));
    const repeatSent = sentWaMessages.slice(beforeRepeatLen).join('\n');
    assert.match(repeatSent, /https:\/\/meet\.google\.com\/abc-defg-hij/);
    presensiPendingRepo.acknowledgeByJadwalId(mptiSched.id, '2026-12-07 08:21');

    // Morning briefing includes the link too!
    const beforeBriefLen = sentWaMessages.length;
    await runMorningBriefing(new Date('2026-12-07T06:00:00+07:00'), { force: true });
    const briefSent = sentWaMessages.slice(beforeBriefLen).join('\n');
    assert.match(briefSent, /Manajemen Proyek Teknologi Informasi/);
    assert.match(briefSent, /https:\/\/meet\.google\.com\/abc-defg-hij/);

    // 5. Slash commands /j (with | link), /j (list displays link), /uj (clear link), and natural TAMBAH_JADWAL with inline URL
    const slashAdd = await handleSlashCommand({
      text: '/j senin 09:30 Kriptografi | https://zoom.us/j/99887766',
      now,
    });
    assert.match(slashAdd.text, /Kriptografi/);
    assert.match(slashAdd.text, /https:\/\/zoom\.us\/j\/99887766/);

    const slashList = await handleSlashCommand({ text: '/j', now });
    assert.match(slashList.text, /https:\/\/zoom\.us\/j\/99887766/);

    const slashClear = await handleSlashCommand({ text: '/uj Kriptografi | hapus link', now });
    assert.match(slashClear.text, /dihapus/i);
    const kriptoRec = jadwalRepo.list().find((j) => j.nama === 'Kriptografi');
    assert.equal(kriptoRec.link, '');

    const naturalAddMsg = 'tiap rabu jam 10:00 kelas Sistem Operasi https://meet.google.com/xyz-1234-abc';
    const fastNaturalAdd = tryLocalFastIntent({ text: naturalAddMsg, hasMedia: false, now });
    assert.equal(fastNaturalAdd?.intent, 'TAMBAH_JADWAL');
    assert.equal(fastNaturalAdd.payload.link, 'https://meet.google.com/xyz-1234-abc');
    const naturalExec = await executeIntent({ result: fastNaturalAdd, rawText: naturalAddMsg, now });
    assert.match(naturalExec.text, /Sistem Operasi/i);
    assert.match(naturalExec.text, /https:\/\/meet\.google\.com\/xyz-1234-abc/);

    // Cleanup schedules created in Test 24
    const soRec = jadwalRepo.list().find((j) => /Sistem Operasi/i.test(j.nama));
    for (const row of [mptiSched, kriptoRec, soRec].filter(Boolean)) {
      jadwalRepo.remove(row.id);
    }
  });

  it('25. Owner/Admin-Only Restriction for Memori & Momen and Kontak (HTML Zero-Flash, REST API 403/401, Uploads, Filtered Status/Search/Outbound, WA Commands/Intents & Scheduler)', async () => {
    const { inviteRepo, userRepo, getUserUploadsDir } = await import('../src/config/masterDb.js');
    const { runWithUserContext } = await import('../src/config/userContext.js');
    const { handleSlashCommand } = await import('../src/services/commands.js');
    const { contactRepo, wishlistRepo } = await import('../src/config/db.js');

    const savedPin = process.env.WEB_PIN;
    const savedInvite = process.env.REQUIRE_INVITE_CODE;
    const now = new Date('2026-12-16T08:00:00+07:00');
    let normalUserId = null;

    try {
      process.env.WEB_PIN = '667788';
      process.env.REQUIRE_INVITE_CODE = 'true';

      // 1. HTML zero-flash check: Memori & Kontak desktop/mobile nav buttons and tab panels start hidden & marked data-owner-only="true"
      const html = fs.readFileSync(path.join(process.cwd(), 'public/index.html'), 'utf8');
      assert.match(html, /class="pill-nav-item hidden" data-tab="memori" data-owner-only="true"/);
      assert.match(html, /class="pill-nav-item hidden" data-tab="kontak" data-owner-only="true"/);
      assert.match(html, /id="tab-memori" class="tab-panel hidden" data-owner-only="true"/);
      assert.match(html, /id="tab-kontak" class="tab-panel hidden" data-owner-only="true"/);
      assert.match(html, /class="dock-item hidden" data-tab="memori" data-owner-only="true"/);
      assert.match(html, /class="dock-item hidden" data-tab="kontak" data-owner-only="true"/);

      // 2. Guest (unauthenticated) receives 401 on Memori, Wishlist, Contacts, and private uploads
      for (const ep of ['/api/memori', '/api/wishlist', '/api/contacts', '/uploads/memori/test.jpg', '/uploads/contacts/test.jpg']) {
        const res = await fetch(`${baseUrl}${ep}`);
        assert.equal(res.status, 401, `Guest must receive 401 on ${ep}`);
      }

      // 3. Create Admin session & a non-Admin user account
      const adminAuth = await fetch(`${baseUrl}/api/auth/verify`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ pin: '667788' }),
      });
      assert.equal(adminAuth.status, 200);
      const adminCookie = (adminAuth.headers.getSetCookie?.() || [adminAuth.headers.get('set-cookie')])
        .map((c) => String(c || '').split(';')[0])
        .filter(Boolean)
        .join('; ');

      const inv = inviteRepo.create({ createdBy: 1, maxUses: 1, note: 'Test 25 Owner-Only' });
      const regRes = await fetch(`${baseUrl}/api/auth/register`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          username: 'userbiasa25',
          display_name: 'User Biasa',
          password: 'PasswordUser25!',
          nomor_utama: '6285123450025',
          invite_code: inv.code,
        }),
      });
      assert.equal(regRes.status, 201);
      const regData = await regRes.json();
      normalUserId = regData.user.id;
      assert.equal(regData.user.role, 'USER');
      const userCookie = String(regRes.headers.get('set-cookie') || '').split(';')[0];

      // Seed direct DB rows & upload files inside non-Admin user dir to prove API/upload guards reject even own rows
      runWithUserContext(normalUserId, () => {
        memoriRepo.create({ tanggal: '2026-12-16', hari: 'Rabu', isi: 'Memori Uji Non-Admin' });
        wishlistRepo.create({ tipe: 'MOMEN', judul: 'Momen Uji Non-Admin', tanggal: '2026-12-18', ulang: 'TAHUNAN' });
        contactRepo.upsert({ nama: 'Kontak Uji Non-Admin', nomor: '6285199990025' });
      });
      fs.mkdirSync(path.join(getUserUploadsDir(normalUserId), 'memori'), { recursive: true });
      fs.mkdirSync(path.join(getUserUploadsDir(normalUserId), 'contacts'), { recursive: true });
      fs.writeFileSync(path.join(getUserUploadsDir(normalUserId), 'memori', 'priv.jpg'), Buffer.from([0xff, 0xd8, 0xff]));
      fs.writeFileSync(path.join(getUserUploadsDir(normalUserId), 'contacts', 'priv.jpg'), Buffer.from([0xff, 0xd8, 0xff]));

      // 4. Non-Admin receives 403 Forbidden on ALL Memori, Wishlist/Momen, Pacar AI, Contacts endpoints & private uploads
      const forbiddenChecks = [
        ['GET', '/api/memori'],
        ['POST', '/api/memori'],
        ['GET', '/api/wishlist'],
        ['POST', '/api/wishlist'],
        ['POST', '/api/memori/ai-ideas'],
        ['POST', '/api/memori/monthly-recap'],
        ['POST', '/api/pacar/rekomendasi'],
        ['GET', '/api/contacts'],
        ['POST', '/api/contacts'],
        ['GET', '/uploads/memori/priv.jpg'],
        ['GET', '/uploads/contacts/priv.jpg'],
      ];
      for (const [method, ep] of forbiddenChecks) {
        const res = await fetch(`${baseUrl}${ep}`, {
          method,
          headers: { Cookie: userCookie, 'Content-Type': 'application/json' },
          ...(method === 'POST' ? { body: JSON.stringify({}) } : {}),
        });
        assert.equal(res.status, 403, `Non-Admin must get 403 on ${method} ${ep}`);
      }

      // 5. Combined endpoints (/api/status, /api/search, /api/outbound) hide Memori/Momen/Contacts for non-Admin
      const uStatus = await fetch(`${baseUrl}/api/status`, { headers: { Cookie: userCookie } }).then((r) => r.json());
      assert.deepEqual(uStatus.overview.upcomingMoments, []);
      assert.equal(uStatus.stats.memori_pacar, 0);
      assert.equal(uStatus.stats.momen_wishlist, 0);
      assert.equal(uStatus.stats.contacts, 0);

      const uSearch = await fetch(`${baseUrl}/api/search?q=Uji`, { headers: { Cookie: userCookie } }).then((r) => r.json());
      assert.deepEqual(uSearch.memori, []);
      assert.deepEqual(uSearch.wishlist, []);
      assert.deepEqual(uSearch.contacts, []);

      const uOutbound = await fetch(`${baseUrl}/api/outbound`, { headers: { Cookie: userCookie } }).then((r) => r.json());
      assert.deepEqual(uOutbound.contacts, []);

      // 6. WhatsApp Slash Commands, /help, AI Intents & Scheduler blocked/omitted for non-Admin
      await runWithUserContext(normalUserId, async () => {
        for (const cmd of ['/p cerita tes', '/cp tes', '/w', '/m', '/ide kado', '/rekappacar', '/kontak', '/hapuskontak tes']) {
          const out = await handleSlashCommand({ text: cmd, now });
          assert.match(out.text, /tidak tersedia pada akunmu/i, `Non-Admin WA command ${cmd} must be blocked`);
        }

        const helpOut = await handleSlashCommand({ text: '/help', now });
        assert.doesNotMatch(helpOut.text, /Memori Pacar|Wishlist & Momen|\/kontak|\/hapuskontak|\/rekappacar/);
        assert.match(helpOut.text, /Jadwal, Presensi|Tugas & Deadline|Keuangan/);

        for (const intent of [
          'SIMPAN_MEMORI',
          'CARI_MEMORI',
          'TAMBAH_WISHLIST_MOMEN',
          'CEK_WISHLIST_MOMEN',
          'REKOMENDASI_PACAR',
          'IDE_PACAR',
          'SIMPAN_KONTAK',
          'CARI_KONTAK',
          'HAPUS_KONTAK',
        ]) {
          const res = await executeIntent({
            result: { intent, reply_message: 'ok', payload: { kata_kunci: 'tes', isi_catatan: 'tes' } },
            rawText: 'tes',
            now,
          });
          assert.match(res.text, /tidak tersedia pada akunmu/i, `Non-Admin WA intent ${intent} must be blocked`);
        }

        const momentsTriggered = await checkSpecialMoments(now, { ignoreHourGate: true });
        assert.equal(momentsTriggered, 0, 'checkSpecialMoments must skip non-Admin accounts');

        const briefing = await runMorningBriefing(now, { force: true });
        assert.doesNotMatch(briefing.body, /Momen Spesial/i, 'Non-Admin Morning Briefing must omit Momen Spesial');
      });

      // 7. Admin (#1) still has FULL access to API, WA commands, /help, and Morning Briefing
      const adminMemRes = await fetch(`${baseUrl}/api/memori`, { headers: { Cookie: adminCookie } });
      assert.equal(adminMemRes.status, 200);
      const adminContRes = await fetch(`${baseUrl}/api/contacts`, { headers: { Cookie: adminCookie } });
      assert.equal(adminContRes.status, 200);
      const adminHelp = await runWithUserContext(1, () => handleSlashCommand({ text: '/help', now }));
      assert.match(adminHelp.text, /Memori Pacar/);
      assert.match(adminHelp.text, /\/kontak/);
    } finally {
      if (normalUserId) {
        try {
          userRepo.deleteUser(normalUserId);
        } catch {
          // ignore
        }
      }
      if (savedPin === undefined) delete process.env.WEB_PIN;
      else process.env.WEB_PIN = savedPin;
      if (savedInvite === undefined) delete process.env.REQUIRE_INVITE_CODE;
      else process.env.REQUIRE_INVITE_CODE = savedInvite;
    }
  });

  it('26. Flexible Indonesian Clock Parsing ("jam 7 pagi"), Self-Contact Immunity, & Generic H-N Pre-Reminders', async () => {
    const {
      normalizeJam,
      extractFlexibleJamFromText,
      extractPreReminderOffsetsFromText,
      parsePreReminderOffsets,
    } = await import('../src/utils/time.js');
    const { analyzeMessage } = await import('../src/services/gemini.js');
    const { contactRepo, reminderRepo } = await import('../src/config/db.js');

    // 1. Natural Indonesian & 12h clock parsing
    assert.equal(normalizeJam('jam 7 pagi'), '07:00');
    assert.equal(normalizeJam('7 pagi'), '07:00');
    assert.equal(normalizeJam('2 siang'), '14:00');
    assert.equal(normalizeJam('8 malem'), '20:00');
    assert.equal(normalizeJam('12 malam'), '00:00');
    assert.equal(normalizeJam('setengah 7'), '06:30');
    assert.equal(normalizeJam('setengah 7 malam'), '18:30');
    assert.equal(normalizeJam('7:30 pm'), '19:30');
    assert.equal(normalizeJam('jam 7'), '07:00');
    assert.equal(normalizeJam('7'), null, 'Bare standalone integers must NOT be treated as clock times');
    assert.equal(
      extractFlexibleJamFromText('ingatkan aku untuk tugas kecerdasan buatan hari sabtu jam 7 pagi')?.jam,
      '07:00'
    );

    // 2. Generic pre-reminder offset parsing
    const off1 = extractPreReminderOffsetsFromText('ingatkan aku hari senin, ingatkan h-3 hari dan h-24 jam');
    assert.deepEqual(
      off1.map((o) => [o.label, o.minutes]),
      [
        ['H-3 hari', 4320],
        ['H-24 jam', 1440],
      ]
    );
    const off2 = extractPreReminderOffsetsFromText('ingatkan 2 hari sebelumnya dan 30 menit sebelumnya');
    assert.deepEqual(
      off2.map((o) => [o.label, o.minutes]),
      [
        ['H-2 hari', 2880],
        ['H-30 menit', 30],
      ]
    );
    const off3 = parsePreReminderOffsets(['5d', '12h', 'H-30 menit']);
    assert.deepEqual(
      off3.map((o) => o.minutes),
      [7200, 720, 30]
    );

    const createdContactIds = [];
    const createdJadwalIds = [];
    const createdTugasIds = [];
    const createdReminderIds = [];

    try {
      const beforeJadwalIds = new Set(jadwalRepo.list().map((j) => j.id));
      const beforeTugasIds = new Set(tugasRepo.list().map((t) => t.id));
      const beforeReminderIds = new Set(reminderRepo.list().map((r) => r.id));

      // 3. Even if a stray contact named "aku" exists in DB, self-reminder fast-path MUST still fire (0ms)
      const strayAku = contactRepo.upsert({ nama: 'aku', catatan: 'diriku sendiri' });
      createdContactIds.push(strayAku.id);

      const thuNow = new Date('2026-12-17T10:00:00+07:00'); // Kamis, 17 Des 2026
      const msg1 = 'ingatkan aku untuk tugas kecerdasan buatan hari sabtu jam 7 pagi';
      const analyzed1 = await analyzeMessage({ text: msg1, now: thuNow });
      assert.equal(analyzed1.intent, 'TAMBAH_JADWAL');
      assert.equal(analyzed1.payload.jam, '07:00');
      assert.equal(analyzed1.payload.tanggal, '2026-12-19');
      assert.match(analyzed1.payload.judul, /tugas kecerdasan buatan/i);

      const exec1 = await executeIntent({ result: analyzed1, rawText: msg1, now: thuNow });
      assert.match(exec1.text, /Jadwal Tersimpan/);
      assert.match(exec1.text, /07:00 WIB/);
      assert.match(exec1.text, /2026-12-19/);

      // 4. Simulated LLM returning raw natural jam ("7 pagi") OR empty jam + rawText MUST still succeed
      const execLlmNat = await executeIntent({
        result: {
          intent: 'TAMBAH_JADWAL',
          reply_message: 'Siap!',
          payload: { judul: 'Simulasi Jam Natural', hari: 'Sabtu', tanggal: '2026-12-19', jam: '7 pagi', is_rutin: false },
        },
        rawText: msg1,
        now: thuNow,
      });
      assert.match(execLlmNat.text, /07:00 WIB/);

      const execLlmEmptyJam = await executeIntent({
        result: {
          intent: 'TAMBAH_JADWAL',
          reply_message: 'Siap!',
          payload: { judul: 'Simulasi Jam Kosong', hari: 'Sabtu', tanggal: '2026-12-19', jam: '', is_rutin: false },
        },
        rawText: msg1,
        now: thuNow,
      });
      assert.match(execLlmEmptyJam.text, /07:00 WIB/);

      // 5. Generic H-N pre-reminders on Schedule ("ingatkan aku hari senin, ingatkan h-3 hari dan h-24 jam")
      const msg2 = 'ingatkan aku hari senin, ingatkan h-3 hari dan h-24 jam';
      const analyzed2 = await analyzeMessage({ text: msg2, now: thuNow });
      assert.equal(analyzed2.intent, 'TAMBAH_JADWAL');
      assert.equal(analyzed2.payload.tanggal, '2026-12-21');
      assert.equal(analyzed2.payload.jam, '08:00');
      assert.deepEqual(analyzed2.payload.pengingat_sebelum, ['H-3 hari', 'H-24 jam']);

      const exec2 = await executeIntent({ result: analyzed2, rawText: msg2, now: thuNow });
      assert.match(exec2.text, /Jadwal Tersimpan/);
      assert.match(exec2.text, /2026-12-21 pukul 08:00 WIB/);
      assert.match(exec2.text, /Pengingat Mundur Terjadwal \(2\)/);
      assert.match(exec2.text, /H-3 hari.*2026-12-18 08:00 WIB/);
      assert.match(exec2.text, /H-24 jam.*2026-12-20 08:00 WIB/);

      const newRemsAfter2 = reminderRepo.list().filter((r) => !beforeReminderIds.has(r.id));
      assert.ok(newRemsAfter2.some((r) => r.trigger_at === '2026-12-18 08:00' && /H-3 hari/.test(r.pesan)));
      assert.ok(newRemsAfter2.some((r) => r.trigger_at === '2026-12-20 08:00' && /H-24 jam/.test(r.pesan)));

      // 6. Past pre-reminder skipped cleanly with transparent explanation (Friday 14:00 -> Monday 08:00: H-3 hari is past!)
      const friAfternoon = new Date('2026-12-18T14:00:00+07:00');
      const execPast = await executeIntent({
        result: {
          intent: 'TAMBAH_JADWAL',
          reply_message: 'Siap!',
          payload: {
            judul: 'Rapat Senin',
            hari: 'Senin',
            tanggal: '2026-12-21',
            jam: '08:00',
            is_rutin: false,
            pengingat_sebelum: ['H-3 hari', 'H-24 jam'],
          },
        },
        rawText: 'ingatkan aku rapat senin, ingatkan h-3 hari dan h-24 jam',
        now: friAfternoon,
      });
      assert.match(execPast.text, /Pengingat Mundur Terjadwal \(1\)/);
      assert.match(execPast.text, /H-24 jam.*2026-12-20 08:00 WIB/);
      assert.match(execPast.text, /H-3 hari.*sudah terlewat/i);

      // 7. Generic H-N pre-reminders on Task (0ms fast-path + auto dedup of built-in notif_h1)
      const msg3 = 'ingatkan aku tugas kecerdasan buatan hari senin, ingatkan h-3 hari dan h-24 jam';
      const analyzed3 = await analyzeMessage({ text: msg3, now: thuNow });
      assert.equal(analyzed3.intent, 'TAMBAH_TUGAS');
      assert.equal(analyzed3.payload.tanggal, '2026-12-21');
      assert.equal(analyzed3.payload.jam, '23:59');
      assert.deepEqual(analyzed3.payload.pengingat_sebelum, ['H-3 hari', 'H-24 jam']);

      const exec3 = await executeIntent({ result: analyzed3, rawText: msg3, now: thuNow });
      assert.match(exec3.text, /Tugas Tercatat/);
      assert.match(exec3.text, /2026-12-21 23:59 WIB/);
      assert.match(exec3.text, /Pengingat Mundur Terjadwal \(2\)/);
      assert.match(exec3.text, /H-3 hari.*2026-12-18 23:59 WIB/);
      assert.match(exec3.text, /H-24 jam.*2026-12-20 23:59 WIB/);

      const createdTask3 = tugasRepo.list().find((t) => !beforeTugasIds.has(t.id) && /kecerdasan buatan/i.test(t.judul));
      assert.ok(createdTask3, 'Task should be stored in tugas table');
      assert.equal(createdTask3.notif_h1, 1, 'Built-in notif_h1 should be marked 1 to prevent duplicate H-24 jam alert');
      assert.equal(createdTask3.notif_h3jam, 0, 'Built-in notif_h3jam should remain active');

      // 8. Arbitrary LLM-supplied offsets (["5d", "12h"]) on TAMBAH_TUGAS
      const exec4 = await executeIntent({
        result: {
          intent: 'TAMBAH_TUGAS',
          reply_message: 'Siap!',
          payload: {
            judul: 'Laporan Akhir',
            matkul: 'MPTI',
            tanggal: '2026-12-25',
            jam: '20:00',
            pengingat_sebelum: ['5d', '12h'],
          },
        },
        rawText: 'catat tugas laporan akhir MPTI 25 desember jam 8 malam, ingetin 5 hari sebelumnya dan 12 jam sebelumnya',
        now: thuNow,
      });
      assert.match(exec4.text, /Pengingat Mundur Terjadwal \(2\)/);
      assert.match(exec4.text, /H-5 hari.*2026-12-20 20:00 WIB/);
      assert.match(exec4.text, /H-12 jam.*2026-12-25 08:00 WIB/);

      for (const j of jadwalRepo.list()) {
        if (!beforeJadwalIds.has(j.id)) createdJadwalIds.push(j.id);
      }
      for (const t of tugasRepo.list()) {
        if (!beforeTugasIds.has(t.id)) createdTugasIds.push(t.id);
      }
      for (const r of reminderRepo.list()) {
        if (!beforeReminderIds.has(r.id)) createdReminderIds.push(r.id);
      }
    } finally {
      for (const id of createdContactIds) contactRepo.remove(id);
      for (const id of createdJadwalIds) jadwalRepo.remove(id);
      for (const id of createdTugasIds) tugasRepo.remove(id);
      for (const id of createdReminderIds) reminderRepo.remove(id);
    }
  });
});
