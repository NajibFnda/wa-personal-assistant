import 'dotenv/config';
import cors from 'cors';
import express from 'express';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { PROJECT_ROOT, closeAllUserDbs } from './config/db.js';
import { getUserUploadsDir, masterDb } from './config/masterDb.js';
import { getCurrentUserId } from './config/userContext.js';
import apiRouter, { requirePinMiddleware } from './routes/api.js';
import { initWebPush } from './services/notifier.js';
import { startScheduler, stopScheduler } from './services/scheduler.js';
import { initAllWhatsAppSessions } from './services/whatsapp.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const PUBLIC_DIR = path.join(PROJECT_ROOT, 'public');

export function createApp() {
  const app = express();

  // Trust 1 proxy hop (Caddy reverse proxy on Azure) so req.ip gets true visitor IP
  app.set('trust proxy', 1);

  app.use(cors());
  app.use(express.json({ limit: '10mb' }));
  app.use(express.urlencoded({ extended: true }));

  // Serve per-user isolated uploaded media/files (strictly authenticated, path traversal & Stored-XSS protected)
  const SAFE_INLINE_IMAGE_EXTS = new Set(['.png', '.jpg', '.jpeg', '.webp', '.gif', '.bmp', '.avif']);
  const SAFE_INLINE_MEDIA_EXTS = new Set(['.mp3', '.ogg', '.wav', '.m4a', '.opus', '.mp4', '.webm']);
  app.use('/uploads', requirePinMiddleware, (req, res, next) => {
    const uid = req.user?.id || getCurrentUserId() || 1;
    const userUploadsRoot = path.resolve(getUserUploadsDir(uid));
    let decodedRel = '';
    try {
      decodedRel = decodeURIComponent(String(req.path || '')).replace(/^\/+/, '');
    } catch {
      return res.status(400).end();
    }
    if (req.user?.role !== 'ADMIN' && /^(?:memori|contacts)(?:\/|$)/i.test(decodedRel)) {
      return res.status(403).json({ error: 'Akses khusus Admin.' });
    }
    const targetPath = path.resolve(userUploadsRoot, decodedRel);
    if (!targetPath.startsWith(userUploadsRoot + path.sep)) {
      return res.status(403).end();
    }
    if (!fs.existsSync(targetPath) || !fs.statSync(targetPath).isFile()) {
      return res.status(404).end();
    }

    const ext = path.extname(targetPath).toLowerCase();
    res.setHeader('X-Content-Type-Options', 'nosniff');

    if (SAFE_INLINE_IMAGE_EXTS.has(ext) || SAFE_INLINE_MEDIA_EXTS.has(ext)) {
      res.setHeader('Content-Security-Policy', "default-src 'none'");
      return res.sendFile(targetPath);
    }

    if (ext === '.pdf') {
      return res.sendFile(targetPath);
    }

    if (ext === '.txt') {
      res.setHeader('Content-Type', 'text/plain; charset=utf-8');
      res.setHeader('Content-Security-Policy', "default-src 'none'; sandbox");
      return res.sendFile(targetPath);
    }

    // All other file types (including .html, .svg, .xml, .js, office docs, archives)
    // MUST never execute inline in this origin -> force sandboxed attachment download.
    const safeName = path.basename(targetPath).replace(/["\r\n\\]/g, '_');
    res.setHeader('Content-Security-Policy', "default-src 'none'; sandbox");
    res.setHeader('Content-Type', 'application/octet-stream');
    res.setHeader('Content-Disposition', `attachment; filename="${safeName}"`);
    return res.sendFile(targetPath);
  });

  // REST API routes
  app.use('/api', apiRouter);

  // Static PWA & Web Dashboard files
  app.use(
    express.static(PUBLIC_DIR, {
      setHeaders: (res, filePath) => {
        if (filePath.endsWith('sw.js')) {
          res.setHeader('Cache-Control', 'no-cache');
          res.setHeader('Service-Worker-Allowed', '/');
        }
      },
    })
  );

  // SPA fallback (Express 5 compatible)
  app.use((req, res) => {
    if (req.path.startsWith('/api/')) {
      return res.status(404).json({ error: 'Endpoint tidak ditemukan.' });
    }
    return res.sendFile(path.join(PUBLIC_DIR, 'index.html'));
  });

  // Safe error handler (returns clean JSON without leaking stack traces)
  app.use((err, req, res, _next) => {
    const status = Number(err?.status || err?.statusCode) || (err?.name === 'MulterError' ? 400 : 400);
    if (req.path.startsWith('/api/') || req.xhr || req.headers.accept?.includes('application/json')) {
      return res.status(status).json({ error: err?.message || 'Permintaan tidak dapat diproses.' });
    }
    return res.status(status).send(err?.message || 'Permintaan tidak dapat diproses.');
  });

  return app;
}

const isDirectExecution =
  process.env.pm_id !== undefined ||
  (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(__filename));

if (isDirectExecution) {
  const PORT = Number(process.env.PORT) || 3000;
  const app = createApp();

  initWebPush();

  const server = app.listen(PORT, () => {
    console.log('====================================================');
    console.log(' 🤖 All-in-One Personal Assistant Aktif');
    console.log(` 🌐 Web Dashboard : http://localhost:${PORT}`);
    console.log(` 🗄️  Database      : ${path.join(PROJECT_ROOT, 'assistant.db')}`);
    console.log('====================================================');
  });

  startScheduler();

  if (process.env.DISABLE_WHATSAPP !== 'true') {
    initAllWhatsAppSessions().catch((err) => {
      console.error('[App] Failed to start WhatsApp sessions:', err);
    });
  }

  const shutdown = (signal) => {
    console.log(`\n[App] Menerima ${signal}, mematikan layanan dengan aman...`);
    stopScheduler();
    server.close(() => {
      try {
        closeAllUserDbs();
        masterDb.close();
      } catch {
        // ignore
      }
      process.exit(0);
    });
    setTimeout(() => process.exit(0), 5000).unref();
  };

  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('SIGTERM', () => shutdown('SIGTERM'));
}
