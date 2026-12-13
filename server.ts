import express from 'express';
import path from 'path';
import fs from 'fs';
import crypto from 'crypto';
import QRCode from 'qrcode';
import {
  DEFAULT_SETTINGS,
  INITIAL_DEBTORS,
  INITIAL_PARTIES,
  INITIAL_TRANSACTIONS,
} from './src/data/mockData.js';
import { Debtor, Transaction, PartySplit, AppSettings, AuditLog } from './src/types.js';
import {
  SheetsDatabaseSchema,
  getActiveSheetsConfig,
  saveSheetsConfig,
  classifySheetsError,
  sanitizeSheetsErrorMessage,
  testSheetsConnection,
  loadSettingsFromSheets,
  loadAllDataFromSheets,
  lookupGuestInSheets,
  saveAllDataToSheets,
  saveSettingsToSheets,
  guestReportPaymentToSheets,
  uploadBillImageToDrive,
  getRemoteSyncVersionFromSheets,
  createSnapshotBackup,
  listSnapshotBackups,
  restoreSnapshotBackup,
} from './src/services/googleSheetsDbService.js';

const args = process.argv.slice(2);
const portIndex = args.indexOf('--port');
const portFromArgs = portIndex !== -1 ? Number(args[portIndex + 1]) : null;
const hostIndex = args.indexOf('--host');
const hostFromArgs = hostIndex !== -1 ? args[hostIndex + 1] : null;

const PORT = portFromArgs || 3000;
const HOST = hostFromArgs || '0.0.0.0';
const IS_VERCEL = Boolean(process.env.VERCEL);

process.on('uncaughtException', (err: any) => {
  const msg = String(err?.message || err);
  if (msg.includes('WebSocket') || msg.includes('24678') || msg.includes('EADDRINUSE')) {
    return;
  }
  console.error('Process error notice:', err?.message || err);
});
process.on('unhandledRejection', (reason: any) => {
  const msg = String(reason?.message || reason);
  if (msg.includes('WebSocket') || msg.includes('24678')) {
    return;
  }
  console.warn('Unhandled promise notice:', reason);
});

const DATA_DIR = IS_VERCEL ? path.join('/tmp', 'debt-app-data') : path.join(process.cwd(), 'data');
const UPLOADS_DIR = path.join(DATA_DIR, 'uploads');
try {
  if (!fs.existsSync(UPLOADS_DIR)) {
    fs.mkdirSync(UPLOADS_DIR, { recursive: true });
  }
} catch {
  // safe fallback
}

let inMemoryDb: SheetsDatabaseSchema | null = null;
let isSheetsDataLoaded = false;
let isSheetsSettingsLoaded = false;
let sheetsDataSyncPromise: Promise<void> | null = null;
let sheetsSettingsSyncPromise: Promise<void> | null = null;
let lastFullSyncAt = 0;
let lastSettingsSyncAt = 0;
let lastRemoteSyncRevision = 0;
let lastSheetsErrorAt = 0;
let lastSheetsError: string | null = null;
let lastSheetsErrorCode: 'SHEETS_NOT_CONFIGURED' | 'SHEETS_LEGACY_SCRIPT' | 'SHEETS_UNAVAILABLE' | null = null;
let needsScriptUpgrade = false;

let sheetsWriteQueue: Promise<any> = Promise.resolve();

function withSheetsWriteLock<T>(task: () => Promise<T>): Promise<T> {
  const run = sheetsWriteQueue.then(task, task);
  sheetsWriteQueue = run.then(
    () => undefined,
    () => undefined
  );
  return run;
}

function loadEmptyDatabase(): SheetsDatabaseSchema {
  return {
    debtors: [],
    transactions: [],
    parties: [],
    settings: { ...DEFAULT_SETTINGS },
  };
}

function getDatabase(): SheetsDatabaseSchema {
  if (inMemoryDb) {
    return inMemoryDb;
  }
  inMemoryDb = loadEmptyDatabase();
  return inMemoryDb;
}

function saveDatabase(db: SheetsDatabaseSchema) {
  inMemoryDb = db;
}

function resolveRequestScriptUrl(req?: express.Request): string | undefined {
  if (!req) return undefined;
  const isOwner = isAuthorizedOwnerRequest(req);
  const headerUrl =
    isOwner && typeof req.headers['x-apps-script-url'] === 'string'
      ? req.headers['x-apps-script-url'].trim()
      : '';
  const bodyUrl =
    isOwner && typeof req.body?.googleAppsScriptUrl === 'string'
      ? req.body.googleAppsScriptUrl.trim()
      : isOwner && typeof req.body?.settings?.googleAppsScriptUrl === 'string'
      ? req.body.settings.googleAppsScriptUrl.trim()
      : '';
  const memUrl = (inMemoryDb?.settings?.googleAppsScriptUrl || '').trim();
  const current = getActiveSheetsConfig();

  // Only allow authenticated owner requests to override the server's active connection URL
  if (isOwner && headerUrl.startsWith('https://script.google.com/')) {
    return headerUrl;
  }
  if (isOwner && bodyUrl.startsWith('https://script.google.com/')) {
    return bodyUrl;
  }

  if (current.source === 'env') {
    return current.appsScriptUrl;
  }
  if (current.source === 'file' && current.appsScriptUrl) {
    return current.appsScriptUrl;
  }
  return memUrl.startsWith('https://script.google.com/') ? memUrl : undefined;
}

function recordSheetsError(err: any) {
  const info = classifySheetsError(err);
  lastSheetsErrorAt = Date.now();
  lastSheetsError = info.message;
  lastSheetsErrorCode = info.code;
  needsScriptUpgrade = info.needsUpgrade;
  return info;
}

function clearSheetsError() {
  lastSheetsErrorAt = 0;
  lastSheetsError = null;
  lastSheetsErrorCode = null;
  needsScriptUpgrade = false;
}

async function ensureSheetsSettingsSync(forceRefresh = false, overrideUrl?: string) {
  const cfg = getActiveSheetsConfig(overrideUrl);
  if (!cfg.appsScriptUrl) {
    isSheetsSettingsLoaded = false;
    lastSheetsErrorCode = 'SHEETS_NOT_CONFIGURED';
    lastSheetsError = 'Chưa cấu hình URL Google Apps Script Web App.';
    needsScriptUpgrade = false;
    if (!inMemoryDb) inMemoryDb = loadEmptyDatabase();
    return;
  }

  if (!forceRefresh && isSheetsSettingsLoaded && !lastSheetsError && Date.now() - lastSettingsSyncAt < 20000) {
    return;
  }
  if (!forceRefresh && !sheetsSettingsSyncPromise && lastSheetsErrorAt > 0 && Date.now() - lastSheetsErrorAt < 8000) {
    if (!inMemoryDb) inMemoryDb = loadEmptyDatabase();
    return;
  }

  if (!sheetsSettingsSyncPromise) {
    sheetsSettingsSyncPromise = (async () => {
      try {
        const settings = await loadSettingsFromSheets(cfg.appsScriptUrl);
        const db = getDatabase();
        db.settings = {
          ...db.settings,
          ...settings,
          googleAppsScriptUrl: cfg.appsScriptUrl,
        };
        isSheetsSettingsLoaded = true;
        lastSettingsSyncAt = Date.now();
        clearSheetsError();
        if (cfg.source === 'override') {
          saveSheetsConfig(cfg.appsScriptUrl, settings.googleSheetUrl || cfg.googleSheetUrl);
        }
      } catch (err: any) {
        const info = recordSheetsError(err);
        console.warn('Google Sheets settings sync notice:', info.message);
        if (!inMemoryDb) inMemoryDb = loadEmptyDatabase();
      } finally {
        sheetsSettingsSyncPromise = null;
      }
    })();
  }
  return sheetsSettingsSyncPromise;
}

async function ensureSheetsDataSync(forceRefresh = false, overrideUrl?: string) {
  const cfg = getActiveSheetsConfig(overrideUrl);
  if (!cfg.appsScriptUrl) {
    isSheetsDataLoaded = false;
    isSheetsSettingsLoaded = false;
    lastSheetsErrorCode = 'SHEETS_NOT_CONFIGURED';
    lastSheetsError = 'Chưa cấu hình URL Google Apps Script Web App.';
    needsScriptUpgrade = false;
    if (!inMemoryDb) inMemoryDb = loadEmptyDatabase();
    return;
  }

  if (!forceRefresh && inMemoryDb && isSheetsDataLoaded && Date.now() - lastFullSyncAt < 10000) {
    return;
  }

  if (!sheetsDataSyncPromise) {
    sheetsDataSyncPromise = withSheetsWriteLock(async () => {
      if (!forceRefresh && inMemoryDb && isSheetsDataLoaded && Date.now() - lastFullSyncAt < 10000) {
        return;
      }
      try {
        const remote = await loadAllDataFromSheets(cfg.appsScriptUrl);
        if (remote.syncRevision && remote.syncRevision > lastRemoteSyncRevision) {
          lastRemoteSyncRevision = remote.syncRevision;
        }
        remote.settings = {
          ...remote.settings,
          googleAppsScriptUrl: cfg.appsScriptUrl,
        };
        inMemoryDb = remote;
        isSheetsDataLoaded = true;
        isSheetsSettingsLoaded = true;
        lastFullSyncAt = Date.now();
        lastSettingsSyncAt = Date.now();
        clearSheetsError();
        if (cfg.source === 'override') {
          saveSheetsConfig(cfg.appsScriptUrl, remote.settings.googleSheetUrl || cfg.googleSheetUrl);
        }
      } catch (err: any) {
        const info = recordSheetsError(err);
        console.warn('Google Sheets full sync notice:', info.message);
        if (!inMemoryDb) inMemoryDb = loadEmptyDatabase();
      } finally {
        sheetsDataSyncPromise = null;
      }
    });
  }
  return sheetsDataSyncPromise;
}

if (!IS_VERCEL) {
  ensureSheetsSettingsSync();
  ensureSheetsDataSync();
}

const app = express();
app.use((req: any, _res, next) => {
  if (req.body !== undefined) {
    if (typeof req.body === 'string' && req.body.trim().startsWith('{')) {
      try {
        req.body = JSON.parse(req.body);
      } catch {
        // leave to express/route
      }
    }
    req._body = true;
  } else if (req.readableEnded) {
    req.body = {};
    req._body = true;
  }
  next();
});
app.use(express.json({ limit: '50mb' }));
app.use(express.urlencoded({ extended: true, limit: '50mb' }));

const SKIP_FULL_HYDRATION_PREFIXES = [
  '/api/health',
  '/api/sync/',
  '/api/settings',
  '/api/auth/login',
  '/api/guest/lookup',
  '/api/guest/report-payment',
  '/api/owner/data',
  '/api/owner/debtor',
  '/api/owner/transaction',
  '/api/owner/party-split',
  '/api/owner/clean-orphans',
  '/api/owner/clear-',
  '/api/owner/reset-',
  '/api/owner/settings',
  '/api/owner/sync-all',
  '/api/owner/sync-now',
  '/api/audit-logs/',
  '/api/proxy-vietqr',
  '/api/images/',
  '/api/upload-image',
  '/api/sheets/',
  '/api/firestore/',
];

app.use(async (req, _res, next) => {
  const url = req.url || '';
  const reqUrl = resolveRequestScriptUrl(req);
  if (url.startsWith('/api') && !SKIP_FULL_HYDRATION_PREFIXES.some((prefix) => url.startsWith(prefix))) {
    try {
      await Promise.race([
        ensureSheetsDataSync(false, reqUrl),
        new Promise((resolve) => setTimeout(resolve, 12000)),
      ]);
    } catch (err: any) {
      console.warn('Middleware Sheets sync notice:', err?.message);
    }
  }
  next();
});

const SESSION_SIGNING_SECRET =
  (process.env.SESSION_SECRET || '').trim() ||
  crypto.randomBytes(32).toString('hex');
const OWNER_TOKEN_TTL_MS = 24 * 60 * 60 * 1000;

function safeEqualText(a: string, b: string): boolean {
  const hashA = crypto.createHash('sha256').update(a).digest();
  const hashB = crypto.createHash('sha256').update(b).digest();
  return crypto.timingSafeEqual(hashA, hashB);
}

function getEffectiveOwnerPassword(dbSettings?: Partial<AppSettings>): string {
  const envPass = (process.env.OWNER_PASSWORD || '').trim();
  if (envPass) return envPass;
  const sheetPass = (dbSettings?.ownerPassword || '').trim();
  return sheetPass || '123456';
}

function getPasswordVersionHash(password: string): string {
  return crypto.createHash('sha256').update(`v1:${password}`).digest('hex').slice(0, 16);
}

function issueOwnerToken(ownerPassword: string): string {
  const now = Date.now();
  const payload = {
    role: 'owner',
    iat: now,
    exp: now + OWNER_TOKEN_TTL_MS,
    pv: getPasswordVersionHash(ownerPassword),
  };
  const payloadB64 = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');
  const sigB64 = crypto
    .createHmac('sha256', SESSION_SIGNING_SECRET)
    .update(payloadB64)
    .digest('base64url');
  return `${payloadB64}.${sigB64}`;
}

function verifyOwnerToken(token: string, currentOwnerPassword: string): boolean {
  if (!token || typeof token !== 'string') return false;
  const parts = token.split('.');
  if (parts.length !== 2) return false;
  const [payloadB64, sigB64] = parts;
  if (!payloadB64 || !sigB64) return false;

  const expectedSig = crypto
    .createHmac('sha256', SESSION_SIGNING_SECRET)
    .update(payloadB64)
    .digest('base64url');
  if (!safeEqualText(sigB64, expectedSig)) return false;

  try {
    const parsed = JSON.parse(Buffer.from(payloadB64, 'base64url').toString('utf8'));
    if (parsed?.role !== 'owner') return false;
    if (typeof parsed?.exp !== 'number' || Date.now() > parsed.exp) return false;
    if (
      typeof parsed?.pv !== 'string' ||
      !safeEqualText(parsed.pv, getPasswordVersionHash(currentOwnerPassword))
    ) {
      return false;
    }
    return true;
  } catch {
    return false;
  }
}

const rateLimitStore = new Map<string, { count: number; resetAt: number }>();

function checkRateLimit(bucket: string, key: string, maxAttempts: number, _windowMs: number): { allowed: boolean; retryAfterSec: number } {
  const now = Date.now();
  const compositeKey = `${bucket}:${key}`;
  const entry = rateLimitStore.get(compositeKey);
  if (!entry || now >= entry.resetAt) {
    return { allowed: true, retryAfterSec: 0 };
  }
  if (entry.count >= maxAttempts) {
    return { allowed: false, retryAfterSec: Math.max(1, Math.ceil((entry.resetAt - now) / 1000)) };
  }
  return { allowed: true, retryAfterSec: 0 };
}

function recordRateLimitHit(bucket: string, key: string, windowMs: number): void {
  const now = Date.now();
  const compositeKey = `${bucket}:${key}`;
  const entry = rateLimitStore.get(compositeKey);
  if (!entry || now >= entry.resetAt) {
    rateLimitStore.set(compositeKey, { count: 1, resetAt: now + windowMs });
  } else {
    entry.count += 1;
  }
}

function resetRateLimit(bucket: string, key: string): void {
  rateLimitStore.delete(`${bucket}:${key}`);
}

function isPrivateOrLocalHost(hostname: string): boolean {
  const host = hostname.toLowerCase().replace(/^\[|\]$/g, '');
  if (
    host === 'localhost' ||
    host === '127.0.0.1' ||
    host === '0.0.0.0' ||
    host === '::1' ||
    host.endsWith('.local') ||
    host.endsWith('.internal')
  ) {
    return true;
  }
  const ipv4Match = host.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (ipv4Match) {
    const [, a, b] = ipv4Match.map(Number);
    if (
      a === 10 ||
      a === 127 ||
      a === 0 ||
      (a === 169 && b === 254) ||
      (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && b === 168)
    ) {
      return true;
    }
  }
  if (host.startsWith('fc') || host.startsWith('fd') || host.startsWith('fe80')) {
    return true;
  }
  return false;
}

function isSafeExternalUrl(rawUrl: string, allowedHosts?: string[]): boolean {
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return false;
    if (allowedHosts && allowedHosts.length > 0) {
      if (parsed.protocol !== 'https:') return false;
      return allowedHosts.includes(parsed.hostname.toLowerCase());
    }
    return !isPrivateOrLocalHost(parsed.hostname);
  } catch {
    return false;
  }
}

function isAuthorizedOwnerRequest(req: express.Request): boolean {
  const authHeader = req.headers['authorization'] || req.headers['x-owner-token'];
  const token = typeof authHeader === 'string' ? authHeader.replace(/^Bearer\s+/i, '').trim() : '';
  const db = getDatabase();
  const currentOwnerPassword = getEffectiveOwnerPassword(db.settings);
  return verifyOwnerToken(token, currentOwnerPassword);
}

const authMiddleware = (
  req: express.Request,
  res: express.Response,
  next: express.NextFunction
) => {
  if (isAuthorizedOwnerRequest(req)) {
    return next();
  }
  return res.status(401).json({ success: false, message: 'Yêu cầu xác thực quyền chủ sổ!' });
};

// --- REAL-TIME MULTI-DEVICE SYNC ENGINE (SSE + REVISION) ---
type ServerSyncScope = 'all' | 'debtors' | 'transactions' | 'parties' | 'settings' | 'logs';
let serverSyncRevision = Date.now();
let lastSyncScope: ServerSyncScope = 'all';
let lastSyncEventAt = new Date().toISOString();
let lastRemoteVersionCheckAt = 0;
const sseSyncClients = new Set<express.Response>();

function broadcastSyncEvent(scope: ServerSyncScope = 'all', debtorId?: string) {
  serverSyncRevision = Math.max(Date.now(), serverSyncRevision + 1);
  lastSyncScope = scope;
  lastSyncEventAt = new Date().toISOString();
  const payload = JSON.stringify({
    revision: serverSyncRevision,
    scope,
    ...(debtorId ? { debtorId } : {}),
    at: lastSyncEventAt,
  });
  for (const client of sseSyncClients) {
    try {
      client.write(`event: sync\ndata: ${payload}\n\n`);
    } catch {
      sseSyncClients.delete(client);
    }
  }
}

app.get('/api/sync/events', (req, res) => {
  res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
  res.setHeader('Cache-Control', 'no-cache, no-store, no-transform, must-revalidate');
  res.setHeader('Connection', 'keep-alive');
  res.setHeader('X-Accel-Buffering', 'no');
  if (typeof (res as any).flushHeaders === 'function') {
    (res as any).flushHeaders();
  }

  sseSyncClients.add(res);
  try {
    res.write(
      `event: ready\ndata: ${JSON.stringify({
        revision: serverSyncRevision,
        scope: lastSyncScope,
        at: lastSyncEventAt,
      })}\n\n`
    );
  } catch {
    sseSyncClients.delete(res);
    return;
  }

  const keepAlive = setInterval(() => {
    try {
      res.write(`: keepalive ${Date.now()}\n\n`);
    } catch {
      clearInterval(keepAlive);
      sseSyncClients.delete(res);
    }
  }, 20000);

  req.on('close', () => {
    clearInterval(keepAlive);
    sseSyncClients.delete(res);
  });
});

app.get('/api/sync/version', async (req, res) => {
  const checkRemote = req.query.remote === '1' || req.query.remote === 'true';
  if (checkRemote && Date.now() - lastRemoteVersionCheckAt >= 4000) {
    lastRemoteVersionCheckAt = Date.now();
    try {
      const remoteInfo = await getRemoteSyncVersionFromSheets(resolveRequestScriptUrl(req));
      if (remoteInfo && remoteInfo.syncRevision > 0) {
        if (lastRemoteSyncRevision > 0 && remoteInfo.syncRevision > lastRemoteSyncRevision) {
          lastFullSyncAt = 0;
          lastSettingsSyncAt = 0;
          broadcastSyncEvent('all');
        }
        lastRemoteSyncRevision = remoteInfo.syncRevision;
      }
    } catch {
      // ignore transient check failures
    }
  }
  return res.json({
    success: true,
    revision: serverSyncRevision,
    remoteRevision: lastRemoteSyncRevision || null,
    scope: lastSyncScope,
    at: lastSyncEventAt,
    connectedClients: sseSyncClients.size,
  });
});

// --- HEALTH CHECK ---
app.get('/api/health', async (_req, res) => {
  res.json({
    status: 'ok',
    time: new Date().toISOString(),
    syncRevision: serverSyncRevision,
  });
});

// --- IMAGE UPLOAD & GOOGLE DRIVE / PROXY ROUTES ---
async function processAndOffloadBillImage(
  rawImage?: string,
  providedMimeType?: string,
  overrideUrl?: string
): Promise<string | undefined> {
  if (!rawImage || typeof rawImage !== 'string') return undefined;
  if (!rawImage.startsWith('data:')) return rawImage;

  try {
    let mimeType = providedMimeType || 'image/jpeg';
    let cleanBase64 = rawImage;

    const matches = rawImage.match(/^data:([A-Za-z-+\/]+);base64,(.+)$/);
    if (matches && matches.length === 3) {
      mimeType = matches[1];
      cleanBase64 = matches[2];
    } else {
      cleanBase64 = rawImage.split(',')[1] || rawImage;
    }

    let ext = '.jpg';
    const normalizedMime = mimeType.toLowerCase();
    if (normalizedMime === 'image/png') ext = '.png';
    else if (normalizedMime === 'image/webp') ext = '.webp';
    else if (normalizedMime === 'image/gif') ext = '.gif';
    else if (normalizedMime !== 'image/jpeg' && normalizedMime !== 'image/jpg') {
      throw new Error('Định dạng ảnh không được hỗ trợ');
    }

    const imageId = `bill_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
    const safeFilename = `${imageId}${ext}`;
    const buffer = Buffer.from(cleanBase64, 'base64');

    // 1. Local cache when writable
    try {
      const targetFilePath = path.resolve(UPLOADS_DIR, safeFilename);
      const baseDir = path.resolve(UPLOADS_DIR);
      if (targetFilePath.startsWith(baseDir + path.sep)) {
        fs.writeFileSync(targetFilePath, buffer);
      }
    } catch {
      // ignore on read-only serverless
    }

    // 2. Upload to Google Drive via Apps Script v3 (returns public Drive URL)
    const driveRes = await uploadBillImageToDrive(cleanBase64, mimeType, safeFilename, overrideUrl);
    if (driveRes && driveRes.url) {
      return driveRes.url;
    }

    // 3. Fallback: if compact enough for Sheets cell (<38KB), return inline; else local route
    if (rawImage.length < 38000) {
      return rawImage;
    }
    return `/api/images/${safeFilename}`;
  } catch (err: any) {
    console.warn('Could not offload base64 bill image:', err?.message);
    return rawImage;
  }
}

app.post('/api/upload-image', authMiddleware, async (req, res) => {
  try {
    const reqUrl = resolveRequestScriptUrl(req);
    const { image, mimeType: providedMimeType } = req.body || {};
    if (!image || typeof image !== 'string' || !image.startsWith('data:image/')) {
      return res.status(400).json({ success: false, message: 'Dữ liệu hình ảnh không hợp lệ' });
    }
    const lowerPrefix = image.slice(0, 64).toLowerCase();
    if (lowerPrefix.includes('svg')) {
      return res.status(400).json({ success: false, message: 'Không hỗ trợ định dạng ảnh SVG' });
    }

    const imageUrl = await processAndOffloadBillImage(image, providedMimeType, reqUrl);
    const safeFilename =
      imageUrl && imageUrl.startsWith('/api/images/') ? path.basename(imageUrl) : 'bill.jpg';

    return res.json({
      success: true,
      url: imageUrl || image,
      filename: safeFilename,
      mimeType: providedMimeType || 'image/jpeg',
    });
  } catch (err: any) {
    console.error('Error handling /api/upload-image:', err);
    return res.status(500).json({ success: false, message: 'Lỗi lưu trữ hình ảnh' });
  }
});

// Proxy Google Drive image cleanly if Safari/ITP blocks external Drive thumbnail cookies
app.get('/api/images/gdrive_:fileId', async (req, res) => {
  try {
    const fileId = String(req.params.fileId || '').replace(/[^a-zA-Z0-9_-]/g, '');
    if (!fileId) return res.status(400).send('Invalid fileId');

    const candidates = [
      `https://drive.google.com/thumbnail?id=${fileId}&sz=w2000`,
      `https://drive.google.com/uc?export=view&id=${fileId}`,
    ];
    for (const url of candidates) {
      try {
        const up = await fetch(url, { redirect: 'follow' });
        const contentType = up.headers.get('content-type') || '';
        if (up.ok && contentType.startsWith('image/') && !contentType.includes('svg')) {
          const buf = Buffer.from(await up.arrayBuffer());
          res.setHeader('Content-Type', contentType);
          res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
          return res.end(buf);
        }
      } catch {
        // try next candidate
      }
    }
    return res.status(404).send('Không tìm thấy ảnh trên Google Drive');
  } catch (err: any) {
    console.warn('Error loading Drive image:', err?.message || err);
    return res.status(500).send('Lỗi tải ảnh');
  }
});

app.get('/api/images/:filename', async (req, res) => {
  try {
    const safeFilename = path.basename(req.params.filename);
    const baseDir = path.resolve(UPLOADS_DIR);
    const localFilePath = path.resolve(baseDir, safeFilename);
    if (!localFilePath.startsWith(baseDir + path.sep)) {
      return res.status(400).send('Invalid filename');
    }
    const getContentType = (fn: string) => {
      if (fn.endsWith('.png')) return 'image/png';
      if (fn.endsWith('.webp')) return 'image/webp';
      if (fn.endsWith('.gif')) return 'image/gif';
      return 'image/jpeg';
    };

    if (fs.existsSync(localFilePath)) {
      res.setHeader('Content-Type', getContentType(safeFilename));
      res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
      return res.sendFile(localFilePath);
    }
    return res.status(404).send('Không tìm thấy hình ảnh chứng từ');
  } catch {
    return res.status(500).send('Lỗi tải hình ảnh');
  }
});

app.use('/uploads', express.static(UPLOADS_DIR, { maxAge: '365d', immutable: true }));

// --- VIETQR PROXY & BASE64 GENERATOR ---
const VIETQR_BANK_BIN_MAP: Record<string, string> = {
  ICB: '970415', VCB: '970436', BIDV: '970418', VBA: '970405', OCB: '970448',
  MB: '970422', TCB: '970407', ACB: '970416', VPB: '970432', TPB: '970423',
  STB: '970403', HDB: '970437', VCCB: '970454', SCB: '970429', VIB: '970441',
  SHB: '970443', EIB: '970431', MSB: '970426', CAKE: '546034', TIMO: '963388',
  VTLMONEY: '971005', VNPTMONEY: '971011', SGICB: '970400', BAB: '970409',
  momo: '971025', PVCB: '970412', MBV: '970414', NCB: '970419', SHBVN: '970424',
  ABB: '970425', VAB: '970427', NAB: '970428', PGB: '970430', VIETBANK: '970433',
  BVB: '970438', SEAB: '970440', COOPBANK: '970446', LPB: '970449', KLB: '970452',
  KBank: '668888', ZALOPAY: '971101',
};

const vietQrCache = new Map<string, { dataUrl: string; buffer: Buffer; timestamp: number }>();

app.get('/api/proxy-vietqr', async (req, res) => {
  try {
    const rawUrl = String(req.query.url || '').trim();
    const format = String(req.query.format || '').trim();
    let bankId = String(req.query.bankId || '').trim();
    let accountNo = String(req.query.accountNo || '').trim();
    let accountName = String(req.query.accountName || '').trim();
    let amount = Number(req.query.amount) || 0;
    let addInfo = String(req.query.addInfo || req.query.memo || '').trim();
    let template = String(req.query.template || 'compact2').trim();

    if (rawUrl) {
      try {
        const parsed = new URL(rawUrl);
        const pathFilename = parsed.pathname.split('/').pop() || '';
        const parts = pathFilename.replace(/\.(png|jpg|svg)$/i, '').split('-');
        if (parts.length >= 2) {
          if (!bankId) bankId = parts[0];
          if (!accountNo) accountNo = parts[1];
          if (parts[2] && (!template || template === 'compact2')) template = parts[2];
        }
        if (!accountName && parsed.searchParams.get('accountName')) {
          accountName = parsed.searchParams.get('accountName') || '';
        }
        if (!amount && parsed.searchParams.get('amount')) {
          amount = Number(parsed.searchParams.get('amount')) || 0;
        }
        if (!addInfo && parsed.searchParams.get('addInfo')) {
          addInfo = parsed.searchParams.get('addInfo') || '';
        }
      } catch {
        // ignore
      }
    }

    const cacheKey = `${bankId}-${accountNo}-${accountName}-${amount}-${template}-${addInfo}`;
    const cached = vietQrCache.get(cacheKey);
    if (cached && Date.now() - cached.timestamp < 3600000) {
      if (format === 'json') {
        res.setHeader('Access-Control-Allow-Origin', '*');
        res.setHeader('Cache-Control', 'public, max-age=86400');
        return res.json({ success: true, dataUrl: cached.dataUrl, isEmbeddedPng: true });
      }
      res.setHeader('Content-Type', 'image/png');
      res.setHeader('Access-Control-Allow-Origin', '*');
      res.setHeader('Cache-Control', 'public, max-age=86400');
      return res.end(cached.buffer);
    }

    let finalDataUrl: string | null = null;
    let finalBuffer: Buffer | null = null;

    if (accountNo && bankId) {
      const cleanBank = bankId.trim().toUpperCase();
      const acqId = VIETQR_BANK_BIN_MAP[cleanBank] || cleanBank;
      try {
        const genRes = await fetch('https://api.vietqr.io/v2/generate', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            accountNo,
            accountName: accountName ? accountName.toUpperCase() : undefined,
            acqId,
            amount: amount > 0 ? amount : undefined,
            addInfo: addInfo ? addInfo.slice(0, 50) : undefined,
            template: template || 'compact2',
          }),
        });
        if (genRes.ok) {
          const genData = await genRes.json();
          if (genData?.code === '00' && genData.data?.qrDataURL) {
            finalDataUrl = genData.data.qrDataURL;
            finalBuffer = Buffer.from(finalDataUrl!.replace(/^data:image\/png;base64,/, ''), 'base64');
          }
        }
      } catch {
        // ignore
      }
    }

    if (!finalDataUrl && rawUrl && isSafeExternalUrl(rawUrl, ['img.vietqr.io', 'api.vietqr.io'])) {
      try {
        const upstreamRes = await fetch(rawUrl);
        if (upstreamRes.ok) {
          const cType = upstreamRes.headers.get('content-type') || 'image/png';
          const rawBuf = Buffer.from(await upstreamRes.arrayBuffer());
          if (cType.includes('svg')) {
            const svgText = rawBuf.toString('utf-8');
            const match =
              svgText.match(/href="(data:image\/png;base64,[^"]+)"/) ||
              svgText.match(/xlink:href="(data:image\/png;base64,[^"]+)"/);
            if (match && match[1]) {
              finalDataUrl = match[1];
              finalBuffer = Buffer.from(match[1].replace(/^data:image\/png;base64,/, ''), 'base64');
            }
          } else if (cType.includes('png') || cType.includes('jpeg')) {
            finalDataUrl = `data:${cType};base64,${rawBuf.toString('base64')}`;
            finalBuffer = rawBuf;
          }
        }
      } catch {
        // ignore
      }
    }

    if (!finalDataUrl) {
      const qrContent = rawUrl || `2|99|${accountNo}|${accountName}|${bankId}|0|0|${amount}|${addInfo}`;
      finalDataUrl = await QRCode.toDataURL(qrContent, {
        errorCorrectionLevel: 'M',
        width: 360,
        margin: 1,
        color: { dark: '#0f172a', light: '#ffffff' },
      });
      finalBuffer = Buffer.from(finalDataUrl.replace(/^data:image\/png;base64,/, ''), 'base64');
    }

    if (finalDataUrl && finalBuffer) {
      vietQrCache.set(cacheKey, { dataUrl: finalDataUrl, buffer: finalBuffer, timestamp: Date.now() });
    }

    if (format === 'json') {
      res.setHeader('Access-Control-Allow-Origin', '*');
      res.setHeader('Cache-Control', 'public, max-age=86400');
      return res.json({ success: true, dataUrl: finalDataUrl, isEmbeddedPng: true });
    }

    res.setHeader('Content-Type', 'image/png');
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Cache-Control', 'public, max-age=86400');
    return res.end(finalBuffer);
  } catch {
    try {
      const emergencyDataUrl = await QRCode.toDataURL('https://vietqr.me', { width: 300 });
      if (req.query.format === 'json') {
        return res.json({ success: true, dataUrl: emergencyDataUrl, isEmbeddedPng: true });
      }
      res.setHeader('Content-Type', 'image/png');
      return res.end(Buffer.from(emergencyDataUrl.replace(/^data:image\/png;base64,/, ''), 'base64'));
    } catch {
      return res.status(500).json({ success: false, message: 'Lỗi tạo mã QR' });
    }
  }
});

// --- PUBLIC SETTINGS ---
app.get('/api/settings', async (req, res) => {
  try {
    const reqUrl = resolveRequestScriptUrl(req);
    const force = req.query.force === '1' || req.query.force === 'true';
    await ensureSheetsSettingsSync(force, reqUrl);
    const db = getDatabase();
    const isConnected = Boolean((isSheetsDataLoaded || isSheetsSettingsLoaded) && !lastSheetsError);
    if (!isConnected) {
      return res.json({
        success: false,
        sheetsConnected: false,
        message: 'Hệ thống đang tạm gián đoạn kết nối. Vui lòng thử lại sau.',
      });
    }

    // Pre-hydrate full ledger data into server RAM in background while user is at login screen
    // (never exposed in /api/settings; returned immediately once admin authenticates)
    if (!isSheetsDataLoaded || force || Date.now() - lastFullSyncAt > 10000) {
      void ensureSheetsDataSync(force, reqUrl);
    }

    const {
      ownerPassword: _p,
      reminderMessageTemplate: _r,
      googleAppsScriptUrl: _gUrl,
      googleSheetUrl: _sUrl,
      googleSheetId: _sId,
      autoSyncGoogleSheets: _aSync,
      lastGoogleSheetSyncAt: _lSync,
      lastClearedAt: _lClear,
      auditLogsClearedAt: _aClear,
      ...publicSettings
    } = (db.settings || {}) as any;

    return res.json({
      success: true,
      settings: publicSettings,
      sheetsConnected: true,
    });
  } catch (err: any) {
    recordSheetsError(err);
    return res.status(503).json({
      success: false,
      sheetsConnected: false,
      message: 'Hệ thống đang tạm gián đoạn kết nối. Vui lòng thử lại sau.',
    });
  }
});

function extractRequestClientInfo(req: express.Request) {
  const fwd = String(req.headers['x-forwarded-for'] || '').split(',')[0].trim();
  const rawIp =
    fwd ||
    String(req.headers['x-real-ip'] || '').trim() ||
    String(req.headers['cf-connecting-ip'] || '').trim() ||
    String(req.socket?.remoteAddress || req.ip || '').trim();
  const normalizedIp = rawIp.replace(/^::ffff:/, '');
  const clientIp =
    normalizedIp === '::1' || normalizedIp === '127.0.0.1'
      ? '127.0.0.1 (Local)'
      : normalizedIp || 'Không xác định';

  let city = '';
  try {
    city = decodeURIComponent(
      String(req.headers['x-vercel-ip-city'] || req.headers['x-appengine-city'] || '').trim()
    );
  } catch {
    city = '';
  }
  const region = String(req.headers['x-vercel-ip-country-region'] || '').trim();
  const country = String(
    req.headers['x-vercel-ip-country'] ||
      req.headers['cf-ipcountry'] ||
      req.headers['x-appengine-country'] ||
      ''
  ).trim();
  const locationParts = [city, region, country].filter(Boolean);
  const locationHint = locationParts.length > 0 ? locationParts.join(', ') : '';

  const acceptLang = String(req.headers['accept-language'] || '').split(',')[0].trim();
  const platformHint = String(req.headers['sec-ch-ua-platform'] || '').replace(/"/g, '').trim();
  const serverOrigin = String(req.headers['origin'] || req.headers['host'] || '').trim();

  return {
    clientIp,
    ...(locationHint ? { locationHint } : {}),
    ...(acceptLang ? { acceptLanguage: acceptLang } : {}),
    ...(platformHint ? { platformHint } : {}),
    ...(serverOrigin ? { serverOrigin } : {}),
    serverTime: new Date().toISOString(),
  };
}

// --- OWNER LOGIN ---
app.post('/api/auth/login', async (req, res) => {
  const startedAt = Date.now();
  const clientMeta = extractRequestClientInfo(req);
  const ipKey = clientMeta.clientIp || 'unknown';
  try {
    const rl = checkRateLimit('owner_login', ipKey, 10, 5 * 60 * 1000);
    if (!rl.allowed) {
      return res.status(429).json({
        success: false,
        code: 'RATE_LIMITED',
        message: `Bạn đã thử sai quá nhiều lần. Vui lòng đợi ${rl.retryAfterSec} giây rồi thử lại.`,
        clientMeta,
        authLatencyMs: Date.now() - startedAt,
      });
    }

    const { password, methodHint, auditLogId, clientEnv } = req.body || {};
    const inputPass = String(password || '').trim();
    const reqUrl = resolveRequestScriptUrl(req);
    const cfg = getActiveSheetsConfig(reqUrl);

    if (!inputPass) {
      return res.status(400).json({
        success: false,
        message: 'Vui lòng nhập mật khẩu quản trị',
        clientMeta,
        authLatencyMs: Date.now() - startedAt,
      });
    }

    if (!cfg.appsScriptUrl) {
      return res.status(503).json({
        success: false,
        code: 'SERVICE_UNAVAILABLE',
        message: 'Hệ thống đang tạm gián đoạn kết nối. Vui lòng thử lại sau.',
        clientMeta,
        authLatencyMs: Date.now() - startedAt,
      });
    }

    await ensureSheetsSettingsSync(false, reqUrl);

    if (!isSheetsSettingsLoaded && !isSheetsDataLoaded) {
      return res.status(503).json({
        success: false,
        code: 'SERVICE_UNAVAILABLE',
        message: 'Hệ thống đang tạm gián đoạn kết nối. Vui lòng thử lại sau.',
        clientMeta,
        authLatencyMs: Date.now() - startedAt,
      });
    }

    const db = getDatabase();
    let effectivePassword = getEffectiveOwnerPassword(db.settings);
    let isMatched = safeEqualText(inputPass, effectivePassword);

    if (!isMatched && Date.now() - lastSettingsSyncAt > 8000) {
      try {
        const freshSettings = await loadSettingsFromSheets(cfg.appsScriptUrl);
        db.settings = { ...db.settings, ...freshSettings, googleAppsScriptUrl: cfg.appsScriptUrl };
        isSheetsSettingsLoaded = true;
        lastSettingsSyncAt = Date.now();
        clearSheetsError();
        effectivePassword = getEffectiveOwnerPassword(db.settings);
        isMatched = safeEqualText(inputPass, effectivePassword);
      } catch (err: any) {
        recordSheetsError(err);
      }
    }

    if (isMatched) {
      resetRateLimit('owner_login', ipKey);

      // Ensure full workspace data is hydrated in server RAM (reusing any in-flight preload)
      if (!isSheetsDataLoaded) {
        await ensureSheetsDataSync(false, reqUrl);
      }

      const authedDb = getDatabase();
      const authLatencyMs = Date.now() - startedAt;
      const matchedBy = 'Mật khẩu quản trị';
      const usedMethod = methodHint === 'FACE_ID' ? 'FaceID / Sinh trắc học' : matchedBy;
      const loginStats = {
        debtorsCount: Array.isArray(authedDb.debtors) ? authedDb.debtors.length : 0,
        transactionsCount: Array.isArray(authedDb.transactions) ? authedDb.transactions.length : 0,
        partiesCount: Array.isArray(authedDb.parties) ? authedDb.parties.length : 0,
      };
      const safeEnv = clientEnv && typeof clientEnv === 'object' ? clientEnv : {};
      const deviceDesc = typeof safeEnv.device === 'string' && safeEnv.device ? safeEnv.device : 'Web';
      const appModeDesc = typeof safeEnv.appMode === 'string' && safeEnv.appMode ? ` (${safeEnv.appMode})` : '';
      const ownerName = authedDb.settings?.ownerName || 'Admin';

      const recordedLoginLog = await recordServerAuditLog(
        {
          id: typeof auditLogId === 'string' ? auditLogId : undefined,
          action: methodHint === 'FACE_ID' ? 'BIOMETRIC_AUTH' : 'LOGIN_SUCCESS',
          actor: `Chủ Sổ (${ownerName})`,
          title: methodHint === 'FACE_ID' ? 'Đăng nhập quản trị bằng FaceID / Vân tay' : 'Đăng nhập quản trị thành công',
          description: `Chủ sổ "${ownerName}" xác thực thành công qua ${usedMethod} (Cloud Server). IP: ${clientMeta.clientIp}${clientMeta.locationHint ? ` (${clientMeta.locationHint})` : ''} · Thiết bị: ${deviceDesc}${appModeDesc}. Quy mô sổ: ${loginStats.debtorsCount} người nợ, ${loginStats.transactionsCount} giao dịch, ${loginStats.partiesCount} cuộc chia bill.`,
          beforeState: 'Chưa đăng nhập (Phiên khóa)',
          afterState: `Đã mở khóa phiên quản trị qua ${usedMethod} · IP ${clientMeta.clientIp}${clientMeta.locationHint ? ` (${clientMeta.locationHint})` : ''}`,
          changes: [
            { fieldLabel: 'Phương thức xác thực', before: 'Chưa xác thực', after: usedMethod },
            { fieldLabel: 'Kênh kiểm tra', before: '-', after: 'Cloud Server' },
            { fieldLabel: 'Địa chỉ IP', before: '-', after: clientMeta.clientIp },
            ...(clientMeta.locationHint ? [{ fieldLabel: 'Vị trí / Khu vực', before: '-', after: clientMeta.locationHint }] : []),
            { fieldLabel: 'Thiết bị & Trình duyệt', before: '-', after: `${deviceDesc}${appModeDesc}` },
            ...(typeof safeEnv.networkInfo === 'string' && safeEnv.networkInfo ? [{ fieldLabel: 'Kết nối mạng', before: '-', after: safeEnv.networkInfo }] : []),
            { fieldLabel: 'Độ trễ xác thực', before: '-', after: `${authLatencyMs} ms` },
            { fieldLabel: 'Quy mô dữ liệu sổ', before: '-', after: `${loginStats.debtorsCount} người nợ · ${loginStats.transactionsCount} GD · ${loginStats.partiesCount} cuộc vui` },
          ],
          metadata: {
            ...safeEnv,
            authChannel: 'Cloud Server',
            loginMethod: usedMethod,
            ownerName,
            debtorsCount: loginStats.debtorsCount,
            transactionsCount: loginStats.transactionsCount,
            partiesCount: loginStats.partiesCount,
            clientIp: clientMeta.clientIp,
            ...(clientMeta.locationHint ? { locationHint: clientMeta.locationHint } : {}),
            authLatencyMs,
            ...(clientMeta.serverOrigin ? { serverOrigin: clientMeta.serverOrigin } : {}),
            serverTime: clientMeta.serverTime,
          },
        },
        { scriptUrl: cfg.appsScriptUrl, flushWaitMs: 1800 }
      );

      const sessionToken = issueOwnerToken(getEffectiveOwnerPassword(authedDb.settings));

      return res.json({
        success: true,
        token: sessionToken,
        settings: authedDb.settings,
        sheetsDataLoaded: isSheetsDataLoaded,
        ...(isSheetsDataLoaded
          ? {
              debtors: authedDb.debtors,
              transactions: authedDb.transactions,
              parties: authedDb.parties,
            }
          : {}),
        clientMeta,
        authLatencyMs,
        matchedBy,
        auditLogId: recordedLoginLog?.id,
        loginStats,
      });
    }

    recordRateLimitHit('owner_login', ipKey, 5 * 60 * 1000);
    return res.status(401).json({
      success: false,
      code: 'INVALID_CREDENTIALS',
      message: 'Mật khẩu hoặc mã xác thực không đúng. Vui lòng thử lại.',
      clientMeta,
      authLatencyMs: Date.now() - startedAt,
    });
  } catch (err: any) {
    recordSheetsError(err);
    return res.status(503).json({
      success: false,
      code: 'SERVICE_UNAVAILABLE',
      message: 'Hệ thống đang tạm gián đoạn kết nối. Vui lòng thử lại sau.',
    });
  }
});

// --- OWNER DATA & CRUD ---
app.get('/api/owner/data', authMiddleware, async (req, res) => {
  const reqUrl = resolveRequestScriptUrl(req);
  const cfg = getActiveSheetsConfig(reqUrl);
  const force = req.query.force === '1' || req.query.force === 'true';

  if (!cfg.appsScriptUrl) {
    const db = getDatabase();
    return res.json({
      success: true,
      sheetsConfigured: false,
      sheetsConnected: false,
      needsScriptUpgrade: false,
      sheetsError: 'Hệ thống chưa cấu hình kết nối cơ sở dữ liệu.',
      sheetsErrorCode: 'SHEETS_NOT_CONFIGURED',
      debtors: db.debtors,
      transactions: db.transactions,
      parties: db.parties,
      settings: db.settings,
    });
  }

  const shouldFetchFull = force || !isSheetsDataLoaded || Date.now() - lastFullSyncAt > 2500;
  if (shouldFetchFull) {
    try {
      const remote = await withSheetsWriteLock(async () => {
        if (!force && isSheetsDataLoaded && inMemoryDb && Date.now() - lastFullSyncAt <= 2500) {
          return inMemoryDb;
        }
        const loaded = await loadAllDataFromSheets(cfg.appsScriptUrl);
        if (loaded.syncRevision && loaded.syncRevision > lastRemoteSyncRevision) {
          lastRemoteSyncRevision = loaded.syncRevision;
        }
        loaded.settings = {
          ...loaded.settings,
          googleAppsScriptUrl: cfg.appsScriptUrl,
        };
        inMemoryDb = loaded;
        isSheetsDataLoaded = true;
        isSheetsSettingsLoaded = true;
        lastFullSyncAt = Date.now();
        lastSettingsSyncAt = Date.now();
        clearSheetsError();
        if (cfg.source === 'override') {
          saveSheetsConfig(cfg.appsScriptUrl, loaded.settings.googleSheetUrl || cfg.googleSheetUrl);
        }
        return loaded;
      });
      return res.json({
        success: true,
        sheetsConfigured: true,
        sheetsConnected: true,
        needsScriptUpgrade: false,
        sheetsError: null,
        sheetsErrorCode: null,
        debtors: remote.debtors,
        transactions: remote.transactions,
        parties: remote.parties,
        settings: remote.settings,
      });
    } catch (err: any) {
      const info = recordSheetsError(err);
      console.info('[Sheets sync notice] /api/owner/data:', info.message);
      const db = getDatabase();
      return res.json({
        success: true,
        sheetsConfigured: true,
        sheetsConnected: false,
        needsScriptUpgrade: info.needsUpgrade,
        sheetsError: info.message,
        sheetsErrorCode: info.code,
        debtors: db.debtors,
        transactions: db.transactions,
        parties: db.parties,
        settings: db.settings,
      });
    }
  }

  const db = getDatabase();
  return res.json({
    success: true,
    sheetsConfigured: true,
    sheetsConnected: isSheetsDataLoaded,
    needsScriptUpgrade,
    sheetsError: lastSheetsError,
    sheetsErrorCode: lastSheetsErrorCode,
    debtors: db.debtors,
    transactions: db.transactions,
    parties: db.parties,
    settings: db.settings,
  });
});

class RouteValidationError extends Error {
  status: number;
  code?: string;
  constructor(status: number, message: string, code?: string) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

async function loadFreshDatabaseForMutation(overrideUrl?: string): Promise<{
  db: SheetsDatabaseSchema;
  targetUrl: string;
}> {
  const cfg = getActiveSheetsConfig(overrideUrl);
  if (!cfg.appsScriptUrl) {
    isSheetsDataLoaded = false;
    isSheetsSettingsLoaded = false;
    lastSheetsErrorCode = 'SHEETS_NOT_CONFIGURED';
    lastSheetsError = 'Chưa cấu hình URL Google Apps Script Web App.';
    needsScriptUpgrade = false;
    throw new RouteValidationError(503, lastSheetsError, 'SHEETS_NOT_CONFIGURED');
  }
  const remote = await loadAllDataFromSheets(cfg.appsScriptUrl);
  const db: SheetsDatabaseSchema = {
    debtors: Array.isArray(remote.debtors) ? [...remote.debtors] : [],
    transactions: Array.isArray(remote.transactions) ? [...remote.transactions] : [],
    parties: Array.isArray(remote.parties) ? [...remote.parties] : [],
    settings: {
      ...remote.settings,
      googleAppsScriptUrl: cfg.appsScriptUrl,
    },
  };
  return { db, targetUrl: cfg.appsScriptUrl };
}

async function persistFullStateToSheets(
  db: SheetsDatabaseSchema,
  overrideUrl?: string,
  syncScope: ServerSyncScope = 'all'
) {
  const synced = await saveAllDataToSheets(db, overrideUrl);
  if (synced.syncRevision && synced.syncRevision > lastRemoteSyncRevision) {
    lastRemoteSyncRevision = synced.syncRevision;
  }
  const committed: SheetsDatabaseSchema = {
    debtors: synced.debtors,
    transactions: synced.transactions,
    parties: synced.parties,
    settings: { ...db.settings },
  };
  saveDatabase(committed);
  db.debtors = committed.debtors;
  db.transactions = committed.transactions;
  db.parties = committed.parties;
  isSheetsDataLoaded = true;
  isSheetsSettingsLoaded = true;
  lastFullSyncAt = Date.now();
  lastSettingsSyncAt = Date.now();
  clearSheetsError();
  broadcastSyncEvent(syncScope);
}

app.post('/api/owner/debtor', authMiddleware, async (req, res) => {
  const reqUrl = resolveRequestScriptUrl(req);
  const { id, name, phone, pin, note } = req.body || {};
  if (!name || !pin) {
    return res.status(400).json({ success: false, message: 'Tên và mật khẩu là bắt buộc' });
  }

  const trimmedPin = String(pin).trim();
  if (trimmedPin.length < 2) {
    return res.status(400).json({ success: false, message: 'Mật khẩu phải từ 2 ký tự trở lên' });
  }

  try {
    const result = await withSheetsWriteLock(async () => {
      const { db, targetUrl } = await loadFreshDatabaseForMutation(reqUrl);
      const duplicatePin = db.debtors.find(
        (d) => d.id !== id && d.pin.trim().toLowerCase() === trimmedPin.toLowerCase()
      );
      if (duplicatePin) {
        throw new RouteValidationError(
          400,
          `Mật khẩu "${trimmedPin}" đã được gán cho "${duplicatePin.name}". Mỗi người cần một pass riêng để tra cứu bảo mật.`
        );
      }

      const now = new Date().toISOString();
      let savedDebtor: Debtor;

      if (id) {
        const existingIdx = db.debtors.findIndex((d) => d.id === id);
        if (existingIdx !== -1) {
          savedDebtor = {
            ...db.debtors[existingIdx],
            name: name.trim(),
            phone: phone ? phone.trim() : undefined,
            pin: trimmedPin,
            note: note ? note.trim() : undefined,
            updatedAt: now,
          };
          db.debtors[existingIdx] = savedDebtor;
        } else {
          savedDebtor = {
            id,
            name: name.trim(),
            phone: phone ? phone.trim() : undefined,
            pin: trimmedPin,
            note: note ? note.trim() : undefined,
            createdAt: now,
            updatedAt: now,
          };
          db.debtors.push(savedDebtor);
        }
      } else {
        savedDebtor = {
          id: `debtor-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
          name: name.trim(),
          phone: phone ? phone.trim() : undefined,
          pin: trimmedPin,
          note: note ? note.trim() : undefined,
          createdAt: now,
          updatedAt: now,
        };
        db.debtors.push(savedDebtor);
      }

      await persistFullStateToSheets(db, targetUrl);
      return { debtor: savedDebtor, debtors: db.debtors };
    });
    return res.json({ success: true, debtor: result.debtor, debtors: result.debtors });
  } catch (err: any) {
    if (err instanceof RouteValidationError) {
      return res.status(err.status).json({
        success: false,
        ...(err.code ? { code: err.code } : {}),
        message: err.message,
      });
    }
    const info = recordSheetsError(err);
    return res.status(503).json({
      success: false,
      code: info.code,
      message: `Không thể lưu người nợ lên Google Sheets: ${info.message}`,
    });
  }
});

app.delete('/api/owner/debtor/:id', authMiddleware, async (req, res) => {
  const reqUrl = resolveRequestScriptUrl(req);
  const { id } = req.params;

  try {
    const result = await withSheetsWriteLock(async () => {
      const { db, targetUrl } = await loadFreshDatabaseForMutation(reqUrl);
      db.debtors = db.debtors.filter((d) => d.id !== id);
      db.transactions = db.transactions.filter((tx) => tx.debtorId !== id);
      const activePartyIds = new Set(db.transactions.map((tx) => tx.partyId).filter(Boolean));
      db.parties = db.parties
        .map((p) => ({
          ...p,
          participantDebtorIds: (p.participantDebtorIds || []).filter((pid) => pid !== id),
          ...(p.payerDebtorId === id ? { payerDebtorId: undefined } : {}),
        }))
        .filter((p) => activePartyIds.has(p.id) || (p.participantDebtorIds || []).length > 0 || Boolean(p.payerDebtorId));
      await persistFullStateToSheets(db, targetUrl);
      return { debtors: db.debtors, transactions: db.transactions, parties: db.parties };
    });
    return res.json({
      success: true,
      debtors: result.debtors,
      transactions: result.transactions,
      parties: result.parties,
    });
  } catch (err: any) {
    const info = recordSheetsError(err);
    return res.status(503).json({
      success: false,
      code: info.code,
      message: `Không thể xóa người nợ trên Google Sheets: ${info.message}`,
    });
  }
});

app.post('/api/owner/transaction', authMiddleware, async (req, res) => {
  const reqUrl = resolveRequestScriptUrl(req);
  const { id, debtorId, type, amount, date, note, category, billImage, partyId } = req.body || {};
  const numericAmount = Number(amount);
  const cleanDate = typeof date === 'string' ? date.trim() : '';
  if (
    !debtorId ||
    typeof debtorId !== 'string' ||
    (type !== 'ADD' && type !== 'SUB') ||
    !Number.isFinite(numericAmount) ||
    numericAmount <= 0 ||
    numericAmount > 10_000_000_000 ||
    !cleanDate
  ) {
    return res.status(400).json({
      success: false,
      message: 'Thông tin giao dịch không hợp lệ (Số tiền phải lớn hơn 0, đúng loại và có ngày ghi nhận)',
    });
  }

  const processedBillImage = await processAndOffloadBillImage(billImage, undefined, reqUrl);
  const txId = id || `tx-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
  const newTx: Transaction = {
    id: txId,
    debtorId: debtorId.trim(),
    type,
    amount: Math.round(numericAmount),
    date: cleanDate,
    note: typeof note === 'string' ? note : '',
    category: category || 'SINGLE',
    ...(processedBillImage ? { billImage: processedBillImage } : {}),
    ...(partyId ? { partyId } : {}),
    createdAt: req.body?.createdAt || new Date().toISOString(),
  };

  try {
    const result = await withSheetsWriteLock(async () => {
      const { db, targetUrl } = await loadFreshDatabaseForMutation(reqUrl);
      if (!db.debtors.some((d) => d.id === newTx.debtorId)) {
        throw new RouteValidationError(
          404,
          'Người nợ này không còn tồn tại (có thể đã bị xóa trên thiết bị khác). Hãy tải lại dữ liệu.'
        );
      }
      db.transactions = [newTx, ...db.transactions.filter((t) => t.id !== txId)];
      await persistFullStateToSheets(db, targetUrl);
      const updatedTx = db.transactions.find((t) => t.id === txId) || newTx;
      return { transaction: updatedTx, transactions: db.transactions };
    });
    return res.json({ success: true, transaction: result.transaction, transactions: result.transactions });
  } catch (err: any) {
    if (err instanceof RouteValidationError) {
      return res.status(err.status).json({
        success: false,
        ...(err.code ? { code: err.code } : {}),
        message: err.message,
      });
    }
    const info = recordSheetsError(err);
    return res.status(503).json({
      success: false,
      code: info.code,
      message: `Không thể lưu giao dịch lên Google Sheets: ${info.message}`,
    });
  }
});

app.put('/api/owner/transaction/:id', authMiddleware, async (req, res) => {
  const reqUrl = resolveRequestScriptUrl(req);
  const { id } = req.params;
  const { type, amount, date, note, category, billImage, debtorId, partyId, customNote } = req.body || {};

  if (type !== undefined && type !== 'ADD' && type !== 'SUB') {
    return res.status(400).json({ success: false, message: 'Loại giao dịch không hợp lệ' });
  }
  if (amount !== undefined) {
    const parsedAmt = Number(amount);
    if (!Number.isFinite(parsedAmt) || parsedAmt <= 0 || parsedAmt > 10_000_000_000) {
      return res.status(400).json({ success: false, message: 'Số tiền giao dịch phải lớn hơn 0' });
    }
  }
  if (date !== undefined && (typeof date !== 'string' || !date.trim())) {
    return res.status(400).json({ success: false, message: 'Ngày giao dịch không hợp lệ' });
  }

  let processedNewBillImage: string | undefined;
  let hasBillImageField = false;
  if (billImage !== undefined) {
    hasBillImageField = true;
    processedNewBillImage = billImage ? await processAndOffloadBillImage(billImage, undefined, reqUrl) : undefined;
  }

  try {
    const result = await withSheetsWriteLock(async () => {
      const { db, targetUrl } = await loadFreshDatabaseForMutation(reqUrl);
      const index = db.transactions.findIndex((t) => t.id === id);
      const existing: Partial<Transaction> = index !== -1 ? db.transactions[index] : {};
      const targetDebtorId = (debtorId || existing.debtorId || '').trim();
      if (!targetDebtorId || !db.debtors.some((d) => d.id === targetDebtorId)) {
        throw new RouteValidationError(
          404,
          'Không thể cập nhật vì người nợ không còn tồn tại (có thể đã bị xóa trên thiết bị khác).'
        );
      }

      const finalAmount = amount !== undefined ? Math.round(Number(amount)) : Math.round(Number(existing.amount || 0));
      const finalType = type || existing.type || 'ADD';
      if (!Number.isFinite(finalAmount) || finalAmount <= 0 || finalAmount > 10_000_000_000) {
        throw new RouteValidationError(400, 'Số tiền giao dịch phải lớn hơn 0');
      }
      if (finalType !== 'ADD' && finalType !== 'SUB') {
        throw new RouteValidationError(400, 'Loại giao dịch không hợp lệ');
      }

      const updatedTx: Transaction = {
        ...existing,
        id,
        type: finalType,
        amount: finalAmount,
        date: (date !== undefined ? date.trim() : existing.date) || new Date().toISOString().split('T')[0],
        note: note !== undefined ? String(note) : existing.note || '',
        category: category !== undefined ? category : existing.category || 'SINGLE',
        debtorId: targetDebtorId,
        createdAt: existing.createdAt || req.body?.createdAt || new Date().toISOString(),
        ...(customNote !== undefined ? { customNote } : {}),
      };

      if (hasBillImageField) {
        if (processedNewBillImage) {
          updatedTx.billImage = processedNewBillImage;
        } else {
          delete updatedTx.billImage;
        }
      }
      if (partyId !== undefined) {
        if (partyId) updatedTx.partyId = partyId;
        else delete updatedTx.partyId;
      }

      if (index !== -1) {
        db.transactions[index] = updatedTx;
      } else {
        db.transactions.unshift(updatedTx);
      }

      await persistFullStateToSheets(db, targetUrl);
      const savedTx = db.transactions.find((t) => t.id === id) || updatedTx;
      return { transaction: savedTx, transactions: db.transactions };
    });
    return res.json({ success: true, transaction: result.transaction, transactions: result.transactions });
  } catch (err: any) {
    if (err instanceof RouteValidationError) {
      return res.status(err.status).json({
        success: false,
        ...(err.code ? { code: err.code } : {}),
        message: err.message,
      });
    }
    const info = recordSheetsError(err);
    return res.status(503).json({
      success: false,
      code: info.code,
      message: `Không thể cập nhật giao dịch lên Google Sheets: ${info.message}`,
    });
  }
});

app.delete('/api/owner/transaction/:id', authMiddleware, async (req, res) => {
  const reqUrl = resolveRequestScriptUrl(req);
  const { id } = req.params;

  try {
    const result = await withSheetsWriteLock(async () => {
      const { db, targetUrl } = await loadFreshDatabaseForMutation(reqUrl);
      db.transactions = db.transactions.filter((t) => t.id !== id);
      await persistFullStateToSheets(db, targetUrl);
      return { transactions: db.transactions };
    });
    return res.json({ success: true, transactions: result.transactions });
  } catch (err: any) {
    const info = recordSheetsError(err);
    return res.status(503).json({
      success: false,
      code: info.code,
      message: `Không thể xóa giao dịch trên Google Sheets: ${info.message}`,
    });
  }
});

app.post('/api/owner/clean-orphans', authMiddleware, async (req, res) => {
  const reqUrl = resolveRequestScriptUrl(req);

  try {
    const result = await withSheetsWriteLock(async () => {
      const { db, targetUrl } = await loadFreshDatabaseForMutation(reqUrl);
      const debtorIdSet = new Set(db.debtors.map((d) => d.id));
      const orphans = db.transactions.filter((t) => !debtorIdSet.has(t.debtorId));

      const remainingTxs = db.transactions.filter((t) => debtorIdSet.has(t.debtorId));
      const activePartyIds = new Set(remainingTxs.map((t) => t.partyId).filter(Boolean));
      let partyCleanupCount = 0;
      const cleanedParties = db.parties
        .map((p) => {
          const validParticipants = (p.participantDebtorIds || []).filter((pid) => debtorIdSet.has(pid));
          const payerValid = !p.payerDebtorId || debtorIdSet.has(p.payerDebtorId);
          if (validParticipants.length !== (p.participantDebtorIds || []).length || !payerValid) {
            partyCleanupCount++;
          }
          return {
            ...p,
            participantDebtorIds: validParticipants,
            ...(payerValid ? {} : { payerDebtorId: undefined }),
          };
        })
        .filter((p) => {
          const keep = activePartyIds.has(p.id) || (p.participantDebtorIds || []).length > 0 || Boolean(p.payerDebtorId);
          if (!keep) partyCleanupCount++;
          return keep;
        });

      if (orphans.length === 0 && partyCleanupCount === 0) {
        saveDatabase(db);
        isSheetsDataLoaded = true;
        lastFullSyncAt = Date.now();
        clearSheetsError();
        return {
          success: true,
          removedCount: 0,
          message: 'Dữ liệu hoàn toàn sạch sẽ, không có giao dịch mồ côi nào!',
          debtorsCount: db.debtors.length,
          transactionsCount: db.transactions.length,
        };
      }

      try {
        createSnapshotBackup(db, 'pre_clean_orphans');
      } catch {
        // ignore
      }
      db.transactions = remainingTxs;
      db.parties = cleanedParties;
      await persistFullStateToSheets(db, targetUrl);
      return {
        success: true,
        removedCount: orphans.length,
        message: `Đã dọn dẹp thành công ${orphans.length} giao dịch mồ côi${partyCleanupCount > 0 ? ` và ${partyCleanupCount} liên kết nhóm cũ` : ''} trên Google Sheets!`,
        debtorsCount: db.debtors.length,
        transactionsCount: db.transactions.length,
      };
    });
    return res.json(result);
  } catch (err: any) {
    const info = recordSheetsError(err);
    return res.status(503).json({
      success: false,
      removedCount: 0,
      message: `Lỗi ghi lên Google Sheets: ${info.message}`,
    });
  }
});

app.post('/api/owner/party-split', authMiddleware, async (req, res) => {
  const reqUrl = resolveRequestScriptUrl(req);
  const { party, transactions: newTxs } = req.body || {};
  const partyTotalAmt = Number(party?.totalAmount);
  const partySplitAmt = Number(party?.splitAmountPerPerson);
  const hasInvalidSubTx = !Array.isArray(newTxs) || newTxs.length === 0 || newTxs.some((tx: any) => {
    const amt = Number(tx?.amount);
    return (
      !tx?.debtorId ||
      typeof tx.debtorId !== 'string' ||
      (tx.type !== 'ADD' && tx.type !== 'SUB') ||
      !Number.isFinite(amt) ||
      amt <= 0 ||
      amt > 10_000_000_000
    );
  });

  if (
    !party ||
    typeof party.name !== 'string' ||
    !party.name.trim() ||
    !Number.isFinite(partyTotalAmt) ||
    partyTotalAmt <= 0 ||
    partyTotalAmt > 10_000_000_000 ||
    !Number.isFinite(partySplitAmt) ||
    partySplitAmt <= 0 ||
    partySplitAmt > 10_000_000_000 ||
    hasInvalidSubTx
  ) {
    return res.status(400).json({
      success: false,
      message: 'Dữ liệu chia tiền không hợp lệ (Tên, tổng tiền và các khoản chia phải lớn hơn 0)',
    });
  }

  const partyId = party.id || `party-${Date.now()}`;
  const processedPartyImage = party.billImage
    ? await processAndOffloadBillImage(party.billImage, undefined, reqUrl)
    : undefined;

  const savedParty: PartySplit = {
    ...party,
    id: partyId,
    name: party.name.trim(),
    totalAmount: Math.round(partyTotalAmt),
    splitAmountPerPerson: Math.round(partySplitAmt),
    ...(processedPartyImage ? { billImage: processedPartyImage } : {}),
    createdAt: party.createdAt || new Date().toISOString(),
  };

  const savedTransactions: Transaction[] = newTxs.map((tx: any, idx: number) => ({
    ...tx,
    id: tx.id || `tx-party-${partyId}-${tx.debtorId || idx}`,
    partyId,
    debtorId: String(tx.debtorId).trim(),
    amount: Math.round(Number(tx.amount)),
    ...(processedPartyImage && !tx.billImage ? { billImage: processedPartyImage } : {}),
    createdAt: tx.createdAt || new Date().toISOString(),
  }));

  try {
    const result = await withSheetsWriteLock(async () => {
      const { db, targetUrl } = await loadFreshDatabaseForMutation(reqUrl);
      const existingIndex = db.parties.findIndex((p) => p.id === partyId);
      if (existingIndex >= 0) {
        return {
          party: db.parties[existingIndex],
          parties: db.parties,
          transactions: db.transactions,
        };
      }

      const debtorIdSet = new Set(db.debtors.map((d) => d.id));
      const missingDebtorTx = savedTransactions.find((tx) => !debtorIdSet.has(tx.debtorId));
      if (missingDebtorTx) {
        throw new RouteValidationError(
          404,
          'Một hoặc nhiều thành viên trong cuộc vui không còn tồn tại. Hãy tải lại dữ liệu.'
        );
      }

      db.parties.unshift(savedParty);
      const existingTxIds = new Set(savedTransactions.map((t) => t.id));
      db.transactions = [...savedTransactions, ...db.transactions.filter((t) => !existingTxIds.has(t.id))];
      await persistFullStateToSheets(db, targetUrl);
      return {
        party: savedParty,
        parties: db.parties,
        transactions: db.transactions,
      };
    });
    return res.json({
      success: true,
      party: result.party,
      parties: result.parties,
      transactions: result.transactions,
    });
  } catch (err: any) {
    if (err instanceof RouteValidationError) {
      return res.status(err.status).json({
        success: false,
        ...(err.code ? { code: err.code } : {}),
        message: err.message,
      });
    }
    const info = recordSheetsError(err);
    return res.status(503).json({
      success: false,
      code: info.code,
      message: `Không thể lưu chia tiền lên Google Sheets: ${info.message}`,
    });
  }
});

app.delete('/api/owner/party-split/:id', authMiddleware, async (req, res) => {
  const reqUrl = resolveRequestScriptUrl(req);
  const { id } = req.params;

  try {
    const result = await withSheetsWriteLock(async () => {
      const { db, targetUrl } = await loadFreshDatabaseForMutation(reqUrl);
      db.parties = db.parties.filter((p) => p.id !== id);
      db.transactions = db.transactions.filter((t) => t.partyId !== id);
      await persistFullStateToSheets(db, targetUrl);
      return { parties: db.parties, transactions: db.transactions };
    });
    return res.json({ success: true, parties: result.parties, transactions: result.transactions });
  } catch (err: any) {
    const info = recordSheetsError(err);
    return res.status(503).json({
      success: false,
      code: info.code,
      message: `Không thể xóa cuộc chia tiền trên Google Sheets: ${info.message}`,
    });
  }
});

app.put('/api/owner/party-split/:id', authMiddleware, async (req, res) => {
  const reqUrl = resolveRequestScriptUrl(req);
  const { id } = req.params;
  const { party, transactions: newTxs } = req.body || {};
  const partyTotalAmt = Number(party?.totalAmount);
  const partySplitAmt = Number(party?.splitAmountPerPerson);
  const hasInvalidSubTx = !Array.isArray(newTxs) || newTxs.length === 0 || newTxs.some((tx: any) => {
    const amt = Number(tx?.amount);
    return (
      !tx?.debtorId ||
      typeof tx.debtorId !== 'string' ||
      (tx.type !== 'ADD' && tx.type !== 'SUB') ||
      !Number.isFinite(amt) ||
      amt <= 0 ||
      amt > 10_000_000_000
    );
  });

  if (
    !party ||
    typeof party.name !== 'string' ||
    !party.name.trim() ||
    !Number.isFinite(partyTotalAmt) ||
    partyTotalAmt <= 0 ||
    partyTotalAmt > 10_000_000_000 ||
    !Number.isFinite(partySplitAmt) ||
    partySplitAmt <= 0 ||
    partySplitAmt > 10_000_000_000 ||
    hasInvalidSubTx
  ) {
    return res.status(400).json({
      success: false,
      message: 'Dữ liệu cập nhật chia tiền không hợp lệ (Tên, tổng tiền và các khoản chia phải lớn hơn 0)',
    });
  }

  const processedPartyImage = party.billImage
    ? await processAndOffloadBillImage(party.billImage, undefined, reqUrl)
    : undefined;

  try {
    const result = await withSheetsWriteLock(async () => {
      const { db, targetUrl } = await loadFreshDatabaseForMutation(reqUrl);
      const debtorIdSet = new Set(db.debtors.map((d) => d.id));
      const missingDebtorTx = newTxs.find((tx: any) => !debtorIdSet.has(String(tx.debtorId).trim()));
      if (missingDebtorTx) {
        throw new RouteValidationError(
          404,
          'Một hoặc nhiều thành viên trong cuộc vui không còn tồn tại. Hãy tải lại dữ liệu.'
        );
      }

      const existingIndex = db.parties.findIndex((p) => p.id === id);
      const updatedParty: PartySplit = {
        ...party,
        id,
        name: party.name.trim(),
        totalAmount: Math.round(partyTotalAmt),
        splitAmountPerPerson: Math.round(partySplitAmt),
        ...(party.billImage !== undefined ? { billImage: processedPartyImage } : {}),
        createdAt: existingIndex >= 0 ? db.parties[existingIndex].createdAt : new Date().toISOString(),
      };

      if (existingIndex >= 0) db.parties[existingIndex] = updatedParty;
      else db.parties.unshift(updatedParty);

      const filteredTxs = db.transactions.filter((t) => t.partyId !== id);
      const savedTransactions: Transaction[] = newTxs.map((tx: any, idx: number) => ({
        ...tx,
        id: tx.id || `tx-party-${id}-${tx.debtorId || idx}`,
        partyId: id,
        debtorId: String(tx.debtorId).trim(),
        amount: Math.round(Number(tx.amount)),
        ...(processedPartyImage ? { billImage: processedPartyImage } : {}),
        createdAt: tx.createdAt || new Date().toISOString(),
      }));

      const newTxIds = new Set(savedTransactions.map((t) => t.id));
      db.transactions = [...savedTransactions, ...filteredTxs.filter((t) => !newTxIds.has(t.id))];
      await persistFullStateToSheets(db, targetUrl);
      return {
        party: updatedParty,
        parties: db.parties,
        transactions: db.transactions,
      };
    });
    return res.json({
      success: true,
      party: result.party,
      parties: result.parties,
      transactions: result.transactions,
    });
  } catch (err: any) {
    if (err instanceof RouteValidationError) {
      return res.status(err.status).json({
        success: false,
        ...(err.code ? { code: err.code } : {}),
        message: err.message,
      });
    }
    const info = recordSheetsError(err);
    return res.status(503).json({
      success: false,
      code: info.code,
      message: `Không thể cập nhật chia tiền lên Google Sheets: ${info.message}`,
    });
  }
});

app.put('/api/owner/settings', authMiddleware, async (req, res) => {
  const reqUrl = resolveRequestScriptUrl(req);
  const newSettings = req.body || {};
  const { reminderMessageTemplate, ...cleanedNewSettings } = (newSettings || {}) as any;

  try {
    const savedSettings = await withSheetsWriteLock(async () => {
      const cfg = getActiveSheetsConfig(reqUrl);
      const targetUrl =
        (typeof cleanedNewSettings?.googleAppsScriptUrl === 'string' &&
        cleanedNewSettings.googleAppsScriptUrl.trim().startsWith('https://script.google.com/')
          ? cleanedNewSettings.googleAppsScriptUrl.trim()
          : '') ||
        cfg.appsScriptUrl ||
        reqUrl;

      let baseSettings: AppSettings = { ...getDatabase().settings };
      if (targetUrl) {
        try {
          const remoteSettings = await loadSettingsFromSheets(targetUrl);
          baseSettings = { ...baseSettings, ...remoteSettings };
        } catch {
          // If first-time setup or transient read notice, keep baseSettings unless write also fails
        }
      }

      const existingScriptUrl = (baseSettings?.googleAppsScriptUrl || targetUrl || '').trim();
      const existingPass = (baseSettings?.ownerPassword || '').trim();
      const existingClearedMs = parseServerAuditTimestampMs(baseSettings?.auditLogsClearedAt) || 0;
      const incomingClearedMs = parseServerAuditTimestampMs(cleanedNewSettings?.auditLogsClearedAt) || 0;
      const preservedClearedAt =
        Math.max(existingClearedMs, incomingClearedMs) > 0
          ? new Date(Math.max(existingClearedMs, incomingClearedMs)).toISOString()
          : undefined;
      const mergedSettings: AppSettings = {
        ...baseSettings,
        ...cleanedNewSettings,
        ...(existingScriptUrl && !cleanedNewSettings?.googleAppsScriptUrl
          ? { googleAppsScriptUrl: existingScriptUrl }
          : {}),
        ...(existingPass && !cleanedNewSettings?.ownerPassword
          ? { ownerPassword: existingPass }
          : {}),
        ...(preservedClearedAt ? { auditLogsClearedAt: preservedClearedAt } : {}),
      };

      await saveSettingsToSheets(mergedSettings, mergedSettings.googleAppsScriptUrl?.trim() || targetUrl);

      const db = getDatabase();
      db.settings = mergedSettings;
      saveDatabase(db);
      if (mergedSettings.googleAppsScriptUrl?.trim().startsWith('https://script.google.com/')) {
        saveSheetsConfig(mergedSettings.googleAppsScriptUrl.trim(), mergedSettings.googleSheetUrl);
      }
      isSheetsSettingsLoaded = true;
      lastSettingsSyncAt = Date.now();
      clearSheetsError();
      broadcastSyncEvent('settings');
      return mergedSettings;
    });
    const refreshedToken = issueOwnerToken(getEffectiveOwnerPassword(savedSettings));
    return res.json({ success: true, settings: savedSettings, token: refreshedToken });
  } catch (err: any) {
    const info = recordSheetsError(err);
    return res.status(503).json({
      success: false,
      code: info.code,
      message: `Không thể lưu cài đặt lên Google Sheets: ${info.message}`,
      settings: getDatabase().settings,
    });
  }
});

const handleClearAllSampleData = async (req: express.Request, res: express.Response) => {
  const reqUrl = resolveRequestScriptUrl(req);
  const { adminPassword, password } = req.body || {};
  const inputPassword = (
    typeof adminPassword === 'string'
      ? adminPassword
      : typeof password === 'string'
      ? password
      : ''
  ).trim();

  try {
    await withSheetsWriteLock(async () => {
      const { db, targetUrl } = await loadFreshDatabaseForMutation(reqUrl);
      const currentOwnerPassword = getEffectiveOwnerPassword(db.settings);
      if (!inputPassword || !safeEqualText(inputPassword, currentOwnerPassword)) {
        throw new RouteValidationError(
          401,
          'Mật khẩu quản trị chủ sổ không đúng. Vui lòng nhập đúng mật khẩu để xác nhận!'
        );
      }
      try {
        createSnapshotBackup(db, 'pre_clear_sample');
      } catch {
        // ignore
      }
      db.debtors = [];
      db.transactions = [];
      db.parties = [];
      await persistFullStateToSheets(db, targetUrl);
    });
    return res.json({
      success: true,
      message: 'Đã xóa toàn bộ dữ liệu mẫu thành công trên Google Sheets và bộ nhớ!',
      debtors: [],
      transactions: [],
      parties: [],
    });
  } catch (err: any) {
    if (err instanceof RouteValidationError) {
      return res.status(err.status).json({ success: false, message: err.message });
    }
    const info = recordSheetsError(err);
    return res.status(503).json({
      success: false,
      code: info.code,
      message: `Lỗi xóa dữ liệu trên Google Sheets: ${info.message}`,
    });
  }
};

app.post('/api/owner/clear-all', authMiddleware, handleClearAllSampleData);
app.post('/api/owner/clear-sample-data', authMiddleware, handleClearAllSampleData);

const handleResetSampleData = async (req: express.Request, res: express.Response) => {
  const reqUrl = resolveRequestScriptUrl(req);
  const { adminPassword, password } = req.body || {};
  const inputPassword = (
    typeof adminPassword === 'string'
      ? adminPassword
      : typeof password === 'string'
      ? password
      : ''
  ).trim();

  try {
    const result = await withSheetsWriteLock(async () => {
      const { db, targetUrl } = await loadFreshDatabaseForMutation(reqUrl);
      const currentOwnerPassword = getEffectiveOwnerPassword(db.settings);
      if (!inputPassword || !safeEqualText(inputPassword, currentOwnerPassword)) {
        throw new RouteValidationError(
          401,
          'Mật khẩu quản trị chủ sổ không đúng. Vui lòng nhập đúng mật khẩu để xác nhận!'
        );
      }
      try {
        createSnapshotBackup(db, 'pre_reset_sample');
      } catch {
        // ignore
      }
      db.debtors = JSON.parse(JSON.stringify(INITIAL_DEBTORS));
      db.transactions = JSON.parse(JSON.stringify(INITIAL_TRANSACTIONS));
      db.parties = JSON.parse(JSON.stringify(INITIAL_PARTIES));
      await persistFullStateToSheets(db, targetUrl);
      return {
        debtors: db.debtors,
        transactions: db.transactions,
        parties: db.parties,
      };
    });
    return res.json({
      success: true,
      message: 'Đã nạp lại toàn bộ dữ liệu mẫu ban đầu vào Google Sheets thành công!',
      debtors: result.debtors,
      transactions: result.transactions,
      parties: result.parties,
    });
  } catch (err: any) {
    if (err instanceof RouteValidationError) {
      return res.status(err.status).json({ success: false, message: err.message });
    }
    const info = recordSheetsError(err);
    return res.status(503).json({
      success: false,
      code: info.code,
      message: `Lỗi nạp mẫu lên Google Sheets: ${info.message}`,
    });
  }
};

app.post('/api/owner/reset-sample', authMiddleware, handleResetSampleData);
app.post('/api/owner/reset-sample-data', authMiddleware, handleResetSampleData);

function toEntityTimestampMs(item: any): number {
  const raw = item?.updatedAt || item?.createdAt || item?.date || '';
  const parsed = raw ? Date.parse(String(raw)) : NaN;
  return Number.isNaN(parsed) ? 0 : parsed;
}

function smartMergeRecordsById<T extends { id: string }>(
  remoteList: T[],
  localList: T[],
  deletedIds: Set<string>
): T[] {
  const map = new Map<string, T>();
  for (const item of remoteList || []) {
    if (item?.id && !deletedIds.has(item.id)) {
      map.set(item.id, item);
    }
  }
  for (const item of localList || []) {
    if (!item?.id || deletedIds.has(item.id)) continue;
    const existing = map.get(item.id);
    if (!existing) {
      map.set(item.id, item);
    } else if (toEntityTimestampMs(item) > toEntityTimestampMs(existing)) {
      map.set(item.id, item);
    }
  }
  return Array.from(map.values());
}

const handleSyncAllData = async (req: express.Request, res: express.Response) => {
  const reqUrl = resolveRequestScriptUrl(req);
  const rawMode = String(req.body?.mode || 'SMART').toUpperCase();
  const mode: 'SMART' | 'PULL' | 'PUSH' =
    rawMode === 'PULL' ? 'PULL' : rawMode === 'PUSH' ? 'PUSH' : 'SMART';

  try {
    const result = await withSheetsWriteLock(async () => {
      const clientData = req.body || {};
      const cfg = getActiveSheetsConfig(reqUrl);
      const targetUrl =
        (typeof clientData?.settings?.googleAppsScriptUrl === 'string' &&
        clientData.settings.googleAppsScriptUrl.trim().startsWith('https://script.google.com/')
          ? clientData.settings.googleAppsScriptUrl.trim()
          : '') ||
        cfg.appsScriptUrl ||
        reqUrl;

      if (!targetUrl) {
        throw new RouteValidationError(503, 'Chưa cấu hình URL Google Apps Script Web App.', 'SHEETS_NOT_CONFIGURED');
      }

      const nowIso = new Date().toISOString();

      if (mode === 'PULL') {
        const remote = await loadAllDataFromSheets(targetUrl);
        if (remote.syncRevision && remote.syncRevision > lastRemoteSyncRevision) {
          lastRemoteSyncRevision = remote.syncRevision;
        }
        const pulledDb: SheetsDatabaseSchema = {
          debtors: Array.isArray(remote.debtors) ? remote.debtors : [],
          transactions: Array.isArray(remote.transactions) ? remote.transactions : [],
          parties: Array.isArray(remote.parties) ? remote.parties : [],
          settings: {
            ...remote.settings,
            googleAppsScriptUrl: targetUrl,
            lastGoogleSheetSyncAt: nowIso,
          },
        };
        saveDatabase(pulledDb);
        isSheetsDataLoaded = true;
        isSheetsSettingsLoaded = true;
        lastFullSyncAt = Date.now();
        lastSettingsSyncAt = Date.now();
        clearSheetsError();
        broadcastSyncEvent('all');
        return pulledDb;
      }

      if (mode === 'SMART') {
        const remote = await loadAllDataFromSheets(targetUrl);
        if (remote.syncRevision && remote.syncRevision > lastRemoteSyncRevision) {
          lastRemoteSyncRevision = remote.syncRevision;
        }
        const deletedDebtors = new Set<string>(
          Array.isArray(clientData.deletedDebtorIds) ? clientData.deletedDebtorIds : []
        );
        const deletedTxs = new Set<string>(
          Array.isArray(clientData.deletedTxIds) ? clientData.deletedTxIds : []
        );
        const deletedParties = new Set<string>(
          Array.isArray(clientData.deletedPartyIds) ? clientData.deletedPartyIds : []
        );

        const localDebtors: Debtor[] = Array.isArray(clientData.debtors) ? clientData.debtors : [];
        const localTxs: Transaction[] = Array.isArray(clientData.transactions) ? clientData.transactions : [];
        const localParties: PartySplit[] = Array.isArray(clientData.parties) ? clientData.parties : [];

        const mergedDebtors = smartMergeRecordsById(remote.debtors || [], localDebtors, deletedDebtors);
        const validDebtorIds = new Set(mergedDebtors.map((d) => d.id));
        const mergedTxs = smartMergeRecordsById(remote.transactions || [], localTxs, deletedTxs)
          .filter((tx) => !tx.debtorId || validDebtorIds.has(tx.debtorId))
          .sort(
            (a, b) =>
              new Date(b.date || b.createdAt || 0).getTime() -
              new Date(a.date || a.createdAt || 0).getTime()
          );
        const mergedParties = smartMergeRecordsById(remote.parties || [], localParties, deletedParties);

        const baseSettings = remote.settings || getDatabase().settings;
        const incomingSettings =
          clientData.settings && typeof clientData.settings === 'object' ? clientData.settings : {};
        const existingPass = (baseSettings?.ownerPassword || '').trim();
        const mergedSettings: AppSettings = {
          ...baseSettings,
          ...incomingSettings,
          googleAppsScriptUrl: targetUrl,
          ...(existingPass && !incomingSettings.ownerPassword ? { ownerPassword: existingPass } : {}),
          lastGoogleSheetSyncAt: nowIso,
        };

        const smartDb: SheetsDatabaseSchema = {
          debtors: mergedDebtors,
          transactions: mergedTxs,
          parties: mergedParties,
          settings: mergedSettings,
        };

        await persistFullStateToSheets(smartDb, targetUrl, 'all');
        saveSheetsConfig(targetUrl, smartDb.settings.googleSheetUrl);
        return smartDb;
      }

      // Explicit PUSH mode
      if (!isSheetsSettingsLoaded) {
        await ensureSheetsSettingsSync(false, targetUrl);
      }
      const currentDb = getDatabase();
      const nextDb: SheetsDatabaseSchema = {
        debtors: Array.isArray(clientData.debtors) ? [...clientData.debtors] : [...currentDb.debtors],
        transactions: Array.isArray(clientData.transactions)
          ? [...clientData.transactions]
          : [...currentDb.transactions],
        parties: Array.isArray(clientData.parties) ? [...clientData.parties] : [...currentDb.parties],
        settings: {
          ...currentDb.settings,
          googleAppsScriptUrl: targetUrl,
          lastGoogleSheetSyncAt: nowIso,
        },
      };

      if (clientData.settings && typeof clientData.settings === 'object') {
        const existingPass = (currentDb.settings?.ownerPassword || '').trim();
        nextDb.settings = {
          ...currentDb.settings,
          ...clientData.settings,
          googleAppsScriptUrl: targetUrl,
          ...(existingPass && !clientData.settings.ownerPassword
            ? { ownerPassword: existingPass }
            : {}),
          lastGoogleSheetSyncAt: nowIso,
        };
      }

      await persistFullStateToSheets(nextDb, targetUrl, 'all');
      saveSheetsConfig(targetUrl, nextDb.settings.googleSheetUrl);
      return nextDb;
    });

    return res.json({
      success: true,
      mode,
      message:
        mode === 'PULL'
          ? `Đã tải mới ${result.debtors.length} người nợ, ${result.transactions.length} giao dịch, ${result.parties.length} đợt chia tiền từ Google Sheets!`
          : `Đã đồng bộ tức thì 5 Tab Google Sheets (${result.debtors.length} người nợ, ${result.transactions.length} giao dịch, ${result.parties.length} đợt chia tiền)!`,
      debtors: result.debtors,
      transactions: result.transactions,
      parties: result.parties,
      settings: result.settings,
      stats: {
        debtorsCount: result.debtors.length,
        transactionsCount: result.transactions.length,
        partiesCount: result.parties.length,
      },
      syncedAt: result.settings?.lastGoogleSheetSyncAt || new Date().toISOString(),
    });
  } catch (err: any) {
    if (err instanceof RouteValidationError) {
      return res.status(err.status).json({
        success: false,
        code: err.code,
        message: err.message,
      });
    }
    const info = recordSheetsError(err);
    return res.status(503).json({
      success: false,
      code: info.code,
      message: `Lỗi đồng bộ Google Sheets: ${info.message}`,
    });
  }
};

app.post('/api/owner/sync-all', authMiddleware, handleSyncAllData);
app.post('/api/owner/sync-now', authMiddleware, handleSyncAllData);

app.post('/api/owner/sync/external', authMiddleware, async (req, res) => {
  const { url, apiKey, mode } = req.body || {};
  if (!url || typeof url !== 'string' || !isSafeExternalUrl(url)) {
    return res.status(400).json({ success: false, message: 'URL máy chủ đồng bộ không hợp lệ hoặc không được phép' });
  }
  try {
    const headers: Record<string, string> = { 'Content-Type': 'application/json' };
    if (apiKey) {
      headers['Authorization'] = `Bearer ${apiKey}`;
      headers['x-api-key'] = apiKey;
    }
    if (mode === 'PULL') {
      const remoteRes = await fetch(url, { method: 'GET', headers });
      if (!remoteRes.ok) {
        return res.status(502).json({
          success: false,
          message: 'Máy chủ đồng bộ bên ngoài phản hồi không hợp lệ. Vui lòng thử lại sau.',
        });
      }
      const data = await remoteRes.json();
      const db = getDatabase();
      if (Array.isArray(data.debtors)) db.debtors = data.debtors;
      if (Array.isArray(data.transactions)) db.transactions = data.transactions;
      if (Array.isArray(data.parties)) db.parties = data.parties;
      if (data.settings && typeof data.settings === 'object') {
        db.settings = { ...db.settings, ...data.settings };
      }
      saveDatabase(db);
      return res.json({
        success: true,
        message: 'Kéo dữ liệu từ máy chủ đồng bộ thành công!',
        debtors: db.debtors,
        transactions: db.transactions,
        parties: db.parties,
        settings: db.settings,
      });
    } else {
      const db = getDatabase();
      const payload = {
        debtors: db.debtors,
        transactions: db.transactions,
        parties: db.parties,
        settings: db.settings,
        syncedAt: new Date().toISOString(),
      };
      const remoteRes = await fetch(url, { method: 'POST', headers, body: JSON.stringify(payload) });
      if (!remoteRes.ok) {
        return res.status(502).json({
          success: false,
          message: 'Máy chủ đồng bộ bên ngoài phản hồi không hợp lệ. Vui lòng thử lại sau.',
        });
      }
      const result = await remoteRes.json().catch(() => ({}));
      return res.json({
        success: true,
        message: 'Đẩy dữ liệu sao lưu lên máy chủ thành công!',
        result,
        syncedAt: payload.syncedAt,
      });
    }
  } catch (err: any) {
    return res.status(503).json({
      success: false,
      message: sanitizeSheetsErrorMessage(err?.message, 'Không thể kết nối máy chủ đồng bộ bên ngoài.'),
    });
  }
});

// --- GOOGLE SHEETS CLOUD DATABASE MANAGEMENT APIS (plus legacy /api/firestore/* aliases) ---
const handleGetSheetsStatus = async (req: express.Request, res: express.Response) => {
  try {
    const reqUrl = resolveRequestScriptUrl(req);
    const testRes = await testSheetsConnection(reqUrl);
    const currentDb = getDatabase();

    return res.json({
      success: true,
      backend: 'google_sheets',
      configured: testRes.configured,
      connected: testRes.success,
      latencyMs: testRes.latencyMs,
      version: testRes.version,
      supportsFullDb: testRes.supportsFullDb,
      supportsLogSync: testRes.supportsLogSync,
      supportsDriveUpload: testRes.supportsDriveUpload,
      needsUpgrade: testRes.needsUpgrade,
      source: testRes.source,
      googleSheetUrl: testRes.googleSheetUrl || currentDb.settings?.googleSheetUrl,
      databaseId: testRes.configured ? `Google Sheets (Apps Script v${testRes.version || 3})` : 'Chưa cấu hình',
      stats: {
        debtors: currentDb.debtors.length,
        transactions: currentDb.transactions.length,
        parties: currentDb.parties.length,
      },
      error: testRes.error ? sanitizeSheetsErrorMessage(testRes.error) : null,
      lastChecked: new Date().toISOString(),
    });
  } catch (err: any) {
    return res.status(500).json({
      success: false,
      configured: false,
      connected: false,
      error: sanitizeSheetsErrorMessage(err?.message, 'Lỗi kiểm tra trạng thái kết nối.'),
    });
  }
};

app.get(['/api/sheets/status', '/api/firestore/status'], authMiddleware, handleGetSheetsStatus);

const handleTestSheetsConnection = async (req: express.Request, res: express.Response) => {
  try {
    const customUrl = typeof req.body?.appsScriptUrl === 'string' ? req.body.appsScriptUrl.trim() : undefined;
    const testRes = await testSheetsConnection(customUrl || resolveRequestScriptUrl(req));
    return res.json(testRes);
  } catch (err: any) {
    return res.json({
      success: false,
      configured: false,
      latencyMs: 0,
      version: 0,
      error: sanitizeSheetsErrorMessage(err?.message, 'Không thể kiểm tra kết nối cơ sở dữ liệu.'),
    });
  }
};

app.post(['/api/sheets/test-connection', '/api/firestore/test-connection'], authMiddleware, handleTestSheetsConnection);

app.post('/api/sheets/configure', authMiddleware, async (req, res) => {
  try {
    const rawUrl = String(req.body?.appsScriptUrl || '').trim();
    const rawSheetUrl = typeof req.body?.googleSheetUrl === 'string' ? req.body.googleSheetUrl.trim() : undefined;
    if (!rawUrl || !rawUrl.startsWith('https://script.google.com/')) {
      return res.status(400).json({
        success: false,
        message: 'Đường link Google Apps Script phải bắt đầu bằng https://script.google.com/macros/s/...',
      });
    }

    const testRes = await testSheetsConnection(rawUrl);
    if (!testRes.success) {
      return res.status(400).json({
        success: false,
        message: `Không thể kết nối đến Apps Script: ${testRes.error || 'Kiểm tra lại quyền Anyone khi Deploy'}`,
      });
    }

    saveSheetsConfig(rawUrl, rawSheetUrl);
    const db = getDatabase();
    db.settings = {
      ...db.settings,
      googleAppsScriptUrl: rawUrl,
      ...(rawSheetUrl ? { googleSheetUrl: rawSheetUrl } : {}),
      autoSyncGoogleSheets: true,
    };
    saveDatabase(db);

    if (testRes.needsUpgrade) {
      needsScriptUpgrade = true;
      lastSheetsErrorCode = 'SHEETS_LEGACY_SCRIPT';
      lastSheetsError = 'Google Apps Script hiện tại đang dùng mã cũ (v1/v2). Hãy cập nhật mã v3 trong Code.gs và Deploy phiên bản mới.';
      return res.json({
        success: true,
        configured: true,
        connected: true,
        needsUpgrade: true,
        version: testRes.version,
        message: lastSheetsError,
      });
    }

    // Try hydrating existing data & settings from this Sheet
    isSheetsDataLoaded = false;
    lastFullSyncAt = 0;
    await ensureSheetsSettingsSync(true, rawUrl);
    const hydratedDb = getDatabase();
    if (hydratedDb.settings.googleAppsScriptUrl !== rawUrl) {
      hydratedDb.settings.googleAppsScriptUrl = rawUrl;
      saveDatabase(hydratedDb);
    }
    // Heal Tab 5 if it previously stored a stale/old Apps Script URL
    saveSettingsToSheets(hydratedDb.settings, rawUrl).catch(() => {});
    broadcastSyncEvent('all');
    return res.json({
      success: true,
      configured: true,
      connected: true,
      needsUpgrade: false,
      version: testRes.version,
      message: 'Đã kết nối Google Sheets Cloud Database thành công!',
    });
  } catch (err: any) {
    const info = recordSheetsError(err);
    return res.status(503).json({
      success: false,
      code: info.code,
      message: info.message || 'Lỗi cấu hình kết nối cơ sở dữ liệu.',
    });
  }
});

app.get(['/api/sheets/backups', '/api/firestore/backups'], authMiddleware, (_req, res) => {
  try {
    return res.json({ success: true, backups: listSnapshotBackups() });
  } catch (err: any) {
    return res.status(500).json({ success: false, message: err?.message });
  }
});

app.post(['/api/sheets/create-backup', '/api/firestore/create-backup'], authMiddleware, (req, res) => {
  try {
    const filename = createSnapshotBackup(getDatabase(), req.body?.label || 'manual_backup');
    return res.json({ success: true, filename, message: 'Đã tạo bản sao lưu snapshot thành công!' });
  } catch (err: any) {
    return res.status(500).json({ success: false, message: err?.message });
  }
});

app.post(['/api/sheets/restore-backup', '/api/firestore/restore-backup'], authMiddleware, async (req, res) => {
  const reqUrl = resolveRequestScriptUrl(req);
  const filename = req.body?.filename;
  if (!filename) {
    return res.status(400).json({ success: false, message: 'Thiếu tên tệp sao lưu!' });
  }
  try {
    const backupData = restoreSnapshotBackup(filename);
    if (!backupData) {
      return res.status(404).json({ success: false, message: 'Không tìm thấy tệp sao lưu hợp lệ!' });
    }
    await withSheetsWriteLock(async () => {
      const currentDb = getDatabase();
      try {
        createSnapshotBackup(currentDb, 'pre_restore_snapshot');
      } catch {
        // ignore
      }
      if (currentDb.settings?.ownerPassword) {
        backupData.settings = { ...backupData.settings, ownerPassword: currentDb.settings.ownerPassword };
      }
      await persistFullStateToSheets(backupData, reqUrl);
    });
    return res.json({
      success: true,
      message: `Đã khôi phục thành công từ bản sao lưu: ${backupData.debtors.length} người nợ, ${backupData.transactions.length} giao dịch!`,
      data: backupData,
    });
  } catch (err: any) {
    return res.status(500).json({ success: false, message: sanitizeSheetsErrorMessage(err?.message) });
  }
});

app.post(['/api/sheets/upload-json', '/api/firestore/upload-json'], authMiddleware, async (req, res) => {
  const reqUrl = resolveRequestScriptUrl(req);
  const cfg = getActiveSheetsConfig(reqUrl);
  if (!cfg.appsScriptUrl) {
    return res.status(503).json({
      success: false,
      code: 'SHEETS_NOT_CONFIGURED',
      message: 'Chưa cấu hình URL Google Apps Script Web App để lưu dữ liệu lên Google Sheets.',
    });
  }

  let raw = req.body?.data !== undefined ? req.body.data : req.body;
  const mode = req.body?.mode === 'merge' ? 'merge' : 'replace';

  if (!raw || (typeof raw !== 'object' && !Array.isArray(raw))) {
    return res.status(400).json({ success: false, message: 'Dữ liệu JSON không hợp lệ!' });
  }
  if (
    raw.data &&
    (Array.isArray(raw.data.debtors) ||
      Array.isArray(raw.data.transactions) ||
      Array.isArray(raw.data))
  ) {
    raw = raw.data;
  }

  try {
    const newState = await withSheetsWriteLock(async () => {
      let liveDb: SheetsDatabaseSchema;
      let targetUrl = cfg.appsScriptUrl;
      if (mode === 'merge') {
        const fresh = await loadFreshDatabaseForMutation(reqUrl);
        liveDb = fresh.db;
        targetUrl = fresh.targetUrl;
      } else {
        if (!isSheetsSettingsLoaded) {
          await ensureSheetsSettingsSync(false, reqUrl);
        }
        liveDb = getDatabase();
      }
    let inputDebtors: any[] = [];
    let inputTransactions: any[] = [];
    let inputParties: any[] = [];
    let inputSettings: any = null;

    if (Array.isArray(raw)) {
      if (raw.length > 0 && raw[0].debtorId !== undefined && raw[0].amount !== undefined) inputTransactions = raw;
      else inputDebtors = raw;
    } else {
      if (Array.isArray(raw.debtors)) inputDebtors = raw.debtors;
      if (Array.isArray(raw.transactions)) inputTransactions = raw.transactions;
      if (Array.isArray(raw.parties)) inputParties = raw.parties;
      if (raw.settings && typeof raw.settings === 'object') inputSettings = raw.settings;
    }

    const cleanDebtors: Debtor[] = inputDebtors.map((d: any, idx: number) => ({
      id: String(d.id || `d_${Date.now()}_${idx}`).trim(),
      name: String(d.name || 'Người nợ không tên').trim(),
      phone: d.phone ? String(d.phone) : undefined,
      note: d.note ? String(d.note) : '',
      pin: String(d.pin !== undefined && d.pin !== null && String(d.pin).trim() !== '' ? d.pin : Math.floor(100000 + Math.random() * 900000)).trim(),
      createdAt: String(d.createdAt || new Date().toISOString()),
      updatedAt: String(d.updatedAt || d.createdAt || new Date().toISOString()),
    }));

    const cleanTransactions: Transaction[] = inputTransactions.map((t: any, idx: number) => {
      let typeVal: 'ADD' | 'SUB' = 'ADD';
      const rawType = String(t.type || '').trim().toUpperCase();
      if (
        rawType === 'SUB' ||
        rawType === 'REPAYMENT' ||
        rawType === 'PAYMENT' ||
        rawType.includes('TRẢ NỢ')
      ) {
        typeVal = 'SUB';
      }
      const rawImg = t.billImage || t.billImageUrl ? String(t.billImage || t.billImageUrl) : undefined;
      const safeImg = rawImg && rawImg.startsWith('data:') && rawImg.length > 38000 ? undefined : rawImg;
      return {
        id: String(t.id || `tx_${Date.now()}_${idx}`).trim(),
        debtorId: String(t.debtorId || '').trim(),
        amount: typeof t.amount === 'number' ? t.amount : Number(String(t.amount || 0).replace(/,/g, '')) || 0,
        type: typeVal,
        note: String(t.note || t.description || ''),
        category: (t.category || 'SINGLE') as any,
        date: String(t.date || new Date().toISOString().split('T')[0]),
        ...(safeImg ? { billImage: safeImg } : {}),
        partyId: t.partyId ? String(t.partyId).trim() : undefined,
        createdAt: String(t.createdAt || new Date().toISOString()),
      };
    });

    const cleanParties: PartySplit[] = inputParties.map((p: any, idx: number) => {
      const participantIds = Array.isArray(p.participantDebtorIds)
        ? p.participantDebtorIds
        : Array.isArray(p.participants)
        ? p.participants.map((item: any) => (typeof item === 'string' ? item : item.debtorId || item.id))
        : [];
      const total = typeof p.totalAmount === 'number' ? p.totalAmount : Number(String(p.totalAmount || 0).replace(/,/g, '')) || 0;
      const count = participantIds.length + (p.includeMe !== false ? 1 : 0);
      const split =
        typeof p.splitAmountPerPerson === 'number'
          ? p.splitAmountPerPerson
          : count > 0
          ? Math.round(total / count)
          : total;
      const rawPartyImg = p.billImage || p.billImageUrl ? String(p.billImage || p.billImageUrl) : undefined;
      const safePartyImg = rawPartyImg && rawPartyImg.startsWith('data:') && rawPartyImg.length > 38000 ? undefined : rawPartyImg;

      return {
        id: String(p.id || `p_${Date.now()}_${idx}`).trim(),
        name: String(p.name || p.title || 'Đợt chia tiền'),
        date: String(p.date || new Date().toISOString().split('T')[0]),
        totalAmount: total,
        payerType: (p.payerType === 'DEBTOR' ? 'DEBTOR' : 'ME') as 'ME' | 'DEBTOR',
        payerDebtorId:
          p.payerDebtorId || p.paidByDebtorId ? String(p.payerDebtorId || p.paidByDebtorId).trim() : undefined,
        participantDebtorIds: participantIds.map((x: any) => String(x).trim()),
        includeMe: p.includeMe !== false,
        splitAmountPerPerson: split,
        ...(safePartyImg ? { billImage: safePartyImg } : {}),
        createdAt: String(p.createdAt || new Date().toISOString()),
      };
    });

    let finalDebtors: Debtor[];
    let finalTransactions: Transaction[];
    let finalParties: PartySplit[];
    let finalSettings: AppSettings;

    if (mode === 'merge') {
      const debtorMap = new Map<string, Debtor>();
      liveDb.debtors.forEach((d) => debtorMap.set(d.id, d));
      cleanDebtors.forEach((d) => debtorMap.set(d.id, d));
      finalDebtors = Array.from(debtorMap.values());

      const txMap = new Map<string, Transaction>();
      liveDb.transactions.forEach((t) => txMap.set(t.id, t));
      cleanTransactions.forEach((t) => txMap.set(t.id, t));
      finalTransactions = Array.from(txMap.values());

      const partyMap = new Map<string, PartySplit>();
      liveDb.parties.forEach((p) => partyMap.set(p.id, p));
      cleanParties.forEach((p) => partyMap.set(p.id, p));
      finalParties = Array.from(partyMap.values());
    } else {
      finalDebtors = cleanDebtors;
      finalTransactions = cleanTransactions;
      finalParties = cleanParties;
    }

    const activeScriptUrl = cfg.appsScriptUrl || liveDb.settings?.googleAppsScriptUrl || '';
    const activeSheetUrl = cfg.googleSheetUrl || liveDb.settings?.googleSheetUrl || '';

    if (inputSettings) {
      const {
        ownerPassword: _ignoredPass,
        reminderMessageTemplate,
        shareMessageTemplate,
        googleAppsScriptUrl: _ignoredScriptUrl,
        googleSheetUrl: _ignoredSheetUrl,
        ...safeInputSettings
      } = inputSettings;
      finalSettings = {
        ...liveDb.settings,
        ...safeInputSettings,
        ownerPassword: liveDb.settings.ownerPassword,
        ...(activeScriptUrl ? { googleAppsScriptUrl: activeScriptUrl } : {}),
        ...(activeSheetUrl ? { googleSheetUrl: activeSheetUrl } : {}),
      };
    } else {
      finalSettings = {
        ...liveDb.settings,
        ...(activeScriptUrl ? { googleAppsScriptUrl: activeScriptUrl } : {}),
        ...(activeSheetUrl ? { googleSheetUrl: activeSheetUrl } : {}),
      };
    }

    const validDebtorIds = new Set(finalDebtors.map((d) => d.id));
    finalTransactions = finalTransactions.filter((t) => validDebtorIds.has(t.debtorId));

    const uploadedState: SheetsDatabaseSchema = {
      debtors: finalDebtors,
      transactions: finalTransactions,
      parties: finalParties,
      settings: finalSettings,
    };

    await persistFullStateToSheets(uploadedState, reqUrl || targetUrl || activeScriptUrl);
    return uploadedState;
    });

    return res.json({
      success: true,
      message: `Khôi phục thành công ${newState.debtors.length} người nợ, ${newState.transactions.length} giao dịch, ${newState.parties.length} đợt chia tiền lên Google Sheets!`,
      data: newState,
      stats: {
        debtorsCount: newState.debtors.length,
        transactionsCount: newState.transactions.length,
        partiesCount: newState.parties.length,
      },
    });
  } catch (err: any) {
    const info = recordSheetsError(err);
    return res.status(503).json({
      success: false,
      code: info.code,
      needsScriptUpgrade: info.needsUpgrade,
      message: `Lỗi khôi phục dữ liệu JSON lên Google Sheets: ${info.message}`,
    });
  }
});

app.post(['/api/sheets/force-sync', '/api/firestore/force-sync'], authMiddleware, async (req, res) => {
  const reqUrl = resolveRequestScriptUrl(req);
  const { direction } = req.body || {};
  try {
    if (direction === 'PUSH') {
      const current = await withSheetsWriteLock(async () => {
        const db = getDatabase();
        await persistFullStateToSheets(db, reqUrl);
        return db;
      });
      return res.json({
        success: true,
        message: 'Đã ghi đè toàn bộ dữ liệu từ máy lên Google Sheets thành công!',
        data: current,
      });
    } else {
      const fresh = await withSheetsWriteLock(async () => {
        const loaded = await loadAllDataFromSheets(reqUrl);
        if (loaded.syncRevision && loaded.syncRevision > lastRemoteSyncRevision) {
          lastRemoteSyncRevision = loaded.syncRevision;
        }
        inMemoryDb = loaded;
        isSheetsDataLoaded = true;
        isSheetsSettingsLoaded = true;
        lastFullSyncAt = Date.now();
        lastSettingsSyncAt = Date.now();
        clearSheetsError();
        broadcastSyncEvent('all');
        return loaded;
      });
      return res.json({
        success: true,
        message: 'Đã tải toàn bộ dữ liệu mới nhất từ Google Sheets về máy!',
        data: fresh,
      });
    }
  } catch (err: any) {
    const info = recordSheetsError(err);
    return res.status(503).json({
      success: false,
      code: info.code,
      message: `Lỗi đồng bộ Google Sheets: ${info.message}`,
    });
  }
});

// --- CROSS-DEVICE AUDIT LOG BRIDGE (TAB 4 APPEND-ONLY) ---
let serverAuditLogs: AuditLog[] = [];
let pendingAppsScriptLogs: AuditLog[] = [];
let appsScriptFlushTimer: ReturnType<typeof setTimeout> | null = null;
let serverAuditLogsClearedAtMs = 0;

function parseServerAuditTimestampMs(ts?: unknown, id?: string): number | null {
  if (typeof ts === 'number' && Number.isFinite(ts) && ts > 0) {
    return ts;
  }
  if (typeof ts === 'string') {
    const trimmed = ts.trim();
    if (trimmed) {
      if (/^\d{4}-\d{2}-\d{2}/.test(trimmed)) {
        const parsedIso = Date.parse(trimmed);
        if (!Number.isNaN(parsedIso)) return parsedIso;
      }

      const timeFirst = trimmed.match(/^(\d{1,2}):(\d{2})(?::(\d{2}))?\s*[, ]?\s*(\d{1,2})\/(\d{1,2})\/(\d{4})$/);
      if (timeFirst) {
        const [, hh, mm, ss = '0', dd, mo, yyyy] = timeFirst;
        const d = new Date(Number(yyyy), Number(mo) - 1, Number(dd), Number(hh), Number(mm), Number(ss)).getTime();
        if (!Number.isNaN(d)) return d;
      }

      const dateFirst = trimmed.match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})(?:[\s,]+(\d{1,2}):(\d{2})(?::(\d{2}))?)?$/);
      if (dateFirst) {
        const [, dd, mo, yyyy, hh = '0', mm = '0', ss = '0'] = dateFirst;
        const d = new Date(Number(yyyy), Number(mo) - 1, Number(dd), Number(hh), Number(mm), Number(ss)).getTime();
        if (!Number.isNaN(d)) return d;
      }

      if (!/^\d{1,2}\/\d{1,2}\/\d{4}/.test(trimmed)) {
        const parsed = Date.parse(trimmed);
        if (!Number.isNaN(parsed)) return parsed;
      }
    }
  }

  if (typeof id === 'string') {
    const idMatch = id.match(/^log-(\d{10,15})-/);
    if (idMatch) {
      const ms = Number(idMatch[1]);
      if (Number.isFinite(ms) && ms > 0) return ms;
    }
  }
  return null;
}

function getEffectiveServerAuditClearedAtMs(): number {
  const settingsMs = parseServerAuditTimestampMs(getDatabase().settings?.auditLogsClearedAt) || 0;
  return Math.max(serverAuditLogsClearedAtMs, settingsMs);
}

function filterLogsAfterClear(logs: AuditLog[], clearedAtMs: number): { visible: AuditLog[]; hiddenCount: number } {
  if (!clearedAtMs || clearedAtMs <= 0) {
    return { visible: logs, hiddenCount: 0 };
  }
  const visible: AuditLog[] = [];
  let hiddenCount = 0;
  for (const log of logs) {
    const ms = parseServerAuditTimestampMs(log.timestamp, log.id);
    if (ms === null || ms <= clearedAtMs) {
      hiddenCount++;
    } else {
      visible.push(log);
    }
  }
  return { visible, hiddenCount };
}

function sanitizeAuditLogInput(raw: any): AuditLog | null {
  if (!raw || typeof raw !== 'object') return null;
  const id = typeof raw.id === 'string' ? raw.id.trim().slice(0, 120) : '';
  if (!id || id.startsWith('log-init-')) return null;
  const action = typeof raw.action === 'string' ? raw.action.trim().slice(0, 64) : '';
  const title = typeof raw.title === 'string' ? raw.title.slice(0, 300) : '';
  const description = typeof raw.description === 'string' ? raw.description.slice(0, 2000) : '';
  if (!action || !title) return null;

  const meta = raw.metadata && typeof raw.metadata === 'object' ? raw.metadata : {};
  if (meta.isAutoSync === true || meta.autoSync === true || meta.source === 'auto-sync') {
    return null;
  }
  if (action === 'SYNC_SHEETS') {
    return null;
  }
  if (action === 'CLOUD_SYNC') {
    const combined = `${title} ${description}`.toLowerCase();
    if (
      combined.includes('tự động') ||
      combined.includes('đồng bộ ngầm') ||
      combined.includes('auto-sync') ||
      combined.includes('autosync')
    ) {
      return null;
    }
  }

  const parsedMs = parseServerAuditTimestampMs(raw.timestamp, id);
  const timestamp =
    parsedMs !== null
      ? new Date(parsedMs).toISOString()
      : typeof raw.timestamp === 'string' && raw.timestamp.trim()
      ? raw.timestamp.trim().slice(0, 64)
      : new Date().toISOString();

  return {
    id,
    timestamp,
    action: action as AuditLog['action'],
    actor: typeof raw.actor === 'string' ? raw.actor.slice(0, 160) : 'Người dùng',
    title,
    description: typeof raw.description === 'string' ? raw.description.slice(0, 2000) : '',
    ...(typeof raw.debtorId === 'string' ? { debtorId: raw.debtorId.slice(0, 120) } : {}),
    ...(typeof raw.debtorName === 'string' ? { debtorName: raw.debtorName.slice(0, 160) } : {}),
    ...(raw.amount !== undefined && !Number.isNaN(Number(raw.amount)) ? { amount: Number(raw.amount) } : {}),
    ...(raw.beforeState !== undefined ? { beforeState: raw.beforeState } : {}),
    ...(raw.afterState !== undefined ? { afterState: raw.afterState } : {}),
    ...(Array.isArray(raw.changes) ? { changes: raw.changes.slice(0, 30) } : {}),
    ...(raw.metadata && typeof raw.metadata === 'object' ? { metadata: raw.metadata } : {}),
  };
}

function mergeIntoServerAuditLogs(incoming: AuditLog[]): AuditLog[] {
  const map = new Map<string, AuditLog>();
  for (const item of serverAuditLogs) {
    if (item?.id) map.set(item.id, item);
  }
  const newlyAdded: AuditLog[] = [];
  for (const item of incoming) {
    if (item?.id && !map.has(item.id)) newlyAdded.push(item);
    if (item?.id) map.set(item.id, item);
  }
  serverAuditLogs = Array.from(map.values())
    .sort((a, b) => {
      const msA = parseServerAuditTimestampMs(a.timestamp, a.id) ?? -Infinity;
      const msB = parseServerAuditTimestampMs(b.timestamp, b.id) ?? -Infinity;
      if (msB !== msA) return msB - msA;
      return (b.timestamp || '').localeCompare(a.timestamp || '');
    })
    .slice(0, 500);
  return newlyAdded;
}

function resolveLogScriptUrl(overrideUrl?: string): string {
  const cfg = getActiveSheetsConfig(overrideUrl);
  if (cfg.appsScriptUrl) return cfg.appsScriptUrl;
  const db = getDatabase();
  const sUrl = (db.settings?.googleAppsScriptUrl || '').trim();
  return sUrl.startsWith('https://script.google.com/') ? sUrl : '';
}

let isFlushingAppsScriptLogs = false;
const appsScriptLogRetries = new Map<string, number>();

async function flushPendingLogsToAppsScript(overrideUrl?: string) {
  if (isFlushingAppsScriptLogs || pendingAppsScriptLogs.length === 0) return;
  const scriptUrl = resolveLogScriptUrl(overrideUrl);
  if (!scriptUrl) {
    pendingAppsScriptLogs = [];
    return;
  }

  isFlushingAppsScriptLogs = true;
  const db = getDatabase();
  const batch = pendingAppsScriptLogs.splice(0, 100);
  let delivered = false;
  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 14000);
    const response = await fetch(scriptUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'text/plain;charset=utf-8' },
      body: JSON.stringify({
        action: 'APPEND_LOGS',
        ownerName: db.settings?.ownerName || 'Chủ Sổ',
        timestamp: new Date().toISOString(),
        auditLogs: batch,
      }),
      redirect: 'follow',
      signal: controller.signal,
    });
    clearTimeout(timer);

    if (response.ok) {
      const text = await response.text();
      try {
        const parsed = JSON.parse(text);
        if (parsed && (parsed.success === true || parsed.status === 'ok')) {
          delivered = true;
        }
      } catch {
        // Non-JSON response means Apps Script did not confirm persistence
      }
    }
  } catch (err: any) {
    console.warn('Apps Script APPEND_LOGS bridge notice:', err?.message || err);
  } finally {
    if (delivered) {
      for (const item of batch) {
        if (item?.id) appsScriptLogRetries.delete(item.id);
      }
    } else {
      const requeue: AuditLog[] = [];
      for (const item of batch) {
        if (!item?.id) continue;
        const tries = (appsScriptLogRetries.get(item.id) || 0) + 1;
        if (tries <= 4) {
          appsScriptLogRetries.set(item.id, tries);
          requeue.push(item);
        } else {
          appsScriptLogRetries.delete(item.id);
        }
      }
      if (requeue.length > 0) {
        pendingAppsScriptLogs = [...requeue, ...pendingAppsScriptLogs].slice(-500);
      }
    }
    isFlushingAppsScriptLogs = false;
  }

  if (!IS_VERCEL && pendingAppsScriptLogs.length > 0) {
    if (appsScriptFlushTimer) clearTimeout(appsScriptFlushTimer);
    appsScriptFlushTimer = setTimeout(() => {
      appsScriptFlushTimer = null;
      flushPendingLogsToAppsScript(overrideUrl);
    }, delivered ? 400 : 1800);
  }
}

function queueLogsForAppsScript(logs: AuditLog[], overrideUrl?: string) {
  if (logs.length === 0) return;
  const scriptUrl = resolveLogScriptUrl(overrideUrl);
  if (!scriptUrl) return;

  const existingIds = new Set(pendingAppsScriptLogs.map((l) => l.id));
  for (const log of logs) {
    if (!existingIds.has(log.id)) {
      pendingAppsScriptLogs.push(log);
      existingIds.add(log.id);
    }
  }
  if (pendingAppsScriptLogs.length > 500) {
    pendingAppsScriptLogs = pendingAppsScriptLogs.slice(-500);
  }
  if (!IS_VERCEL && !appsScriptFlushTimer) {
    appsScriptFlushTimer = setTimeout(() => {
      appsScriptFlushTimer = null;
      flushPendingLogsToAppsScript(overrideUrl);
    }, 600);
  }
}

function formatServerVnd(amount: number): string {
  return `${new Intl.NumberFormat('vi-VN').format(Math.round(amount || 0))} VNĐ`;
}

async function recordServerAuditLog(
  rawInput: {
    id?: string;
    action: AuditLog['action'];
    actor: string;
    title: string;
    description: string;
    debtorId?: string;
    debtorName?: string;
    amount?: number;
    beforeState?: string;
    afterState?: string;
    changes?: Array<{ field?: string; fieldLabel: string; before: string; after: string }>;
    metadata?: Record<string, any>;
  },
  options?: { scriptUrl?: string; flushWaitMs?: number }
): Promise<AuditLog | null> {
  const clearedAtMs = getEffectiveServerAuditClearedAtMs();
  const nowMs = Math.max(Date.now(), clearedAtMs > 0 ? clearedAtMs + 1 : 0);
  const safeId =
    typeof rawInput.id === 'string' && rawInput.id.trim()
      ? rawInput.id.trim().slice(0, 120)
      : `log-${nowMs}-${Math.random().toString(36).slice(2, 6)}`;
  const safeIso = new Date(nowMs).toISOString();

  const clean = sanitizeAuditLogInput({
    ...rawInput,
    id: safeId,
    timestamp: safeIso,
  });
  if (!clean) return null;

  const newlyAdded = mergeIntoServerAuditLogs([clean]);
  const scriptUrl = resolveLogScriptUrl(options?.scriptUrl);
  if (scriptUrl) {
    queueLogsForAppsScript(newlyAdded.length > 0 ? newlyAdded : [clean], scriptUrl);
    const waitMs = options?.flushWaitMs ?? (IS_VERCEL ? 3500 : 1800);
    if (waitMs > 0 && pendingAppsScriptLogs.length > 0) {
      await Promise.race([
        flushPendingLogsToAppsScript(scriptUrl),
        new Promise<void>((resolve) => setTimeout(resolve, waitMs)),
      ]);
    }
  }
  broadcastSyncEvent('logs');
  return clean;
}

const GUEST_ALLOWED_AUDIT_ACTIONS = new Set([
  'GUEST_LOOKUP',
  'LOOKUP_FAILED',
  'GUEST_REPORT',
  'VIEW_RECEIPT',
  'SHARE_REMINDER',
  'EXPORT_STATEMENT',
  'OPERATION_FAILED',
]);

app.post('/api/audit-logs/push', async (req, res) => {
  try {
    const reqClientInfo = extractRequestClientInfo(req);
    const ipKey = reqClientInfo.clientIp || 'unknown';
    const isOwner = isAuthorizedOwnerRequest(req);
    if (!isOwner) {
      const rl = checkRateLimit('audit_push', ipKey, 40, 60 * 1000);
      if (!rl.allowed) {
        return res.status(429).json({ success: false, message: 'Quá nhiều yêu cầu ghi nhật ký.' });
      }
      recordRateLimitHit('audit_push', ipKey, 60 * 1000);
    }

    const reqUrl = resolveRequestScriptUrl(req);
    const rawList = Array.isArray(req.body?.logs)
      ? req.body.logs
      : req.body?.log
      ? [req.body.log]
      : [];

    const clearedAtMs = getEffectiveServerAuditClearedAtMs();
    const validLogs: AuditLog[] = [];
    for (const raw of rawList.slice(0, 50)) {
      const clean = sanitizeAuditLogInput(raw);
      if (clean) {
        if (!isOwner && !GUEST_ALLOWED_AUDIT_ACTIONS.has(clean.action)) {
          continue;
        }
        const cleanMs = parseServerAuditTimestampMs(clean.timestamp, clean.id);
        // Only reject stale logs genuinely recorded more than 2 minutes before audit clear.
        // Minor device clock skew for live events is normalized just past the clear watermark.
        if (clearedAtMs > 0) {
          if (cleanMs !== null && cleanMs < clearedAtMs - 120000) {
            continue;
          }
          if (cleanMs === null || cleanMs <= clearedAtMs) {
            clean.timestamp = new Date(Math.max(Date.now(), clearedAtMs + 1)).toISOString();
          }
        }
        clean.metadata = {
          ...(clean.metadata || {}),
          clientIp: (clean.metadata as any)?.clientIp || reqClientInfo.clientIp,
          ...(reqClientInfo.locationHint && !(clean.metadata as any)?.locationHint
            ? { locationHint: reqClientInfo.locationHint }
            : {}),
        };
        validLogs.push(clean);
      }
    }

    if (validLogs.length === 0) {
      return res.json({ success: true, accepted: 0, forwardedToSheets: false });
    }

    const newlyAdded = mergeIntoServerAuditLogs(validLogs);
    const scriptUrl = resolveLogScriptUrl(reqUrl);
    queueLogsForAppsScript(newlyAdded.length > 0 ? newlyAdded : validLogs, scriptUrl);

    if (scriptUrl && pendingAppsScriptLogs.length > 0) {
      await Promise.race([
        flushPendingLogsToAppsScript(scriptUrl),
        new Promise<void>((resolve) => setTimeout(resolve, IS_VERCEL ? 4000 : 1800)),
      ]);
    }

    if (newlyAdded.length > 0) {
      broadcastSyncEvent('logs');
    }

    return res.json({
      success: true,
      accepted: validLogs.length,
      forwardedToSheets: Boolean(scriptUrl),
    });
  } catch (err: any) {
    console.warn('Error in /api/audit-logs/push:', err?.message || err);
    return res.status(500).json({
      success: false,
      message: 'Lỗi ghi nhận nhật ký',
    });
  }
});

app.post('/api/owner/audit-logs/clear', authMiddleware, async (req, res) => {
  try {
    const reqUrl = resolveRequestScriptUrl(req);
    const requestedMs = parseServerAuditTimestampMs(req.body?.clearedAt) || 0;
    const clearedMs = Math.max(Date.now(), requestedMs, getEffectiveServerAuditClearedAtMs());
    const clearedIso = new Date(clearedMs).toISOString();

    serverAuditLogsClearedAtMs = clearedMs;
    serverAuditLogs = serverAuditLogs.filter((item) => {
      const ms = parseServerAuditTimestampMs(item.timestamp, item.id);
      return ms !== null && ms > clearedMs;
    });
    pendingAppsScriptLogs = pendingAppsScriptLogs.filter((item) => {
      const ms = parseServerAuditTimestampMs(item.timestamp, item.id);
      return ms !== null && ms > clearedMs;
    });

    const scriptUrl = resolveLogScriptUrl(reqUrl);
    // Optional permanent audit marker sent ONLY to Google Sheets Tab 4 (not kept above watermark in server memory)
    if (req.body?.clearAuditRecord && typeof req.body.clearAuditRecord === 'object' && scriptUrl) {
      const reqClientInfo = extractRequestClientInfo(req);
      const cleanMarker = sanitizeAuditLogInput({
        ...req.body.clearAuditRecord,
        id: `log-${clearedMs}-clear`,
        timestamp: clearedIso,
        metadata: {
          ...(req.body.clearAuditRecord.metadata || {}),
          clientIp: reqClientInfo.clientIp,
          ...(reqClientInfo.locationHint ? { locationHint: reqClientInfo.locationHint } : {}),
        },
      });
      if (cleanMarker) {
        queueLogsForAppsScript([cleanMarker], scriptUrl);
      }
    }

    const db = getDatabase();
    db.settings = {
      ...db.settings,
      auditLogsClearedAt: clearedIso,
    };
    saveDatabase(db);

    if (scriptUrl) {
      Promise.allSettled([
        pendingAppsScriptLogs.length > 0 ? flushPendingLogsToAppsScript(scriptUrl) : Promise.resolve(),
        saveSettingsToSheets(db.settings, scriptUrl),
      ]).catch(() => {});
    }

    broadcastSyncEvent('logs');
    return res.json({
      success: true,
      clearedAt: clearedIso,
    });
  } catch (err: any) {
    console.warn('Error in /api/owner/audit-logs/clear:', err?.message || err);
    return res.status(500).json({
      success: false,
      message: 'Lỗi làm sạch nhật ký trên máy chủ',
    });
  }
});

app.get('/api/owner/audit-logs', authMiddleware, async (req, res) => {
  const reqUrl = resolveRequestScriptUrl(req);
  const limit = Math.min(Math.max(Number(req.query.limit) || 500, 1), 500);
  const includeCleared = req.query.includeCleared === '1' || req.query.includeCleared === 'true';
  const scriptUrl = resolveLogScriptUrl(reqUrl);

  if (includeCleared) {
    serverAuditLogsClearedAtMs = 0;
    const db = getDatabase();
    if (db.settings?.auditLogsClearedAt) {
      const { auditLogsClearedAt: _removed, ...restSettings } = db.settings as any;
      db.settings = restSettings;
      saveDatabase(db);
      if (scriptUrl) {
        saveSettingsToSheets(db.settings, scriptUrl).catch(() => {});
      }
    }
  }

  const clearedMs = includeCleared ? 0 : getEffectiveServerAuditClearedAtMs();
  const clearedAtIso = clearedMs > 0 ? new Date(clearedMs).toISOString() : undefined;

  if (!scriptUrl) {
    const filteredMem = filterLogsAfterClear(serverAuditLogs, clearedMs);
    return res.json({
      success: true,
      logs: filteredMem.visible.slice(0, limit),
      source: 'server_memory',
      hasAppsScriptUrl: false,
      needsAppsScriptUpgrade: false,
      clearedAt: clearedAtIso,
      hiddenByClearCount: filteredMem.hiddenCount,
    });
  }

  try {
    const separator = scriptUrl.includes('?') ? '&' : '?';
    const fetchUrl = `${scriptUrl}${separator}action=GET_LOGS&limit=${limit}`;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 20000);

    const response = await fetch(fetchUrl, { method: 'GET', redirect: 'follow', signal: controller.signal });
    clearTimeout(timer);

    const text = await response.text();
    let data: any = null;
    try {
      data = JSON.parse(text);
    } catch {
      data = null;
    }

    if (data && data.success === true && Array.isArray(data.logs)) {
      const sanitizedRemote: AuditLog[] = [];
      for (const item of data.logs) {
        const clean = sanitizeAuditLogInput(item);
        if (clean) sanitizedRemote.push(clean);
      }
      mergeIntoServerAuditLogs(sanitizedRemote);
      const filteredAll = filterLogsAfterClear(serverAuditLogs, clearedMs);
      return res.json({
        success: true,
        logs: filteredAll.visible.slice(0, limit),
        source: 'google_sheets',
        hasAppsScriptUrl: true,
        needsAppsScriptUpgrade: false,
        totalSheetRows: data.totalRows ?? sanitizedRemote.length,
        clearedAt: clearedAtIso,
        hiddenByClearCount: filteredAll.hiddenCount,
      });
    }

    const isOldScript = Boolean(data && data.status === 'ok' && !Array.isArray(data.logs));
    const filteredMem = filterLogsAfterClear(serverAuditLogs, clearedMs);
    return res.json({
      success: true,
      logs: filteredMem.visible.slice(0, limit),
      source: 'server_memory',
      hasAppsScriptUrl: true,
      needsAppsScriptUpgrade: isOldScript,
      clearedAt: clearedAtIso,
      hiddenByClearCount: filteredMem.hiddenCount,
    });
  } catch (err: any) {
    const filteredMem = filterLogsAfterClear(serverAuditLogs, clearedMs);
    return res.json({
      success: true,
      logs: filteredMem.visible.slice(0, limit),
      source: 'server_memory',
      hasAppsScriptUrl: true,
      needsAppsScriptUpgrade: false,
      clearedAt: clearedAtIso,
      hiddenByClearCount: filteredMem.hiddenCount,
      sheetsError: sanitizeSheetsErrorMessage(err?.message, 'Không thể kết nối máy chủ nhật ký.'),
    });
  }
});

// --- GUEST APIS (STRICT PRIVACY) ---
app.post('/api/guest/lookup', async (req, res) => {
  const startedAt = Date.now();
  const clientMeta = extractRequestClientInfo(req);
  const ipKey = clientMeta.clientIp || 'unknown';
  try {
    const rl = checkRateLimit('guest_lookup', ipKey, 15, 5 * 60 * 1000);
    if (!rl.allowed) {
      return res.status(429).json({
        success: false,
        code: 'RATE_LIMITED',
        message: `Bạn đã tra cứu sai quá nhiều lần. Vui lòng đợi ${rl.retryAfterSec} giây rồi thử lại.`,
        clientMeta,
        authLatencyMs: Date.now() - startedAt,
      });
    }

    const reqUrl = resolveRequestScriptUrl(req);
    const { pin, fresh, silent, auditLogId, clientEnv } = req.body || {};
    const isSilent = Boolean(silent);
    const safeEnv = clientEnv && typeof clientEnv === 'object' ? clientEnv : {};
    if (!pin || typeof pin !== 'string') {
      return res.status(400).json({
        success: false,
        message: 'Vui lòng nhập mật khẩu (pass) tra cứu.',
        clientMeta,
        authLatencyMs: Date.now() - startedAt,
      });
    }

    const cfg = getActiveSheetsConfig(reqUrl);
    if (!cfg.appsScriptUrl) {
      return res.status(503).json({
        success: false,
        code: 'SERVICE_UNAVAILABLE',
        message: 'Hệ thống đang tạm gián đoạn kết nối. Vui lòng thử lại sau.',
        clientMeta,
        authLatencyMs: Date.now() - startedAt,
      });
    }

    const cleanPin = pin.trim();
    const trimmedPin = cleanPin.toLowerCase();

    let targetDebtor: Debtor | undefined;
    let sourceTransactions: Transaction[] = [];
    let sourceParties: PartySplit[] = [];
    let sourceDebtorsMap: Array<{ id: string; name: string }> = [];
    let sourceSettings: AppSettings = DEFAULT_SETTINGS;

    const canUseWarmCache =
      !IS_VERCEL &&
      !fresh &&
      isSheetsDataLoaded &&
      inMemoryDb &&
      Date.now() - lastFullSyncAt < 1500;

    if (canUseWarmCache && inMemoryDb) {
      targetDebtor = inMemoryDb.debtors.find((d) => d.pin.trim().toLowerCase() === trimmedPin);
      sourceTransactions = inMemoryDb.transactions;
      sourceParties = inMemoryDb.parties || [];
      sourceDebtorsMap = inMemoryDb.debtors.map((d) => ({ id: d.id, name: d.name }));
      sourceSettings = inMemoryDb.settings || DEFAULT_SETTINGS;
    } else {
      try {
        const lookupRes = await lookupGuestInSheets(cleanPin, cfg.appsScriptUrl);
        isSheetsSettingsLoaded = true;
        lastSettingsSyncAt = Date.now();
        clearSheetsError();
        targetDebtor = lookupRes.debtor || undefined;
        sourceTransactions = lookupRes.transactions;
        sourceParties = lookupRes.parties;
        sourceDebtorsMap = lookupRes.debtorsMapSource;
        sourceSettings = lookupRes.settings;
      } catch (err: any) {
        recordSheetsError(err);
        return res.status(503).json({
          success: false,
          code: 'SERVICE_UNAVAILABLE',
          message: 'Hệ thống đang tạm gián đoạn kết nối. Vui lòng thử lại sau.',
          clientMeta,
          authLatencyMs: Date.now() - startedAt,
        });
      }
    }

    const authLatencyMs = Date.now() - startedAt;

    if (!targetDebtor) {
      recordRateLimitHit('guest_lookup', ipKey, 5 * 60 * 1000);
      let failedAuditLogId: string | undefined;
      if (!isSilent) {
        const maskedPin = cleanPin.length > 2 ? `${cleanPin.slice(0, 1)}***${cleanPin.slice(-1)}` : '***';
        const deviceDesc = typeof safeEnv.device === 'string' && safeEnv.device ? safeEnv.device : 'Web';
        const networkDesc = typeof safeEnv.networkInfo === 'string' && safeEnv.networkInfo ? safeEnv.networkInfo : 'Online';
        const recordedFail = await recordServerAuditLog(
          {
            id: typeof auditLogId === 'string' ? auditLogId : undefined,
            action: 'LOOKUP_FAILED',
            actor: 'Khách vãng lai',
            title: 'Khách tra cứu / đăng nhập sai mã',
            description: `Nhập mã không hợp lệ "${maskedPin}" (${cleanPin.length} ký tự) · IP: ${clientMeta.clientIp}${clientMeta.locationHint ? ` (${clientMeta.locationHint})` : ''} · Thiết bị: ${deviceDesc}.`,
            beforeState: 'Chưa xác thực',
            afterState: `Từ chối xem thông tin (Sai mã PIN · IP ${clientMeta.clientIp})`,
            changes: [
              { fieldLabel: 'Kết quả tra cứu', before: 'Chờ nhập mã', after: `Không khớp (${maskedPin}, ${cleanPin.length} ký tự)` },
              { fieldLabel: 'Địa chỉ IP', before: '-', after: clientMeta.clientIp },
              ...(clientMeta.locationHint ? [{ fieldLabel: 'Vị trí / Khu vực', before: '-', after: clientMeta.locationHint }] : []),
              { fieldLabel: 'Thiết bị & Mạng', before: '-', after: `${deviceDesc} · ${networkDesc}` },
              { fieldLabel: 'Độ trễ tra cứu', before: '-', after: `${authLatencyMs} ms` },
            ],
            metadata: {
              ...safeEnv,
              maskedInput: maskedPin,
              inputLength: cleanPin.length,
              clientIp: clientMeta.clientIp,
              ...(clientMeta.locationHint ? { locationHint: clientMeta.locationHint } : {}),
              authLatencyMs,
              ...(clientMeta.serverOrigin ? { serverOrigin: clientMeta.serverOrigin } : {}),
            },
          },
          { scriptUrl: cfg.appsScriptUrl, flushWaitMs: 2200 }
        );
        failedAuditLogId = recordedFail?.id;
      }

      return res.status(404).json({
        success: false,
        code: 'INVALID_CREDENTIALS',
        message: 'Mật khẩu (pass) không tồn tại hoặc không chính xác. Vui lòng liên hệ chủ sổ.',
        clientMeta,
        authLatencyMs,
        ...(failedAuditLogId ? { auditLogId: failedAuditLogId } : {}),
      });
    }

    resetRateLimit('guest_lookup', ipKey);

    const debtorTransactions = sourceTransactions
      .filter((tx) => tx.debtorId === targetDebtor!.id)
      .map((tx) => {
        if (tx.partyId || tx.category === 'PARTY_SPLIT') {
          const party = sourceParties.find((p) => p.id === tx.partyId);
          if (party) {
            const participantNames: string[] = [];
            if (party.includeMe) participantNames.push(sourceSettings.ownerName || 'Tôi (Chủ sổ)');
            (party.participantDebtorIds || []).forEach((id) => {
              const d = sourceDebtorsMap.find((deb) => deb.id === id);
              if (d && !participantNames.includes(d.name)) participantNames.push(d.name);
            });
            const payerName =
              party.payerType === 'ME'
                ? sourceSettings.ownerName || 'Tôi (Chủ sổ)'
                : sourceDebtorsMap.find((d) => d.id === party.payerDebtorId)?.name || 'Người này';

            return {
              ...tx,
              partyTotalAmount: tx.partyTotalAmount || party.totalAmount,
              partySplitAmount: tx.partySplitAmount || party.splitAmountPerPerson,
              partyTotalPeople: tx.partyTotalPeople || party.totalPeopleCount,
              partyParticipants:
                tx.partyParticipants && tx.partyParticipants.length > 0
                  ? tx.partyParticipants
                  : participantNames,
              partyPayerName: tx.partyPayerName || payerName,
              partyName: tx.partyName || party.name,
              partyIncludeMe: party.includeMe !== false,
              partyPayerType: party.payerType || tx.partyPayerType,
              customNote: tx.customNote || party.note,
              billImage: tx.billImage || party.billImage,
            };
          }
        }
        return tx;
      });

    let lookupAuditLogId: string | undefined;
    if (!isSilent) {
      let addTotal = 0;
      let subTotal = 0;
      let splitCount = 0;
      for (const tx of debtorTransactions) {
        if (tx.type === 'ADD') addTotal += Number(tx.amount) || 0;
        else if (tx.type === 'SUB') subTotal += Number(tx.amount) || 0;
        if (tx.partyId || tx.category === 'PARTY_SPLIT') splitCount++;
      }
      const balance = addTotal - subTotal;
      const balanceStr = formatServerVnd(balance);
      const settledStatus = balance <= 0 ? 'Đã tất toán (0đ)' : 'Còn dư nợ';
      const safePin = (targetDebtor.pin || cleanPin).trim();
      const sortedDates = debtorTransactions
        .map((t) => t.date || (t.createdAt ? t.createdAt.slice(0, 10) : ''))
        .filter(Boolean)
        .sort()
        .reverse();
      const latestTxDate = sortedDates[0] || undefined;
      const deviceDesc = typeof safeEnv.device === 'string' && safeEnv.device ? safeEnv.device : 'Web';
      const appModeDesc = typeof safeEnv.appMode === 'string' && safeEnv.appMode ? ` (${safeEnv.appMode})` : '';

      const recordedLookup = await recordServerAuditLog(
        {
          id: typeof auditLogId === 'string' ? auditLogId : undefined,
          action: 'GUEST_LOOKUP',
          actor: `Khách: ${targetDebtor.name}`,
          title: `Khách tra cứu sổ nợ: ${targetDebtor.name}`,
          description: `Khách "${targetDebtor.name}" đã tra cứu bảng đối soát (PIN: ${safePin}, Nguồn: Cloud Server). IP: ${clientMeta.clientIp}${clientMeta.locationHint ? ` (${clientMeta.locationHint})` : ''} · Thiết bị: ${deviceDesc}. Dư nợ hiện tại: ${balanceStr} qua ${debtorTransactions.length} giao dịch (Tổng vay ${formatServerVnd(addTotal)}, đã trả ${formatServerVnd(subTotal)}).`,
          debtorId: targetDebtor.id,
          debtorName: targetDebtor.name,
          amount: balance,
          beforeState: 'Trạng thái khách: Chưa đăng nhập tra cứu',
          afterState: `Đã xác thực mã PIN: ${safePin} (Cloud Server) · IP ${clientMeta.clientIp}${clientMeta.locationHint ? ` (${clientMeta.locationHint})` : ''} · Đối soát số dư ${balanceStr} (${debtorTransactions.length} giao dịch)`,
          changes: [
            { fieldLabel: 'Mã PIN tra cứu', before: 'Chưa nhập', after: `Khớp PIN (${safePin})` },
            { fieldLabel: 'Nguồn dữ liệu', before: '-', after: 'Cloud Server' },
            { fieldLabel: 'Địa chỉ IP', before: '-', after: clientMeta.clientIp },
            ...(clientMeta.locationHint ? [{ fieldLabel: 'Vị trí / Khu vực', before: '-', after: clientMeta.locationHint }] : []),
            { fieldLabel: 'Thiết bị & Trình duyệt', before: '-', after: `${deviceDesc}${appModeDesc}` },
            ...(typeof safeEnv.networkInfo === 'string' && safeEnv.networkInfo ? [{ fieldLabel: 'Kết nối mạng', before: '-', after: safeEnv.networkInfo }] : []),
            { fieldLabel: 'Độ trễ tra cứu', before: '-', after: `${authLatencyMs} ms` },
            { fieldLabel: 'Dư nợ đối soát', before: 'Ẩn', after: `${balanceStr} (${debtorTransactions.length} GD · Gồm ${splitCount} bill nhóm)` },
            { fieldLabel: 'Tổng nợ / Đã trả', before: '-', after: `Nợ ${formatServerVnd(addTotal)} · Đã trả ${formatServerVnd(subTotal)} · ${settledStatus}` },
          ],
          metadata: {
            ...safeEnv,
            pin: safePin,
            source: 'Cloud Server',
            balance,
            totalAdd: addTotal,
            totalSub: subTotal,
            txCount: debtorTransactions.length,
            splitCount,
            settledStatus,
            ...(latestTxDate ? { latestTxDate } : {}),
            clientIp: clientMeta.clientIp,
            ...(clientMeta.locationHint ? { locationHint: clientMeta.locationHint } : {}),
            authLatencyMs,
            ...(clientMeta.serverOrigin ? { serverOrigin: clientMeta.serverOrigin } : {}),
            lookupTime: new Date().toISOString(),
          },
        },
        { scriptUrl: cfg.appsScriptUrl, flushWaitMs: 2500 }
      );
      lookupAuditLogId = recordedLookup?.id;
    }

    return res.json({
      success: true,
      clientMeta,
      authLatencyMs,
      ...(lookupAuditLogId ? { auditLogId: lookupAuditLogId } : {}),
      debtor: {
        id: targetDebtor.id,
        name: targetDebtor.name,
        phone: targetDebtor.phone,
        pin: targetDebtor.pin,
        note: targetDebtor.note,
      },
      transactions: debtorTransactions,
      settings: {
        ownerName: sourceSettings.ownerName,
        ownerPhone: sourceSettings.ownerPhone || '',
        bankId: sourceSettings.bankId,
        bankName: sourceSettings.bankName,
        accountNumber: sourceSettings.accountNumber,
        accountName: sourceSettings.accountName,
        defaultMemoPrefix: sourceSettings.defaultMemoPrefix,
        appTitle: sourceSettings.appTitle,
        appSubtitle: sourceSettings.appSubtitle,
        guestAnnouncement: sourceSettings.guestAnnouncement,
        settledThankYouNote: sourceSettings.settledThankYouNote,
        defaultQrMode: sourceSettings.defaultQrMode || 'MANUAL_AMOUNT',
        vietQrTemplate: sourceSettings.vietQrTemplate || 'compact2',
        lookupInstructionText: sourceSettings.lookupInstructionText,
        themeColor: sourceSettings.themeColor,
        currencySuffix: sourceSettings.currencySuffix,
      },
    });
  } catch (err: any) {
    recordSheetsError(err);
    return res.status(503).json({
      success: false,
      code: 'SERVICE_UNAVAILABLE',
      message: 'Hệ thống đang tạm gián đoạn kết nối. Vui lòng thử lại sau.',
    });
  }
});

app.post('/api/guest/report-payment', async (req, res) => {
  const clientMeta = extractRequestClientInfo(req);
  try {
    const reqUrl = resolveRequestScriptUrl(req);
    const { pin, amount, note, billImage, auditLogId, clientEnv } = req.body || {};
    const safeEnv = clientEnv && typeof clientEnv === 'object' ? clientEnv : {};
    const trimmedPin = typeof pin === 'string' ? pin.trim() : String(pin || '').trim();
    const rawAmount = Number(amount);
    if (
      !trimmedPin ||
      !Number.isFinite(rawAmount) ||
      rawAmount <= 0 ||
      rawAmount > 10_000_000_000
    ) {
      return res.status(400).json({
        success: false,
        message: 'Số tiền thanh toán hoặc mã tra cứu không hợp lệ (số tiền phải lớn hơn 0)',
      });
    }

    const numericAmount = Math.round(rawAmount);
    const processedBillImage = billImage
      ? await processAndOffloadBillImage(billImage, undefined, reqUrl)
      : undefined;

    const newTx: Transaction = {
      id: `tx-report-${Date.now()}`,
      debtorId: '',
      type: 'SUB',
      amount: numericAmount,
      date: new Date().toISOString().split('T')[0],
      note: note ? String(note).trim() : 'Chuyển khoản thanh toán',
      category: 'PAYMENT_SETTLED',
      ...(processedBillImage ? { billImage: processedBillImage } : {}),
      createdAt: new Date().toISOString(),
    };

    const result = await withSheetsWriteLock(async () => {
      const resData = await guestReportPaymentToSheets(trimmedPin, newTx, reqUrl);
      if (isSheetsDataLoaded && inMemoryDb) {
        inMemoryDb.transactions = [
          resData.transaction,
          ...inMemoryDb.transactions.filter((t) => t.id !== resData.transaction.id),
        ];
        lastFullSyncAt = Date.now();
      }
      return resData;
    });

    const targetDebtorId = result.transaction?.debtorId || undefined;
    broadcastSyncEvent('transactions', targetDebtorId);
    const matchedDebtor = inMemoryDb?.debtors?.find(
      (d) => (targetDebtorId && d.id === targetDebtorId) || d.pin.trim().toLowerCase() === trimmedPin.toLowerCase()
    );
    const debtorName = matchedDebtor?.name || 'Khách';
    const postTxs = (result.transactions || []).filter((t) => !targetDebtorId || t.debtorId === targetDebtorId);
    let postBalance = 0;
    for (const t of postTxs) {
      postBalance += t.type === 'ADD' ? Number(t.amount) || 0 : -(Number(t.amount) || 0);
    }
    const prevBalance = postBalance + numericAmount;
    const noteText = note ? String(note).trim() : '';

    const recordedReport = await recordServerAuditLog(
      {
        id: typeof auditLogId === 'string' ? auditLogId : undefined,
        action: 'GUEST_REPORT',
        actor: `Khách: ${debtorName}`,
        title: `Khách báo chuyển khoản: ${debtorName}`,
        description: `Khách "${debtorName}" vừa báo đã chuyển khoản ${formatServerVnd(numericAmount)} (PIN: ${trimmedPin})${noteText ? ` · Nội dung: "${noteText}"` : ''}${processedBillImage ? ' · Có đính kèm ảnh biên lai' : ''}. Dư nợ: ${formatServerVnd(prevBalance)} → ${formatServerVnd(postBalance)}.`,
        debtorId: targetDebtorId || matchedDebtor?.id,
        debtorName,
        amount: numericAmount,
        beforeState: `Dư nợ trước báo CK: ${formatServerVnd(prevBalance)}`,
        afterState: `Đã báo CK ${formatServerVnd(numericAmount)} · Dư nợ còn lại: ${formatServerVnd(postBalance)}`,
        changes: [
          { fieldLabel: 'Số tiền báo CK', before: '0 VNĐ', after: formatServerVnd(numericAmount) },
          { fieldLabel: 'Dư nợ dự kiến', before: formatServerVnd(prevBalance), after: formatServerVnd(postBalance) },
          { fieldLabel: 'Ghi chú giao dịch', before: '(Trống)', after: noteText || 'Chuyển khoản thanh toán' },
          { fieldLabel: 'Ảnh biên lai', before: 'Chưa có', after: processedBillImage ? 'Có đính kèm ảnh biên lai CK' : 'Không có ảnh' },
        ],
        metadata: {
          ...safeEnv,
          pin: trimmedPin,
          amount: numericAmount,
          note: noteText,
          prevBalance,
          projectedBalance: postBalance,
          hasBillImage: Boolean(processedBillImage),
          clientIp: clientMeta.clientIp,
          ...(clientMeta.locationHint ? { locationHint: clientMeta.locationHint } : {}),
        },
      },
      { scriptUrl: resolveLogScriptUrl(reqUrl), flushWaitMs: 2500 }
    );

    return res.json({
      success: true,
      transaction: result.transaction,
      transactions: result.transactions,
      ...(recordedReport?.id ? { auditLogId: recordedReport.id } : {}),
    });
  } catch (err: any) {
    recordSheetsError(err);
    return res.status(503).json({
      success: false,
      code: 'SERVICE_UNAVAILABLE',
      message: 'Hệ thống đang tạm gián đoạn kết nối. Vui lòng thử lại sau.',
    });
  }
});

// --- DYNAMIC PWA WEB MANIFEST ---
app.get(['/site.webmanifest', '/manifest.webmanifest'], async (req, res) => {
  try {
    await ensureSheetsSettingsSync(false, resolveRequestScriptUrl(req));
    const db = getDatabase();
    const rawTitle = db.settings?.appTitle?.trim();
    const appTitle = rawTitle && rawTitle.length > 0 ? rawTitle : 'Sổ Ghi Nợ';
    const appSubtitle = db.settings?.appSubtitle?.trim() || 'Ứng dụng quản lý tài chính, chia tiền và sao kê';
    const shortName = appTitle.length <= 14 ? appTitle : appTitle.slice(0, 14);

    const dynamicManifest = {
      id: '/',
      name: appTitle,
      short_name: shortName,
      description: appSubtitle,
      start_url: '/',
      scope: '/',
      display: 'standalone',
      orientation: 'portrait',
      background_color: '#f8fafc',
      theme_color: '#059669',
      icons: [
        { src: '/pwa-192x192.png', sizes: '192x192', type: 'image/png', purpose: 'any' },
        { src: '/pwa-512x512.png', sizes: '512x512', type: 'image/png', purpose: 'any' },
        { src: '/pwa-maskable-512x512.png', sizes: '512x512', type: 'image/png', purpose: 'maskable' },
        { src: '/favicon.svg', sizes: 'any', type: 'image/svg+xml' },
      ],
    };

    res.setHeader('Content-Type', 'application/manifest+json; charset=utf-8');
    res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');
    res.json(dynamicManifest);
  } catch {
    res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');
    res.sendFile(path.resolve('./public/site.webmanifest'));
  }
});

app.use((err: any, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
  console.error('Express API error:', err?.message || err);
  if (res.headersSent) return;
  const status =
    typeof err?.status === 'number' && err.status >= 400 && err.status < 600
      ? err.status
      : 500;
  return res.status(status).json({
    success: false,
    code: 'SERVICE_UNAVAILABLE',
    message: 'Hệ thống đang gặp sự cố tạm thời. Vui lòng thử lại sau.',
  });
});

// --- VITE MIDDLEWARE / STATIC ASSETS & LISTEN ---
async function startStandaloneServer() {
  if (IS_VERCEL) return;
  if (process.env.NODE_ENV !== 'production') {
    const viteModuleName = 'vite';
    const { createServer: createViteServer } = await import(/* @vite-ignore */ viteModuleName);
    const vite = await createViteServer({
      server: { middlewareMode: true, hmr: false, ws: false },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    const distPath = path.join(process.cwd(), 'dist');
    app.use(
      express.static(distPath, {
        setHeaders: (res, filePath) => {
          const normalized = filePath.replace(/\\/g, '/');
          if (
            normalized.endsWith('/index.html') ||
            normalized.endsWith('/sw.js') ||
            normalized.endsWith('/registerSW.js') ||
            normalized.endsWith('/site.webmanifest') ||
            normalized.endsWith('/manifest.webmanifest') ||
            /\/workbox-[^/]+\.js$/.test(normalized)
          ) {
            res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');
            res.setHeader('Pragma', 'no-cache');
            res.setHeader('Expires', '0');
          } else if (normalized.includes('/assets/')) {
            res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
          }
        },
      })
    );
    app.get('*', (_req, res) => {
      res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');
      res.setHeader('Pragma', 'no-cache');
      res.setHeader('Expires', '0');
      res.sendFile(path.join(distPath, 'index.html'));
    });
  }

  app.listen(PORT, HOST, () => {
    console.log(`Server running on http://${HOST}:${PORT}`);
  });
}

if (!IS_VERCEL) {
  startStandaloneServer();
}

export default app;
export { app };
