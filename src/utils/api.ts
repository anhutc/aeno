/**
 * ============================================================================
 * GHI CHÚ CHỈNH SỬA / CHANGELOG:
 * - Xóa số điện thoại người nợ: Khi lưu thông tin người nợ (apiSaveDebtor), không
 *   còn lưu trường phone.
 * - Thay đổi cơ chế xác thực chủ sổ: Bắt buộc nhập lại mật khẩu quản lý mỗi khi tải lại trang.
 * ============================================================================
 */

import { Debtor, Transaction, PartySplit, AppSettings, AuditLog, AuditChangeDetail } from '../types';
import {
  INITIAL_DEBTORS,
  INITIAL_TRANSACTIONS,
  INITIAL_PARTIES,
} from '../data/mockData';
import {
  loadDebtors,
  loadTransactions,
  loadParties,
  loadSettings,
  saveDebtors,
  saveTransactions,
  saveParties,
  saveSettings,
  markSampleDataCleared,
  getDeletedTxIds,
  markTxDeleted,
  unmarkTxDeleted,
  getDeletedDebtorIds,
  markDebtorDeleted,
  unmarkDebtorDeleted,
  getDeletedPartyIds,
  markPartyDeleted,
  unmarkPartyDeleted,
  recordAuditLog,
  loadAuditLogs,
  saveAuditLogs,
  clearAuditLogs,
  mergeRemoteAuditLogs,
  clearMemorySettings,
  getAuditEnvironmentContext,
} from './storage';
import { publishLocalSyncSignal } from './realtimeSync';

// In-memory ONLY storage for active owner token & connection URL (never persisted to localStorage)
let memoryOwnerToken: string | null = null;
let memoryAppsScriptUrl: string | null = null;

export function setMemoryAppsScriptUrl(url?: string | null): void {
  const clean = (url || '').trim();
  memoryAppsScriptUrl = clean.startsWith('https://script.google.com/') ? clean : null;
}

export function getSheetsHeaders(): Record<string, string> {
  if (!memoryOwnerToken || !memoryAppsScriptUrl) {
    return {};
  }
  return { 'x-apps-script-url': memoryAppsScriptUrl };
}

function sanitizeClientError(raw: unknown, fallback = 'Hệ thống đang tạm gián đoạn kết nối. Vui lòng thử lại sau.'): string {
  const str = String(raw || '').trim();
  if (!str) return fallback;
  const cleaned = str
    .replace(/https?:\/\/[^\s)"'<>]+/gi, '')
    .replace(/script\.google\.com[^\s)"'<>]*/gi, '')
    .replace(/docs\.google\.com[^\s)"'<>]*/gi, '')
    .replace(/\(\s*HTTP\s*\d{3}\s*\)/gi, '')
    .replace(/\bHTTP\s*\d{3}\b/gi, '')
    .trim();
  const lower = cleaned.toLowerCase();
  if (
    !cleaned ||
    lower.includes('failed to fetch') ||
    lower.includes('networkerror') ||
    lower.includes('load failed') ||
    lower.includes('aborted') ||
    lower.includes('google sheets') ||
    lower.includes('apps script') ||
    lower.includes('vercel')
  ) {
    return fallback;
  }
  return cleaned;
}

async function parseApiJsonSafely(res: Response): Promise<{
  data: any | null;
  errorMessage: string;
}> {
  let rawText = '';
  try {
    rawText = await res.text();
  } catch {
    return {
      data: null,
      errorMessage: 'Hệ thống đang tạm gián đoạn kết nối. Vui lòng thử lại sau.',
    };
  }

  try {
    const parsed = JSON.parse(rawText);
    if (parsed && typeof parsed === 'object') {
      return { data: parsed, errorMessage: '' };
    }
  } catch {
    // non-JSON response (e.g. HTML 404/500/504 from proxy/Vercel or SPA fallback)
  }

  if (res.status === 413) {
    return {
      data: null,
      errorMessage: 'Dữ liệu gửi lên vượt quá giới hạn dung lượng cho phép.',
    };
  }
  if (res.status === 401) {
    return {
      data: null,
      errorMessage: 'Phiên xác thực đã hết hạn hoặc không hợp lệ. Vui lòng đăng nhập lại.',
    };
  }
  if (res.status === 504 || res.status >= 500 || res.status === 404) {
    return {
      data: null,
      errorMessage: 'Hệ thống đang tạm gián đoạn kết nối. Vui lòng thử lại sau.',
    };
  }
  return {
    data: null,
    errorMessage: 'Không thể xử lý phản hồi từ hệ thống. Vui lòng thử lại sau.',
  };
}

async function pingAppsScriptDirect(appsScriptUrl: string): Promise<{
  success: boolean;
  latencyMs: number;
  version: number;
  supportsFullDb: boolean;
  supportsLogSync: boolean;
  supportsDriveUpload: boolean;
  needsUpgrade: boolean;
  message?: string;
  error?: string;
}> {
  const cleanUrl = (appsScriptUrl || '').trim();
  const t0 = Date.now();
  if (!cleanUrl.startsWith('https://script.google.com/')) {
    return {
      success: false,
      latencyMs: 0,
      version: 0,
      supportsFullDb: false,
      supportsLogSync: false,
      supportsDriveUpload: false,
      needsUpgrade: false,
      error: 'URL Google Apps Script phải bắt đầu bằng https://script.google.com/macros/s/...',
    };
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 15000);
  try {
    const sep = cleanUrl.includes('?') ? '&' : '?';
    const res = await fetch(`${cleanUrl}${sep}action=PING`, {
      method: 'GET',
      redirect: 'follow',
      cache: 'no-store',
      signal: controller.signal,
    });
    const text = await res.text();
    let json: any = null;
    try {
      json = JSON.parse(text);
    } catch {
      if (text.includes('accounts.google.com') || text.includes('Sign in')) {
        return {
          success: false,
          latencyMs: Date.now() - t0,
          version: 0,
          supportsFullDb: false,
          supportsLogSync: false,
          supportsDriveUpload: false,
          needsUpgrade: false,
          error: 'Google Apps Script đang yêu cầu đăng nhập. Vui lòng chọn quyền truy cập "Bất kỳ ai (Anyone)" khi Triển khai (Deploy).',
        };
      }
      return {
        success: false,
        latencyMs: Date.now() - t0,
        version: 0,
        supportsFullDb: false,
        supportsLogSync: false,
        supportsDriveUpload: false,
        needsUpgrade: false,
        error: `Google Apps Script trả về dữ liệu không hợp lệ (HTTP ${res.status}). Hãy kiểm tra lại URL Web App (/exec).`,
      };
    }

    if (!res.ok || json?.success === false) {
      return {
        success: false,
        latencyMs: Date.now() - t0,
        version: 0,
        supportsFullDb: false,
        supportsLogSync: false,
        supportsDriveUpload: false,
        needsUpgrade: false,
        error: json?.error || json?.message || `Lỗi phản hồi từ Google Apps Script (HTTP ${res.status})`,
      };
    }

    const version = Number(json.version || (json.supportsFullDb ? 3 : json.supportsLogSync ? 2 : 1));
    const supportsFullDb = Boolean(json.supportsFullDb || version >= 3);
    return {
      success: true,
      latencyMs: Date.now() - t0,
      version,
      supportsFullDb,
      supportsLogSync: Boolean(json.supportsLogSync || version >= 2),
      supportsDriveUpload: Boolean(json.supportsDriveUpload || version >= 3),
      needsUpgrade: !supportsFullDb,
      message: json.message || 'Kết nối Google Sheets thành công!',
    };
  } catch (err: any) {
    return {
      success: false,
      latencyMs: Date.now() - t0,
      version: 0,
      supportsFullDb: false,
      supportsLogSync: false,
      supportsDriveUpload: false,
      needsUpgrade: false,
      error: err?.name === 'AbortError'
        ? 'Hết thời gian chờ kết nối Google Apps Script (Timeout).'
        : err?.message || 'Không thể kết nối trực tiếp tới Google Apps Script.',
    };
  } finally {
    clearTimeout(timer);
  }
}

const OWNER_TOKEN_KEY = 'debt_app_owner_token';

// Xóa sạch token tồn dư cũ trong sessionStorage/localStorage khi khởi tạo
try {
  if (typeof window !== 'undefined') {
    window.sessionStorage?.removeItem(OWNER_TOKEN_KEY);
    window.localStorage?.removeItem(OWNER_TOKEN_KEY);
    // Lắng nghe sự kiện trước khi reload/đóng tab để xóa token & URL bộ nhớ
    window.addEventListener('beforeunload', () => {
      memoryOwnerToken = null;
      memoryAppsScriptUrl = null;
    });
  }
} catch {
  // ignore
}

export function getStoredOwnerToken(): string | null {
  // Chỉ lấy từ bộ nhớ RAM trong phiên hiện tại, reload trang sẽ trả về null
  return memoryOwnerToken;
}

export function setStoredOwnerToken(token: string): void {
  // Chỉ lưu vào biến bộ nhớ tạm thời, tuyệt đối không lưu vào sessionStorage/localStorage
  memoryOwnerToken = token;
}

export function removeStoredOwnerToken(): void {
  memoryOwnerToken = null;
  memoryAppsScriptUrl = null;
  clearMemorySettings();
  try {
    if (typeof window !== 'undefined') {
      window.sessionStorage?.removeItem(OWNER_TOKEN_KEY);
      window.localStorage?.removeItem(OWNER_TOKEN_KEY);
    }
  } catch {
    // ignore
  }
}

function fmtMoney(amount: number): string {
  return `${new Intl.NumberFormat('vi-VN').format(amount || 0)} VNĐ`;
}

function getDebtorAuditStats(debtorId: string, txs: Transaction[]) {
  const list = txs.filter((t) => t.debtorId === debtorId);
  let addTotal = 0;
  let subTotal = 0;
  let splitCount = 0;
  list.forEach((t) => {
    if (t.type === 'ADD') addTotal += t.amount;
    else subTotal += t.amount;
    if (t.partyId || t.category === 'PARTY_SPLIT') splitCount++;
  });
  return {
    balance: addTotal - subTotal,
    txCount: list.length,
    addTotal,
    subTotal,
    splitCount,
  };
}

function getTxCategoryLabel(tx: Partial<Transaction>): string {
  if (tx.category === 'PARTY_SPLIT' || tx.partyId) {
    return tx.partyName ? `Chia bill nhóm (${tx.partyName})` : 'Chia bill nhóm';
  }
  if (tx.category === 'PAYMENT_SETTLED') return 'Tất toán sạch nợ';
  if (tx.category === 'SELF_REPORTED') return 'Khách tự báo CK';
  return 'Giao dịch lẻ';
}

function maskSecret(val?: string): string {
  const clean = (val || '').trim();
  if (!clean) return '(Trống)';
  return `****** (${clean.length} ký tự)`;
}

function getAuthHeaders(): Record<string, string> {
  const token = getStoredOwnerToken();
  return {
    'Content-Type': 'application/json',
    ...getSheetsHeaders(),
    ...(token ? { Authorization: `Bearer ${token}`, 'x-owner-token': token } : {}),
  };
}

export type CloudErrorCode =
  | 'SHEETS_NOT_CONFIGURED'
  | 'SHEETS_LEGACY_SCRIPT'
  | 'SHEETS_UNAVAILABLE'
  | 'INVALID_CREDENTIALS'
  | 'RATE_LIMITED';

export interface LoginClientMeta {
  clientIp?: string;
  locationHint?: string;
  acceptLanguage?: string;
  platformHint?: string;
  serverOrigin?: string;
  serverTime?: string;
}

export interface OwnerPrefetchedData {
  debtors: Debtor[];
  transactions: Transaction[];
  parties: PartySplit[];
  settings: AppSettings;
}

function sortTransactionsForUi(list: Transaction[]): Transaction[] {
  return [...list].sort(
    (a, b) => new Date(b.date || b.createdAt).getTime() - new Date(a.date || a.createdAt).getTime()
  );
}

function sortPartiesForUi(list: PartySplit[]): PartySplit[] {
  return [...list].sort((a, b) => {
    const dateA = a.date || (a.createdAt ? a.createdAt.slice(0, 10) : '');
    const dateB = b.date || (b.createdAt ? b.createdAt.slice(0, 10) : '');
    if (dateB !== dateA) return dateB.localeCompare(dateA);
    const timeA = a.createdAt ? new Date(a.createdAt).getTime() : 0;
    const timeB = b.createdAt ? new Date(b.createdAt).getTime() : 0;
    if (timeB !== timeA) return timeB - timeA;
    return (b.id || '').localeCompare(a.id || '');
  });
}

export async function loginOwner(
  password: string,
  methodHint?: 'PASSWORD' | 'FACE_ID'
): Promise<{
  success: boolean;
  errorCode?: CloudErrorCode;
  needsScriptUpgrade?: boolean;
  message?: string;
  clientMeta?: LoginClientMeta;
  authLatencyMs?: number;
  ownerData?: OwnerPrefetchedData;
}> {
  const cleanPass = (password || '').trim();
  if (!cleanPass) {
    return { success: false, message: 'Vui lòng nhập mật khẩu quản lý' };
  }

  const clientAuditLogId = `log-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
  const clientEnv = getAuditEnvironmentContext();

  const recordOwnerLoginSuccess = (
    authChannel: string,
    usedMethod: string,
    extra?: {
      clientMeta?: LoginClientMeta;
      authLatencyMs?: number;
      loginStats?: { debtorsCount?: number; transactionsCount?: number; partiesCount?: number };
      auditLogId?: string;
      skipRemoteSync?: boolean;
    }
  ) => {
    try {
      const currentSettings = loadSettings();
      const env = clientEnv;
      const dCount = extra?.loginStats?.debtorsCount ?? loadDebtors().length;
      const tCount = extra?.loginStats?.transactionsCount ?? loadTransactions().length;
      const pCount = extra?.loginStats?.partiesCount ?? loadParties().length;
      const ipStr = extra?.clientMeta?.clientIp || 'Không xác định';
      const locStr = extra?.clientMeta?.locationHint || '';
      const latencyStr = typeof extra?.authLatencyMs === 'number' ? `${extra.authLatencyMs} ms` : undefined;

      recordAuditLog(
        {
          action: methodHint === 'FACE_ID' ? 'BIOMETRIC_AUTH' : 'LOGIN_SUCCESS',
          actor: `Chủ Sổ (${currentSettings.ownerName || 'Admin'})`,
          title: methodHint === 'FACE_ID' ? 'Đăng nhập quản trị bằng FaceID / Vân tay' : 'Đăng nhập quản trị thành công',
          description: `Chủ sổ "${currentSettings.ownerName || 'Admin'}" xác thực thành công qua ${usedMethod} (${authChannel}). IP: ${ipStr}${locStr ? ` (${locStr})` : ''} · Thiết bị: ${env.device || 'Web'}${env.appMode ? ` (${env.appMode})` : ''}. Quy mô sổ: ${dCount} người nợ, ${tCount} giao dịch, ${pCount} cuộc chia bill.`,
          beforeState: 'Chưa đăng nhập (Phiên khóa)',
          afterState: `Đã mở khóa phiên quản trị qua ${usedMethod} · IP ${ipStr}${locStr ? ` (${locStr})` : ''}`,
          changes: [
            { fieldLabel: 'Phương thức xác thực', before: 'Chưa xác thực', after: usedMethod },
            { fieldLabel: 'Kênh kiểm tra', before: '-', after: authChannel },
            { fieldLabel: 'Địa chỉ IP', before: '-', after: ipStr },
            ...(locStr ? [{ fieldLabel: 'Vị trí / Khu vực', before: '-', after: locStr }] : []),
            { fieldLabel: 'Thiết bị & Trình duyệt', before: '-', after: `${env.device || 'Không rõ'} (${env.appMode || 'Web'})` },
            ...(env.timezone ? [{ fieldLabel: 'Múi giờ & Màn hình', before: '-', after: `${env.timezone}${env.screenResolution ? ` · ${env.screenResolution}` : ''}` }] : []),
            ...(env.networkInfo ? [{ fieldLabel: 'Kết nối mạng', before: '-', after: env.networkInfo }] : []),
            ...(latencyStr ? [{ fieldLabel: 'Độ trễ xác thực', before: '-', after: latencyStr }] : []),
            { fieldLabel: 'Quy mô dữ liệu sổ', before: '-', after: `${dCount} người nợ · ${tCount} GD · ${pCount} cuộc vui` },
          ],
          metadata: {
            authChannel,
            loginMethod: usedMethod,
            ownerName: currentSettings.ownerName || 'Chủ Sổ',
            debtorsCount: dCount,
            transactionsCount: tCount,
            partiesCount: pCount,
            clientIp: ipStr,
            ...(locStr ? { locationHint: locStr } : {}),
            ...(typeof extra?.authLatencyMs === 'number' ? { authLatencyMs: extra.authLatencyMs } : {}),
            ...(extra?.clientMeta?.serverOrigin ? { serverOrigin: extra.clientMeta.serverOrigin } : {}),
            ...(extra?.clientMeta?.serverTime ? { serverTime: extra.clientMeta.serverTime } : {}),
          },
        },
        {
          ...(extra?.auditLogId ? { id: extra.auditLogId } : {}),
          skipRemoteSync: Boolean(extra?.skipRemoteSync),
        }
      );
    } catch (err) {
      console.warn('Login success log notice:', err);
    }
  };

  let cloudErrorCode: CloudErrorCode | undefined;
  let cloudErrorMessage: string | undefined;
  let needsScriptUpgrade = false;
  let serverResponded = false;
  let serverClientMeta: LoginClientMeta | undefined;
  let serverLatencyMs: number | undefined;

  // 1. Try server-side authentication (never send x-apps-script-url unauthenticated)
  try {
    const res = await fetch('/api/auth/login', {
      method: 'POST',
      cache: 'no-store',
      headers: {
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        password: cleanPass,
        ...(methodHint ? { methodHint } : {}),
        auditLogId: clientAuditLogId,
        clientEnv,
      }),
    });
    const contentType = res.headers.get('content-type') || '';
    if (contentType.includes('application/json')) {
      serverResponded = true;
      const data = await res.json();
      serverClientMeta = data.clientMeta;
      serverLatencyMs = typeof data.authLatencyMs === 'number' ? data.authLatencyMs : undefined;

      if (res.ok && data.success && data.token) {
        setStoredOwnerToken(data.token);
        const prevLocal = loadSettings();
        const mergedSettings = data.settings
          ? {
              ...prevLocal,
              ...data.settings,
            }
          : prevLocal;
        if (data.settings) {
          if (data.settings.googleAppsScriptUrl) {
            setMemoryAppsScriptUrl(data.settings.googleAppsScriptUrl);
          }
          saveSettings(mergedSettings);
        }

        let ownerData: OwnerPrefetchedData | undefined;
        if (data.sheetsDataLoaded && Array.isArray(data.debtors)) {
          const finalDebtors: Debtor[] = data.debtors;
          const finalTransactions = sortTransactionsForUi(
            Array.isArray(data.transactions) ? data.transactions : []
          );
          const finalParties = sortPartiesForUi(
            Array.isArray(data.parties) ? data.parties : []
          );
          saveDebtors(finalDebtors);
          saveTransactions(finalTransactions);
          saveParties(finalParties);
          ownerData = {
            debtors: finalDebtors,
            transactions: finalTransactions,
            parties: finalParties,
            settings: mergedSettings,
          };
        }

        const methodLabel =
          methodHint === 'FACE_ID'
            ? 'FaceID / Sinh trắc học'
            : data.matchedBy || 'Mật khẩu quản trị';
        recordOwnerLoginSuccess('Cloud Server', methodLabel, {
          clientMeta: serverClientMeta,
          authLatencyMs: serverLatencyMs,
          loginStats: data.loginStats,
          auditLogId: typeof data.auditLogId === 'string' ? data.auditLogId : clientAuditLogId,
          skipRemoteSync: Boolean(data.auditLogId),
        });
        return {
          success: true,
          clientMeta: serverClientMeta,
          authLatencyMs: serverLatencyMs,
          ...(ownerData ? { ownerData } : {}),
        };
      }
      if (res.status === 429 || data.code === 'RATE_LIMITED') {
        return {
          success: false,
          errorCode: 'RATE_LIMITED',
          message:
            data.message ||
            'Bạn đã thử sai quá nhiều lần. Vui lòng đợi ít phút rồi thử lại.',
          clientMeta: serverClientMeta,
          authLatencyMs: serverLatencyMs,
        };
      }
      if (
        data.code === 'SERVICE_UNAVAILABLE' ||
        data.code === 'SHEETS_NOT_CONFIGURED' ||
        data.code === 'SHEETS_LEGACY_SCRIPT' ||
        data.code === 'SHEETS_UNAVAILABLE'
      ) {
        cloudErrorCode = 'SHEETS_UNAVAILABLE';
        cloudErrorMessage = 'Hệ thống đang tạm gián đoạn kết nối. Vui lòng thử lại sau.';
        needsScriptUpgrade = false;
      } else if (res.status === 401) {
        return {
          success: false,
          errorCode: 'INVALID_CREDENTIALS',
          message: data.message || 'Mật khẩu quản trị không chính xác',
          clientMeta: serverClientMeta,
          authLatencyMs: serverLatencyMs,
        };
      }
    } else if (res.status >= 500) {
      serverResponded = true;
      cloudErrorCode = 'SHEETS_UNAVAILABLE';
      cloudErrorMessage = 'Hệ thống đang tạm gián đoạn kết nối. Vui lòng thử lại sau.';
    }
  } catch {
    // network error -> allow cached offline check below
  }

  if (cloudErrorCode) {
    return {
      success: false,
      errorCode: cloudErrorCode,
      needsScriptUpgrade,
      message: cloudErrorMessage || 'Hệ thống đang tạm gián đoạn kết nối. Vui lòng thử lại sau.',
      clientMeta: serverClientMeta,
      authLatencyMs: serverLatencyMs,
    };
  }

  // 2. Local offline fallback ONLY when server is unreachable due to network offline
  if (!serverResponded) {
    const settings = loadSettings();
    const hasLocalSessionData = Boolean(settings.isInitialized || loadDebtors().length > 0);
    if (hasLocalSessionData) {
      const localOwnerPass = (settings.ownerPassword || '').trim();
      if (
        (localOwnerPass && cleanPass === localOwnerPass) ||
        ((!localOwnerPass || localOwnerPass === '123456') && cleanPass === '123456')
      ) {
        setStoredOwnerToken('local-owner-session');
        const methodLabel =
          methodHint === 'FACE_ID'
            ? 'FaceID / Sinh trắc học'
            : 'Mật khẩu quản trị';
        recordOwnerLoginSuccess('Bộ nhớ cục bộ (Offline)', methodLabel);
        return {
          success: true,
          ownerData: {
            debtors: loadDebtors(),
            transactions: sortTransactionsForUi(loadTransactions()),
            parties: sortPartiesForUi(loadParties()),
            settings,
          },
        };
      }
    }
  }

  return {
    success: false,
    errorCode: 'INVALID_CREDENTIALS',
    message: 'Mật khẩu quản trị không chính xác',
    clientMeta: serverClientMeta,
    authLatencyMs: serverLatencyMs,
  };
}

let _inFlightMutationCount = 0;
let _mutationSeq = 0;
let _lastMutationAt = 0;

export function beginClientMutation(): void {
  _inFlightMutationCount++;
  _mutationSeq++;
  _lastMutationAt = Date.now();
}

export function endClientMutation(): void {
  _inFlightMutationCount = Math.max(0, _inFlightMutationCount - 1);
  _mutationSeq++;
  _lastMutationAt = Date.now();
  if (_inFlightMutationCount === 0) {
    publishLocalSyncSignal('all');
  }
}

export function hasInFlightMutation(): boolean {
  return _inFlightMutationCount > 0;
}

export function getClientMutationSeq(): number {
  return _mutationSeq;
}

export function getLastClientMutationAt(): number {
  return _lastMutationAt;
}

export function smartMergeTransactions(remoteTxs: Transaction[], _localTxs?: Transaction[]): Transaction[] {
  const deletedIds = getDeletedTxIds();
  const map = new Map<string, Transaction>();
  if (Array.isArray(_localTxs)) {
    for (const t of _localTxs) {
      if (t && t.id && !deletedIds.has(t.id)) map.set(t.id, t);
    }
  }
  if (Array.isArray(remoteTxs)) {
    for (const t of remoteTxs) {
      if (t && t.id && !deletedIds.has(t.id)) map.set(t.id, t);
    }
  }
  return Array.from(map.values()).sort(
    (a, b) => new Date(b.date || b.createdAt).getTime() - new Date(a.date || a.createdAt).getTime()
  );
}

export function smartMergeDebtors(remoteDebtors: Debtor[], _localDebtors?: Debtor[]): Debtor[] {
  const deletedIds = getDeletedDebtorIds();
  const map = new Map<string, Debtor>();
  if (Array.isArray(_localDebtors)) {
    for (const d of _localDebtors) {
      if (d && d.id && !deletedIds.has(d.id)) map.set(d.id, d);
    }
  }
  if (Array.isArray(remoteDebtors)) {
    for (const d of remoteDebtors) {
      if (d && d.id && !deletedIds.has(d.id)) map.set(d.id, d);
    }
  }
  return Array.from(map.values());
}

export function smartMergeParties(remoteParties: PartySplit[], _localParties?: PartySplit[]): PartySplit[] {
  const deletedIds = getDeletedPartyIds();
  const map = new Map<string, PartySplit>();
  if (Array.isArray(_localParties)) {
    for (const p of _localParties) {
      if (p && p.id && !deletedIds.has(p.id)) map.set(p.id, p);
    }
  }
  if (Array.isArray(remoteParties)) {
    for (const p of remoteParties) {
      if (p && p.id && !deletedIds.has(p.id)) map.set(p.id, p);
    }
  }
  return Array.from(map.values()).sort((a, b) => {
    const dateA = a.date || (a.createdAt ? a.createdAt.slice(0, 10) : '');
    const dateB = b.date || (b.createdAt ? b.createdAt.slice(0, 10) : '');
    if (dateB !== dateA) {
      return dateB.localeCompare(dateA);
    }
    const timeA = a.createdAt ? new Date(a.createdAt).getTime() : 0;
    const timeB = b.createdAt ? new Date(b.createdAt).getTime() : 0;
    if (timeB !== timeA) {
      return timeB - timeA;
    }
    return (b.id || '').localeCompare(a.id || '');
  });
}

export async function fetchOwnerData(force = false): Promise<{
  debtors: Debtor[];
  transactions: Transaction[];
  parties: PartySplit[];
  settings: AppSettings;
  cloudStatus?: {
    configured: boolean;
    connected: boolean;
    needsUpgrade?: boolean;
    error: string | null;
    errorCode?: string | null;
  };
}> {
  const token = getStoredOwnerToken();
  if (!token) {
    // Bảo mật: Chưa xác thực Chủ Nợ thì KHÔNG tải hoặc rò rỉ dữ liệu nhạy cảm hay chi tiết kết nối máy chủ
    try {
      const sRes = await fetch(`/api/settings${force ? '?force=1' : ''}`, {
        cache: 'no-store',
      });
      const { data: sData } = await parseApiJsonSafely(sRes);
      if (sRes.ok && sData) {
        const isConnected = sData.sheetsConnected === true;
        const cloudStatus = {
          configured: isConnected,
          connected: isConnected,
          needsUpgrade: false,
          error: isConnected ? null : 'Hệ thống đang tạm gián đoạn kết nối. Vui lòng thử lại sau.',
          errorCode: isConnected ? null : 'SERVICE_UNAVAILABLE',
        };
        if (sData.success && sData.settings && isConnected) {
          const existingLocal = loadSettings();
          const mergedPublic = {
            ...existingLocal,
            ...sData.settings,
          };
          saveSettings(mergedPublic);
          return {
            debtors: [],
            transactions: [],
            parties: [],
            settings: mergedPublic,
            cloudStatus,
          };
        }
        return {
          debtors: [],
          transactions: [],
          parties: [],
          settings: loadSettings(),
          cloudStatus,
        };
      }
    } catch {
      // ignore
    }
    return {
      debtors: [],
      transactions: [],
      parties: [],
      settings: loadSettings(),
      cloudStatus: {
        configured: false,
        connected: false,
        error: 'Hệ thống đang tạm gián đoạn kết nối. Vui lòng thử lại sau.',
        errorCode: 'SERVICE_UNAVAILABLE',
      },
    };
  }

  // 1. Fetch from server API (authenticated owner)
  let serverFailMessage = 'Tạm thời chưa thể tải dữ liệu từ hệ thống. Vui lòng thử kết nối lại.';
  let serverFailCode: string | null = 'SERVICE_UNAVAILABLE';
  try {
    const res = await fetch(`/api/owner/data${force ? '?force=1' : ''}`, {
      cache: 'no-store',
      headers: getAuthHeaders(),
    });
    const contentType = res.headers.get('content-type') || '';
    if (res.ok && contentType.includes('application/json')) {
      const data = await res.json();
      if (data.success) {
        const isConnected = data.sheetsConnected === true && !data.sheetsError;
        const cloudStatus = {
          configured: data.sheetsConfigured !== false,
          connected: isConnected,
          needsUpgrade: Boolean(data.needsScriptUpgrade),
          error: isConnected ? null : 'Tạm thời chưa thể tải dữ liệu từ hệ thống. Vui lòng thử kết nối lại.',
          errorCode: data.sheetsErrorCode || (isConnected ? null : 'SERVICE_UNAVAILABLE'),
        };

        if (!cloudStatus.connected) {
          return {
            debtors: [],
            transactions: [],
            parties: [],
            settings: loadSettings(),
            cloudStatus,
          };
        }

        const finalDebtors: Debtor[] = Array.isArray(data.debtors) ? data.debtors : [];
        const finalTransactions: Transaction[] = sortTransactionsForUi(
          Array.isArray(data.transactions) ? data.transactions : []
        );
        const finalParties: PartySplit[] = sortPartiesForUi(
          Array.isArray(data.parties) ? data.parties : []
        );
        const prevLocal = loadSettings();
        const finalSettings = data.settings
          ? {
              ...prevLocal,
              ...data.settings,
            }
          : prevLocal;

        if (finalSettings?.googleAppsScriptUrl) {
          setMemoryAppsScriptUrl(finalSettings.googleAppsScriptUrl);
        }

        saveDebtors(finalDebtors);
        saveTransactions(finalTransactions);
        saveParties(finalParties);
        saveSettings(finalSettings);
        return {
          debtors: finalDebtors,
          transactions: finalTransactions,
          parties: finalParties,
          settings: finalSettings,
          cloudStatus,
        };
      }
      if (data.message) serverFailMessage = sanitizeClientError(data.message, serverFailMessage);
      if (data.code) serverFailCode = data.code;
    } else {
      if (contentType.includes('application/json')) {
        const errData = await res.json().catch(() => null);
        if (errData?.message) serverFailMessage = sanitizeClientError(errData.message, serverFailMessage);
        if (errData?.code) serverFailCode = errData.code;
      } else if (res.status === 401) {
        serverFailMessage = 'Phiên đăng nhập đã hết hạn hoặc không hợp lệ. Vui lòng đăng nhập lại.';
      }
      try {
        const sRes = await fetch('/api/settings', {
          cache: 'no-store',
        });
        if (sRes.ok) {
          const sData = await sRes.json();
          if (sData.success && sData.settings && sData.sheetsConnected === true) {
            const existingLocal = loadSettings();
            saveSettings({
              ...existingLocal,
              ...sData.settings,
            });
          }
        }
      } catch {
        // ignore
      }
    }
  } catch (err: any) {
    console.warn('Server API unavailable while loading owner data:', err);
  }

  return {
    debtors: [],
    transactions: [],
    parties: [],
    settings: loadSettings(),
    cloudStatus: {
      configured: true,
      connected: false,
      error: serverFailMessage,
      errorCode: serverFailCode,
    },
  };
}

export async function apiSaveDebtor(
  debtor: Omit<Debtor, 'id' | 'createdAt' | 'updatedAt'> & { id?: string }
): Promise<{ success: boolean; debtor?: Debtor; debtors?: Debtor[]; message?: string }> {
  if (!debtor.name || !debtor.name.trim()) {
    const errorMsg = 'Họ và tên người nợ không được để trống';
    recordAuditLog({
      action: 'OPERATION_FAILED',
      actor: 'Chủ Sổ (Admin)',
      title: 'Lỗi lưu người nợ',
      description: errorMsg,
      beforeState: 'Thêm / Cập nhật người nợ',
      afterState: `Thất bại: ${errorMsg}`,
      changes: [{ fieldLabel: 'Kết quả thao tác', before: 'Đang lưu', after: 'Thất bại (Tên trống)' }],
    });
    return { success: false, message: errorMsg };
  }

  const targetId = debtor.id || `debtor-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
  unmarkDebtorDeleted(targetId);

  // Thu thập thông tin trước thay đổi để ghi log kiểm vết chi tiết
  const oldDebtor = loadDebtors().find((d) => d.id === targetId);
  const isUpdating = Boolean(debtor.id && oldDebtor);
  const allCurrentTxs = loadTransactions();
  const debtorStats = getDebtorAuditStats(targetId, allCurrentTxs);
  const debtorChanges: AuditChangeDetail[] = [];
  if (oldDebtor) {
    if (oldDebtor.name !== debtor.name) {
      debtorChanges.push({ field: 'name', fieldLabel: 'Họ và tên', before: oldDebtor.name, after: debtor.name });
    }
    if ((oldDebtor.pin || '').trim() !== (debtor.pin || '').trim()) {
      debtorChanges.push({
        field: 'pin',
        fieldLabel: 'Mã PIN tra cứu',
        before: oldDebtor.pin || '(Chưa cấp)',
        after: debtor.pin || '(Chưa cấp)',
      });
    }
    if ((oldDebtor.note || '').trim() !== (debtor.note || '').trim()) {
      debtorChanges.push({
        field: 'note',
        fieldLabel: 'Ghi chú',
        before: oldDebtor.note || '(Trống)',
        after: debtor.note || '(Trống)',
      });
    }
    if (debtorChanges.length === 0) {
      debtorChanges.push({
        fieldLabel: 'Thông tin danh bạ',
        before: oldDebtor.name,
        after: `${debtor.name} (Xác nhận lưu lại)`,
      });
    }
  } else {
    debtorChanges.push(
      { field: 'name', fieldLabel: 'Họ và tên', before: '(Chưa có trong danh bạ)', after: debtor.name },
      { field: 'pin', fieldLabel: 'Mã PIN tra cứu', before: '(Chưa cấp)', after: debtor.pin || '(Chưa cấp)' }
    );
    if (debtor.note) {
      debtorChanges.push({ field: 'note', fieldLabel: 'Ghi chú', before: '(Trống)', after: debtor.note });
    }
  }

  const debtorBeforeState = oldDebtor
    ? `Tên: ${oldDebtor.name} | PIN: ${oldDebtor.pin || 'Chưa cấp'} | Dư nợ hiện tại: ${fmtMoney(debtorStats.balance)} (${debtorStats.txCount} GD)${oldDebtor.note ? ` | Ghi chú: ${oldDebtor.note}` : ''}`
    : 'Chưa có trong danh bạ sổ nợ';
  const debtorAfterState = `Tên: ${debtor.name} | PIN: ${debtor.pin || 'Chưa cấp'} | Dư nợ: ${fmtMoney(debtorStats.balance)}${debtor.note ? ` | Ghi chú: ${debtor.note}` : ''}`;

  const buildDebtorSuccessLog = () => ({
    action: (isUpdating ? 'UPDATE_DEBTOR' : 'ADD_DEBTOR') as 'UPDATE_DEBTOR' | 'ADD_DEBTOR',
    actor: 'Chủ Sổ (Admin)',
    title: isUpdating ? `Cập nhật hồ sơ: ${debtor.name}` : `Thêm người nợ mới: ${debtor.name}`,
    description: isUpdating
      ? `Đã cập nhật thông tin "${debtor.name}" (PIN: ${debtor.pin || 'Chưa cấp'}). Dư nợ hiện tại: ${fmtMoney(debtorStats.balance)} qua ${debtorStats.txCount} giao dịch.`
      : `Đã thêm người nợ mới "${debtor.name}" vào danh bạ (Mã PIN tra cứu: ${debtor.pin || 'Chưa cấp'})${debtor.note ? ` · Ghi chú: ${debtor.note}` : ''}.`,
    debtorId: targetId,
    debtorName: debtor.name,
    amount: debtorStats.balance !== 0 ? Math.abs(debtorStats.balance) : undefined,
    beforeState: debtorBeforeState,
    afterState: debtorAfterState,
    changes: debtorChanges,
    metadata: {
      debtorId: targetId,
      pin: debtor.pin || '',
      mode: isUpdating ? 'UPDATE' : 'CREATE',
      currentBalance: debtorStats.balance,
      txCount: debtorStats.txCount,
      note: debtor.note || '',
    },
  });

  beginClientMutation();
  try {
    const res = await fetch('/api/owner/debtor', {
      method: 'POST',
      headers: getAuthHeaders(),
      body: JSON.stringify({ ...debtor, id: targetId }),
    });
    const { data, errorMessage } = await parseApiJsonSafely(res);
    if (data) {
      if (res.ok && data.success) {
        const syncedDebtors: Debtor[] = Array.isArray(data.debtors) ? data.debtors : loadDebtors();
        saveDebtors(syncedDebtors);
        recordAuditLog(buildDebtorSuccessLog());
        return { success: true, debtor: data.debtor, debtors: syncedDebtors };
      }
      const errMsg = sanitizeClientError(data.message, 'Không thể lưu người nợ lên Google Sheets');
      recordAuditLog({
        action: 'OPERATION_FAILED',
        actor: 'Chủ Sổ (Admin)',
        title: 'Lỗi lưu người nợ',
        description: `Không thể lưu thông tin "${debtor.name}": ${errMsg}`,
        debtorId: targetId,
        debtorName: debtor.name,
        beforeState: debtorBeforeState,
        afterState: `Thất bại: ${errMsg}`,
        changes: [{ fieldLabel: 'Kết quả thao tác', before: 'Đang lưu', after: `Lỗi: ${errMsg}` }],
      });
      return { success: false, message: errMsg };
    }
    const errMsg = sanitizeClientError(errorMessage, 'Không thể lưu người nợ lên máy chủ');
    recordAuditLog({
      action: 'OPERATION_FAILED',
      actor: 'Chủ Sổ (Admin)',
      title: 'Lỗi lưu người nợ',
      description: `Không thể lưu thông tin "${debtor.name}": ${errMsg}`,
      debtorId: targetId,
      debtorName: debtor.name,
      beforeState: debtorBeforeState,
      afterState: `Thất bại: ${errMsg}`,
      changes: [{ fieldLabel: 'Kết quả thao tác', before: 'Đang lưu', after: `Lỗi: ${errMsg}` }],
    });
    return { success: false, message: errorMessage };
  } catch (err: any) {
    const errMsg = sanitizeClientError(err?.message, 'Lỗi kết nối khi lưu người nợ. Vui lòng thử lại.');
    recordAuditLog({
      action: 'OPERATION_FAILED',
      actor: 'Chủ Sổ (Admin)',
      title: 'Lỗi kết nối khi lưu người nợ',
      description: `Không thể lưu "${debtor.name}": ${errMsg}`,
      debtorId: targetId,
      debtorName: debtor.name,
      beforeState: debtorBeforeState,
      afterState: `Thất bại: ${errMsg}`,
    });
    return {
      success: false,
      message: errMsg,
    };
  } finally {
    endClientMutation();
  }
}

export async function apiDeleteDebtor(
  id: string
): Promise<{
  success: boolean;
  debtors?: Debtor[];
  transactions?: Transaction[];
  parties?: PartySplit[];
  message?: string;
}> {
  const prevDebtors = loadDebtors();
  const prevTxs = loadTransactions();
  const prevParties = loadParties();
  const debtorToDelete = prevDebtors.find((d) => d.id === id);
  const debtorTxs = prevTxs.filter((t) => t.debtorId === id);

  markDebtorDeleted(id);
  debtorTxs.forEach((t) => markTxDeleted(t.id));

  const cleanPartiesForDeletedDebtor = (
    partiesList: PartySplit[],
    remainingTxs: Transaction[]
  ): PartySplit[] => {
    const activePartyIds = new Set(remainingTxs.map((t) => t.partyId).filter(Boolean));
    return partiesList
      .map((p) => ({
        ...p,
        participantDebtorIds: (p.participantDebtorIds || []).filter((pid) => pid !== id),
        ...(p.payerDebtorId === id ? { payerDebtorId: undefined } : {}),
      }))
      .filter((p) => {
        const hasTxs = activePartyIds.has(p.id);
        const hasMembers = (p.participantDebtorIds || []).length > 0 || Boolean(p.payerDebtorId);
        return hasTxs || hasMembers;
      });
  };

  const stats = getDebtorAuditStats(id, prevTxs);
  const recentTxSummary = debtorTxs
    .slice(0, 5)
    .map((t) => `${t.date || ''} ${t.type === 'ADD' ? '+' : '-'}${fmtMoney(t.amount)}${t.note ? ` (${t.note})` : ''}`)
    .join('; ');

  const debtorDeleteBeforeState = `Người nợ: "${debtorToDelete?.name || id}" | PIN: ${debtorToDelete?.pin || 'Chưa cấp'} | Dư nợ: ${fmtMoney(stats.balance)} (Tổng vay: ${fmtMoney(stats.addTotal)}, Đã trả: ${fmtMoney(stats.subTotal)}, ${stats.txCount} giao dịch)`;
  const debtorDeleteAfterState = 'Đã xóa hoàn toàn hồ sơ người nợ và các giao dịch kèm theo khỏi sổ';
  const debtorDeleteChanges: AuditChangeDetail[] = [
    { fieldLabel: 'Trạng thái danh bạ', before: `Đang lưu (${debtorToDelete?.name || id})`, after: 'Đã xóa hoàn toàn' },
    { fieldLabel: 'Dư nợ thời điểm xóa', before: fmtMoney(stats.balance), after: '0 VNĐ' },
    { fieldLabel: 'Tổng nợ / Tổng đã trả', before: `Nợ ${fmtMoney(stats.addTotal)} · Trả ${fmtMoney(stats.subTotal)}`, after: 'Đã xóa' },
    { fieldLabel: 'Số giao dịch bị xóa theo', before: `${stats.txCount} giao dịch`, after: '0 (Đã xóa)' },
    ...(debtorToDelete?.pin ? [{ fieldLabel: 'Mã PIN cũ', before: debtorToDelete.pin, after: 'Đã thu hồi' }] : []),
  ];

  const buildDeleteDebtorLog = () => ({
    action: 'DELETE_DEBTOR' as const,
    actor: 'Chủ Sổ (Admin)',
    title: `Xóa người nợ: ${debtorToDelete?.name || id}`,
    description: `Đã xóa vĩnh viễn "${debtorToDelete?.name || id}" (PIN: ${debtorToDelete?.pin || '-'}) cùng ${stats.txCount} giao dịch liên quan. Dư nợ trước khi xóa: ${fmtMoney(stats.balance)}.${recentTxSummary ? ` Giao dịch gần nhất: ${recentTxSummary}.` : ''}`,
    debtorId: id,
    debtorName: debtorToDelete?.name,
    amount: Math.abs(stats.balance),
    beforeState: debtorDeleteBeforeState,
    afterState: debtorDeleteAfterState,
    changes: debtorDeleteChanges,
    metadata: {
      debtorId: id,
      pin: debtorToDelete?.pin || '',
      deletedBalance: stats.balance,
      deletedAddTotal: stats.addTotal,
      deletedSubTotal: stats.subTotal,
      deletedTxCount: stats.txCount,
      recentTxSummary: recentTxSummary || undefined,
    },
  });

  const rollbackDelete = () => {
    unmarkDebtorDeleted(id);
    debtorTxs.forEach((t) => unmarkTxDeleted(t.id));
    saveDebtors(prevDebtors);
    saveTransactions(prevTxs);
    saveParties(prevParties);
  };

  beginClientMutation();
  try {
    const res = await fetch(`/api/owner/debtor/${id}`, {
      method: 'DELETE',
      headers: getAuthHeaders(),
    });
    const { data, errorMessage } = await parseApiJsonSafely(res);
    if (res.ok && data?.success) {
      const filteredDebtors = (data.debtors || []).filter((d: Debtor) => d.id !== id);
      const filteredTxs = (data.transactions || []).filter((t: Transaction) => t.debtorId !== id);
      const cleanedParties = Array.isArray(data.parties)
        ? cleanPartiesForDeletedDebtor(data.parties, filteredTxs)
        : cleanPartiesForDeletedDebtor(prevParties, filteredTxs);
      saveDebtors(filteredDebtors);
      saveTransactions(filteredTxs);
      saveParties(cleanedParties);
      recordAuditLog(buildDeleteDebtorLog());
      return { success: true, debtors: filteredDebtors, transactions: filteredTxs, parties: cleanedParties };
    }
    rollbackDelete();
    const errMsg = sanitizeClientError(data?.message || errorMessage, 'Không thể xóa người nợ trên máy chủ. Dữ liệu đã được giữ nguyên.');
    recordAuditLog({
      action: 'OPERATION_FAILED',
      actor: 'Chủ Sổ (Admin)',
      title: 'Lỗi xóa người nợ',
      description: `Không thể xóa "${debtorToDelete?.name || id}": ${errMsg}`,
      debtorId: id,
      debtorName: debtorToDelete?.name,
      beforeState: debtorDeleteBeforeState,
      afterState: `Thất bại (Đã hoàn tác): ${errMsg}`,
    });
    return { success: false, debtors: prevDebtors, transactions: prevTxs, parties: prevParties, message: errMsg };
  } catch (err: any) {
    rollbackDelete();
    const errMsg = sanitizeClientError(err?.message, 'Lỗi kết nối khi xóa người nợ. Dữ liệu đã được giữ nguyên.');
    recordAuditLog({
      action: 'OPERATION_FAILED',
      actor: 'Chủ Sổ (Admin)',
      title: 'Lỗi kết nối khi xóa người nợ',
      description: `Không thể xóa "${debtorToDelete?.name || id}": ${errMsg}`,
      debtorId: id,
      debtorName: debtorToDelete?.name,
      beforeState: debtorDeleteBeforeState,
      afterState: `Thất bại (Đã hoàn tác): ${errMsg}`,
    });
    return { success: false, debtors: prevDebtors, transactions: prevTxs, parties: prevParties, message: errMsg };
  } finally {
    endClientMutation();
  }
}

export async function apiSaveTransaction(
  tx: Omit<Transaction, 'id' | 'createdAt'>
): Promise<{ success: boolean; transaction?: Transaction; transactions?: Transaction[]; message?: string }> {
  const numericAmount = Number(tx.amount);
  if (
    !tx.debtorId ||
    !Number.isFinite(numericAmount) ||
    numericAmount <= 0 ||
    numericAmount > 10_000_000_000 ||
    (tx.type !== 'ADD' && tx.type !== 'SUB')
  ) {
    const errorMsg = 'Thông tin giao dịch không hợp lệ (Số tiền phải lớn hơn 0 và cần chọn người nợ)';
    recordAuditLog({
      action: 'OPERATION_FAILED',
      actor: 'Chủ Sổ (Admin)',
      title: 'Lỗi ghi nhận giao dịch',
      description: errorMsg,
      debtorId: tx.debtorId,
      amount: Number.isFinite(numericAmount) ? numericAmount : 0,
      beforeState: 'Nhập giao dịch mới',
      afterState: `Thất bại: ${errorMsg}`,
      changes: [{ fieldLabel: 'Kết quả tạo giao dịch', before: 'Đang tạo', after: 'Thất bại' }],
    });
    return { success: false, message: errorMsg };
  }

  const normalizedTx: Omit<Transaction, 'id' | 'createdAt'> = {
    ...tx,
    amount: Math.round(numericAmount),
  };

  const newId = `tx-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
  unmarkTxDeleted(newId);

  const localNewTx: Transaction = {
    ...normalizedTx,
    id: newId,
    createdAt: new Date().toISOString(),
  };

  // Tính toán số dư trước và sau giao dịch để ghi log chi tiết
  const prevTxs = loadTransactions().filter((t) => t.id !== newId);
  const prevStats = getDebtorAuditStats(normalizedTx.debtorId, prevTxs);
  const prevBalance = prevStats.balance;
  const newBalance = prevBalance + (normalizedTx.type === 'ADD' ? normalizedTx.amount : -normalizedTx.amount);
  const isAdd = normalizedTx.type === 'ADD';
  const debtorObj = loadDebtors().find((d) => d.id === normalizedTx.debtorId);
  const debtorName = debtorObj?.name || 'Người nợ';
  const catLabel = getTxCategoryLabel(normalizedTx);

  const txBeforeState = `Dư nợ trước GD: ${fmtMoney(prevBalance)} (${prevStats.txCount} giao dịch)`;
  const txAfterState = `Dư nợ sau GD: ${fmtMoney(newBalance)} (${prevStats.txCount + 1} giao dịch)`;
  const txChanges: AuditChangeDetail[] = [
    {
      fieldLabel: isAdd ? 'Khoản nợ mới (+)' : 'Khoản thu nợ (-)',
      before: '0 VNĐ',
      after: `${isAdd ? '+' : '-'}${fmtMoney(normalizedTx.amount)}`,
    },
    {
      fieldLabel: 'Dư nợ tổng cộng',
      before: fmtMoney(prevBalance),
      after: fmtMoney(newBalance),
    },
    {
      fieldLabel: 'Ngày giao dịch',
      before: '-',
      after: normalizedTx.date || new Date().toISOString().slice(0, 10),
    },
    {
      fieldLabel: 'Phân loại',
      before: '-',
      after: catLabel,
    },
    ...(normalizedTx.note ? [{ fieldLabel: 'Lý do / Ghi chú', before: '(Trống)', after: normalizedTx.note }] : []),
    ...(normalizedTx.billImage ? [{ fieldLabel: 'Ảnh hóa đơn đính kèm', before: 'Không có', after: 'Đã đính kèm ảnh chứng từ' }] : []),
  ];

  const buildSaveTxLog = () => {
    const isSettled = !isAdd && newBalance === 0 && prevBalance > 0;
    const txAction = isAdd ? 'ADD_TRANSACTION' : isSettled ? 'SETTLE_DEBT' : 'UPDATE_TRANSACTION';
    const txTitle = isAdd
      ? `Ghi nợ (+): ${debtorName}`
      : isSettled
      ? `Tất toán sạch nợ (0đ): ${debtorName}`
      : `Thu nợ (-): ${debtorName}`;
    return {
      action: txAction as 'ADD_TRANSACTION' | 'SETTLE_DEBT' | 'UPDATE_TRANSACTION',
      actor: 'Chủ Sổ (Admin)',
      title: txTitle,
      description: isSettled
        ? `${debtorName} đã hoàn tất thanh toán sạch nợ ${fmtMoney(normalizedTx.amount)} (Dư nợ: ${fmtMoney(prevBalance)} → 0 VNĐ, ngày ${normalizedTx.date})${normalizedTx.note ? ` · Ghi chú: ${normalizedTx.note}` : ''}${normalizedTx.billImage ? ' · Có ảnh hóa đơn' : ''}`
        : `${isAdd ? 'Ghi nhận nợ mới' : 'Thu hồi nợ'} ${fmtMoney(normalizedTx.amount)} cho ${debtorName} ngày ${normalizedTx.date}. Dư nợ biến động: ${fmtMoney(prevBalance)} → ${fmtMoney(newBalance)}${normalizedTx.note ? ` · Nội dung: ${normalizedTx.note}` : ''}${normalizedTx.billImage ? ' · Đính kèm ảnh bill' : ''}`,
      debtorId: normalizedTx.debtorId,
      debtorName,
      amount: normalizedTx.amount,
      beforeState: txBeforeState,
      afterState: txAfterState,
      changes: txChanges,
      metadata: {
        transactionId: newId,
        debtorPin: debtorObj?.pin || undefined,
        type: normalizedTx.type,
        date: normalizedTx.date,
        category: normalizedTx.category || 'DIRECT',
        note: normalizedTx.note || undefined,
        prevBalance,
        newBalance,
        totalAddAfter: prevStats.addTotal + (isAdd ? normalizedTx.amount : 0),
        totalSubAfter: prevStats.subTotal + (!isAdd ? normalizedTx.amount : 0),
        prevTxCount: prevStats.txCount,
        newTxCount: prevStats.txCount + 1,
        hasBillImage: Boolean(normalizedTx.billImage),
        isSettled,
      },
    };
  };

  // Immediate optimistic local update to guarantee responsiveness
  const prevSnapshot = loadTransactions();
  const currentLocal = [...prevSnapshot];
  currentLocal.unshift(localNewTx);
  try {
    saveTransactions(currentLocal);
  } catch (err) {
    console.warn('Optimistic local storage save skipped:', err);
  }

  beginClientMutation();
  try {
    const res = await fetch('/api/owner/transaction', {
      method: 'POST',
      headers: getAuthHeaders(),
      body: JSON.stringify(localNewTx),
    });
    const { data, errorMessage } = await parseApiJsonSafely(res);
    if (data) {
      if (res.ok && data.success) {
        const synced = [...(Array.isArray(data.transactions) ? data.transactions : currentLocal)].sort(
          (a, b) => new Date(b.date || b.createdAt).getTime() - new Date(a.date || a.createdAt).getTime()
        );
        try {
          saveTransactions(synced);
        } catch {
          // ignore
        }
        recordAuditLog(buildSaveTxLog());
        return { success: true, transaction: data.transaction || localNewTx, transactions: synced };
      }
      // Server rejected or Google Sheets failed: roll back optimistic local state
      try {
        saveTransactions(prevSnapshot);
      } catch {
        // ignore
      }
      const errMsg = sanitizeClientError(data.message, 'Không thể lưu giao dịch lên Google Sheets');
      recordAuditLog({
        action: 'OPERATION_FAILED',
        actor: 'Chủ Sổ (Admin)',
        title: 'Lỗi ghi nhận giao dịch',
        description: `Không thể lưu giao dịch cho "${debtorName}": ${errMsg}`,
        debtorId: normalizedTx.debtorId,
        debtorName,
        amount: normalizedTx.amount,
        beforeState: txBeforeState,
        afterState: `Thất bại: ${errMsg}`,
        changes: [{ fieldLabel: 'Kết quả thao tác', before: 'Đang lưu', after: `Lỗi: ${errMsg}` }],
      });
      return { success: false, message: errMsg };
    }
    try {
      saveTransactions(prevSnapshot);
    } catch {
      // ignore
    }
    recordAuditLog({
      action: 'OPERATION_FAILED',
      actor: 'Chủ Sổ (Admin)',
      title: 'Lỗi ghi nhận giao dịch',
      description: `Không thể lưu giao dịch cho "${debtorName}": ${errorMessage}`,
      debtorId: normalizedTx.debtorId,
      debtorName,
      amount: normalizedTx.amount,
      beforeState: txBeforeState,
      afterState: `Thất bại: ${errorMessage}`,
    });
    return { success: false, message: errorMessage };
  } catch (err: any) {
    try {
      saveTransactions(prevSnapshot);
    } catch {
      // ignore
    }
    const errMsg = sanitizeClientError(err?.message, 'Lỗi kết nối khi lưu giao dịch. Vui lòng thử lại.');
    recordAuditLog({
      action: 'OPERATION_FAILED',
      actor: 'Chủ Sổ (Admin)',
      title: 'Lỗi kết nối khi ghi nhận giao dịch',
      description: `Không thể lưu giao dịch cho "${debtorName}": ${errMsg}`,
      debtorId: normalizedTx.debtorId,
      debtorName,
      amount: normalizedTx.amount,
      beforeState: txBeforeState,
      afterState: `Thất bại: ${errMsg}`,
    });
    return {
      success: false,
      message: errMsg,
    };
  } finally {
    endClientMutation();
  }
}

export async function apiUpdateTransaction(
  tx: Transaction
): Promise<{ success: boolean; transaction?: Transaction; transactions?: Transaction[]; message?: string }> {
  const numericAmount = Number(tx.amount);
  if (
    !tx.id ||
    !tx.debtorId ||
    !Number.isFinite(numericAmount) ||
    numericAmount <= 0 ||
    numericAmount > 10_000_000_000 ||
    (tx.type !== 'ADD' && tx.type !== 'SUB')
  ) {
    return {
      success: false,
      message: 'Thông tin cập nhật giao dịch không hợp lệ (Số tiền phải lớn hơn 0 và cần chọn người nợ).',
    };
  }

  const normalizedTx: Transaction = {
    ...tx,
    amount: Math.round(numericAmount),
  };

  unmarkTxDeleted(normalizedTx.id);

  const prevAllTxs = loadTransactions();
  const prevAllDebtors = loadDebtors();
  const oldTx = prevAllTxs.find((t) => t.id === normalizedTx.id);
  const oldDebtorObj = oldTx ? prevAllDebtors.find((d) => d.id === oldTx.debtorId) : undefined;
  const newDebtorObj = prevAllDebtors.find((d) => d.id === normalizedTx.debtorId);

  const prevBalance = getDebtorAuditStats(normalizedTx.debtorId, prevAllTxs).balance;
  const nextTxsPreview = prevAllTxs.some((t) => t.id === normalizedTx.id)
    ? prevAllTxs.map((t) => (t.id === normalizedTx.id ? normalizedTx : t))
    : [normalizedTx, ...prevAllTxs];
  const newBalance = getDebtorAuditStats(normalizedTx.debtorId, nextTxsPreview).balance;

  const txChanges: AuditChangeDetail[] = [];
  if (oldTx) {
    if (oldTx.debtorId !== normalizedTx.debtorId) {
      txChanges.push({
        field: 'debtorId',
        fieldLabel: 'Chuyển người nợ',
        before: oldDebtorObj?.name || oldTx.debtorId,
        after: newDebtorObj?.name || normalizedTx.debtorId,
      });
    }
    if (oldTx.amount !== normalizedTx.amount) {
      txChanges.push({
        field: 'amount',
        fieldLabel: 'Số tiền',
        before: fmtMoney(oldTx.amount),
        after: fmtMoney(normalizedTx.amount),
      });
    }
    if (oldTx.type !== normalizedTx.type) {
      txChanges.push({
        field: 'type',
        fieldLabel: 'Loại giao dịch',
        before: oldTx.type === 'ADD' ? 'Ghi nợ (+)' : 'Thu nợ (-)',
        after: normalizedTx.type === 'ADD' ? 'Ghi nợ (+)' : 'Thu nợ (-)',
      });
    }
    if ((oldTx.date || '') !== (normalizedTx.date || '')) {
      txChanges.push({
        field: 'date',
        fieldLabel: 'Ngày giao dịch',
        before: oldTx.date || '(Trống)',
        after: normalizedTx.date || '(Trống)',
      });
    }
    if ((oldTx.note || '') !== (normalizedTx.note || '')) {
      txChanges.push({
        field: 'note',
        fieldLabel: 'Nội dung / Ghi chú',
        before: oldTx.note || '(Trống)',
        after: normalizedTx.note || '(Trống)',
      });
    }
    if ((oldTx.customNote || '') !== (normalizedTx.customNote || '')) {
      txChanges.push({
        field: 'customNote',
        fieldLabel: 'Ghi chú phụ',
        before: oldTx.customNote || '(Trống)',
        after: normalizedTx.customNote || '(Trống)',
      });
    }
    if ((oldTx.billImage || '') !== (normalizedTx.billImage || '')) {
      txChanges.push({
        field: 'billImage',
        fieldLabel: 'Ảnh hóa đơn',
        before: oldTx.billImage ? 'Đã có ảnh cũ' : 'Chưa có ảnh',
        after: normalizedTx.billImage ? (oldTx.billImage ? 'Đã thay ảnh mới' : 'Đã thêm ảnh hóa đơn') : 'Đã gỡ ảnh hóa đơn',
      });
    }
    if (prevBalance !== newBalance) {
      txChanges.push({
        fieldLabel: `Số dư nợ (${newDebtorObj?.name || 'Người nợ'})`,
        before: fmtMoney(prevBalance),
        after: fmtMoney(newBalance),
      });
    }
  }
  if (txChanges.length === 0) {
    txChanges.push({
      fieldLabel: 'Thông tin giao dịch',
      before: `${normalizedTx.type === 'ADD' ? '+' : '-'}${fmtMoney(normalizedTx.amount)}`,
      after: `${normalizedTx.type === 'ADD' ? '+' : '-'}${fmtMoney(normalizedTx.amount)} (Lưu lại)`,
    });
  }

  const txBeforeState = oldTx
    ? `${oldTx.type === 'ADD' ? 'Nợ (+)' : 'Thu (-)'} ${fmtMoney(oldTx.amount)} · Ngày ${oldTx.date || '-'} · Số dư ${fmtMoney(prevBalance)}${oldTx.note ? ` · ${oldTx.note}` : ''}`
    : 'Không rõ dữ liệu cũ';
  const txAfterState = `${normalizedTx.type === 'ADD' ? 'Nợ (+)' : 'Thu (-)'} ${fmtMoney(normalizedTx.amount)} · Ngày ${normalizedTx.date || '-'} · Số dư ${fmtMoney(newBalance)}${normalizedTx.note ? ` · ${normalizedTx.note}` : ''}`;

  const buildUpdateTxLog = () => {
    const debtorName = newDebtorObj?.name || 'Người nợ';
    const diffSummary = txChanges.map((c) => c.fieldLabel).join(', ');
    return {
      action: 'UPDATE_TRANSACTION' as const,
      actor: 'Chủ Sổ (Admin)',
      title: `Sửa giao dịch: ${debtorName}`,
      description: `Cập nhật giao dịch của ${debtorName} (${diffSummary}). Hiện tại: ${normalizedTx.type === 'ADD' ? '+' : '-'}${fmtMoney(normalizedTx.amount)} ngày ${normalizedTx.date}${normalizedTx.note ? ` · "${normalizedTx.note}"` : ''}. Số dư: ${fmtMoney(prevBalance)} → ${fmtMoney(newBalance)}.`,
      debtorId: normalizedTx.debtorId,
      debtorName,
      amount: normalizedTx.amount,
      beforeState: txBeforeState,
      afterState: txAfterState,
      changes: txChanges,
      metadata: {
        transactionId: normalizedTx.id,
        debtorPin: newDebtorObj?.pin || undefined,
        date: normalizedTx.date,
        type: normalizedTx.type,
        category: normalizedTx.category || 'DIRECT',
        note: normalizedTx.note || undefined,
        prevBalance,
        newBalance,
        hasBillImage: Boolean(normalizedTx.billImage),
        fieldsChangedCount: txChanges.length,
      },
    };
  };

  // Optimistic local update
  const allTxs = [...prevAllTxs];
  const idx = allTxs.findIndex((t) => t.id === normalizedTx.id);
  if (idx !== -1) {
    allTxs[idx] = normalizedTx;
  } else {
    allTxs.unshift(normalizedTx);
  }
  saveTransactions(allTxs);

  beginClientMutation();
  try {
    const res = await fetch(`/api/owner/transaction/${normalizedTx.id}`, {
      method: 'PUT',
      headers: getAuthHeaders(),
      body: JSON.stringify(normalizedTx),
    });
    const { data, errorMessage } = await parseApiJsonSafely(res);
    if (data) {
      if (res.ok && data.success) {
        const synced = [...(Array.isArray(data.transactions) ? data.transactions : allTxs)].sort(
          (a, b) => new Date(b.date || b.createdAt).getTime() - new Date(a.date || a.createdAt).getTime()
        );
        saveTransactions(synced);
        recordAuditLog(buildUpdateTxLog());
        return { success: true, transaction: data.transaction || normalizedTx, transactions: synced };
      }
      saveTransactions(prevAllTxs);
      const errMsg = sanitizeClientError(data.message, 'Không thể cập nhật giao dịch lên Google Sheets');
      recordAuditLog({
        action: 'OPERATION_FAILED',
        actor: 'Chủ Sổ (Admin)',
        title: 'Lỗi cập nhật giao dịch',
        description: `Không thể cập nhật giao dịch: ${errMsg}`,
        debtorId: normalizedTx.debtorId,
        debtorName: newDebtorObj?.name,
        amount: normalizedTx.amount,
        beforeState: txBeforeState,
        afterState: `Thất bại: ${errMsg}`,
        changes: [{ fieldLabel: 'Kết quả thao tác', before: 'Đang lưu', after: `Lỗi: ${errMsg}` }],
      });
      return { success: false, message: errMsg };
    }
    saveTransactions(prevAllTxs);
    recordAuditLog({
      action: 'OPERATION_FAILED',
      actor: 'Chủ Sổ (Admin)',
      title: 'Lỗi cập nhật giao dịch',
      description: `Không thể cập nhật giao dịch: ${errorMessage}`,
      debtorId: normalizedTx.debtorId,
      debtorName: newDebtorObj?.name,
      amount: normalizedTx.amount,
      beforeState: txBeforeState,
      afterState: `Thất bại: ${errorMessage}`,
    });
    return { success: false, message: errorMessage };
  } catch (err: any) {
    saveTransactions(prevAllTxs);
    const errMsg = sanitizeClientError(err?.message, 'Lỗi kết nối khi cập nhật giao dịch');
    recordAuditLog({
      action: 'OPERATION_FAILED',
      actor: 'Chủ Sổ (Admin)',
      title: 'Lỗi kết nối khi cập nhật giao dịch',
      description: `Không thể cập nhật giao dịch: ${errMsg}`,
      debtorId: normalizedTx.debtorId,
      debtorName: newDebtorObj?.name,
      amount: normalizedTx.amount,
      beforeState: txBeforeState,
      afterState: `Thất bại: ${errMsg}`,
    });
    return {
      success: false,
      message: errMsg,
    };
  } finally {
    endClientMutation();
  }
}

export async function apiDeleteTransaction(
  id: string
): Promise<{ success: boolean; transactions?: Transaction[]; message?: string }> {
  markTxDeleted(id);
  const prevAllTxs = loadTransactions();
  const oldTx = prevAllTxs.find((t) => t.id === id);
  const allTxs = prevAllTxs.filter((t) => t.id !== id);
  saveTransactions(allTxs);

  const debtorObj = oldTx ? loadDebtors().find((d) => d.id === oldTx.debtorId) : undefined;
  const prevStats = oldTx ? getDebtorAuditStats(oldTx.debtorId, prevAllTxs) : { balance: 0, txCount: 0 };
  const afterStats = oldTx ? getDebtorAuditStats(oldTx.debtorId, allTxs) : { balance: 0, txCount: 0 };

  const deleteBeforeState = oldTx
    ? `${oldTx.type === 'ADD' ? 'Nợ (+)' : 'Thu (-)'} ${fmtMoney(oldTx.amount)} · Ngày ${oldTx.date || '-'} · Số dư ${fmtMoney(prevStats.balance)}${oldTx.note ? ` · ${oldTx.note}` : ''}`
    : 'Giao dịch tồn tại';
  const deleteAfterState = oldTx
    ? `Đã xóa hoàn toàn · Số dư sau xóa: ${fmtMoney(afterStats.balance)} (Còn ${afterStats.txCount} GD)`
    : 'Đã xóa hoàn toàn khỏi sổ nợ';
  const deleteChanges: AuditChangeDetail[] = [
    {
      fieldLabel: 'Trạng thái giao dịch',
      before: `Tồn tại (${oldTx ? `${oldTx.type === 'ADD' ? '+' : '-'}${fmtMoney(oldTx.amount)}` : id})`,
      after: 'Đã xóa hoàn toàn',
    },
    ...(oldTx
      ? [
          {
            fieldLabel: 'Loại & Ngày GD',
            before: `${oldTx.type === 'ADD' ? 'Ghi nợ (+)' : 'Thu nợ (-)'} · ${oldTx.date || '-'}`,
            after: 'Đã hủy',
          },
          {
            fieldLabel: 'Dư nợ người này',
            before: fmtMoney(prevStats.balance),
            after: fmtMoney(afterStats.balance),
          },
          {
            fieldLabel: 'Số giao dịch còn lại',
            before: `${prevStats.txCount} GD`,
            after: `${afterStats.txCount} GD`,
          },
        ]
      : []),
    ...(oldTx?.note ? [{ fieldLabel: 'Ghi chú đã xóa', before: oldTx.note, after: '(Đã xóa)' }] : []),
    ...(oldTx?.billImage ? [{ fieldLabel: 'Ảnh hóa đơn', before: 'Có đính kèm ảnh bill', after: '(Đã xóa)' }] : []),
  ];

  const buildDeleteTxLog = () => ({
    action: 'DELETE_TRANSACTION' as const,
    actor: 'Chủ Sổ (Admin)',
    title: `Xóa giao dịch${debtorObj?.name ? `: ${debtorObj.name}` : ''}`,
    description: oldTx
      ? `Đã xóa giao dịch ${oldTx.type === 'ADD' ? 'ghi nợ (+)' : 'thu nợ (-)'} ${fmtMoney(oldTx.amount)} ngày ${oldTx.date || '-'} của ${debtorObj?.name || 'người nợ'}${oldTx.note ? ` (${oldTx.note})` : ''}. Dư nợ thay đổi: ${fmtMoney(prevStats.balance)} → ${fmtMoney(afterStats.balance)}.`
      : `Đã xóa giao dịch mã ${id}.`,
    debtorId: oldTx?.debtorId,
    debtorName: debtorObj?.name,
    amount: oldTx?.amount,
    beforeState: deleteBeforeState,
    afterState: deleteAfterState,
    changes: deleteChanges,
    metadata: {
      transactionId: id,
      date: oldTx?.date,
      type: oldTx?.type,
      category: oldTx?.category || 'DIRECT',
      prevBalance: prevStats.balance,
      afterBalance: afterStats.balance,
      remainingTxCount: afterStats.txCount,
      hadBillImage: Boolean(oldTx?.billImage),
    },
  });

  const rollbackDelete = () => {
    unmarkTxDeleted(id);
    saveTransactions(prevAllTxs);
  };

  beginClientMutation();
  try {
    const res = await fetch(`/api/owner/transaction/${id}`, {
      method: 'DELETE',
      headers: getAuthHeaders(),
    });
    const { data, errorMessage } = await parseApiJsonSafely(res);
    if (res.ok && data?.success) {
      const filtered = (data.transactions || []).filter((t: Transaction) => t.id !== id);
      saveTransactions(filtered);
      recordAuditLog(buildDeleteTxLog());
      return { success: true, transactions: filtered };
    }
    rollbackDelete();
    const errMsg = sanitizeClientError(data?.message || errorMessage, 'Không thể xóa giao dịch trên máy chủ. Dữ liệu đã được giữ nguyên.');
    recordAuditLog({
      action: 'OPERATION_FAILED',
      actor: 'Chủ Sổ (Admin)',
      title: 'Lỗi xóa giao dịch',
      description: `Không thể xóa giao dịch: ${errMsg}`,
      debtorId: oldTx?.debtorId,
      debtorName: debtorObj?.name,
      amount: oldTx?.amount,
      beforeState: deleteBeforeState,
      afterState: `Thất bại (Đã hoàn tác): ${errMsg}`,
    });
    return { success: false, transactions: prevAllTxs, message: errMsg };
  } catch (err: any) {
    rollbackDelete();
    const errMsg = sanitizeClientError(err?.message, 'Lỗi kết nối khi xóa giao dịch. Dữ liệu đã được giữ nguyên.');
    recordAuditLog({
      action: 'OPERATION_FAILED',
      actor: 'Chủ Sổ (Admin)',
      title: 'Lỗi kết nối khi xóa giao dịch',
      description: `Không thể xóa giao dịch: ${errMsg}`,
      debtorId: oldTx?.debtorId,
      debtorName: debtorObj?.name,
      amount: oldTx?.amount,
      beforeState: deleteBeforeState,
      afterState: `Thất bại (Đã hoàn tác): ${errMsg}`,
    });
    return { success: false, transactions: prevAllTxs, message: errMsg };
  } finally {
    endClientMutation();
  }
}

export async function apiSavePartySplit(
  party: Omit<PartySplit, 'id' | 'createdAt'> & { id?: string },
  transactions: Omit<Transaction, 'id' | 'createdAt'>[]
): Promise<{ success: boolean; parties?: PartySplit[]; transactions?: Transaction[]; message?: string }> {
  const totalAmt = Number(party.totalAmount);
  const splitAmt = Number(party.splitAmountPerPerson || 0);
  const invalidSubTx = (transactions || []).some((t) => {
    const a = Number(t.amount);
    return !t.debtorId || !Number.isFinite(a) || a <= 0 || a > 10_000_000_000 || (t.type !== 'ADD' && t.type !== 'SUB');
  });
  if (
    !party.name ||
    !party.name.trim() ||
    !Number.isFinite(totalAmt) ||
    totalAmt <= 0 ||
    totalAmt > 10_000_000_000 ||
    !Number.isFinite(splitAmt) ||
    splitAmt <= 0 ||
    !Array.isArray(transactions) ||
    transactions.length === 0 ||
    invalidSubTx
  ) {
    const errorMsg = 'Thông tin cuộc vui không hợp lệ (Tên, tổng tiền và các khoản chia phải lớn hơn 0)';
    recordAuditLog({
      action: 'OPERATION_FAILED',
      actor: 'Chủ Sổ (Admin)',
      title: 'Lỗi tạo cuộc chia tiền',
      description: errorMsg,
      amount: Number.isFinite(totalAmt) ? totalAmt : 0,
      beforeState: 'Nhập thông tin chia bill',
      afterState: `Thất bại: ${errorMsg}`,
      changes: [{ fieldLabel: 'Kết quả tạo cuộc vui', before: 'Đang tạo', after: 'Thất bại' }],
    });
    return { success: false, message: errorMsg };
  }

  const partyId = party.id || `party-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
  unmarkPartyDeleted(partyId);

  const createdTxs: Transaction[] = transactions.map((t, idx) => {
    const txId = (t as any).id || `tx-party-${partyId}-${t.debtorId || idx}`;
    unmarkTxDeleted(txId);
    return {
      ...t,
      amount: Math.round(Number(t.amount)),
      id: txId,
      partyId,
      createdAt: (t as any).createdAt || new Date().toISOString(),
    };
  });

  const newParty: PartySplit = {
    ...party,
    id: partyId,
    createdAt: (party as any).createdAt || new Date().toISOString(),
  };

  const prevParties = loadParties();
  const prevTxs = loadTransactions();
  const allParties = [...prevParties];
  const existingPartyIdx = allParties.findIndex((p) => p.id === partyId);
  if (existingPartyIdx >= 0) {
    allParties[existingPartyIdx] = newParty;
  } else {
    allParties.unshift(newParty);
  }

  const oldTxs = prevTxs.filter((t) => t.partyId !== partyId);
  const createdTxIds = new Set(createdTxs.map((t) => t.id));
  const updatedTxs = [...createdTxs, ...oldTxs.filter((t) => !createdTxIds.has(t.id))];
  saveParties(allParties);
  saveTransactions(updatedTxs);

  const debtorMap = new Map(loadDebtors().map((d) => [d.id, d.name]));
  const participantNames = (newParty.participantDebtorIds || []).map((did) => debtorMap.get(did) || did);
  const payerName =
    newParty.payerType === 'DEBTOR' || newParty.payerType === 'DEBTOR_ASSIGNED'
      ? `${debtorMap.get(newParty.payerDebtorId || '') || 'Thành viên nhóm'}${newParty.payerType === 'DEBTOR_ASSIGNED' ? ' (Ghi nợ lại cho người này)' : ''}`
      : 'Tôi (Chủ sổ trả trước)';
  const totalHeadcount = newParty.totalPeopleCount || createdTxs.length + (newParty.includeMe ? 1 : 0);

  const partyBeforeState = 'Chưa có cuộc chia tiền này';
  const partyAfterState = `Cuộc vui: "${newParty.name}" · Ngày ${newParty.date || '-'} · Tổng ${fmtMoney(newParty.totalAmount)} / ${totalHeadcount} người (${fmtMoney(newParty.splitAmountPerPerson || 0)}/người) · Tham gia: ${participantNames.join(', ') || '-'}`;
  const partyChanges: AuditChangeDetail[] = [
    { fieldLabel: 'Tên & Ngày cuộc vui', before: '-', after: `${newParty.name} (${newParty.date || '-'})` },
    { fieldLabel: 'Tổng tiền cuộc vui', before: '0 VNĐ', after: fmtMoney(newParty.totalAmount) },
    { fieldLabel: 'Số người chia bill', before: '0', after: `${totalHeadcount} người (${newParty.includeMe ? 'Có tính chủ sổ' : 'Không tính chủ sổ'})` },
    { fieldLabel: 'Đơn giá mỗi người', before: '0 VNĐ', after: fmtMoney(newParty.splitAmountPerPerson || 0) },
    { fieldLabel: 'Người thanh toán trước', before: '-', after: payerName },
    { fieldLabel: 'Thành viên tham gia', before: '-', after: participantNames.join(', ') || '(Không có)' },
    ...(newParty.note ? [{ fieldLabel: 'Ghi chú cuộc vui', before: '(Trống)', after: newParty.note }] : []),
    ...(newParty.billImage ? [{ fieldLabel: 'Ảnh hóa đơn nhóm', before: 'Không có', after: 'Đã đính kèm ảnh bill' }] : []),
  ];

  const buildSavePartyLog = () => ({
    action: 'ADD_PARTY' as const,
    actor: 'Chủ Sổ (Admin)',
    title: `Chia bill nhóm mới: ${newParty.name}`,
    description: `Tạo cuộc chia bill "${newParty.name}" ngày ${newParty.date || '-'}: Tổng ${fmtMoney(newParty.totalAmount)} chia ${totalHeadcount} người (${fmtMoney(newParty.splitAmountPerPerson || 0)}/người). Thanh toán trước: ${payerName}. Tham gia: ${participantNames.join(', ')}. Đã sinh ${createdTxs.length} giao dịch con.`,
    amount: newParty.totalAmount,
    beforeState: partyBeforeState,
    afterState: partyAfterState,
    changes: partyChanges,
    metadata: {
      partyId,
      date: newParty.date,
      totalAmount: newParty.totalAmount,
      splitAmountPerPerson: newParty.splitAmountPerPerson,
      totalPeopleCount: totalHeadcount,
      includeMe: Boolean(newParty.includeMe),
      payerType: newParty.payerType || 'ME',
      payerName,
      participants: participantNames,
      generatedTxCount: createdTxs.length,
      hasBillImage: Boolean(newParty.billImage),
    },
  });

  const rollbackSave = () => {
    saveParties(prevParties);
    saveTransactions(prevTxs);
  };

  beginClientMutation();
  try {
    const res = await fetch('/api/owner/party-split', {
      method: 'POST',
      headers: getAuthHeaders(),
      body: JSON.stringify({ party: newParty, transactions: createdTxs }),
    });
    const { data, errorMessage } = await parseApiJsonSafely(res);
    if (data) {
      if (res.ok && data.success) {
        const syncedParties = smartMergeParties(data.parties || allParties);
        const syncedTxs = [...(Array.isArray(data.transactions) ? data.transactions : updatedTxs)].sort(
          (a, b) => new Date(b.date || b.createdAt).getTime() - new Date(a.date || a.createdAt).getTime()
        );
        saveParties(syncedParties);
        saveTransactions(syncedTxs);
        recordAuditLog(buildSavePartyLog());
        return { success: true, parties: syncedParties, transactions: syncedTxs };
      }
      rollbackSave();
      const errMsg = sanitizeClientError(data.message, 'Không thể lưu chia tiền lên Google Sheets');
      recordAuditLog({
        action: 'OPERATION_FAILED',
        actor: 'Chủ Sổ (Admin)',
        title: 'Lỗi tạo cuộc chia tiền',
        description: `Không thể tạo cuộc chia bill "${newParty.name}": ${errMsg}`,
        amount: newParty.totalAmount,
        beforeState: partyBeforeState,
        afterState: `Thất bại: ${errMsg}`,
        changes: [{ fieldLabel: 'Kết quả thao tác', before: 'Đang tạo', after: `Lỗi: ${errMsg}` }],
      });
      return { success: false, message: errMsg };
    }
    rollbackSave();
    recordAuditLog({
      action: 'OPERATION_FAILED',
      actor: 'Chủ Sổ (Admin)',
      title: 'Lỗi tạo cuộc chia tiền',
      description: `Không thể tạo cuộc chia bill "${newParty.name}": ${errorMessage}`,
      amount: newParty.totalAmount,
      beforeState: partyBeforeState,
      afterState: `Thất bại: ${errorMessage}`,
    });
    return { success: false, message: errorMessage };
  } catch (err: any) {
    rollbackSave();
    const errMsg = sanitizeClientError(err?.message, 'Lỗi kết nối khi lưu chia tiền');
    recordAuditLog({
      action: 'OPERATION_FAILED',
      actor: 'Chủ Sổ (Admin)',
      title: 'Lỗi kết nối khi tạo cuộc chia tiền',
      description: `Không thể tạo cuộc chia bill "${newParty.name}": ${errMsg}`,
      amount: newParty.totalAmount,
      beforeState: partyBeforeState,
      afterState: `Thất bại: ${errMsg}`,
    });
    return {
      success: false,
      message: errMsg,
    };
  } finally {
    endClientMutation();
  }
}

export async function apiDeletePartySplit(
  partyId: string
): Promise<{ success: boolean; parties?: PartySplit[]; transactions?: Transaction[]; message?: string }> {
  markPartyDeleted(partyId);
  const currentTxs = loadTransactions();
  currentTxs.filter((t) => t.partyId === partyId).forEach((t) => markTxDeleted(t.id));

  const oldParty = loadParties().find((p) => p.id === partyId);
  const removedTxs = currentTxs.filter((t) => t.partyId === partyId);
  const debtorMap = new Map(loadDebtors().map((d) => [d.id, d.name]));
  const deletedParticipants = (oldParty?.participantDebtorIds || []).map((did) => debtorMap.get(did) || did);

  const partyDeleteBeforeState = `Cuộc vui: "${oldParty?.name || partyId}" · Ngày ${oldParty?.date || '-'} · Tổng ${fmtMoney(oldParty?.totalAmount || 0)} · ${removedTxs.length} giao dịch con (${deletedParticipants.join(', ') || '-'})`;
  const partyDeleteAfterState = 'Đã hủy cuộc vui và thu hồi toàn bộ khoản phân bổ nợ liên quan';
  const partyDeleteChanges: AuditChangeDetail[] = [
    { fieldLabel: 'Trạng thái cuộc vui', before: `Tồn tại (${oldParty?.name || partyId})`, after: 'Đã xóa hoàn toàn' },
    { fieldLabel: 'Tổng tiền chia bill', before: fmtMoney(oldParty?.totalAmount || 0), after: '0 VNĐ' },
    { fieldLabel: 'Giao dịch phân bổ bị thu hồi', before: `${removedTxs.length} giao dịch`, after: '0 (Đã xóa)' },
    ...(deletedParticipants.length > 0
      ? [{ fieldLabel: 'Thành viên liên quan', before: deletedParticipants.join(', '), after: 'Đã hoàn tác dư nợ' }]
      : []),
  ];

  const buildDeletePartyLog = () => ({
    action: 'DELETE_PARTY' as const,
    actor: 'Chủ Sổ (Admin)',
    title: `Xóa cuộc chia tiền: ${oldParty?.name || partyId}`,
    description: `Đã xóa cuộc chia bill "${oldParty?.name || partyId}" (ngày ${oldParty?.date || '-'}, tổng ${fmtMoney(oldParty?.totalAmount || 0)}) và thu hồi ${removedTxs.length} giao dịch phân bổ của ${deletedParticipants.join(', ') || 'các thành viên'}.`,
    amount: oldParty?.totalAmount,
    beforeState: partyDeleteBeforeState,
    afterState: partyDeleteAfterState,
    changes: partyDeleteChanges,
    metadata: {
      partyId,
      date: oldParty?.date,
      deletedTxCount: removedTxs.length,
      participants: deletedParticipants,
      totalAmount: oldParty?.totalAmount || 0,
    },
  });

  const prevParties = loadParties();
  const prevTxs = loadTransactions();
  const currentParties = prevParties.filter((p) => p.id !== partyId);
  const filteredTxs = prevTxs.filter((t) => t.partyId !== partyId);
  saveParties(currentParties);
  saveTransactions(filteredTxs);

  const rollbackDelete = () => {
    unmarkPartyDeleted(partyId);
    removedTxs.forEach((t) => unmarkTxDeleted(t.id));
    saveParties(prevParties);
    saveTransactions(prevTxs);
  };

  beginClientMutation();
  try {
    const res = await fetch(`/api/owner/party-split/${partyId}`, {
      method: 'DELETE',
      headers: getAuthHeaders(),
    });
    const { data, errorMessage } = await parseApiJsonSafely(res);
    if (res.ok && data?.success) {
      const finalParties = (data.parties || []).filter((p: PartySplit) => p.id !== partyId);
      const finalTxs = (data.transactions || []).filter((t: Transaction) => t.partyId !== partyId);
      saveParties(finalParties);
      saveTransactions(finalTxs);
      recordAuditLog(buildDeletePartyLog());
      return { success: true, parties: finalParties, transactions: finalTxs };
    }
    rollbackDelete();
    const errMsg = sanitizeClientError(data?.message || errorMessage, 'Không thể xóa cuộc chia tiền trên máy chủ. Dữ liệu đã được giữ nguyên.');
    recordAuditLog({
      action: 'OPERATION_FAILED',
      actor: 'Chủ Sổ (Admin)',
      title: 'Lỗi xóa cuộc chia tiền',
      description: `Không thể xóa cuộc chia bill "${oldParty?.name || partyId}": ${errMsg}`,
      amount: oldParty?.totalAmount,
      beforeState: partyDeleteBeforeState,
      afterState: `Thất bại (Đã hoàn tác): ${errMsg}`,
    });
    return { success: false, parties: prevParties, transactions: prevTxs, message: errMsg };
  } catch (err: any) {
    rollbackDelete();
    const errMsg = sanitizeClientError(err?.message, 'Lỗi kết nối khi xóa cuộc chia tiền. Dữ liệu đã được giữ nguyên.');
    recordAuditLog({
      action: 'OPERATION_FAILED',
      actor: 'Chủ Sổ (Admin)',
      title: 'Lỗi kết nối khi xóa cuộc chia tiền',
      description: `Không thể xóa cuộc chia bill "${oldParty?.name || partyId}": ${errMsg}`,
      amount: oldParty?.totalAmount,
      beforeState: partyDeleteBeforeState,
      afterState: `Thất bại (Đã hoàn tác): ${errMsg}`,
    });
    return { success: false, parties: prevParties, transactions: prevTxs, message: errMsg };
  } finally {
    endClientMutation();
  }
}

export async function apiUpdatePartySplit(
  partyId: string,
  party: Omit<PartySplit, 'id' | 'createdAt'>,
  transactions: Omit<Transaction, 'id' | 'createdAt'>[]
): Promise<{ success: boolean; parties?: PartySplit[]; transactions?: Transaction[]; message?: string }> {
  const totalAmt = Number(party.totalAmount);
  const splitAmt = Number(party.splitAmountPerPerson || 0);
  const invalidSubTx = (transactions || []).some((t) => {
    const a = Number(t.amount);
    return !t.debtorId || !Number.isFinite(a) || a <= 0 || a > 10_000_000_000 || (t.type !== 'ADD' && t.type !== 'SUB');
  });
  if (
    !partyId ||
    !party.name ||
    !party.name.trim() ||
    !Number.isFinite(totalAmt) ||
    totalAmt <= 0 ||
    totalAmt > 10_000_000_000 ||
    !Number.isFinite(splitAmt) ||
    splitAmt <= 0 ||
    !Array.isArray(transactions) ||
    transactions.length === 0 ||
    invalidSubTx
  ) {
    return {
      success: false,
      message: 'Thông tin cập nhật cuộc vui không hợp lệ (Tên, tổng tiền và các khoản chia phải lớn hơn 0).',
    };
  }

  unmarkPartyDeleted(partyId);
  const prevParties = loadParties();
  const prevTxs = loadTransactions();
  const oldTxs = prevTxs.filter((t) => t.partyId === partyId);
  oldTxs.forEach((t) => markTxDeleted(t.id));

  const allParties = [...prevParties];
  const existingIndex = allParties.findIndex((p) => p.id === partyId);
  const oldParty = existingIndex >= 0 ? allParties[existingIndex] : undefined;

  const updatedParty: PartySplit = {
    ...party,
    id: partyId,
    createdAt: existingIndex >= 0 ? allParties[existingIndex].createdAt : new Date().toISOString(),
  };

  if (existingIndex >= 0) {
    allParties[existingIndex] = updatedParty;
  } else {
    allParties.unshift(updatedParty);
  }

  const createdTxs: Transaction[] = transactions.map((t, idx) => {
    const txId = (t as any).id || `tx-party-${partyId}-${t.debtorId || idx}`;
    unmarkTxDeleted(txId);
    return {
      ...t,
      amount: Math.round(Number(t.amount)),
      id: txId,
      partyId,
      createdAt: (t as any).createdAt || new Date().toISOString(),
    };
  });

  const baseTxs = prevTxs.filter((t) => t.partyId !== partyId);
  const createdIds = new Set(createdTxs.map((t) => t.id));
  const updatedTxs = [...createdTxs, ...baseTxs.filter((t) => !createdIds.has(t.id))];
  saveParties(allParties);
  saveTransactions(updatedTxs);

  const debtorMap = new Map(loadDebtors().map((d) => [d.id, d.name]));
  const oldParticipantIds = oldParty?.participantDebtorIds || [];
  const newParticipantIds = updatedParty.participantDebtorIds || [];
  const oldNames = oldParticipantIds.map((did) => debtorMap.get(did) || did);
  const newNames = newParticipantIds.map((did) => debtorMap.get(did) || did);
  const addedParticipants = newParticipantIds.filter((did) => !oldParticipantIds.includes(did)).map((did) => debtorMap.get(did) || did);
  const removedParticipants = oldParticipantIds.filter((did) => !newParticipantIds.includes(did)).map((did) => debtorMap.get(did) || did);

  const resolvePayer = (p?: Partial<PartySplit>) =>
    p?.payerType === 'DEBTOR' || p?.payerType === 'DEBTOR_ASSIGNED'
      ? debtorMap.get(p.payerDebtorId || '') || 'Thành viên nhóm'
      : 'Tôi (Chủ sổ)';

  const partyUpdateChanges: AuditChangeDetail[] = [];
  if (oldParty) {
    if (oldParty.name !== updatedParty.name) {
      partyUpdateChanges.push({ fieldLabel: 'Tên cuộc vui', before: oldParty.name, after: updatedParty.name });
    }
    if ((oldParty.date || '') !== (updatedParty.date || '')) {
      partyUpdateChanges.push({ fieldLabel: 'Ngày tổ chức', before: oldParty.date || '-', after: updatedParty.date || '-' });
    }
    if (oldParty.totalAmount !== updatedParty.totalAmount) {
      partyUpdateChanges.push({
        fieldLabel: 'Tổng tiền',
        before: fmtMoney(oldParty.totalAmount),
        after: fmtMoney(updatedParty.totalAmount),
      });
    }
    if ((oldParty.splitAmountPerPerson || 0) !== (updatedParty.splitAmountPerPerson || 0)) {
      partyUpdateChanges.push({
        fieldLabel: 'Tiền mỗi người',
        before: fmtMoney(oldParty.splitAmountPerPerson || 0),
        after: fmtMoney(updatedParty.splitAmountPerPerson || 0),
      });
    }
    if ((oldParty.totalPeopleCount || 0) !== (updatedParty.totalPeopleCount || 0)) {
      partyUpdateChanges.push({
        fieldLabel: 'Số người chia',
        before: `${oldParty.totalPeopleCount} người`,
        after: `${updatedParty.totalPeopleCount} người`,
      });
    }
    if (
      (oldParty.payerType || 'ME') !== (updatedParty.payerType || 'ME') ||
      (oldParty.payerDebtorId || '') !== (updatedParty.payerDebtorId || '') ||
      Boolean(oldParty.includeMe) !== Boolean(updatedParty.includeMe)
    ) {
      partyUpdateChanges.push({
        fieldLabel: 'Trường hợp chia & Người trả',
        before: `${resolvePayer(oldParty)} (${oldParty.includeMe !== false ? 'Có tham gia' : 'Không tham gia - trả hộ'})`,
        after: `${resolvePayer(updatedParty)} (${updatedParty.includeMe !== false ? 'Có tham gia' : 'Không tham gia - trả hộ'})`,
      });
    }
    if (addedParticipants.length > 0 || removedParticipants.length > 0) {
      partyUpdateChanges.push({
        fieldLabel: 'Thành viên tham gia',
        before: oldNames.join(', ') || '(Trống)',
        after: newNames.join(', ') || '(Trống)',
      });
    }
    if ((oldParty.note || '') !== (updatedParty.note || '')) {
      partyUpdateChanges.push({
        fieldLabel: 'Ghi chú',
        before: oldParty.note || '(Trống)',
        after: updatedParty.note || '(Trống)',
      });
    }
    if ((oldParty.billImage || '') !== (updatedParty.billImage || '')) {
      partyUpdateChanges.push({
        fieldLabel: 'Ảnh hóa đơn nhóm',
        before: oldParty.billImage ? 'Có ảnh cũ' : 'Không có',
        after: updatedParty.billImage ? 'Đã cập nhật ảnh mới' : 'Đã gỡ ảnh',
      });
    }
  }
  if (partyUpdateChanges.length === 0) {
    partyUpdateChanges.push({
      fieldLabel: 'Thông tin cuộc vui',
      before: updatedParty.name,
      after: `${updatedParty.name} (Đã cập nhật chia tiền)`,
    });
  }

  const partyUpdateBeforeState = oldParty
    ? `Cuộc vui: "${oldParty.name}" · Ngày ${oldParty.date || '-'} · Tổng ${fmtMoney(oldParty.totalAmount)} · ${oldParty.totalPeopleCount} người (${oldNames.join(', ') || '-'})`
    : 'Chưa có thông tin cũ';
  const partyUpdateAfterState = `Cuộc vui: "${updatedParty.name}" · Ngày ${updatedParty.date || '-'} · Tổng ${fmtMoney(updatedParty.totalAmount)} · ${updatedParty.totalPeopleCount} người (${newNames.join(', ') || '-'})`;

  const buildUpdatePartyLog = () => ({
    action: 'UPDATE_PARTY' as const,
    actor: 'Chủ Sổ (Admin)',
    title: `Sửa cuộc chia bill: ${updatedParty.name}`,
    description: `Cập nhật cuộc chia bill "${updatedParty.name}" ngày ${updatedParty.date || '-'} (Tổng ${fmtMoney(updatedParty.totalAmount)} / ${updatedParty.totalPeopleCount} người, ${fmtMoney(updatedParty.splitAmountPerPerson || 0)}/người).${addedParticipants.length ? ` Thêm: ${addedParticipants.join(', ')}.` : ''}${removedParticipants.length ? ` Gỡ: ${removedParticipants.join(', ')}.` : ''}`,
    amount: updatedParty.totalAmount,
    beforeState: partyUpdateBeforeState,
    afterState: partyUpdateAfterState,
    changes: partyUpdateChanges,
    metadata: {
      partyId,
      date: updatedParty.date,
      totalAmount: updatedParty.totalAmount,
      splitAmountPerPerson: updatedParty.splitAmountPerPerson,
      totalPeopleCount: updatedParty.totalPeopleCount,
      participants: newNames,
      addedParticipants,
      removedParticipants,
      payerName: resolvePayer(updatedParty),
      hasBillImage: Boolean(updatedParty.billImage),
    },
  });

  const rollbackUpdate = () => {
    oldTxs.forEach((t) => unmarkTxDeleted(t.id));
    saveParties(prevParties);
    saveTransactions(prevTxs);
  };

  beginClientMutation();
  try {
    const res = await fetch(`/api/owner/party-split/${partyId}`, {
      method: 'PUT',
      headers: getAuthHeaders(),
      body: JSON.stringify({ party: updatedParty, transactions: createdTxs }),
    });
    const { data, errorMessage } = await parseApiJsonSafely(res);
    if (data) {
      if (res.ok && data.success) {
        const syncedParties = smartMergeParties(data.parties || allParties);
        const syncedTxs = [...(Array.isArray(data.transactions) ? data.transactions : updatedTxs)].sort(
          (a, b) => new Date(b.date || b.createdAt).getTime() - new Date(a.date || a.createdAt).getTime()
        );
        saveParties(syncedParties);
        saveTransactions(syncedTxs);
        recordAuditLog(buildUpdatePartyLog());
        return { success: true, parties: syncedParties, transactions: syncedTxs };
      }
      rollbackUpdate();
      const errMsg = sanitizeClientError(data.message, 'Không thể cập nhật chia tiền lên Google Sheets');
      recordAuditLog({
        action: 'OPERATION_FAILED',
        actor: 'Chủ Sổ (Admin)',
        title: 'Lỗi sửa cuộc chia tiền',
        description: `Không thể cập nhật cuộc chia bill "${updatedParty.name}": ${errMsg}`,
        amount: updatedParty.totalAmount,
        beforeState: partyUpdateBeforeState,
        afterState: `Thất bại: ${errMsg}`,
        changes: [{ fieldLabel: 'Kết quả thao tác', before: 'Đang lưu', after: `Lỗi: ${errMsg}` }],
      });
      return { success: false, message: errMsg };
    }
    rollbackUpdate();
    recordAuditLog({
      action: 'OPERATION_FAILED',
      actor: 'Chủ Sổ (Admin)',
      title: 'Lỗi sửa cuộc chia tiền',
      description: `Không thể cập nhật cuộc chia bill "${updatedParty.name}": ${errorMessage}`,
      amount: updatedParty.totalAmount,
      beforeState: partyUpdateBeforeState,
      afterState: `Thất bại: ${errorMessage}`,
    });
    return { success: false, message: errorMessage };
  } catch (err: any) {
    rollbackUpdate();
    const errMsg = sanitizeClientError(err?.message, 'Lỗi kết nối khi cập nhật chia tiền');
    recordAuditLog({
      action: 'OPERATION_FAILED',
      actor: 'Chủ Sổ (Admin)',
      title: 'Lỗi kết nối khi sửa cuộc chia tiền',
      description: `Không thể cập nhật cuộc chia bill "${updatedParty.name}": ${errMsg}`,
      amount: updatedParty.totalAmount,
      beforeState: partyUpdateBeforeState,
      afterState: `Thất bại: ${errMsg}`,
    });
    return {
      success: false,
      message: errMsg,
    };
  } finally {
    endClientMutation();
  }
}

export async function apiSaveSettings(
  settings: AppSettings,
  prevSettingsSnapshot?: AppSettings
): Promise<{ success: boolean; settings?: AppSettings; message?: string }> {
  // Lấy cài đặt cũ để so sánh trước và sau khi lưu toàn diện mọi trường
  const oldSettings = prevSettingsSnapshot || loadSettings();
  const settingsChanges: AuditChangeDetail[] = [];

  const diffStr = (key: keyof AppSettings, label: string, emptyVal = '(Trống)') => {
    const prev = String(oldSettings[key] ?? '').trim();
    const next = String(settings[key] ?? '').trim();
    if (prev !== next) {
      settingsChanges.push({
        field: String(key),
        fieldLabel: label,
        before: prev || emptyVal,
        after: next || emptyVal,
      });
    }
  };

  diffStr('ownerName', 'Tên chủ sổ');
  diffStr('ownerPhone', 'SĐT chủ sổ');
  diffStr('bankId', 'Mã ngân hàng');
  diffStr('bankName', 'Tên ngân hàng');
  diffStr('accountNumber', 'Số tài khoản');
  diffStr('accountName', 'Tên chủ tài khoản');
  if ((oldSettings.ownerPassword || '') !== (settings.ownerPassword || '')) {
    settingsChanges.push({
      field: 'ownerPassword',
      fieldLabel: 'Mật khẩu quản trị',
      before: maskSecret(oldSettings.ownerPassword),
      after: `Đã đổi mới (${(settings.ownerPassword || '').trim().length} ký tự)`,
    });
  }
  diffStr('defaultQrMode', 'Chế độ mã VietQR');
  diffStr('vietQrTemplate', 'Mẫu khung VietQR');
  diffStr('appTitle', 'Tiêu đề sổ', '(Mặc định)');
  diffStr('appSubtitle', 'Mô tả phụ', '(Mặc định)');
  diffStr('guestAnnouncement', 'Thông báo ghim cho khách');
  diffStr('settledThankYouNote', 'Lời cảm ơn tất toán');
  diffStr('lookupInstructionText', 'Hướng dẫn tra cứu');
  diffStr('lookupGuideTemplate', 'Mẫu tin nhắn chia sẻ');
  diffStr('autoLockTimeout', 'Tự động khóa khi rời app');
  diffStr('themeColor', 'Màu chủ đạo');
  diffStr('debtorCardLayout', 'Kiểu hiển thị thẻ');
  if ((oldSettings.showSummaryStats ?? true) !== (settings.showSummaryStats ?? true)) {
    settingsChanges.push({
      field: 'showSummaryStats',
      fieldLabel: 'Hiện thống kê tổng quan',
      before: (oldSettings.showSummaryStats ?? true) ? 'Bật' : 'Tắt',
      after: (settings.showSummaryStats ?? true) ? 'Bật' : 'Tắt',
    });
  }
  diffStr('googleAppsScriptUrl', 'URL Apps Script Webhook');
  diffStr('googleSheetUrl', 'Link Google Sheets');
  if ((oldSettings.autoSyncGoogleSheets ?? false) !== (settings.autoSyncGoogleSheets ?? false)) {
    settingsChanges.push({
      field: 'autoSyncGoogleSheets',
      fieldLabel: 'Tự động đồng bộ Google Sheets',
      before: oldSettings.autoSyncGoogleSheets ? 'Bật' : 'Tắt',
      after: settings.autoSyncGoogleSheets ? 'Bật' : 'Tắt',
    });
  }

  const settingsBeforeState = `Ngân hàng: ${oldSettings.bankName || oldSettings.bankId || '-'} (STK: ${oldSettings.accountNumber || '-'}) · Chủ sổ: ${oldSettings.ownerName || '-'} · Tự khóa: ${oldSettings.autoLockTimeout || 'IMMEDIATE'}`;
  const settingsAfterState = `Ngân hàng: ${settings.bankName || settings.bankId || '-'} (STK: ${settings.accountNumber || '-'}) · Chủ sổ: ${settings.ownerName || '-'} · Tự khóa: ${settings.autoLockTimeout || 'IMMEDIATE'}`;

  const recordSettingsLogIfChanged = (saved: AppSettings) => {
    // Tránh ghi log thừa khi chỉ cập nhật timestamp đồng bộ nền (lastGoogleSheetSyncAt)
    if (settingsChanges.length === 0) return;
    const changedLabels = settingsChanges.map((c) => c.fieldLabel).join(', ');
    recordAuditLog({
      action: 'UPDATE_SETTINGS',
      actor: 'Chủ Sổ (Admin)',
      title: `Cập nhật cài đặt (${settingsChanges.length} mục)`,
      description: `Đã thay đổi: ${changedLabels}. Tài khoản nhận hiện tại: ${saved.bankName || saved.bankId} (${saved.accountNumber || 'Chưa có STK'}).`,
      beforeState: settingsBeforeState,
      afterState: settingsAfterState,
      changes: settingsChanges,
      metadata: {
        changedFields: settingsChanges.map((c) => c.field || c.fieldLabel),
        changedCount: settingsChanges.length,
        bankId: saved.bankId,
        autoLockTimeout: saved.autoLockTimeout || 'IMMEDIATE',
      },
    });
  };

  // 1. Immediately save to local client storage (sensitive fields stay in RAM only)
  if (settings.googleAppsScriptUrl !== undefined) {
    setMemoryAppsScriptUrl(settings.googleAppsScriptUrl);
  }
  saveSettings(settings);

  // 2. Try server API with authenticated session headers
  beginClientMutation();
  try {
    const res = await fetch('/api/owner/settings', {
      method: 'PUT',
      headers: getAuthHeaders(),
      body: JSON.stringify(settings),
    });
    const { data, errorMessage } = await parseApiJsonSafely(res);
    if (data) {
      if (res.ok && data.success && data.settings) {
        if (typeof data.token === 'string' && data.token) {
          setStoredOwnerToken(data.token);
        }
        if (data.settings.googleAppsScriptUrl) {
          setMemoryAppsScriptUrl(data.settings.googleAppsScriptUrl);
        }
        saveSettings(data.settings);
        recordSettingsLogIfChanged(data.settings);
        return { success: true, settings: data.settings };
      }
      saveSettings(oldSettings);
      if (oldSettings.googleAppsScriptUrl !== undefined) {
        setMemoryAppsScriptUrl(oldSettings.googleAppsScriptUrl);
      }
      const errMsg = sanitizeClientError(data.message, 'Không thể lưu cài đặt lúc này.');
      if (settingsChanges.length > 0) {
        recordAuditLog({
          action: 'OPERATION_FAILED',
          actor: 'Chủ Sổ (Admin)',
          title: 'Lỗi lưu cài đặt hệ thống',
          description: `Không thể lưu ${settingsChanges.length} thay đổi cài đặt: ${errMsg}`,
          beforeState: settingsBeforeState,
          afterState: `Thất bại (Đã hoàn tác): ${errMsg}`,
          changes: [{ fieldLabel: 'Kết quả lưu cài đặt', before: 'Đang lưu', after: `Lỗi: ${errMsg}` }],
        });
      }
      return {
        success: false,
        settings: oldSettings,
        message: errMsg,
      };
    }
    saveSettings(oldSettings);
    if (oldSettings.googleAppsScriptUrl !== undefined) {
      setMemoryAppsScriptUrl(oldSettings.googleAppsScriptUrl);
    }
    if (settingsChanges.length > 0) {
      recordAuditLog({
        action: 'OPERATION_FAILED',
        actor: 'Chủ Sổ (Admin)',
        title: 'Lỗi lưu cài đặt hệ thống',
        description: `Không thể lưu cài đặt lên máy chủ: ${errorMessage}`,
        beforeState: settingsBeforeState,
        afterState: `Thất bại: ${errorMessage}`,
      });
    }
    return {
      success: false,
      settings: oldSettings,
      message: errorMessage,
    };
  } catch (err: any) {
    console.warn('Server saveSettings notice:', err);
    saveSettings(oldSettings);
    if (oldSettings.googleAppsScriptUrl !== undefined) {
      setMemoryAppsScriptUrl(oldSettings.googleAppsScriptUrl);
    }
    const errMsg = 'Lỗi kết nối khi lưu cài đặt. Vui lòng thử lại.';
    if (settingsChanges.length > 0) {
      recordAuditLog({
        action: 'OPERATION_FAILED',
        actor: 'Chủ Sổ (Admin)',
        title: 'Lỗi kết nối khi lưu cài đặt',
        description: `Không thể lưu cài đặt lên máy chủ: ${sanitizeClientError(err?.message, errMsg)}`,
        beforeState: settingsBeforeState,
        afterState: 'Thất bại: Mất kết nối',
      });
    }
    return { success: false, settings: oldSettings, message: errMsg };
  } finally {
    endClientMutation();
  }
}

// --- GUEST APIS (LOOKUP BY PIN) ---
export async function apiGuestLookup(
  pin: string,
  options?: { silent?: boolean; fresh?: boolean }
): Promise<{
  success: boolean;
  debtor?: Debtor;
  transactions?: Transaction[];
  settings?: AppSettings;
  errorCode?: CloudErrorCode;
  needsScriptUpgrade?: boolean;
  message?: string;
  clientMeta?: LoginClientMeta;
  authLatencyMs?: number;
}> {
  const cleanPin = pin.trim();
  const cleanPinLower = cleanPin.toLowerCase();
  const isSilent = Boolean(options?.silent);
  const clientAuditLogId = `log-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
  const clientEnv = isSilent ? undefined : getAuditEnvironmentContext();

  const recordLookupAudit = (
    debtor: Debtor,
    txs: Transaction[] = [],
    source: string,
    extra?: { clientMeta?: LoginClientMeta; authLatencyMs?: number; auditLogId?: string; skipRemoteSync?: boolean }
  ) => {
    if (isSilent) return;
    try {
      const env = clientEnv || getAuditEnvironmentContext();
      const stats = getDebtorAuditStats(debtor.id, txs);
      const balanceStr = fmtMoney(stats.balance);
      const safePin = (debtor.pin || cleanPin).trim();
      const settledStatus = stats.balance <= 0 ? 'Đã tất toán (0đ)' : 'Còn dư nợ';
      const sortedDates = txs
        .map((t) => t.date || (t.createdAt ? t.createdAt.slice(0, 10) : ''))
        .filter(Boolean)
        .sort()
        .reverse();
      const latestTxDate = sortedDates[0] || undefined;
      const ipStr = extra?.clientMeta?.clientIp || 'Không xác định';
      const locStr = extra?.clientMeta?.locationHint || '';
      const latencyStr = typeof extra?.authLatencyMs === 'number' ? `${extra.authLatencyMs} ms` : undefined;

      const lookupBeforeState = 'Trạng thái khách: Chưa đăng nhập tra cứu';
      const lookupAfterState = `Đã xác thực mã PIN: ${safePin} (${source}) · IP ${ipStr}${locStr ? ` (${locStr})` : ''} · Đối soát số dư ${balanceStr} (${stats.txCount} giao dịch)`;
      const lookupChanges: AuditChangeDetail[] = [
        { fieldLabel: 'Mã PIN tra cứu', before: 'Chưa nhập', after: `Khớp PIN (${safePin})` },
        { fieldLabel: 'Nguồn dữ liệu', before: '-', after: source },
        { fieldLabel: 'Địa chỉ IP', before: '-', after: ipStr },
        ...(locStr ? [{ fieldLabel: 'Vị trí / Khu vực', before: '-', after: locStr }] : []),
        { fieldLabel: 'Thiết bị & Trình duyệt', before: '-', after: `${env.device || 'Không rõ'} (${env.appMode || 'Web'})` },
        ...(env.networkInfo ? [{ fieldLabel: 'Kết nối mạng', before: '-', after: env.networkInfo }] : []),
        ...(latencyStr ? [{ fieldLabel: 'Độ trễ tra cứu', before: '-', after: latencyStr }] : []),
        { fieldLabel: 'Dư nợ đối soát', before: 'Ẩn', after: `${balanceStr} (${stats.txCount} GD · Gồm ${stats.splitCount} bill nhóm)` },
        { fieldLabel: 'Tổng nợ / Đã trả', before: '-', after: `Nợ ${fmtMoney(stats.addTotal)} · Đã trả ${fmtMoney(stats.subTotal)} · ${settledStatus}` },
      ];

      recordAuditLog(
        {
          action: 'GUEST_LOOKUP',
          actor: `Khách: ${debtor.name}`,
          title: `Khách tra cứu sổ nợ: ${debtor.name}`,
          description: `Khách "${debtor.name}" đã tra cứu bảng đối soát (PIN: ${safePin}, Nguồn: ${source}). IP: ${ipStr}${locStr ? ` (${locStr})` : ''} · Thiết bị: ${env.device || 'Web'}. Dư nợ hiện tại: ${balanceStr} qua ${stats.txCount} giao dịch (Tổng vay ${fmtMoney(stats.addTotal)}, đã trả ${fmtMoney(stats.subTotal)}).`,
          debtorId: debtor.id,
          debtorName: debtor.name,
          amount: stats.balance,
          beforeState: lookupBeforeState,
          afterState: lookupAfterState,
          changes: lookupChanges,
          metadata: {
            pin: safePin,
            source,
            balance: stats.balance,
            totalAdd: stats.addTotal,
            totalSub: stats.subTotal,
            txCount: stats.txCount,
            splitCount: stats.splitCount,
            settledStatus,
            ...(latestTxDate ? { latestTxDate } : {}),
            clientIp: ipStr,
            ...(locStr ? { locationHint: locStr } : {}),
            ...(typeof extra?.authLatencyMs === 'number' ? { authLatencyMs: extra.authLatencyMs } : {}),
            ...(extra?.clientMeta?.serverOrigin ? { serverOrigin: extra.clientMeta.serverOrigin } : {}),
            lookupTime: new Date().toISOString(),
          },
        },
        {
          ...(extra?.auditLogId ? { id: extra.auditLogId } : {}),
          skipRemoteSync: Boolean(extra?.skipRemoteSync),
        }
      );
    } catch (err) {
      console.warn('recordLookupAudit error:', err);
    }
  };

  let serverResponded = false;
  let serverClientMeta: LoginClientMeta | undefined;
  let serverLatencyMs: number | undefined;

  try {
    const res = await fetch('/api/guest/lookup', {
      method: 'POST',
      cache: 'no-store',
      headers: {
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        pin: cleanPin,
        ...(options?.fresh ? { fresh: true } : {}),
        ...(isSilent ? { silent: true } : { auditLogId: clientAuditLogId, clientEnv }),
      }),
    });
    const contentType = res.headers.get('content-type') || '';
    if (contentType.includes('application/json')) {
      serverResponded = true;
      const data = await res.json();
      serverClientMeta = data.clientMeta;
      serverLatencyMs = typeof data.authLatencyMs === 'number' ? data.authLatencyMs : undefined;

      if (res.ok && data.success && data.debtor) {
        recordLookupAudit(data.debtor, data.transactions || [], 'Cloud Server', {
          clientMeta: serverClientMeta,
          authLatencyMs: serverLatencyMs,
          auditLogId: typeof data.auditLogId === 'string' ? data.auditLogId : clientAuditLogId,
          skipRemoteSync: Boolean(data.auditLogId),
        });
        return {
          success: true,
          debtor: data.debtor,
          transactions: data.transactions,
          settings: data.settings,
          clientMeta: serverClientMeta,
          authLatencyMs: serverLatencyMs,
        };
      }
      if (
        data.code === 'SERVICE_UNAVAILABLE' ||
        data.code === 'SHEETS_NOT_CONFIGURED' ||
        data.code === 'SHEETS_LEGACY_SCRIPT' ||
        data.code === 'SHEETS_UNAVAILABLE'
      ) {
        return {
          success: false,
          errorCode: 'SHEETS_UNAVAILABLE',
          needsScriptUpgrade: false,
          message: 'Hệ thống đang tạm gián đoạn kết nối. Vui lòng thử lại sau.',
          clientMeta: serverClientMeta,
          authLatencyMs: serverLatencyMs,
        };
      }
      if (res.status === 429 || data.code === 'RATE_LIMITED') {
        return {
          success: false,
          errorCode: 'RATE_LIMITED',
          message:
            data.message ||
            'Bạn đã tra cứu sai quá nhiều lần. Vui lòng đợi ít phút rồi thử lại.',
          clientMeta: serverClientMeta,
          authLatencyMs: serverLatencyMs,
        };
      }
      if (res.status === 404 || res.status === 400) {
        if (!isSilent) {
          const env = clientEnv || getAuditEnvironmentContext();
          const maskedPin = cleanPin.length > 2 ? `${cleanPin.slice(0, 1)}***${cleanPin.slice(-1)}` : '***';
          const ipStr = serverClientMeta?.clientIp || 'Không xác định';
          const locStr = serverClientMeta?.locationHint || '';
          recordAuditLog(
            {
              action: 'LOOKUP_FAILED',
              actor: 'Khách vãng lai',
              title: 'Khách tra cứu / đăng nhập sai mã',
              description: `Nhập mã không hợp lệ "${maskedPin}" (${cleanPin.length} ký tự) · IP: ${ipStr}${locStr ? ` (${locStr})` : ''} · Thiết bị: ${env.device || 'Web'}.`,
              beforeState: 'Chưa xác thực',
              afterState: `Từ chối xem thông tin (Sai mã PIN · IP ${ipStr})`,
              changes: [
                { fieldLabel: 'Kết quả tra cứu', before: 'Chờ nhập mã', after: `Không khớp (${maskedPin}, ${cleanPin.length} ký tự)` },
                { fieldLabel: 'Địa chỉ IP', before: '-', after: ipStr },
                ...(locStr ? [{ fieldLabel: 'Vị trí / Khu vực', before: '-', after: locStr }] : []),
                { fieldLabel: 'Thiết bị & Mạng', before: '-', after: `${env.device || 'Không rõ'} · ${env.networkInfo || 'Online'}` },
              ],
              metadata: {
                maskedInput: maskedPin,
                inputLength: cleanPin.length,
                clientIp: ipStr,
                ...(locStr ? { locationHint: locStr } : {}),
                ...(typeof serverLatencyMs === 'number' ? { authLatencyMs: serverLatencyMs } : {}),
              },
            },
            {
              id: typeof data.auditLogId === 'string' ? data.auditLogId : clientAuditLogId,
              skipRemoteSync: Boolean(data.auditLogId),
            }
          );
        }
        return {
          success: false,
          errorCode: 'INVALID_CREDENTIALS',
          message: data.message || 'Mã tra cứu không tồn tại hoặc không chính xác.',
          clientMeta: serverClientMeta,
          authLatencyMs: serverLatencyMs,
        };
      }
    } else if (res.status >= 500) {
      serverResponded = true;
      return {
        success: false,
        errorCode: 'SHEETS_UNAVAILABLE',
        message: 'Hệ thống đang tạm gián đoạn kết nối. Vui lòng thử lại sau.',
        clientMeta: serverClientMeta,
        authLatencyMs: serverLatencyMs,
      };
    }
  } catch {
    // network error -> offline fallback check below
  }

  // Local offline fallback ONLY when server is unreachable
  if (!serverResponded) {
    const allDebtors = loadDebtors();
    const found = allDebtors.find(
      (d) => d.pin.trim().toLowerCase() === cleanPinLower || d.pin.trim() === cleanPin
    );
    if (found) {
      const allTxs = loadTransactions();
      const debtorTxs = allTxs.filter((tx) => tx.debtorId === found.id);
      const settings = loadSettings();
      recordLookupAudit(found, debtorTxs, 'Bộ nhớ cục bộ (Offline)', {
        auditLogId: clientAuditLogId,
        skipRemoteSync: false,
      });
      return {
        success: true,
        debtor: found,
        transactions: debtorTxs,
        settings,
      };
    }
  }

  return {
    success: false,
    errorCode: 'SHEETS_UNAVAILABLE',
    message: 'Hệ thống đang tạm gián đoạn kết nối. Vui lòng thử lại sau.',
    clientMeta: serverClientMeta,
    authLatencyMs: serverLatencyMs,
  };
}

export async function apiGuestReportPayment(
  pin: string,
  amount: number,
  note: string,
  billImage?: string
): Promise<{
  success: boolean;
  transactions?: Transaction[];
  message?: string;
}> {
  const cleanPin = (pin || '').trim();
  const rawAmount = Number(amount);
  if (!cleanPin || !Number.isFinite(rawAmount) || rawAmount <= 0 || rawAmount > 10_000_000_000) {
    return {
      success: false,
      message: 'Số tiền thanh toán không hợp lệ (phải lớn hơn 0).',
    };
  }
  const safeAmount = Math.round(rawAmount);
  const cleanPinLower = cleanPin.toLowerCase();
  const debtorObj = loadDebtors().find((d) => d.pin.trim().toLowerCase() === cleanPinLower);
  const currentStats = debtorObj ? getDebtorAuditStats(debtorObj.id, loadTransactions()) : { balance: 0, txCount: 0 };
  const projectedBalance = currentStats.balance - safeAmount;
  const clientAuditLogId = `log-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
  const clientEnv = getAuditEnvironmentContext();

  const recordReportAudit = (
    debtorName?: string,
    debtorId?: string,
    extra?: { auditLogId?: string; skipRemoteSync?: boolean }
  ) => {
    try {
      const amountStr = fmtMoney(safeAmount);
      const reportBeforeState = `Dư nợ trước báo CK: ${fmtMoney(currentStats.balance)} (${currentStats.txCount} GD)`;
      const reportAfterState = `Đã báo CK ${amountStr} · Dư nợ dự kiến: ${fmtMoney(projectedBalance)}`;
      const reportChanges: AuditChangeDetail[] = [
        { fieldLabel: 'Số tiền báo CK', before: '0 VNĐ', after: amountStr },
        { fieldLabel: 'Dư nợ dự kiến', before: fmtMoney(currentStats.balance), after: fmtMoney(projectedBalance) },
        { fieldLabel: 'Ghi chú giao dịch', before: '(Trống)', after: note || 'Chuyển khoản thanh toán' },
        { fieldLabel: 'Ảnh biên lai', before: 'Chưa có', after: billImage ? 'Có đính kèm ảnh biên lai CK' : 'Không có ảnh' },
      ];

      recordAuditLog(
        {
          action: 'GUEST_REPORT',
          actor: `Khách: ${debtorName || 'Khách nợ'}`,
          title: `Khách báo chuyển khoản: ${debtorName || 'Khách'}`,
          description: `Khách "${debtorName || 'Người nợ'}" vừa báo đã chuyển khoản ${amountStr} (PIN: ${cleanPin})${note ? ` · Nội dung: "${note}"` : ''}${billImage ? ' · Có đính kèm ảnh biên lai' : ''}. Dư nợ: ${fmtMoney(currentStats.balance)} → ${fmtMoney(projectedBalance)}.`,
          debtorId,
          debtorName,
          amount: safeAmount,
          beforeState: reportBeforeState,
          afterState: reportAfterState,
          changes: reportChanges,
          metadata: {
            pin: cleanPin,
            amount: safeAmount,
            note: note || '',
            prevBalance: currentStats.balance,
            projectedBalance,
            hasBillImage: Boolean(billImage),
          },
        },
        {
          ...(extra?.auditLogId ? { id: extra.auditLogId } : {}),
          skipRemoteSync: Boolean(extra?.skipRemoteSync),
        }
      );
    } catch (e) {
      console.warn('recordReportAudit error:', e);
    }
  };

  try {
    const res = await fetch('/api/guest/report-payment', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        pin: cleanPin,
        amount: safeAmount,
        note,
        billImage,
        auditLogId: clientAuditLogId,
        clientEnv,
      }),
    });
    const { data, errorMessage } = await parseApiJsonSafely(res);
    if (data) {
      if (res.ok && data.success) {
        recordReportAudit(debtorObj?.name, debtorObj?.id, {
          auditLogId: typeof data.auditLogId === 'string' ? data.auditLogId : clientAuditLogId,
          skipRemoteSync: Boolean(data.auditLogId),
        });
        publishLocalSyncSignal('transactions', debtorObj?.id);
        return { success: true, transactions: data.transactions };
      }
      const errMsg = sanitizeClientError(data.message, 'Không thể gửi báo thanh toán lúc này. Vui lòng thử lại sau.');
      recordAuditLog({
        action: 'OPERATION_FAILED',
        actor: debtorObj?.name ? `Khách: ${debtorObj.name}` : 'Khách vãng lai',
        title: 'Lỗi khách báo chuyển khoản',
        description: `Báo chuyển khoản thất bại: ${errMsg}`,
        debtorId: debtorObj?.id,
        debtorName: debtorObj?.name,
        amount,
        beforeState: `Định gửi báo chuyển khoản ${fmtMoney(amount)}`,
        afterState: `Thất bại: ${errMsg}`,
        changes: [{ fieldLabel: 'Kết quả gửi báo', before: 'Đang gửi', after: 'Thất bại' }],
      });
      return { success: false, message: errMsg };
    }
    recordAuditLog({
      action: 'OPERATION_FAILED',
      actor: debtorObj?.name ? `Khách: ${debtorObj.name}` : 'Khách vãng lai',
      title: 'Lỗi khách báo chuyển khoản',
      description: `Báo chuyển khoản thất bại: ${errorMessage}`,
      debtorId: debtorObj?.id,
      debtorName: debtorObj?.name,
      amount,
      beforeState: `Định gửi báo chuyển khoản ${fmtMoney(amount)}`,
      afterState: `Thất bại: ${errorMessage}`,
    });
    return { success: false, message: errorMessage };
  } catch {
    const errMsg = 'Hệ thống đang tạm gián đoạn kết nối. Vui lòng thử lại sau.';
    recordAuditLog({
      action: 'OPERATION_FAILED',
      actor: debtorObj?.name ? `Khách: ${debtorObj.name}` : 'Khách vãng lai',
      title: 'Lỗi kết nối khi báo chuyển khoản',
      description: `Báo chuyển khoản thất bại: ${errMsg}`,
      debtorId: debtorObj?.id,
      debtorName: debtorObj?.name,
      amount,
      beforeState: `Định gửi báo chuyển khoản ${fmtMoney(amount)}`,
      afterState: 'Thất bại: Mất kết nối',
    });
    return {
      success: false,
      message: errMsg,
    };
  }
}

/// --- GOOGLE SHEETS CLOUD DATABASE STATUS & MANAGEMENT ---

export interface FirestoreStatusInfo {
  success: boolean;
  configured?: boolean;
  connected: boolean;
  latencyMs: number;
  version?: number;
  supportsFullDb?: boolean;
  supportsLogSync?: boolean;
  supportsDriveUpload?: boolean;
  needsUpgrade?: boolean;
  source?: string;
  googleSheetUrl?: string;
  databaseId: string;
  defaultDatabaseId?: string;
  projectId?: string;
  isCustom?: boolean;
  stats: {
    debtors: number;
    transactions: number;
    parties: number;
  };
  error?: string | null;
  lastChecked: string;
}

export async function apiGetSheetsStatus(): Promise<FirestoreStatusInfo> {
  if (!getStoredOwnerToken()) {
    return {
      success: false,
      configured: false,
      connected: false,
      latencyMs: 0,
      databaseId: 'Chưa xác thực',
      stats: { debtors: 0, transactions: 0, parties: 0 },
      error: 'Yêu cầu đăng nhập chủ sổ.',
      lastChecked: new Date().toISOString(),
    };
  }

  const localUrl = (memoryAppsScriptUrl || loadSettings().googleAppsScriptUrl || '').trim();
  let serverError = 'Không nhận được trạng thái Google Sheets từ máy chủ';

  try {
    const res = await fetch('/api/sheets/status', {
      cache: 'no-store',
      headers: getAuthHeaders(),
    });
    const { data, errorMessage } = await parseApiJsonSafely(res);
    if (data && (res.ok || typeof data.connected === 'boolean')) {
      return {
        success: Boolean(data.success),
        configured: data.configured,
        connected: Boolean(data.connected),
        latencyMs: Number(data.latencyMs || 0),
        version: data.version,
        supportsFullDb: data.supportsFullDb,
        supportsLogSync: data.supportsLogSync,
        supportsDriveUpload: data.supportsDriveUpload,
        needsUpgrade: Boolean(data.needsUpgrade),
        source: data.source,
        googleSheetUrl: data.googleSheetUrl,
        databaseId: data.databaseId || (data.configured ? 'Google Sheets Cloud' : 'Chưa cấu hình'),
        stats: data.stats || {
          debtors: loadDebtors().length,
          transactions: loadTransactions().length,
          parties: loadParties().length,
        },
        error: data.error ? sanitizeClientError(data.error, 'Không thể kết nối máy chủ cơ sở dữ liệu.') : null,
        lastChecked: data.lastChecked || new Date().toISOString(),
      };
    }
    if (errorMessage) serverError = errorMessage;
  } catch {
    serverError = 'Không thể kết nối đến máy chủ cơ sở dữ liệu.';
  }

  if (localUrl.startsWith('https://script.google.com/')) {
    const direct = await pingAppsScriptDirect(localUrl);
    if (direct.success) {
      return {
        success: true,
        configured: true,
        connected: true,
        latencyMs: direct.latencyMs,
        version: direct.version,
        supportsFullDb: direct.supportsFullDb,
        supportsLogSync: direct.supportsLogSync,
        supportsDriveUpload: direct.supportsDriveUpload,
        needsUpgrade: direct.needsUpgrade,
        source: 'direct',
        databaseId: `Google Sheets (Apps Script v${direct.version || 3})`,
        stats: {
          debtors: loadDebtors().length,
          transactions: loadTransactions().length,
          parties: loadParties().length,
        },
        error: null,
        lastChecked: new Date().toISOString(),
      };
    }
    serverError = direct.error || serverError;
  }

  return {
    success: false,
    configured: Boolean(localUrl),
    connected: false,
    latencyMs: 0,
    databaseId: localUrl ? 'Google Sheets Cloud' : 'Chưa cấu hình',
    stats: { debtors: 0, transactions: 0, parties: 0 },
    error: serverError,
    lastChecked: new Date().toISOString(),
  };
}

export const apiGetFirestoreStatus = apiGetSheetsStatus;

export async function apiTestSheetsConnection(options?: {
  appsScriptUrl?: string;
}): Promise<{
  success: boolean;
  configured?: boolean;
  connected?: boolean;
  latencyMs: number;
  version?: number;
  supportsFullDb?: boolean;
  supportsLogSync?: boolean;
  supportsDriveUpload?: boolean;
  needsUpgrade?: boolean;
  databaseId?: string;
  stats?: { debtors: number; transactions: number; parties: number };
  error?: string;
}> {
  if (!getStoredOwnerToken()) {
    return {
      success: false,
      configured: false,
      connected: false,
      latencyMs: 0,
      error: 'Yêu cầu đăng nhập chủ sổ.',
    };
  }

  const candidateUrl = (options?.appsScriptUrl || memoryAppsScriptUrl || loadSettings().googleAppsScriptUrl || '').trim();
  let serverError = '';
  try {
    const res = await fetch('/api/sheets/test-connection', {
      method: 'POST',
      headers: getAuthHeaders(),
      body: JSON.stringify(options || {}),
    });
    const { data, errorMessage } = await parseApiJsonSafely(res);
    if (data) {
      return {
        ...data,
        connected: Boolean(data.success),
        databaseId: data.configured ? `Google Sheets (Apps Script v${data.version || 3})` : 'Chưa cấu hình',
      };
    }
    serverError = errorMessage;
  } catch {
    serverError = 'Không thể kiểm tra kết nối Google Sheets';
  }

  if (candidateUrl.startsWith('https://script.google.com/')) {
    const direct = await pingAppsScriptDirect(candidateUrl);
    if (direct.success) {
      return {
        ...direct,
        configured: true,
        connected: true,
        databaseId: `Google Sheets (Apps Script v${direct.version || 3})`,
      };
    }
    return {
      success: false,
      configured: true,
      connected: false,
      latencyMs: direct.latencyMs,
      error: direct.error || serverError || 'Không thể kiểm tra kết nối Google Sheets',
    };
  }

  return {
    success: false,
    configured: false,
    connected: false,
    latencyMs: 0,
    error: serverError || 'Không thể kiểm tra kết nối Google Sheets',
  };
}

export const apiTestFirestoreConnection = apiTestSheetsConnection;

export async function apiConfigureSheets(
  appsScriptUrl: string,
  googleSheetUrl?: string
): Promise<{
  success: boolean;
  configured?: boolean;
  connected?: boolean;
  needsUpgrade?: boolean;
  version?: number;
  message?: string;
}> {
  if (!getStoredOwnerToken()) {
    return {
      success: false,
      message: 'Yêu cầu đăng nhập chủ sổ để cấu hình kết nối.',
    };
  }

  const trimmedUrl = appsScriptUrl.trim();
  const trimmedSheetUrl = googleSheetUrl?.trim() || '';
  let serverError = '';

  try {
    const res = await fetch('/api/sheets/configure', {
      method: 'POST',
      headers: getAuthHeaders(),
      body: JSON.stringify({
        appsScriptUrl: trimmedUrl,
        ...(trimmedSheetUrl ? { googleSheetUrl: trimmedSheetUrl } : {}),
      }),
    });
    const { data, errorMessage } = await parseApiJsonSafely(res);
    if (data) {
      if (res.ok && data.success) {
        setMemoryAppsScriptUrl(trimmedUrl);
        const current = loadSettings();
        saveSettings({
          ...current,
          googleAppsScriptUrl: trimmedUrl,
          ...(trimmedSheetUrl ? { googleSheetUrl: trimmedSheetUrl } : {}),
          autoSyncGoogleSheets: true,
        });
        recordAuditLog({
          action: 'UPDATE_SETTINGS',
          actor: 'Chủ Sổ (Admin)',
          title: 'Cấu hình nguồn Google Sheets Cloud',
          description: `Đã cấu hình và kích hoạt kết nối Google Sheets Web App (v${data.version || 3}).`,
          beforeState: current.googleAppsScriptUrl ? 'Đã kết nối nguồn cũ' : 'Chưa cấu hình nguồn',
          afterState: `Đã kết nối Google Sheets (Apps Script v${data.version || 3})`,
          changes: [
            { fieldLabel: 'URL Apps Script', before: current.googleAppsScriptUrl ? '(Đã lưu cũ)' : '(Trống)', after: 'Đã cập nhật & kích hoạt' },
            ...(trimmedSheetUrl ? [{ fieldLabel: 'Link Google Sheet', before: current.googleSheetUrl || '(Trống)', after: trimmedSheetUrl }] : []),
          ],
          metadata: {
            channel: 'Cloud Server',
            version: data.version || 3,
            ...(trimmedSheetUrl ? { targetUrl: trimmedSheetUrl } : {}),
          },
        });
      } else {
        const errMsg = sanitizeClientError(data.message, 'Không thể cấu hình URL Google Apps Script');
        recordAuditLog({
          action: 'OPERATION_FAILED',
          actor: 'Chủ Sổ (Admin)',
          title: 'Lỗi cấu hình Google Sheets Cloud',
          description: `Cấu hình nguồn Google Sheets thất bại: ${errMsg}`,
          beforeState: 'Cấu hình URL Apps Script',
          afterState: `Thất bại: ${errMsg}`,
        });
      }
      return data;
    }
    serverError = errorMessage;
  } catch {
    serverError = 'Lỗi kết nối khi cấu hình URL Google Apps Script';
  }

  // Fallback: kiểm tra trực tiếp Google Apps Script khi máy chủ trung gian trả về phản hồi không hợp lệ
  const direct = await pingAppsScriptDirect(trimmedUrl);
  if (direct.success) {
    setMemoryAppsScriptUrl(trimmedUrl);
    const current = loadSettings();
    saveSettings({
      ...current,
      googleAppsScriptUrl: trimmedUrl,
      ...(trimmedSheetUrl ? { googleSheetUrl: trimmedSheetUrl } : {}),
      autoSyncGoogleSheets: true,
    });
    recordAuditLog({
      action: 'UPDATE_SETTINGS',
      actor: 'Chủ Sổ (Admin)',
      title: 'Cấu hình nguồn Google Sheets (Trực tiếp)',
      description: `Đã cấu hình trực tiếp kết nối Google Apps Script (v${direct.version || 3}).`,
      beforeState: current.googleAppsScriptUrl ? 'Đã kết nối nguồn cũ' : 'Chưa cấu hình nguồn',
      afterState: `Đã kết nối trực tiếp (Apps Script v${direct.version || 3})`,
      metadata: { channel: 'Direct Apps Script', version: direct.version || 3 },
    });
    return {
      success: true,
      configured: true,
      connected: true,
      needsUpgrade: direct.needsUpgrade,
      version: direct.version,
      message: direct.needsUpgrade
        ? 'Kết nối được Apps Script nhưng đang dùng mã cũ (v1/v2). Hãy cập nhật mã v3.'
        : 'Đã kết nối Google Sheets thành công!',
    };
  }

  const finalErr = direct.error || serverError || 'Không nhận được phản hồi hợp lệ từ máy chủ';
  recordAuditLog({
    action: 'OPERATION_FAILED',
    actor: 'Chủ Sổ (Admin)',
    title: 'Lỗi cấu hình Google Sheets Cloud',
    description: `Không thể kết nối nguồn Google Sheets mới: ${finalErr}`,
    beforeState: 'Thử cấu hình URL Google Sheets',
    afterState: `Thất bại: ${finalErr}`,
  });

  return {
    success: false,
    message: finalErr,
  };
}

export interface BackupItem {
  filename: string;
  timestamp: string;
  debtorCount: number;
  transactionCount: number;
  partyCount: number;
  databaseId?: string;
  label?: string;
}

export async function apiGetFirestoreBackups(): Promise<{ success: boolean; backups: BackupItem[] }> {
  try {
    const res = await fetch('/api/sheets/backups', {
      headers: getAuthHeaders(),
    });
    if (res.ok) {
      const data = await res.json();
      return { success: true, backups: data.backups || [] };
    }
  } catch {
    // ignore
  }
  return { success: false, backups: [] };
}

export async function apiCreateFirestoreBackup(label?: string): Promise<{ success: boolean; message?: string; filename?: string }> {
  try {
    const res = await fetch('/api/sheets/create-backup', {
      method: 'POST',
      headers: getAuthHeaders(),
      body: JSON.stringify({ label }),
    });
    if (res.ok) {
      const data = await res.json();
      recordAuditLog({
        action: 'CLOUD_SYNC',
        actor: 'Chủ Sổ (Admin)',
        title: 'Tạo bản sao lưu Snapshot',
        description: `Đã tạo bản sao lưu Snapshot "${data.filename || label || 'Mới'}" (${loadDebtors().length} người nợ, ${loadTransactions().length} giao dịch).`,
        beforeState: 'Dữ liệu sổ nợ hiện tại',
        afterState: `Đã lưu Snapshot: ${data.filename || label || 'Thành công'}`,
        changes: [
          { fieldLabel: 'Tên Snapshot', before: '-', after: data.filename || label || 'Snapshot' },
          { fieldLabel: 'Quy mô dữ liệu', before: '-', after: `${loadDebtors().length} người nợ · ${loadTransactions().length} GD` },
        ],
        metadata: {
          filename: data.filename,
          label,
          debtorsCount: loadDebtors().length,
          transactionsCount: loadTransactions().length,
        },
      });
      return { success: true, message: data.message, filename: data.filename };
    }
  } catch {
    // ignore
  }
  recordAuditLog({
    action: 'OPERATION_FAILED',
    actor: 'Chủ Sổ (Admin)',
    title: 'Lỗi tạo bản sao lưu Snapshot',
    description: `Không thể tạo bản sao lưu Snapshot "${label || 'Mới'}".`,
    beforeState: 'Yêu cầu tạo Snapshot',
    afterState: 'Thất bại',
  });
  return { success: false, message: 'Không thể tạo bản sao lưu snapshot.' };
}

export async function apiRestoreFirestoreBackup(filename: string): Promise<{
  success: boolean;
  message?: string;
  debtors?: Debtor[];
  transactions?: Transaction[];
  parties?: PartySplit[];
  settings?: AppSettings;
}> {
  const prevDebtors = loadDebtors().length;
  const prevTxs = loadTransactions().length;
  try {
    const res = await fetch('/api/sheets/restore-backup', {
      method: 'POST',
      headers: getAuthHeaders(),
      body: JSON.stringify({ filename }),
    });
    if (res.ok) {
      const data = await res.json();
      if (data.success && data.data) {
        if (data.data.debtors) saveDebtors(data.data.debtors);
        if (data.data.transactions) saveTransactions(data.data.transactions);
        if (data.data.parties) saveParties(data.data.parties);
        if (data.data.settings) saveSettings(data.data.settings);
        const nextDebtors = (data.data.debtors || []).length;
        const nextTxs = (data.data.transactions || []).length;
        recordAuditLog({
          action: 'RESTORE_DATA',
          actor: 'Chủ Sổ (Admin)',
          title: `Khôi phục Snapshot: ${filename}`,
          description: `Đã khôi phục dữ liệu từ bản sao lưu "${filename}" (${nextDebtors} người nợ, ${nextTxs} giao dịch) lên Google Sheets.`,
          beforeState: `Trước khôi phục: ${prevDebtors} người nợ · ${prevTxs} GD`,
          afterState: `Sau khôi phục: ${nextDebtors} người nợ · ${nextTxs} GD`,
          changes: [
            { fieldLabel: 'Tệp Snapshot', before: '-', after: filename },
            { fieldLabel: 'Người nợ', before: `${prevDebtors} người`, after: `${nextDebtors} người` },
            { fieldLabel: 'Giao dịch', before: `${prevTxs} GD`, after: `${nextTxs} GD` },
          ],
          metadata: { filename, prevDebtors, prevTxs, nextDebtors, nextTxs },
        });
        return {
          success: true,
          message: data.message,
          debtors: data.data.debtors,
          transactions: data.data.transactions,
          parties: data.data.parties,
          settings: data.data.settings,
        };
      }
    }
  } catch {
    // ignore
  }
  recordAuditLog({
    action: 'OPERATION_FAILED',
    actor: 'Chủ Sổ (Admin)',
    title: `Lỗi khôi phục Snapshot: ${filename}`,
    description: `Không thể khôi phục dữ liệu từ tệp Snapshot "${filename}".`,
    beforeState: `Trước khôi phục: ${prevDebtors} người nợ · ${prevTxs} GD`,
    afterState: 'Thất bại',
    metadata: { filename },
  });
  return { success: false, message: 'Không thể khôi phục từ bản sao lưu.' };
}

async function offloadSingleBase64ImageForBackup(dataUrl: string): Promise<string | undefined> {
  if (!dataUrl || typeof dataUrl !== 'string') return undefined;
  if (!dataUrl.startsWith('data:')) return dataUrl;
  try {
    const res = await fetch('/api/upload-image', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        ...getSheetsHeaders(),
      },
      body: JSON.stringify({ image: dataUrl }),
    });
    const ct = res.headers.get('content-type') || '';
    if (res.ok && ct.includes('application/json')) {
      const data = await res.json();
      if (data.success && data.url && !String(data.url).startsWith('data:')) {
        return String(data.url);
      }
    }
  } catch {
    // ignore individual image upload failure
  }
  return dataUrl.length <= 36000 ? dataUrl : undefined;
}

async function prepareCompactBackupPayload(rawInput: any): Promise<any> {
  const cloned = JSON.parse(JSON.stringify(rawInput));
  const target =
    cloned &&
    cloned.data &&
    (Array.isArray(cloned.data.debtors) ||
      Array.isArray(cloned.data.transactions) ||
      Array.isArray(cloned.data))
      ? cloned.data
      : cloned;

  const currentSettings = loadSettings();
  if (target && !Array.isArray(target) && target.settings && typeof target.settings === 'object') {
    if (currentSettings.googleAppsScriptUrl) {
      target.settings.googleAppsScriptUrl = currentSettings.googleAppsScriptUrl;
    }
    if (currentSettings.googleSheetUrl && !target.settings.googleSheetUrl) {
      target.settings.googleSheetUrl = currentSettings.googleSheetUrl;
    }
  }

  const itemsWithImages: Array<{ obj: any }> = [];
  if (Array.isArray(target)) {
    for (const item of target) {
      if (item && typeof (item.billImage || item.billImageUrl) === 'string' && String(item.billImage || item.billImageUrl).startsWith('data:')) {
        itemsWithImages.push({ obj: item });
      }
    }
  } else if (target && typeof target === 'object') {
    for (const tx of Array.isArray(target.transactions) ? target.transactions : []) {
      if (tx && typeof (tx.billImage || tx.billImageUrl) === 'string' && String(tx.billImage || tx.billImageUrl).startsWith('data:')) {
        itemsWithImages.push({ obj: tx });
      }
    }
    for (const p of Array.isArray(target.parties) ? target.parties : []) {
      if (p && typeof (p.billImage || p.billImageUrl) === 'string' && String(p.billImage || p.billImageUrl).startsWith('data:')) {
        itemsWithImages.push({ obj: p });
      }
    }
  }

  // Offload inline base64 images in batches of 2 to Google Drive so /api/sheets/upload-json stays tiny & fast on Vercel
  for (let i = 0; i < itemsWithImages.length; i += 2) {
    const batch = itemsWithImages.slice(i, i + 2);
    await Promise.all(
      batch.map(async ({ obj }) => {
        const rawImg = String(obj.billImage || obj.billImageUrl || '');
        const uploadedUrl = await offloadSingleBase64ImageForBackup(rawImg);
        if (uploadedUrl) {
          obj.billImage = uploadedUrl;
        } else {
          delete obj.billImage;
        }
        if ('billImageUrl' in obj) {
          delete obj.billImageUrl;
        }
      })
    );
  }

  return target;
}

export async function apiUploadJsonToFirestore(jsonData: any, mode: 'replace' | 'merge' = 'replace'): Promise<{
  success: boolean;
  message?: string;
  debtors?: Debtor[];
  transactions?: Transaction[];
  parties?: PartySplit[];
  settings?: AppSettings;
}> {
  const prevDebtorsCount = loadDebtors().length;
  const prevTxsCount = loadTransactions().length;
  const prevPartiesCount = loadParties().length;

  try {
    const compactPayload = await prepareCompactBackupPayload(jsonData);
    const res = await fetch('/api/sheets/upload-json', {
      method: 'POST',
      headers: getAuthHeaders(),
      body: JSON.stringify({ data: compactPayload, mode }),
    });
    const { data, errorMessage } = await parseApiJsonSafely(res);
    if (data) {
      if (res.ok && data.success && data.data) {
        if (data.data.debtors) saveDebtors(data.data.debtors);
        if (data.data.transactions) saveTransactions(data.data.transactions);
        if (data.data.parties) saveParties(data.data.parties);
        if (data.data.settings) {
          const prevLocal = loadSettings();
          saveSettings({
            ...prevLocal,
            ...data.data.settings,
            ...(prevLocal.googleAppsScriptUrl && !data.data.settings.googleAppsScriptUrl
              ? { googleAppsScriptUrl: prevLocal.googleAppsScriptUrl }
              : {}),
          });
        }
        const nextD = (data.data.debtors || []).length;
        const nextT = (data.data.transactions || []).length;
        const nextP = (data.data.parties || []).length;
        recordAuditLog({
          action: 'RESTORE_DATA',
          actor: 'Chủ Sổ (Admin)',
          title: `Khôi phục dữ liệu từ JSON (${mode === 'merge' ? 'Gộp' : 'Ghi đè'})`,
          description: `Đã nạp thành công ${nextD} người nợ, ${nextT} giao dịch, ${nextP} cuộc vui từ tệp JSON lên Google Sheets.`,
          beforeState: `Trước khi nhập: ${prevDebtorsCount} người nợ · ${prevTxsCount} GD · ${prevPartiesCount} cuộc vui`,
          afterState: `Sau khi nhập: ${nextD} người nợ · ${nextT} GD · ${nextP} cuộc vui`,
          changes: [
            { fieldLabel: 'Chế độ khôi phục', before: '-', after: mode === 'merge' ? 'Gộp dữ liệu' : 'Ghi đè hoàn toàn' },
            { fieldLabel: 'Người nợ', before: `${prevDebtorsCount} người`, after: `${nextD} người` },
            { fieldLabel: 'Giao dịch', before: `${prevTxsCount} GD`, after: `${nextT} GD` },
            { fieldLabel: 'Cuộc chia bill', before: `${prevPartiesCount} cuộc`, after: `${nextP} cuộc` },
          ],
          metadata: { mode, channel: 'Google Sheets Cloud', prevDebtorsCount, prevTxsCount, nextDebtorsCount: nextD, nextTxsCount: nextT, nextPartiesCount: nextP },
        });
        return {
          success: true,
          message: data.message,
          debtors: data.data.debtors,
          transactions: data.data.transactions,
          parties: data.data.parties,
          settings: data.data.settings,
        };
      }
      const failMsg = sanitizeClientError(data.message, 'Không thể khôi phục dữ liệu từ tệp JSON lúc này.');
      recordAuditLog({
        action: 'OPERATION_FAILED',
        actor: 'Chủ Sổ (Admin)',
        title: 'Lỗi khôi phục tệp JSON',
        description: `Không thể khôi phục dữ liệu (${mode === 'merge' ? 'Gộp' : 'Ghi đè'}): ${failMsg}`,
        beforeState: `Hiện có: ${prevDebtorsCount} người nợ · ${prevTxsCount} GD`,
        afterState: `Thất bại: ${failMsg}`,
      });
      return {
        success: false,
        message: failMsg,
      };
    }
    recordAuditLog({
      action: 'OPERATION_FAILED',
      actor: 'Chủ Sổ (Admin)',
      title: 'Lỗi khôi phục tệp JSON',
      description: `Không thể khôi phục dữ liệu: ${errorMessage}`,
      beforeState: `Hiện có: ${prevDebtorsCount} người nợ · ${prevTxsCount} GD`,
      afterState: `Thất bại: ${errorMessage}`,
    });
    return {
      success: false,
      message: errorMessage,
    };
  } catch (err: any) {
    const safeErr = sanitizeClientError(err?.message, 'Lỗi khi khôi phục dữ liệu từ tệp JSON');
    recordAuditLog({
      action: 'OPERATION_FAILED',
      actor: 'Chủ Sổ (Admin)',
      title: 'Lỗi khôi phục tệp JSON',
      description: `Không thể khôi phục dữ liệu: ${safeErr}`,
      beforeState: 'Thử nhập tệp sao lưu JSON',
      afterState: `Thất bại: ${safeErr}`,
      changes: [{ fieldLabel: 'Kết quả khôi phục', before: 'Đang xử lý', after: 'Thất bại' }],
    });
    return { success: false, message: safeErr };
  }
}

export async function apiCleanOrphanTransactions(): Promise<{
  success: boolean;
  removedCount: number;
  message: string;
  debtorsCount?: number;
  transactionsCount?: number;
}> {
  try {
    const res = await fetch('/api/owner/clean-orphans', {
      method: 'POST',
      headers: getAuthHeaders(),
    });
    if (res.ok) {
      const data = await res.json();
      if (data.success) {
        recordAuditLog({
          action: data.removedCount > 0 ? 'CLEAR_DATA' : 'CLOUD_SYNC',
          actor: 'Chủ Sổ (Admin)',
          title: data.removedCount > 0 ? `Dọn dẹp ${data.removedCount} giao dịch mồ côi` : 'Quét kiểm tra giao dịch mồ côi',
          description:
            data.removedCount > 0
              ? `Đã tự động loại bỏ ${data.removedCount} giao dịch không còn liên kết với người nợ nào. Còn lại ${data.transactionsCount ?? '-'} giao dịch hợp lệ.`
              : `Đã quét kiểm tra toàn bộ dữ liệu: không phát hiện giao dịch rác hay mồ côi nào (${data.transactionsCount ?? loadTransactions().length} giao dịch đều hợp lệ).`,
          beforeState: data.removedCount > 0 ? `Phát hiện ${data.removedCount} giao dịch mồ côi` : 'Kiểm tra toàn vẹn dữ liệu',
          afterState: data.removedCount > 0 ? 'Đã dọn dẹp sạch sẽ' : 'Dữ liệu sạch 100% (0 giao dịch rác)',
          changes: [
            { fieldLabel: 'Giao dịch mồ côi', before: `${data.removedCount} GD`, after: '0 GD' },
            { fieldLabel: 'Trạng thái dữ liệu', before: 'Đang quét', after: 'Hợp lệ & sạch sẽ' },
          ],
          metadata: { removedCount: data.removedCount, debtorsCount: data.debtorsCount, transactionsCount: data.transactionsCount },
        });
      }
      return data;
    }
  } catch (err: any) {
    console.warn('apiCleanOrphanTransactions error:', err?.message);
  }
  recordAuditLog({
    action: 'OPERATION_FAILED',
    actor: 'Chủ Sổ (Admin)',
    title: 'Lỗi quét giao dịch mồ côi',
    description: 'Không thể kết nối máy chủ khi quét và dọn dẹp dữ liệu rác.',
    beforeState: 'Yêu cầu quét dọn giao dịch mồ côi',
    afterState: 'Thất bại: Mất kết nối',
  });
  return { success: false, removedCount: 0, message: 'Lỗi kết nối khi dọn dẹp dữ liệu' };
}

export async function apiForceSyncFirestore(direction: 'PUSH' | 'PULL'): Promise<{
  success: boolean;
  message?: string;
  debtors?: Debtor[];
  transactions?: Transaction[];
  parties?: PartySplit[];
  settings?: AppSettings;
}> {
  try {
    const res = await fetch('/api/sheets/force-sync', {
      method: 'POST',
      headers: getAuthHeaders(),
      body: JSON.stringify({ direction }),
    });
    const { data, errorMessage } = await parseApiJsonSafely(res);
    if (data) {
      if (res.ok && data.success && data.data) {
        if (data.data.debtors) saveDebtors(data.data.debtors);
        if (data.data.transactions) saveTransactions(data.data.transactions);
        if (data.data.parties) saveParties(data.data.parties);
        if (data.data.settings) saveSettings(data.data.settings);
        publishLocalSyncSignal('all');
        const dCount = (data.data.debtors || []).length;
        const tCount = (data.data.transactions || []).length;
        const pCount = (data.data.parties || []).length;
        recordAuditLog({
          action: 'CLOUD_SYNC',
          actor: 'Chủ Sổ (Admin)',
          title: direction === 'PUSH' ? 'Đẩy dữ liệu lên Google Sheets' : 'Tải dữ liệu từ Google Sheets về máy',
          description: `Đã đồng bộ (${direction === 'PUSH' ? 'Đẩy lên Google Sheets' : 'Tải về máy'}): ${dCount} người nợ, ${tCount} giao dịch, ${pCount} cuộc chia tiền.`,
          beforeState: 'Google Sheets Cloud',
          afterState: `Đồng bộ ${direction} thành công (${dCount} người nợ, ${tCount} GD)`,
          changes: [
            { fieldLabel: 'Hướng đồng bộ', before: '-', after: direction === 'PUSH' ? 'Máy -> Google Sheets' : 'Google Sheets -> Máy' },
            { fieldLabel: 'Khối lượng dữ liệu', before: '-', after: `${dCount} người nợ · ${tCount} GD · ${pCount} cuộc vui` },
          ],
          metadata: { direction, channel: 'Google Sheets Cloud', debtorsCount: dCount, transactionsCount: tCount, partiesCount: pCount },
        });
        return {
          success: true,
          message: data.message,
          debtors: data.data.debtors,
          transactions: data.data.transactions,
          parties: data.data.parties,
          settings: data.data.settings,
        };
      }
      const errMsg = sanitizeClientError(data.message, 'Đồng bộ dữ liệu thất bại');
      recordAuditLog({
        action: 'OPERATION_FAILED',
        actor: 'Chủ Sổ (Admin)',
        title: `Lỗi đồng bộ (${direction}) Google Sheets`,
        description: `Đồng bộ ${direction} thất bại: ${errMsg}`,
        beforeState: `Yêu cầu đồng bộ ${direction}`,
        afterState: `Thất bại: ${errMsg}`,
      });
      return {
        success: false,
        message: errMsg,
      };
    }
    recordAuditLog({
      action: 'OPERATION_FAILED',
      actor: 'Chủ Sổ (Admin)',
      title: `Lỗi đồng bộ (${direction}) Google Sheets`,
      description: `Đồng bộ ${direction} thất bại: ${errorMessage}`,
      beforeState: `Yêu cầu đồng bộ ${direction}`,
      afterState: `Thất bại: ${errorMessage}`,
    });
    return { success: false, message: errorMessage };
  } catch (err: any) {
    const errMsg = sanitizeClientError(err?.message, 'Không thể kết nối máy chủ để đồng bộ dữ liệu.');
    recordAuditLog({
      action: 'OPERATION_FAILED',
      actor: 'Chủ Sổ (Admin)',
      title: `Lỗi kết nối đồng bộ (${direction})`,
      description: errMsg,
      beforeState: `Yêu cầu đồng bộ ${direction}`,
      afterState: `Thất bại: ${errMsg}`,
    });
    return {
      success: false,
      message: errMsg,
    };
  }
}

/**
 * Save and synchronize ALL data immediately to Google Sheets Cloud DB
 */
export async function apiSyncAllNow(dataOverride?: {
  debtors?: Debtor[];
  transactions?: Transaction[];
  parties?: PartySplit[];
  settings?: AppSettings;
  mode?: 'SMART' | 'PUSH' | 'PULL';
  skipAuditLog?: boolean;
}): Promise<{
  success: boolean;
  message?: string;
  mode?: 'SMART' | 'PUSH' | 'PULL';
  syncedAt?: string;
  debtors?: Debtor[];
  transactions?: Transaction[];
  parties?: PartySplit[];
  settings?: AppSettings;
  stats?: { debtorsCount: number; transactionsCount: number; partiesCount: number };
}> {
  const mode = dataOverride?.mode || 'SMART';
  const localData = {
    mode,
    debtors: dataOverride?.debtors || loadDebtors(),
    transactions: dataOverride?.transactions || loadTransactions(),
    parties: dataOverride?.parties || loadParties(),
    settings: dataOverride?.settings || loadSettings(),
    ...(mode === 'SMART'
      ? {
          deletedDebtorIds: Array.from(getDeletedDebtorIds()),
          deletedTxIds: Array.from(getDeletedTxIds()),
          deletedPartyIds: Array.from(getDeletedPartyIds()),
        }
      : {}),
  };

  beginClientMutation();
  try {
    const res = await fetch('/api/owner/sync-all', {
      method: 'POST',
      headers: getAuthHeaders(),
      body: JSON.stringify(localData),
    });
    const { data, errorMessage } = await parseApiJsonSafely(res);
    if (data) {
      if (res.ok && data.success) {
        if (data.debtors) saveDebtors(data.debtors);
        if (data.transactions) saveTransactions(data.transactions);
        if (data.parties) saveParties(data.parties);
        if (data.settings) saveSettings(data.settings);
        publishLocalSyncSignal('all');
        const dCount = (data.debtors || localData.debtors).length;
        const tCount = (data.transactions || localData.transactions).length;
        const pCount = (data.parties || localData.parties).length;
        if (!dataOverride?.skipAuditLog) {
          const modeLabel =
            mode === 'PULL'
              ? 'Tải mới từ Google Sheets'
              : mode === 'PUSH'
              ? 'Đẩy toàn bộ lên Google Sheets'
              : 'Đồng bộ 2 chiều Google Sheets';
          recordAuditLog({
            action: 'CLOUD_SYNC',
            actor: 'Chủ Sổ (Admin)',
            title: `Đồng bộ thủ công (${modeLabel})`,
            description: `Chủ sổ đã thực hiện ${modeLabel} cho toàn bộ 5 Tab (${dCount} người nợ, ${tCount} giao dịch, ${pCount} cuộc chia tiền).`,
            beforeState: 'Dữ liệu cục bộ / Cloud',
            afterState: `Đã đồng bộ đủ (${dCount} người nợ · ${tCount} GD · ${pCount} cuộc vui)`,
            changes: [
              { fieldLabel: 'Chế độ đồng bộ', before: '-', after: modeLabel },
              { fieldLabel: 'Khối lượng dữ liệu', before: '-', after: `${dCount} người nợ · ${tCount} GD · ${pCount} cuộc vui` },
            ],
            metadata: {
              isManual: true,
              direction: mode,
              channel: 'Google Sheets Cloud',
              debtorsCount: dCount,
              transactionsCount: tCount,
              partiesCount: pCount,
            },
          });
        }
        return {
          success: true,
          mode,
          syncedAt: data.syncedAt || data.settings?.lastGoogleSheetSyncAt || new Date().toISOString(),
          message:
            data.message ||
            `Đã đồng bộ thành công (${dCount} người nợ, ${tCount} giao dịch)!`,
          debtors: data.debtors || localData.debtors,
          transactions: data.transactions || localData.transactions,
          parties: data.parties || localData.parties,
          settings: data.settings || localData.settings,
          stats: data.stats || {
            debtorsCount: dCount,
            transactionsCount: tCount,
            partiesCount: pCount,
          },
        };
      }
      const errMsg = sanitizeClientError(data.message, 'Không thể đồng bộ dữ liệu lên hệ thống.');
      recordAuditLog({
        action: 'OPERATION_FAILED',
        actor: 'Chủ Sổ (Admin)',
        title: 'Lỗi đồng bộ thủ công toàn bộ dữ liệu',
        description: `Đồng bộ toàn bộ dữ liệu thất bại: ${errMsg}`,
        beforeState: 'Yêu cầu đồng bộ toàn bộ lên Google Sheets',
        afterState: `Thất bại: ${errMsg}`,
      });
      return {
        success: false,
        message: errMsg,
      };
    }
    recordAuditLog({
      action: 'OPERATION_FAILED',
      actor: 'Chủ Sổ (Admin)',
      title: 'Lỗi đồng bộ thủ công toàn bộ dữ liệu',
      description: `Đồng bộ toàn bộ dữ liệu thất bại: ${errorMessage}`,
      beforeState: 'Yêu cầu đồng bộ toàn bộ lên Google Sheets',
      afterState: `Thất bại: ${errorMessage}`,
    });
    return { success: false, message: errorMessage };
  } catch (err: any) {
    console.warn('Server sync-all API warning:', err);
    const errMsg = sanitizeClientError(err?.message, 'Không thể kết nối đến máy chủ để đồng bộ dữ liệu.');
    recordAuditLog({
      action: 'OPERATION_FAILED',
      actor: 'Chủ Sổ (Admin)',
      title: 'Lỗi kết nối đồng bộ thủ công',
      description: errMsg,
      beforeState: 'Yêu cầu đồng bộ toàn bộ lên Google Sheets',
      afterState: `Thất bại: ${errMsg}`,
    });
    return {
      success: false,
      message: errMsg,
    };
  } finally {
    endClientMutation();
  }
}

export async function apiClearAllSampleData(
  password: string
): Promise<{ success: boolean; message?: string }> {
  const trimmedPassword = (password || '').trim();
  const authHeaders = getAuthHeaders();
  const oldDebtorsCount = loadDebtors().length;
  const oldTxsCount = loadTransactions().length;
  const oldPartiesCount = loadParties().length;

  const recordClearSuccess = () => {
    recordAuditLog({
      action: 'CLEAR_DATA',
      actor: 'Chủ Sổ (Admin)',
      title: 'Xóa toàn bộ dữ liệu mẫu / Làm trắng sổ nợ',
      description: `Đã dọn dẹp sạch sẽ toàn bộ sổ nợ (${oldDebtorsCount} người nợ, ${oldTxsCount} giao dịch, ${oldPartiesCount} cuộc chia tiền). Sẵn sàng ghi sổ mới!`,
      beforeState: `Trước khi xóa: ${oldDebtorsCount} người nợ, ${oldTxsCount} giao dịch, ${oldPartiesCount} cuộc vui`,
      afterState: '0 người nợ, 0 giao dịch (Sổ trắng tinh)',
      changes: [
        { fieldLabel: 'Danh bạ người nợ', before: `${oldDebtorsCount} người`, after: '0' },
        { fieldLabel: 'Lịch sử giao dịch', before: `${oldTxsCount} GD`, after: '0' },
        { fieldLabel: 'Cuộc chia bill', before: `${oldPartiesCount} cuộc`, after: '0' },
      ],
    });
  };

  const recordClearFailure = () => {
    recordAuditLog({
      action: 'OPERATION_FAILED',
      actor: 'Chủ Sổ (Admin)',
      title: 'Xác thực xóa dữ liệu thất bại',
      description: 'Nhập sai mật khẩu quản lý khi cố gắng xóa toàn bộ dữ liệu mẫu / làm trắng sổ nợ.',
      beforeState: `Hiện có: ${oldDebtorsCount} người nợ, ${oldTxsCount} GD`,
      afterState: 'Từ chối thao tác (Sai mật khẩu)',
      changes: [{ fieldLabel: 'Xác thực quản trị', before: 'Yêu cầu mật khẩu', after: 'Không khớp' }],
    });
  };

  try {
    const res = await fetch('/api/owner/clear-all', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        ...authHeaders,
      },
      body: JSON.stringify({
        adminPassword: trimmedPassword,
        password: trimmedPassword,
      }),
    });
    const contentType = res.headers.get('content-type') || '';
    if (contentType.includes('application/json')) {
      const data = await res.json();
      if (res.ok && data.success) {
        markSampleDataCleared(true);
        saveDebtors([]);
        saveTransactions([]);
        saveParties([]);
        recordClearSuccess();
        return { success: true, message: data.message };
      } else {
        if (res.status === 401) recordClearFailure();
        return { success: false, message: data.message || 'Mật khẩu quản trị không chính xác!' };
      }
    }
  } catch (err: any) {
    return {
      success: false,
      message: sanitizeClientError(err?.message, 'Lỗi kết nối khi xóa dữ liệu. Vui lòng thử lại.'),
    };
  }

  return { success: false, message: 'Không thể xóa dữ liệu lúc này' };
}

export async function apiResetSampleData(
  password: string
): Promise<{ success: boolean; message?: string }> {
  const trimmedPassword = (password || '').trim();
  const authHeaders = getAuthHeaders();

  const recordResetSuccess = () => {
    recordAuditLog({
      action: 'RESTORE_DATA',
      actor: 'Chủ Sổ (Admin)',
      title: 'Nạp lại dữ liệu mẫu ban đầu',
      description: `Đã nạp lại thành công ${INITIAL_DEBTORS.length} người nợ mẫu và ${INITIAL_TRANSACTIONS.length} giao dịch mẫu.`,
      beforeState: 'Sổ nợ trước khi nạp mẫu',
      afterState: `Đã nạp ${INITIAL_DEBTORS.length} người nợ mẫu, ${INITIAL_TRANSACTIONS.length} GD mẫu`,
      changes: [{ fieldLabel: 'Dữ liệu mẫu', before: '-', after: 'Khôi phục ban đầu' }],
    });
  };

  const recordResetFailure = () => {
    recordAuditLog({
      action: 'OPERATION_FAILED',
      actor: 'Chủ Sổ (Admin)',
      title: 'Xác thực nạp dữ liệu mẫu thất bại',
      description: 'Nhập sai mật khẩu quản lý khi cố gắng nạp lại dữ liệu mẫu ban đầu.',
      beforeState: 'Yêu cầu nạp lại dữ liệu mẫu',
      afterState: 'Từ chối thao tác (Sai mật khẩu)',
      changes: [{ fieldLabel: 'Xác thực quản trị', before: 'Yêu cầu mật khẩu', after: 'Không khớp' }],
    });
  };

  try {
    const res = await fetch('/api/owner/reset-sample', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        ...authHeaders,
      },
      body: JSON.stringify({
        adminPassword: trimmedPassword,
        password: trimmedPassword,
      }),
    });
    const contentType = res.headers.get('content-type') || '';
    if (contentType.includes('application/json')) {
      const data = await res.json();
      if (res.ok && data.success) {
        markSampleDataCleared(false);
        saveDebtors(INITIAL_DEBTORS);
        saveTransactions(INITIAL_TRANSACTIONS);
        saveParties(INITIAL_PARTIES);
        recordResetSuccess();
        return { success: true, message: data.message };
      } else {
        if (res.status === 401) recordResetFailure();
        return { success: false, message: data.message || 'Mật khẩu quản trị không chính xác!' };
      }
    }
  } catch (err: any) {
    return {
      success: false,
      message: sanitizeClientError(err?.message, 'Lỗi kết nối khi nạp lại dữ liệu mẫu. Vui lòng thử lại.'),
    };
  }

  return { success: false, message: 'Không thể nạp lại dữ liệu mẫu lúc này' };
}

export async function apiSyncExternal(
  url: string,
  apiKey: string,
  direction: 'PUSH' | 'PULL'
): Promise<{ success: boolean; message?: string }> {
  if (!url) return { success: false, message: 'Chưa cấu hình URL máy chủ đồng bộ.' };
  try {
    if (direction === 'PUSH') {
      const payload = {
        debtors: loadDebtors(),
        transactions: loadTransactions(),
        parties: loadParties(),
        settings: loadSettings(),
        syncedAt: new Date().toISOString(),
      };
      const res = await fetch(url, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          ...(apiKey ? { Authorization: `Bearer ${apiKey}`, 'x-api-key': apiKey } : {}),
        },
        body: JSON.stringify(payload),
      });
      if (res.ok) return { success: true };
      return { success: false, message: `Máy chủ phản hồi mã lỗi ${res.status}` };
    } else {
      const res = await fetch(url, {
        method: 'GET',
        headers: {
          ...(apiKey ? { Authorization: `Bearer ${apiKey}`, 'x-api-key': apiKey } : {}),
        },
      });
      if (res.ok) {
        const data = await res.json();
        if (data.debtors && Array.isArray(data.debtors)) saveDebtors(data.debtors);
        if (data.transactions && Array.isArray(data.transactions)) saveTransactions(data.transactions);
        if (data.parties && Array.isArray(data.parties)) saveParties(data.parties);
        if (data.settings) saveSettings(data.settings);
        return { success: true };
      }
      return { success: false, message: `Máy chủ phản hồi mã lỗi ${res.status}` };
    }
  } catch (err: any) {
    return { success: false, message: err?.message || 'Không thể kết nối đến máy chủ bên ngoài.' };
  }
}

export interface RemoteAuditLogsFetchResult {
  success: boolean;
  logs: AuditLog[];
  newCount: number;
  hiddenByClearCount: number;
  source?: string;
  hasAppsScriptUrl?: boolean;
  needsAppsScriptUpgrade?: boolean;
  sheetsError?: string;
}

export async function apiClearRemoteAuditLogs(
  clearedAt: string,
  clearAuditRecord?: Omit<AuditLog, 'id' | 'timestamp'>
): Promise<{ success: boolean; clearedAt?: string }> {
  const token = getStoredOwnerToken();
  if (!token) return { success: false };
  try {
    const res = await fetch('/api/owner/audit-logs/clear', {
      method: 'POST',
      headers: getAuthHeaders(),
      body: JSON.stringify({
        clearedAt,
        ...(clearAuditRecord ? { clearAuditRecord } : {}),
      }),
    });
    const contentType = res.headers.get('content-type') || '';
    if (!res.ok || !contentType.includes('application/json')) {
      return { success: false };
    }
    const data = await res.json();
    return {
      success: Boolean(data?.success),
      clearedAt: typeof data?.clearedAt === 'string' ? data.clearedAt : clearedAt,
    };
  } catch {
    return { success: false };
  }
}

export async function apiFetchRemoteAuditLogs(
  limit = 500,
  includeCleared = false
): Promise<RemoteAuditLogsFetchResult> {
  const token = getStoredOwnerToken();
  if (!token) {
    return {
      success: false,
      logs: loadAuditLogs(),
      newCount: 0,
      hiddenByClearCount: 0,
    };
  }

  try {
    const res = await fetch(
      `/api/owner/audit-logs?limit=${limit}${includeCleared ? '&includeCleared=1' : ''}`,
      {
        method: 'GET',
        headers: getAuthHeaders(),
      }
    );
    const contentType = res.headers.get('content-type') || '';
    if (!res.ok || !contentType.includes('application/json')) {
      return {
        success: false,
        logs: loadAuditLogs(),
        newCount: 0,
        hiddenByClearCount: 0,
      };
    }

    const data = await res.json();
    const remoteLogs: AuditLog[] = Array.isArray(data.logs) ? data.logs : [];
    const merged = mergeRemoteAuditLogs(remoteLogs, {
      includeCleared,
      serverClearedAt: typeof data.clearedAt === 'string' ? data.clearedAt : undefined,
    });

    return {
      success: true,
      logs: merged.logs,
      newCount: merged.newCount,
      hiddenByClearCount: Math.max(merged.hiddenByClearCount, Number(data.hiddenByClearCount) || 0),
      source: data.source,
      hasAppsScriptUrl: data.hasAppsScriptUrl,
      needsAppsScriptUpgrade: Boolean(data.needsAppsScriptUpgrade),
      sheetsError: data.sheetsError ? sanitizeClientError(data.sheetsError, 'Lỗi kết nối nhật ký.') : undefined,
    };
  } catch (err: any) {
    return {
      success: false,
      logs: loadAuditLogs(),
      newCount: 0,
      hiddenByClearCount: 0,
      sheetsError: sanitizeClientError(err?.message, 'Lỗi kết nối máy chủ'),
    };
  }
}


