import React, { useState, useEffect, useMemo } from 'react';
import {
  FileSpreadsheet,
  ExternalLink,
  RefreshCw,
  Download,
  Copy,
  Check,
  ShieldCheck,
  HelpCircle,
  Users,
  Receipt,
  Utensils,
  ClipboardList,
  Database,
  Code,
  Link2,
  Trash2,
  Settings as SettingsIcon,
  ArrowDownToLine,
  ArrowUpFromLine,
  Radio,
} from 'lucide-react';
import { AppSettings, Debtor, Transaction, PartySplit } from '../types';
import { recordAuditLog } from '../utils/storage';
import { formatVND } from '../utils/vietqr';
import {
  GOOGLE_APPS_SCRIPT_TEMPLATE,
  exportGoogleSheetsCsvFile,
} from '../services/googleSheetsService';
import { apiTestSheetsConnection, apiSyncAllNow } from '../utils/api';
import {
  subscribeRealtimeStatus,
  RealtimeConnectionStatus,
} from '../utils/realtimeSync';
import { triggerHaptic } from '../utils/haptic';

interface GoogleSheetsSyncSectionProps {
  debtors: Debtor[];
  transactions: Transaction[];
  parties?: PartySplit[];
  settings: AppSettings;
  onSaveSettings: (newSettings: AppSettings) => Promise<boolean | void> | void;
  onDataReload?: () => void;
  showToast: (msg: string, type?: 'success' | 'error' | 'info') => void;
}

export const GoogleSheetsSyncSection: React.FC<GoogleSheetsSyncSectionProps> = ({
  debtors,
  transactions,
  parties = [],
  settings,
  onSaveSettings,
  onDataReload,
  showToast,
}) => {
  const [appsScriptUrlInput, setAppsScriptUrlInput] = useState<string>(
    () => settings.googleAppsScriptUrl || ''
  );
  const [isEditingUrl, setIsEditingUrl] = useState<boolean>(
    () => !settings.googleAppsScriptUrl
  );
  const [sheetUrlInput, setSheetUrlInput] = useState<string>(
    () => settings.googleSheetUrl || ''
  );
  const [isEditingSheetUrl, setIsEditingSheetUrl] = useState<boolean>(false);
  const [copiedSheetLink, setCopiedSheetLink] = useState<boolean>(false);
  const [syncModeActive, setSyncModeActive] = useState<'SMART' | 'PULL' | 'PUSH' | null>(null);
  const [isTestingUrl, setIsTestingUrl] = useState(false);
  const [syncStatusStep, setSyncStatusStep] = useState<string>('');
  const [lastSyncSummary, setLastSyncSummary] = useState<{
    debtorsCount: number;
    transactionsCount: number;
    partiesCount: number;
    mode: string;
    at: string;
  } | null>(null);
  const [scriptCopied, setScriptCopied] = useState<boolean>(false);
  const [showInstructions, setShowInstructions] = useState<boolean>(
    () => !settings.googleAppsScriptUrl
  );
  const [realtimeStatus, setRealtimeStatus] = useState<RealtimeConnectionStatus>({
    sseConnected: false,
    lastRevision: 0,
    lastEventAt: null,
    lastScope: null,
  });

  const isRealtimeSyncEnabled = settings.autoSyncGoogleSheets !== false;
  const isSyncing = syncModeActive !== null;

  useEffect(() => {
    return subscribeRealtimeStatus((nextStatus) => {
      setRealtimeStatus(nextStatus);
    });
  }, []);

  useEffect(() => {
    if (settings.googleAppsScriptUrl !== undefined) {
      setAppsScriptUrlInput(settings.googleAppsScriptUrl || '');
    }
  }, [settings.googleAppsScriptUrl]);

  useEffect(() => {
    if (settings.googleSheetUrl !== undefined) {
      setSheetUrlInput(settings.googleSheetUrl || '');
    }
  }, [settings.googleSheetUrl]);

  const stats = useMemo(() => {
    let totalReceivable = 0;
    let totalPayable = 0;

    debtors.forEach((d) => {
      const dBalance = transactions
        .filter((t) => t.debtorId === d.id)
        .reduce((acc, t) => (t.type === 'ADD' ? acc + t.amount : acc - t.amount), 0);
      if (dBalance > 0) totalReceivable += dBalance;
      else if (dBalance < 0) totalPayable += Math.abs(dBalance);
    });

    const debtTxCount = transactions.filter((t) => t.type === 'ADD').length;
    const paymentTxCount = transactions.filter((t) => t.type === 'SUB').length;
    const totalDebtVolume = transactions
      .filter((t) => t.type === 'ADD')
      .reduce((sum, t) => sum + t.amount, 0);
    const totalPaymentVolume = transactions
      .filter((t) => t.type === 'SUB')
      .reduce((sum, t) => sum + t.amount, 0);
    const totalPartyAmount = parties.reduce((sum, p) => sum + (p.totalAmount || 0), 0);

    return {
      totalReceivable,
      totalPayable,
      debtTxCount,
      paymentTxCount,
      totalDebtVolume,
      totalPaymentVolume,
      totalPartyAmount,
    };
  }, [debtors, transactions, parties]);

  const executeSync = async (
    mode: 'SMART' | 'PULL' | 'PUSH' = 'SMART',
    customUrl?: string
  ) => {
    const activeUrl = (customUrl || settings.googleAppsScriptUrl || '').trim();
    if (!activeUrl) {
      showToast('Chưa có URL Google Apps Script. Vui lòng thiết lập ở bên dưới.', 'error');
      setIsEditingUrl(true);
      return;
    }

    triggerHaptic('medium');
    setSyncModeActive(mode);
    setSyncStatusStep(
      mode === 'PULL'
        ? 'Đang tải dữ liệu mới nhất từ Google Sheets về thiết bị...'
        : mode === 'PUSH'
        ? 'Đang đẩy toàn bộ dữ liệu hiện tại lên Google Sheets...'
        : 'Đang đồng bộ 2 chiều tức thì (tải từ Sheets, gộp không mất dữ liệu & phát tín hiệu đa thiết bị)...'
    );

    try {
      const targetSettings: AppSettings = {
        ...settings,
        googleAppsScriptUrl: activeUrl,
      };
      const serverSync = await apiSyncAllNow({
        debtors,
        transactions,
        parties,
        settings: targetSettings,
        mode,
      });

      if (!serverSync.success) {
        showToast(
          serverSync.message || 'Không thể đồng bộ dữ liệu với Google Sheets. Kiểm tra lại Apps Script v3.',
          'error'
        );
        return;
      }

      const dCount = serverSync.debtors?.length ?? debtors.length;
      const tCount = serverSync.transactions?.length ?? transactions.length;
      const pCount = serverSync.parties?.length ?? parties.length;
      const syncedAt = serverSync.syncedAt || new Date().toISOString();

      setLastSyncSummary({
        debtorsCount: dCount,
        transactionsCount: tCount,
        partiesCount: pCount,
        mode,
        at: syncedAt,
      });

      onDataReload?.();

      showToast(
        mode === 'PULL'
          ? `Đã tải mới từ Google Sheets (${dCount} người nợ, ${tCount} giao dịch)!`
          : mode === 'PUSH'
          ? `Đã đẩy toàn bộ dữ liệu lên Google Sheets (${dCount} người nợ, ${tCount} giao dịch)!`
          : `Đã đồng bộ tức thì 2 chiều 5 Tab (${dCount} người nợ, ${tCount} giao dịch)!`,
        'success'
      );
    } catch (err: any) {
      console.error('Apps Script sync error:', err);
      showToast(
        err?.message || 'Lỗi khi đồng bộ với Google Apps Script. Vui lòng kiểm tra lại URL.',
        'error'
      );
    } finally {
      setSyncModeActive(null);
      setSyncStatusStep('');
    }
  };

  const handleSaveAppsScriptUrl = async () => {
    triggerHaptic('medium');
    const trimmed = appsScriptUrlInput.trim();
    if (trimmed && !trimmed.startsWith('https://script.google.com/')) {
      showToast(
        'Đường link Google Apps Script phải bắt đầu bằng https://script.google.com/macros/s/...',
        'error'
      );
      recordAuditLog({
        action: 'OPERATION_FAILED',
        actor: 'Chủ Sổ (Admin)',
        title: 'Nhập sai định dạng URL Apps Script',
        description: 'Người dùng đã nhập đường dẫn Apps Script không hợp lệ (không bắt đầu bằng https://script.google.com/).',
        metadata: {
          reason: 'URL Apps Script sai định dạng',
        },
      });
      return;
    }

    const updatedSettings: AppSettings = {
      ...settings,
      googleAppsScriptUrl: trimmed || undefined,
      autoSyncGoogleSheets: trimmed ? true : settings.autoSyncGoogleSheets,
    };
    await onSaveSettings(updatedSettings);
    setIsEditingUrl(false);

    if (trimmed) {
      showToast('Đã lưu URL Google Apps Script! Đang đồng bộ 2 chiều ngay...', 'success');
      executeSync('SMART', trimmed);
    } else {
      showToast('Đã xóa liên kết Google Apps Script.', 'success');
    }
  };

  const handleSaveGoogleSheetUrl = async () => {
    const raw = sheetUrlInput.trim();
    if (!raw) {
      await onSaveSettings({
        ...settings,
        googleSheetUrl: undefined,
        googleSheetId: undefined,
      });
      setIsEditingSheetUrl(false);
      showToast('Đã xóa liên kết Google Sheet.', 'info');
      return;
    }

    if (!raw.includes('docs.google.com/spreadsheets')) {
      showToast('Đường link cần có định dạng docs.google.com/spreadsheets', 'error');
      recordAuditLog({
        action: 'OPERATION_FAILED',
        actor: 'Chủ Sổ (Admin)',
        title: 'Nhập sai định dạng link Google Sheet',
        description: 'Đường dẫn Google Sheet nhập vào không đúng định dạng docs.google.com/spreadsheets.',
        metadata: {
          targetUrl: raw,
          reason: 'Link Google Sheet sai định dạng',
        },
      });
      return;
    }

    const match = raw.match(/\/spreadsheets\/d\/([a-zA-Z0-9-_]+)/);
    const sheetId = match ? match[1] : undefined;

    await onSaveSettings({
      ...settings,
      googleSheetUrl: raw,
      googleSheetId: sheetId || settings.googleSheetId,
    });
    setIsEditingSheetUrl(false);
    showToast('Đã lưu đường link Google Sheet thành công!', 'success');
  };

  const handleCopySheetUrl = () => {
    if (!settings.googleSheetUrl) return;
    navigator.clipboard.writeText(settings.googleSheetUrl);
    setCopiedSheetLink(true);
    showToast('Đã sao chép link Google Sheet vào bộ nhớ tạm!', 'success');
    recordAuditLog({
      action: 'SHARE_REMINDER',
      actor: 'Chủ Sổ (Admin)',
      title: 'Sao chép liên kết Google Sheets',
      description: 'Chủ sổ đã sao chép đường dẫn bảng tính Google Sheets vào bộ nhớ tạm.',
      metadata: {
        targetUrl: settings.googleSheetUrl,
      },
    });
    setTimeout(() => setCopiedSheetLink(false), 2500);
  };

  const handleTestConnection = async () => {
    const url = (settings.googleAppsScriptUrl || appsScriptUrlInput).trim();
    if (!url) {
      showToast('Vui lòng nhập URL Google Apps Script trước khi kiểm tra.', 'error');
      return;
    }
    triggerHaptic('light');
    setIsTestingUrl(true);
    try {
      const testRes = await apiTestSheetsConnection({ appsScriptUrl: url });
      if (testRes.success) {
        if (testRes.needsUpgrade) {
          showToast(
            `Kết nối được Web App (v${testRes.version || 1}) nhưng cần cập nhật mã Apps Script v3 (5 Tab)!`,
            'error'
          );
          recordAuditLog({
            action: 'OPERATION_FAILED',
            actor: 'Chủ Sổ (Admin)',
            title: 'Kiểm tra kết nối Apps Script: cần nâng cấp v3',
            description: `Web App hiện đang chạy phiên bản cũ (v${testRes.version || 1}), cần cập nhật mã Apps Script v3 để hỗ trợ đầy đủ 5 Tab.`,
            metadata: {
              version: `v${testRes.version || 1}`,
              totalLatencyMs: testRes.latencyMs,
              reason: 'Phiên bản Apps Script cần nâng cấp lên v3',
            },
          });
        } else {
          showToast(
            `Kết nối Google Apps Script v${testRes.version || 3} thành công! Độ trễ: ${testRes.latencyMs} ms`,
            'success'
          );
          recordAuditLog({
            action: 'CLOUD_SYNC',
            actor: 'Chủ Sổ (Admin)',
            title: 'Kiểm tra kết nối Web App thành công',
            description: `Đã kiểm tra thủ công kết nối tới Apps Script v${testRes.version || 3} thành công (độ trễ ${testRes.latencyMs} ms).`,
            metadata: {
              isManual: true,
              version: `v${testRes.version || 3}`,
              totalLatencyMs: testRes.latencyMs,
            },
          });
        }
      } else {
        const errMsg = testRes.error || 'Kiểm tra lại quyền truy cập Anyone trên Apps Script';
        showToast(`Không thể kết nối: ${errMsg}`, 'error');
        recordAuditLog({
          action: 'OPERATION_FAILED',
          actor: 'Chủ Sổ (Admin)',
          title: 'Kiểm tra kết nối Web App thất bại',
          description: `Không thể kết nối tới Web App Google Apps Script: ${errMsg}`,
          metadata: {
            error: errMsg,
          },
        });
      }
    } catch (err: any) {
      const errMsg = err?.message || 'Kiểm tra lại quyền truy cập Anyone trên Apps Script';
      showToast(`Không thể kết nối: ${errMsg}`, 'error');
      recordAuditLog({
        action: 'OPERATION_FAILED',
        actor: 'Chủ Sổ (Admin)',
        title: 'Kiểm tra kết nối Web App thất bại',
        description: `Lỗi kiểm tra kết nối Web App: ${errMsg}`,
        metadata: {
          error: errMsg,
        },
      });
    } finally {
      setIsTestingUrl(false);
    }
  };

  const copyAppsScriptTemplate = () => {
    triggerHaptic('success');
    navigator.clipboard.writeText(GOOGLE_APPS_SCRIPT_TEMPLATE);
    setScriptCopied(true);
    showToast('Đã sao chép toàn bộ mã Google Apps Script v3!', 'success');
    recordAuditLog({
      action: 'EXPORT_DATA',
      actor: 'Chủ Sổ (Admin)',
      title: 'Sao chép mã mẫu Apps Script v3',
      description: 'Chủ sổ đã sao chép toàn bộ mã nguồn mẫu Google Apps Script v3 để cài đặt hoặc nâng cấp Web App.',
      metadata: {
        version: 'v3',
        method: 'Sao chép mã nguồn',
      },
    });
    setTimeout(() => setScriptCopied(false), 3000);
  };

  const handleToggleRealtimeSync = async () => {
    triggerHaptic('medium');
    if (!settings.googleAppsScriptUrl && !isRealtimeSyncEnabled) {
      showToast('Vui lòng dán và lưu URL Google Apps Script trước khi bật đồng bộ tức thì.', 'error');
      setIsEditingUrl(true);
      return;
    }
    const nextVal = !isRealtimeSyncEnabled;
    const updatedSettings: AppSettings = {
      ...settings,
      autoSyncGoogleSheets: nextVal,
    };
    const ok = await onSaveSettings(updatedSettings);
    if (ok === false) {
      showToast('Không thể cập nhật cài đặt đồng bộ lên máy chủ. Vui lòng thử lại.', 'error');
      return;
    }

    showToast(
      nextVal
        ? 'Đã BẬT đồng bộ tức thì đa thiết bị: Mọi thao tác được đẩy thẳng lên Google Sheets & phát tín hiệu trực tiếp tới các máy khác!'
        : 'Đã TẮT đồng bộ tức thì đa thiết bị.',
      'success'
    );
  };

  const handleExportCsv = () => {
    triggerHaptic('light');
    try {
      exportGoogleSheetsCsvFile({
        debtors,
        transactions,
        parties,
        settings,
      });
      showToast('Đã tải tệp bảng tính CSV (bao gồm Danh bạ, Giao dịch, Chia tiền & Nhật ký)!', 'success');
      recordAuditLog({
        action: 'EXPORT_DATA',
        actor: 'Chủ Sổ (Admin)',
        title: 'Xuất tệp bảng tính CSV dự phòng',
        description: `Đã xuất tệp CSV tổng hợp gồm ${debtors.length} người nợ, ${transactions.length} giao dịch và ${parties.length} cuộc chia tiền.`,
        metadata: {
          debtorsCount: debtors.length,
          transactionsCount: transactions.length,
          partiesCount: parties.length,
          method: 'Xuất tệp CSV',
        },
      });
    } catch (err: any) {
      const errMsg = err?.message || 'Lỗi tải tệp CSV';
      showToast(errMsg, 'error');
      recordAuditLog({
        action: 'OPERATION_FAILED',
        actor: 'Chủ Sổ (Admin)',
        title: 'Xuất tệp CSV thất bại',
        description: `Không thể xuất tệp CSV bảng tính: ${errMsg}`,
        metadata: {
          error: errMsg,
        },
      });
    }
  };

  const lastSyncIso = lastSyncSummary?.at || settings.lastGoogleSheetSyncAt;
  const lastSyncDateStr = lastSyncIso
    ? new Date(lastSyncIso).toLocaleString('vi-VN')
    : null;

  const isConnected = Boolean(settings.googleAppsScriptUrl);

  return (
    <div className="bg-white rounded-3xl p-5 sm:p-6 border border-emerald-200/90 shadow-xs space-y-5">
      {/* 1. Header Độc Quyền Google Apps Script Web App */}
      <div className="flex flex-col lg:flex-row lg:items-center justify-between gap-3 border-b border-slate-100 pb-4">
        <div className="flex items-start sm:items-center gap-3">
          <div className="w-10 h-10 rounded-2xl bg-emerald-100 text-emerald-800 flex items-center justify-center shrink-0 shadow-2xs">
            <FileSpreadsheet className="w-5 h-5 text-emerald-700" />
          </div>
          <div>
            <div className="flex items-center gap-2 flex-wrap">
              <h3 className="text-base font-extrabold text-slate-900">
                Đồng Bộ Google Sheets Bằng Google Apps Script
              </h3>
              {isConnected ? (
                <span className="px-2.5 py-0.5 rounded-full text-[10.5px] font-bold bg-emerald-100 text-emerald-800 border border-emerald-300 inline-flex items-center gap-1 font-mono">
                  <span className="w-1.5 h-1.5 rounded-full bg-emerald-600 animate-pulse"></span>
                  ĐÃ KẾT NỐI WEB APP
                </span>
              ) : (
                <span className="px-2 py-0.5 rounded-full text-[10px] font-bold bg-slate-100 text-slate-600 border border-slate-200">
                  Chưa thiết lập URL
                </span>
              )}
              {isConnected && realtimeStatus.sseConnected && (
                <span className="px-2.5 py-0.5 rounded-full text-[10.5px] font-bold bg-teal-50 text-teal-800 border border-teal-200 inline-flex items-center gap-1">
                  <Radio className="w-3 h-3 text-teal-600 animate-pulse" />
                  ĐỒNG BỘ TỨC THÌ (SSE)
                </span>
              )}
            </div>
            <p className="text-xs text-slate-500 mt-0.5 leading-relaxed">
              Mọi thao tác thêm, sửa, xóa lưu trực tiếp lên Google Sheets qua LockService và <strong>phát tín hiệu tức thì (SSE + Revision)</strong> tới mọi thiết bị khác — không lo ghi đè dữ liệu.
            </p>
          </div>
        </div>

        {/* Quick action buttons */}
        <div className="flex items-center gap-2 flex-wrap self-start lg:self-auto">
          {isConnected && (
            <>
              <button
                type="button"
                onClick={() => executeSync('SMART')}
                disabled={isSyncing || isTestingUrl}
                className="px-3.5 py-2 rounded-xl text-xs font-bold bg-emerald-600 hover:bg-emerald-700 active:bg-emerald-800 text-white shadow-xs transition-all flex items-center gap-1.5 cursor-pointer disabled:opacity-50"
                title="Tải mới từ Google Sheets, gộp thông minh không mất dữ liệu từ máy khác và đồng bộ ngược lại"
              >
                <RefreshCw className={`w-3.5 h-3.5 ${syncModeActive === 'SMART' ? 'animate-spin' : ''}`} />
                <span>{syncModeActive === 'SMART' ? 'Đang đồng bộ...' : 'Đồng bộ 2 chiều ngay'}</span>
              </button>

              <button
                type="button"
                onClick={() => executeSync('PULL')}
                disabled={isSyncing || isTestingUrl}
                className="px-3 py-2 rounded-xl text-xs font-bold bg-blue-50 hover:bg-blue-100 text-blue-700 border border-blue-200 transition-all flex items-center gap-1.5 cursor-pointer disabled:opacity-50"
                title="Tải toàn bộ dữ liệu mới nhất từ Google Sheets về máy"
              >
                <ArrowDownToLine className={`w-3.5 h-3.5 ${syncModeActive === 'PULL' ? 'animate-bounce' : ''}`} />
                <span>{syncModeActive === 'PULL' ? 'Đang tải...' : 'Tải từ Sheets'}</span>
              </button>

              <button
                type="button"
                onClick={() => executeSync('PUSH')}
                disabled={isSyncing || isTestingUrl}
                className="px-3 py-2 rounded-xl text-xs font-semibold bg-amber-50 hover:bg-amber-100 text-amber-800 border border-amber-200 transition-all flex items-center gap-1.5 cursor-pointer disabled:opacity-50"
                title="Đẩy đè toàn bộ dữ liệu đang hiển thị trên máy lên Google Sheets"
              >
                <ArrowUpFromLine className={`w-3.5 h-3.5 ${syncModeActive === 'PUSH' ? 'animate-bounce' : ''}`} />
                <span>{syncModeActive === 'PUSH' ? 'Đang đẩy...' : 'Đẩy lên Sheets'}</span>
              </button>
            </>
          )}

          <button
            type="button"
            onClick={handleExportCsv}
            className="px-3 py-2 rounded-xl text-xs font-semibold bg-slate-100 hover:bg-slate-200 text-slate-700 border border-slate-200 transition-all flex items-center gap-1.5 cursor-pointer"
            title="Tải tệp bảng tính CSV dự phòng mở trên Google Sheets"
          >
            <Download className="w-3.5 h-3.5 text-slate-500" />
            <span className="hidden xs:inline">Tải CSV</span>
          </button>
        </div>
      </div>

      {/* 2. Banner Bảo Toàn Log Vĩnh Viễn Trên Google Sheets */}
      <div className="bg-gradient-to-r from-amber-50/80 via-emerald-50/50 to-teal-50/40 border border-amber-200/90 rounded-2xl p-4 text-xs space-y-2 shadow-2xs">
        <div className="flex items-center gap-2 text-amber-950 font-extrabold text-xs sm:text-sm">
          <ShieldCheck className="w-4 h-4 text-emerald-600 shrink-0" />
          <span>Quy Tắc Bảo Toàn Nhật Ký (Logs) Vĩnh Viễn Trên Google Sheets</span>
        </div>
        <p className="text-slate-700 text-[11.5px] leading-relaxed">
          Tab <strong>&quot;Nhật Ký Thao Tác (Logs)&quot;</strong> trên Google Sheets hoạt động theo cơ chế <strong className="text-emerald-800">Chỉ Ghi Thêm (Append-Only)</strong>. 
          Mọi thao tác tạo mới, sửa đổi, gạch nợ hay thậm chí <strong className="text-rose-700">XÓA GIAO DỊCH</strong>, <strong className="text-rose-700">XÓA NGƯỜI NỢ</strong> hoặc <strong className="text-rose-700">LÀM SẠCH NHẬT KÝ</strong> trên ứng dụng này thì <strong>toàn bộ lịch sử log trên Google Sheets vẫn được lưu trữ vĩnh viễn và không bao giờ bị xóa mất</strong>.
        </p>
      </div>

      {/* 2b. Bảng Tính Google Sheets Đã Liên Kết */}
      <div className="bg-gradient-to-r from-emerald-50/70 via-teal-50/40 to-slate-50 border border-emerald-300/80 rounded-2xl p-4 sm:p-5 space-y-3.5 shadow-2xs">
        <div className="flex items-center gap-2.5">
          <div className="w-8 h-8 rounded-xl bg-emerald-600 text-white flex items-center justify-center shrink-0 shadow-2xs">
            <FileSpreadsheet className="w-4 h-4" />
          </div>
          <div>
            <span className="text-xs sm:text-sm font-bold text-slate-900 block">
              Bảng Tính Google Sheets Đã Liên Kết
            </span>
            <span className="text-[11px] text-slate-500 block">
              Mở trực tiếp file trang tính trên Google Drive hoặc thay đổi đường liên kết.
            </span>
          </div>
        </div>

        {isEditingSheetUrl ? (
          <div className="space-y-2">
            <div className="flex flex-col sm:flex-row gap-2">
              <input
                type="url"
                value={sheetUrlInput}
                onChange={(e) => setSheetUrlInput(e.target.value)}
                placeholder="https://docs.google.com/spreadsheets/d/1R6Hzbif.../edit"
                className="flex-1 px-3.5 py-2.5 text-xs font-mono rounded-xl border border-emerald-300 bg-white focus:outline-hidden focus:ring-2 focus:ring-emerald-500/20 focus:border-emerald-500 transition-all text-slate-900"
              />
              <div className="flex items-center gap-2">
                <button
                  type="button"
                  onClick={handleSaveGoogleSheetUrl}
                  className="px-4 py-2.5 bg-emerald-600 hover:bg-emerald-700 active:bg-emerald-800 text-white rounded-xl text-xs font-bold cursor-pointer shadow-xs transition-all shrink-0"
                >
                  Lưu Link Google Sheet
                </button>
                <button
                  type="button"
                  onClick={() => {
                    setSheetUrlInput(settings.googleSheetUrl || '');
                    setIsEditingSheetUrl(false);
                  }}
                  className="px-3 py-2.5 bg-slate-200 hover:bg-slate-300 text-slate-700 rounded-xl text-xs font-semibold cursor-pointer shrink-0"
                >
                  Hủy
                </button>
              </div>
            </div>
            <p className="text-[10.5px] text-slate-500">
              * Dán link trình duyệt từ thanh địa chỉ của file Google Sheet (dạng <code>https://docs.google.com/spreadsheets/d/.../edit</code>).
            </p>
          </div>
        ) : settings.googleSheetUrl ? (
          <div className="bg-white p-3 sm:p-3.5 rounded-xl border border-slate-200 flex flex-col sm:flex-row sm:items-center justify-between gap-3">
            <div className="min-w-0 flex items-center gap-2.5">
              <span className="w-2.5 h-2.5 rounded-full bg-emerald-500 shrink-0"></span>
              <div className="min-w-0">
                <span className="text-[10.5px] uppercase font-bold text-slate-400 block tracking-wider">
                  Đường Dẫn Bảng Tính
                </span>
                <span
                  className="font-mono text-xs text-slate-700 truncate block max-w-sm sm:max-w-md select-all"
                  title={settings.googleSheetUrl}
                >
                  {settings.googleSheetUrl}
                </span>
              </div>
            </div>

            <div className="flex items-center gap-1.5 shrink-0 self-end sm:self-center flex-wrap">
              <a
                href={settings.googleSheetUrl}
                target="_blank"
                rel="noopener noreferrer"
                className="px-3.5 py-2 rounded-xl bg-emerald-600 hover:bg-emerald-700 active:bg-emerald-800 text-white text-xs font-bold transition-all cursor-pointer inline-flex items-center gap-1.5 shadow-2xs"
                title="Mở trực tiếp bảng tính Google Sheets trong tab mới"
              >
                <ExternalLink className="w-3.5 h-3.5" />
                <span>Mở Google Sheet ↗</span>
              </a>

              <button
                type="button"
                onClick={handleCopySheetUrl}
                className="px-2.5 py-2 rounded-xl border border-slate-200 hover:bg-slate-100 text-slate-700 text-xs font-bold transition-all cursor-pointer inline-flex items-center gap-1"
                title="Sao chép đường link Google Sheet"
              >
                {copiedSheetLink ? <Check className="w-3 h-3 text-emerald-600" /> : <Copy className="w-3 h-3" />}
                <span>{copiedSheetLink ? 'Đã chép' : 'Sao chép'}</span>
              </button>

              <button
                type="button"
                onClick={() => setIsEditingSheetUrl(true)}
                className="px-2.5 py-2 rounded-xl border border-slate-200 hover:bg-slate-100 text-slate-700 text-xs font-bold transition-all cursor-pointer"
              >
                Đổi link
              </button>
            </div>
          </div>
        ) : (
          <div className="bg-white p-3.5 rounded-xl border border-dashed border-emerald-300 flex flex-col sm:flex-row sm:items-center justify-between gap-3">
            <div className="text-xs text-slate-600">
              <span className="font-bold text-slate-800 block">Chưa lưu đường link file Google Sheet</span>
              <span className="text-[11px] text-slate-500">
                Thêm link để có nút bấm 1-chạm mở trực tiếp Google Sheet khi cần kiểm tra.
              </span>
            </div>
            <button
              type="button"
              onClick={() => setIsEditingSheetUrl(true)}
              className="px-3.5 py-2 bg-emerald-600 hover:bg-emerald-700 text-white rounded-xl text-xs font-bold cursor-pointer transition-all shrink-0 flex items-center gap-1.5"
            >
              <Link2 className="w-3.5 h-3.5" />
              <span>Thêm Link Google Sheet</span>
            </button>
          </div>
        )}
      </div>

      {/* 3. Khung Cấu Hình URL Google Apps Script Web App */}
      <div className="bg-slate-50/80 border border-emerald-200/80 rounded-2xl p-4 sm:p-5 space-y-3.5">
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            <Link2 className="w-4 h-4 text-emerald-600 shrink-0" />
            <span className="text-xs sm:text-sm font-bold text-slate-800">
              Đường Link Google Apps Script Web App
            </span>
          </div>
          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={() => setShowInstructions(!showInstructions)}
              className="text-[11px] font-bold text-emerald-700 hover:text-emerald-800 underline flex items-center gap-1 cursor-pointer"
            >
              <HelpCircle className="w-3.5 h-3.5" />
              <span>{showInstructions ? 'Thu gọn hướng dẫn' : 'Xem hướng dẫn & mã Apps Script v3'}</span>
            </button>
          </div>
        </div>

        {isEditingUrl ? (
          <div className="space-y-2">
            <div className="flex flex-col sm:flex-row gap-2">
              <input
                type="url"
                value={appsScriptUrlInput}
                onChange={(e) => setAppsScriptUrlInput(e.target.value)}
                placeholder="https://script.google.com/macros/s/AKfycb.../exec"
                className="flex-1 px-3.5 py-2.5 text-xs font-mono rounded-xl border border-emerald-300 bg-white focus:outline-hidden focus:ring-2 focus:ring-emerald-500/20 focus:border-emerald-500 transition-all text-slate-900"
              />
              <div className="flex items-center gap-2">
                <button
                  type="button"
                  onClick={handleSaveAppsScriptUrl}
                  className="px-4 py-2.5 bg-emerald-600 hover:bg-emerald-700 active:bg-emerald-800 text-white rounded-xl text-xs font-bold cursor-pointer shadow-xs transition-all shrink-0"
                >
                  Lưu &amp; Kích Hoạt
                </button>
                {settings.googleAppsScriptUrl && (
                  <button
                    type="button"
                    onClick={() => {
                      setAppsScriptUrlInput(settings.googleAppsScriptUrl || '');
                      setIsEditingUrl(false);
                    }}
                    className="px-3 py-2.5 bg-slate-200 hover:bg-slate-300 text-slate-700 rounded-xl text-xs font-semibold cursor-pointer shrink-0"
                  >
                    Hủy
                  </button>
                )}
              </div>
            </div>
            <p className="text-[10.5px] text-slate-500">
              * URL có định dạng kết thúc bằng <code>/exec</code> lấy từ mục Triển khai (Deploy) trong Google Apps Script.
            </p>
          </div>
        ) : (
          <div className="bg-white p-3 sm:p-3.5 rounded-xl border border-slate-200 flex flex-col sm:flex-row sm:items-center justify-between gap-3">
            <div className="min-w-0 flex items-center gap-2">
              <span className="w-2.5 h-2.5 rounded-full bg-emerald-500 shrink-0"></span>
              <div className="min-w-0">
                <span className="text-[10.5px] uppercase font-bold text-slate-400 block tracking-wider">
                  URL Đang Đồng Bộ
                </span>
                <span className="font-mono text-xs text-slate-800 truncate block max-w-sm sm:max-w-md select-all">
                  {settings.googleAppsScriptUrl}
                </span>
              </div>
            </div>

            <div className="flex items-center gap-1.5 shrink-0 self-end sm:self-center">
              <button
                type="button"
                onClick={handleTestConnection}
                disabled={isTestingUrl || isSyncing}
                className="px-2.5 py-1.5 rounded-lg border border-slate-200 hover:bg-slate-100 text-slate-700 text-xs font-bold transition-all cursor-pointer inline-flex items-center gap-1 disabled:opacity-50"
                title="Kiểm tra kết nối trực tiếp tới Web App Google Apps Script"
              >
                <RefreshCw className={`w-3 h-3 ${isTestingUrl ? 'animate-spin' : ''}`} />
                <span>{isTestingUrl ? 'Đang thử...' : 'Kiểm tra'}</span>
              </button>

              <button
                type="button"
                onClick={() => setIsEditingUrl(true)}
                className="px-2.5 py-1.5 rounded-lg border border-slate-200 hover:bg-slate-100 text-slate-700 text-xs font-bold transition-all cursor-pointer"
              >
                Đổi URL
              </button>

              <button
                type="button"
                onClick={async () => {
                  setAppsScriptUrlInput('');
                  await onSaveSettings({ ...settings, googleAppsScriptUrl: undefined });
                  setIsEditingUrl(true);
                  showToast('Đã xóa liên kết Apps Script.', 'info');
                }}
                className="p-1.5 text-slate-400 hover:text-rose-600 rounded-lg hover:bg-rose-50 transition-colors cursor-pointer"
                title="Xóa liên kết này"
              >
                <Trash2 className="w-3.5 h-3.5" />
              </button>
            </div>
          </div>
        )}

        {isSyncing && syncStatusStep && (
          <div className="p-3 bg-emerald-50 rounded-xl border border-emerald-200 text-xs font-medium text-emerald-800 flex items-center gap-2 animate-pulse">
            <RefreshCw className="w-4 h-4 animate-spin text-emerald-600 shrink-0" />
            <span>{syncStatusStep}</span>
          </div>
        )}

        {(lastSyncDateStr || lastSyncSummary) && (
          <div className="text-[11px] text-slate-500 pt-1 flex items-center justify-between flex-wrap gap-2">
            <span>
              Lần đồng bộ thành công gần nhất:{' '}
              <strong>{lastSyncDateStr || '-'}</strong>
            </span>
            {lastSyncSummary && (
              <span className="text-emerald-700 font-semibold">
                Đã đồng bộ ({lastSyncSummary.mode === 'PULL' ? 'Tải về' : lastSyncSummary.mode === 'PUSH' ? 'Đẩy lên' : '2 chiều'}):{' '}
                {lastSyncSummary.debtorsCount} người, {lastSyncSummary.transactionsCount} giao dịch
              </span>
            )}
          </div>
        )}
      </div>

      {/* 4. Hướng dẫn Cài Đặt / Nâng Cấp Google Apps Script v3 */}
      {showInstructions && (
        <div className="bg-emerald-50/60 border border-emerald-200 rounded-2xl p-4 sm:p-5 space-y-3.5 animate-in fade-in">
          <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2 border-b border-emerald-200/70 pb-3">
            <div>
              <span className="text-xs sm:text-sm font-extrabold text-emerald-950 flex items-center gap-1.5">
                <Code className="w-4 h-4 text-emerald-700" />
                Mã Google Apps Script v3 (Đồng Bộ Tức Thì Đa Thiết Bị + 5 Tab + Google Drive Ảnh)
              </span>
              <p className="text-[11px] text-emerald-800 mt-0.5">
                Bản nâng cấp mới hỗ trợ LockService chống xung đột, `SpreadsheetApp.flush()`, kiểm tra phiên bản `SYNC_VERSION` siêu tốc và tự lưu ảnh hóa đơn vào thư mục &quot;AENO - Ảnh Hóa Đơn&quot;.
              </p>
            </div>

            <button
              type="button"
              onClick={copyAppsScriptTemplate}
              className="px-3.5 py-2 rounded-xl bg-emerald-700 hover:bg-emerald-800 active:bg-emerald-900 text-white text-xs font-bold flex items-center gap-1.5 shrink-0 shadow-xs cursor-pointer transition-all active:scale-98"
            >
              {scriptCopied ? <Check className="w-4 h-4" /> : <Copy className="w-4 h-4" />}
              <span>{scriptCopied ? 'Đã sao chép mã v3 thành công!' : 'Sao chép mã Apps Script v3'}</span>
            </button>
          </div>

          <div className="space-y-2 text-xs text-slate-700 bg-white/90 p-3.5 sm:p-4 rounded-xl border border-emerald-200/60">
            <ol className="list-decimal list-inside text-xs space-y-2 text-slate-700 pl-1 leading-relaxed">
              <li>
                Mở file Google Sheet của bạn &rarr; chọn <strong>Tiện ích mở rộng (Extensions) &rarr; Apps Script</strong>.
              </li>
              <li>
                Xóa toàn bộ code cũ trong <code>Code.gs</code>, bấm <strong>&quot;Sao chép mã Apps Script v3&quot;</strong> ở trên rồi dán vào &rarr; nhấn <strong>Lưu (Ctrl + S)</strong>.
              </li>
              <li>
                <strong>Triển khai Web App:</strong>
                <div className="pl-4 pt-1 space-y-1 text-[11.5px] text-slate-600">
                  <div>- <strong>Nếu cài lần đầu:</strong> Chọn <strong>Triển khai &rarr; Triển khai mới</strong> &rarr; Loại: <strong>Ứng dụng web</strong> &rarr; Người thực thi: <strong>Tôi</strong> &rarr; Ai có quyền truy cập: <strong className="text-emerald-900">Bất kỳ ai (Anyone)</strong>.</div>
                  <div>- <strong>Nếu nâng cấp từ bản cũ:</strong> Chọn <strong>Triển khai &rarr; Quản lý các bản triển khai &rarr; Chỉnh sửa (biểu tượng bút chì) &rarr; Phiên bản: Phiên bản mới &rarr; Triển khai</strong> (giữ nguyên link cũ, cấp thêm quyền Google Drive nếu được hỏi).</div>
                </div>
              </li>
              <li>
                Dán URL <code>https://script.google.com/macros/s/.../exec</code> vào ô bên trên rồi bấm <strong>Lưu &amp; Kích Hoạt</strong>.
              </li>
            </ol>
          </div>
        </div>
      )}

      {/* 5. Cấu Trúc 5 Tab Google Sheet Tự Động Tạo */}
      <div className="bg-white border border-slate-200/90 rounded-3xl p-4 sm:p-5 shadow-xs space-y-4">
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2 border-b border-slate-100 pb-3">
          <div className="flex items-center gap-2.5">
            <div className="w-8 h-8 rounded-xl bg-emerald-50 text-emerald-700 flex items-center justify-center border border-emerald-200">
              <Database className="w-4 h-4" />
            </div>
            <div>
              <h4 className="text-sm font-black text-slate-900 tracking-tight flex items-center gap-2">
                <span>Cấu Trúc 5 Tab Google Sheet (CSDL Độc Lập)</span>
                <span className="px-2 py-0.5 rounded-full text-[10px] font-bold bg-emerald-50 text-emerald-700 border border-emerald-200">
                  Apps Script v3
                </span>
              </h4>
              <p className="text-[11px] text-slate-500 mt-0.5">
                Google Apps Script v3 tự động tạo 5 trang tính dữ liệu + thư mục Google Drive &quot;AENO - Ảnh Hóa Đơn&quot;
              </p>
            </div>
          </div>
        </div>

        <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
          <div className="p-3.5 rounded-2xl bg-emerald-50/50 border border-emerald-200/80 flex flex-col justify-between space-y-2.5">
            <div>
              <div className="flex items-center justify-between gap-2">
                <span className="inline-flex items-center gap-1.5 text-xs font-bold text-emerald-900">
                  <Users className="w-3.5 h-3.5 text-emerald-600" />
                  Tab 1: Tổng Hợp Công Nợ
                </span>
                <span className="text-[10px] font-bold text-emerald-700 bg-emerald-100 px-2 py-0.5 rounded-lg">
                  {debtors.length} người nợ
                </span>
              </div>
              <div className="mt-2 space-y-1 text-xs">
                <div className="flex justify-between text-slate-600">
                  <span>Tổng tiền bạn cần thu:</span>
                  <span className="font-extrabold text-emerald-700">{formatVND(stats.totalReceivable)}</span>
                </div>
                {stats.totalPayable > 0 && (
                  <div className="flex justify-between text-slate-600">
                    <span>Tổng tiền bạn cần trả:</span>
                    <span className="font-bold text-rose-600">{formatVND(stats.totalPayable)}</span>
                  </div>
                )}
              </div>
            </div>
            <div className="text-[10.5px] text-slate-500 border-t border-emerald-200/50 pt-2 flex items-center justify-between">
              <span>Cột: Họ tên, Dư nợ, Trạng thái, Tổng nợ (+), Đã trả (-), Mã PIN</span>
              <span className="text-emerald-700 font-bold">Cập nhật số dư mới nhất</span>
            </div>
          </div>

          <div className="p-3.5 rounded-2xl bg-blue-50/50 border border-blue-200/80 flex flex-col justify-between space-y-2.5">
            <div>
              <div className="flex items-center justify-between gap-2">
                <span className="inline-flex items-center gap-1.5 text-xs font-bold text-blue-900">
                  <Receipt className="w-3.5 h-3.5 text-blue-600" />
                  Tab 2: Lịch Sử Giao Dịch
                </span>
                <span className="text-[10px] font-bold text-blue-700 bg-blue-100 px-2 py-0.5 rounded-lg">
                  {transactions.length} giao dịch
                </span>
              </div>
              <div className="mt-2 space-y-1 text-xs">
                <div className="flex justify-between text-slate-600">
                  <span>Ghi nợ (+):</span>
                  <span className="font-bold text-blue-700">{stats.debtTxCount} lần ({formatVND(stats.totalDebtVolume)})</span>
                </div>
                <div className="flex justify-between text-slate-600">
                  <span>Trả nợ (-):</span>
                  <span className="font-bold text-emerald-700">{stats.paymentTxCount} lần ({formatVND(stats.totalPaymentVolume)})</span>
                </div>
              </div>
            </div>
            <div className="text-[10.5px] text-slate-500 border-t border-blue-200/50 pt-2 flex items-center justify-between">
              <span>Cột: Ngày, Người nợ, Loại (+/-), Số tiền, Nội dung, Cuộc vui</span>
              <span className="text-blue-700 font-bold">Lịch sử chi tiết</span>
            </div>
          </div>

          <div className="p-3.5 rounded-2xl bg-purple-50/50 border border-purple-200/80 flex flex-col justify-between space-y-2.5">
            <div>
              <div className="flex items-center justify-between gap-2">
                <span className="inline-flex items-center gap-1.5 text-xs font-bold text-purple-900">
                  <Utensils className="w-3.5 h-3.5 text-purple-600" />
                  Tab 3: Các Cuộc Chia Tiền
                </span>
                <span className="text-[10px] font-bold text-purple-700 bg-purple-100 px-2 py-0.5 rounded-lg">
                  {parties.length} cuộc vui
                </span>
              </div>
              <div className="mt-2 space-y-1 text-xs">
                <div className="flex justify-between text-slate-600">
                  <span>Tổng ngân sách cuộc vui:</span>
                  <span className="font-extrabold text-purple-700">{formatVND(stats.totalPartyAmount)}</span>
                </div>
                <div className="flex justify-between text-slate-600">
                  <span>Phân bổ tiền từng người:</span>
                  <span className="font-medium text-slate-700">Đã tự động tính vào sổ nợ</span>
                </div>
              </div>
            </div>
            <div className="text-[10.5px] text-slate-500 border-t border-purple-200/50 pt-2 flex items-center justify-between">
              <span>Cột: Ngày, Tên tiệc, Tổng tiền, Số người, Tiền/người, Ghi chú</span>
              <span className="text-purple-700 font-bold">Danh sách tiệc</span>
            </div>
          </div>

          <div className="p-3.5 rounded-2xl bg-amber-50/60 border border-amber-200/90 flex flex-col justify-between space-y-2.5">
            <div>
              <div className="flex items-center justify-between gap-2">
                <span className="inline-flex items-center gap-1.5 text-xs font-bold text-amber-950">
                  <ClipboardList className="w-3.5 h-3.5 text-amber-700" />
                  Tab 4: Nhật Ký Thao Tác (Logs)
                </span>
                <span className="text-[10px] font-black text-amber-900 bg-amber-200/80 px-2 py-0.5 rounded-lg border border-amber-300">
                  LƯU VĨNH VIỄN
                </span>
              </div>
              <div className="mt-2 space-y-1 text-xs">
                <div className="flex justify-between items-center text-slate-700">
                  <span>Quy tắc lưu trữ:</span>
                  <span className="font-black text-amber-900 bg-amber-100 px-1.5 py-0.5 rounded text-[10.5px]">
                    Chỉ ghi thêm (Append-Only)
                  </span>
                </div>
                <div className="flex justify-between items-center text-slate-600 text-[11px]">
                  <span>Khi xóa trên ứng dụng:</span>
                  <span className="text-emerald-700 font-extrabold">Không bao giờ mất trên Sheets</span>
                </div>
              </div>
            </div>
            <div className="text-[10.5px] text-slate-600 border-t border-amber-200/60 pt-2 flex items-center justify-between">
              <span>Cột: STT, Thời gian, Người làm, Thao tác, Tiêu đề, Người nợ, Số tiền, Chi tiết, Mã ID</span>
              <span className="text-amber-800 font-black">Bảo toàn trọn đời</span>
            </div>
          </div>

          <div className="md:col-span-2 p-3.5 rounded-2xl bg-slate-50/90 border border-slate-200/90 flex flex-col justify-between space-y-2">
            <div className="flex items-center justify-between gap-2">
              <span className="inline-flex items-center gap-1.5 text-xs font-bold text-slate-900">
                <SettingsIcon className="w-3.5 h-3.5 text-slate-600" />
                Tab 5: Cài Đặt Hệ Thống (Settings)
              </span>
              <span className="text-[10px] font-bold text-slate-700 bg-slate-200/80 px-2 py-0.5 rounded-lg">
                Cấu hình &amp; Mật khẩu
              </span>
            </div>
            <p className="text-[11px] text-slate-600 leading-relaxed">
              Lưu toàn bộ cấu hình tài khoản ngân hàng, VietQR, mật khẩu quản lý, mẫu tin nhắn và trạng thái khởi tạo sổ để đăng nhập xuyên suốt mọi thiết bị.
            </p>
          </div>
        </div>
      </div>

      {/* 6. Trạng Thái Đồng Bộ Tức Thì Đa Thiết Bị (Real-time Sync) */}
      <div className="bg-slate-50 border border-slate-200/90 rounded-2xl p-4 flex flex-col sm:flex-row sm:items-center justify-between gap-3">
        <div className="flex items-start sm:items-center gap-3">
          <div
            className={`w-10 h-10 rounded-2xl flex items-center justify-center shrink-0 transition-colors ${
              isRealtimeSyncEnabled && isConnected
                ? 'bg-emerald-100 text-emerald-700'
                : 'bg-slate-200 text-slate-500'
            }`}
          >
            <Radio
              className={`w-5 h-5 ${
                isSyncing
                  ? 'animate-spin text-emerald-600'
                  : realtimeStatus.sseConnected && isRealtimeSyncEnabled && isConnected
                  ? 'animate-pulse text-emerald-600'
                  : ''
              }`}
            />
          </div>
          <div>
            <div className="flex items-center gap-2 flex-wrap">
              <span className="text-xs font-bold text-slate-900">
                Đồng Bộ Tức Thì Đa Thiết Bị (Real-time SSE &amp; LockService)
              </span>
              {isSyncing ? (
                <span className="inline-flex items-center gap-1 text-[10px] font-bold px-2 py-0.5 rounded-full bg-emerald-100 text-emerald-800 border border-emerald-300 animate-pulse">
                  <RefreshCw className="w-2.5 h-2.5 animate-spin" />
                  Đang đồng bộ...
                </span>
              ) : isRealtimeSyncEnabled && isConnected ? (
                <span className="inline-flex items-center gap-1 text-[10px] font-bold px-2 py-0.5 rounded-full bg-emerald-100 text-emerald-800 border border-emerald-300">
                  <span className="w-1.5 h-1.5 rounded-full bg-emerald-600 animate-pulse"></span>
                  {realtimeStatus.sseConnected ? 'Kênh trực tiếp SSE đang bật' : 'Đang bật'}
                </span>
              ) : (
                <span className="text-[10px] font-bold px-2 py-0.5 rounded-full bg-slate-200 text-slate-600">
                  Đã tắt
                </span>
              )}
            </div>
            <p className="text-[11px] text-slate-500 mt-0.5 leading-relaxed">
              Mọi thay đổi (thêm người nợ, ghi nợ, trả tiền, chia bill, khách báo CK, cài đặt) đều được khóa ghi an toàn trên Google Sheets và đẩy tín hiệu làm mới tức thì tới các điện thoại / tab khác.
            </p>
          </div>
        </div>

        <div className="flex items-center gap-2 self-end sm:self-center shrink-0">
          <button
            type="button"
            onClick={handleToggleRealtimeSync}
            className={`relative inline-flex h-6 w-11 shrink-0 cursor-pointer rounded-full border-2 border-transparent transition-colors duration-200 ease-in-out focus:outline-hidden ${
              isRealtimeSyncEnabled && isConnected ? 'bg-emerald-600' : 'bg-slate-300'
            }`}
            role="switch"
            aria-checked={isRealtimeSyncEnabled && isConnected}
            title={isRealtimeSyncEnabled ? 'Bấm để tắt đồng bộ tức thì' : 'Bấm để bật đồng bộ tức thì'}
          >
            <span
              className={`pointer-events-none inline-block h-5 w-5 transform rounded-full bg-white shadow-md ring-0 transition duration-200 ease-in-out ${
                isRealtimeSyncEnabled && isConnected ? 'translate-x-5' : 'translate-x-0'
              }`}
            />
          </button>
        </div>
      </div>
    </div>
  );
};
