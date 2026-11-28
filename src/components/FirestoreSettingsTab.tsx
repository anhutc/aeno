import React, { useState, useEffect, useCallback } from 'react';
import {
  Cloud,
  Database,
  Zap,
  ShieldCheck,
  Trash2,
  Download,
  Upload,
  RefreshCw,
} from 'lucide-react';
import { Debtor, Transaction, PartySplit, AppSettings } from '../types';
import {
  apiGetSheetsStatus,
  apiTestSheetsConnection,
  apiCleanOrphanTransactions,
  FirestoreStatusInfo,
} from '../utils/api';
import { GoogleSheetsSyncSection } from './GoogleSheetsSyncSection';
import { recordAuditLog } from '../utils/storage';

export interface FirestoreSettingsTabProps {
  debtors: Debtor[];
  transactions: Transaction[];
  settings: AppSettings;
  parties?: PartySplit[];
  onDataReload: () => void;
  showToast: (msg: string, type?: 'success' | 'error' | 'info') => void;
  onSwitchToSecurityTab?: () => void;
  onSaveSettings?: (newSettings: AppSettings) => Promise<boolean | void> | void;
  onImportJsonFile?: (e: React.ChangeEvent<HTMLInputElement>) => void;
  onOpenClearAllModal?: () => void;
}

export const FirestoreSettingsTab: React.FC<FirestoreSettingsTabProps> = ({
  debtors,
  transactions,
  settings,
  parties = [],
  onDataReload,
  showToast,
  onSaveSettings,
  onImportJsonFile,
  onOpenClearAllModal,
}) => {
  const [status, setStatus] = useState<FirestoreStatusInfo | null>(null);
  const [isCheckingStatus, setIsCheckingStatus] = useState(false);
  const [lastSyncTime, setLastSyncTime] = useState<Date>(() => new Date());
  const [isCleaningOrphans, setIsCleaningOrphans] = useState(false);

  const checkStatus = useCallback(async () => {
    setIsCheckingStatus(true);
    try {
      const serverStatus = await apiGetSheetsStatus();
      setStatus(serverStatus);
    } catch (err: any) {
      console.warn('Lỗi kiểm tra trạng thái Google Sheets:', err?.message);
    } finally {
      setIsCheckingStatus(false);
    }
  }, []);

  useEffect(() => {
    checkStatus();
  }, [checkStatus]);

  const handlePingTest = async () => {
    setIsCheckingStatus(true);
    const t0 = performance.now();
    try {
      const [serverStatus, testRes] = await Promise.all([
        apiGetSheetsStatus(),
        apiTestSheetsConnection(),
      ]);
      const dt = Math.round(performance.now() - t0);
      setStatus({
        ...serverStatus,
        connected: Boolean(testRes.success),
        latencyMs: testRes.latencyMs || dt,
        version: testRes.version ?? serverStatus.version,
        needsUpgrade: Boolean(testRes.needsUpgrade),
        error: testRes.error || serverStatus.error,
      });
      setLastSyncTime(new Date());
      recordAuditLog({
        action: testRes.success ? 'CLOUD_SYNC' : 'OPERATION_FAILED',
        actor: 'Chủ Sổ (Admin)',
        title: 'Kiểm tra kết nối (Ping) Google Sheets Cloud',
        description: testRes.success
          ? `Kiểm tra kết nối Google Sheets (Apps Script v${testRes.version || 3}): Online, độ trễ ${testRes.latencyMs || dt} ms.`
          : `Kiểm tra kết nối Google Sheets thất bại: ${testRes.error || 'Chưa cấu hình hoặc mất kết nối'}`,
        beforeState: 'Kiểm tra Google Sheets Cloud',
        afterState: testRes.success ? `Online (${testRes.latencyMs || dt} ms)` : 'Offline / Lỗi kết nối',
        changes: [
          { fieldLabel: 'CSDL Cloud', before: '-', after: `Google Sheets (Apps Script v${testRes.version || 3})` },
          { fieldLabel: 'Độ trễ phản hồi', before: '-', after: `${testRes.latencyMs || dt} ms` },
          { fieldLabel: 'Trạng thái', before: '-', after: testRes.success ? 'Hoạt động tốt' : (testRes.error || 'Mất kết nối') },
        ],
        metadata: {
          databaseId: 'google-sheets-cloud',
          totalLatencyMs: testRes.latencyMs || dt,
          connected: testRes.success,
        },
      });
      if (testRes.success) {
        showToast(`⚡ Kết nối Google Sheets thành công! Độ trễ: ${testRes.latencyMs || dt} ms`, 'success');
      } else {
        showToast(testRes.error || 'Không thể kết nối Google Sheets. Kiểm tra lại Apps Script URL.', 'error');
      }
    } catch {
      recordAuditLog({
        action: 'OPERATION_FAILED',
        actor: 'Chủ Sổ (Admin)',
        title: 'Ping Google Sheets Cloud thất bại',
        description: 'Không thể kết nối máy chủ để kiểm tra Google Sheets.',
        beforeState: 'Kiểm tra kết nối Cloud',
        afterState: 'Thất bại',
      });
      showToast('Không thể kết nối máy chủ để kiểm tra Google Sheets.', 'error');
    } finally {
      setIsCheckingStatus(false);
    }
  };

  const handleCleanOrphans = async () => {
    setIsCleaningOrphans(true);
    try {
      const res = await apiCleanOrphanTransactions();
      if (res.success) {
        if (res.removedCount > 0) {
          showToast(`Đã dọn dẹp ${res.removedCount} giao dịch mồ côi thành công!`, 'success');
          onDataReload();
        } else {
          showToast('Dữ liệu Cloud hoàn hảo! Không có giao dịch rác hay mồ côi nào.', 'success');
        }
      } else {
        showToast(res.message || 'Lỗi khi quét dữ liệu', 'error');
      }
    } catch {
      showToast('Lỗi kết nối khi quét dọn dữ liệu', 'error');
    } finally {
      setIsCleaningOrphans(false);
    }
  };

  const handleExportJson = () => {
    const validDebtorIds = new Set(debtors.map((d) => d.id));
    const cleanTransactions = transactions.filter((t) => validDebtorIds.has(t.debtorId));

    const { ownerPassword, reminderMessageTemplate, shareMessageTemplate, ...safeSettings } = (settings || {}) as any;

    const fullBackup = {
      appName: settings.appTitle || 'OK Sổ Ghi Nợ',
      schemaVersion: 3,
      databaseId: status?.databaseId || 'google-sheets-cloud',
      exportedAt: new Date().toISOString(),
      stats: {
        debtorsCount: debtors.length,
        transactionsCount: cleanTransactions.length,
        partiesCount: (parties || []).length,
      },
      debtors,
      transactions: cleanTransactions,
      parties: parties || [],
      settings: safeSettings,
    };

    const blob = new Blob([JSON.stringify(fullBackup, null, 2)], {
      type: 'application/json',
    });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    const filename = `so-no-cloud-backup-${new Date().toISOString().split('T')[0]}.json`;
    a.download = filename;
    a.click();
    URL.revokeObjectURL(url);
    recordAuditLog({
      action: 'EXPORT_DATA',
      actor: 'Chủ Sổ (Admin)',
      title: 'Xuất tệp sao lưu JSON từ Google Sheets',
      description: `Đã xuất tệp sao lưu "${filename}" (${debtors.length} người nợ, ${cleanTransactions.length} giao dịch, ${(parties || []).length} cuộc vui; Nguồn: Google Sheets Cloud).`,
      beforeState: `CSDL: ${fullBackup.databaseId}`,
      afterState: `Đã xuất tệp ${filename}`,
      changes: [
        { fieldLabel: 'Tệp xuất ra', before: '-', after: filename },
        { fieldLabel: 'Số lượng bản ghi', before: '-', after: `${debtors.length} người nợ · ${cleanTransactions.length} GD · ${(parties || []).length} cuộc vui` },
      ],
      metadata: {
        filename,
        databaseId: fullBackup.databaseId,
        debtorsCount: debtors.length,
        transactionsCount: cleanTransactions.length,
        partiesCount: (parties || []).length,
      },
    });
    showToast(`Đã xuất tệp sao lưu (${debtors.length} người nợ, ${cleanTransactions.length} giao dịch, mật khẩu quản lý được bảo mật riêng)!`, 'success');
  };

  const formatSyncTime = (date: Date) => {
    const pad = (n: number) => (n < 10 ? `0${n}` : `${n}`);
    const h = pad(date.getHours());
    const m = pad(date.getMinutes());
    const s = pad(date.getSeconds());
    const d = date.getDate();
    const mo = date.getMonth() + 1;
    const y = date.getFullYear();
    return `${h}:${m}:${s} ${d}/${mo}/${y}`;
  };

  const isConfigured = Boolean(settings.googleAppsScriptUrl || status?.configured);
  const isOnline = status ? Boolean(status.connected) : isConfigured;
  const activeDbLabel = status?.databaseId || (isConfigured ? `Google Sheets (v${status?.version || 3})` : 'Chưa cấu hình URL');
  const activeSourceLabel = status?.source === 'env'
    ? 'Vercel / Env Var'
    : status?.source === 'settings' || status?.source === 'header'
    ? 'Cài đặt ứng dụng'
    : isConfigured
    ? 'Apps Script Web App'
    : 'Chưa kết nối';

  const latencyDisplay = status?.latencyMs
    ? `⚡ ${status.latencyMs} ms`
    : isOnline
    ? '⚡ Sẵn sàng'
    : 'Chưa kết nối';

  return (
    <div className="space-y-5">
      {/* TOP HEADER */}
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2 pb-3 border-b border-slate-100">
        <div>
          <h2 className="text-sm font-bold uppercase tracking-wider text-slate-900 flex items-center gap-2">
            <Cloud className="w-4 h-4 text-emerald-600" />
            <span>Cơ Sở Dữ Liệu Google Sheets &amp; Google Drive</span>
          </h2>
          <p className="text-xs text-slate-500 mt-0.5">
            Toàn bộ dữ liệu (5 Tab) và ảnh hóa đơn (Google Drive) được lưu trữ 100% trên Google Sheets và đồng bộ tức thì giữa các thiết bị.
          </p>
        </div>

        <div className="flex items-center gap-1.5">
          <span
            className={`inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full text-xs font-bold border ${
              isCheckingStatus && !status
                ? 'bg-slate-100 text-slate-700 border-slate-300'
                : isOnline
                ? 'bg-emerald-100 text-emerald-800 border-emerald-300'
                : 'bg-rose-100 text-rose-800 border-rose-300'
            }`}
          >
            <span
              className={`w-2 h-2 rounded-full ${
                isCheckingStatus && !status
                  ? 'bg-slate-400 animate-pulse'
                  : isOnline
                  ? 'bg-emerald-500 animate-pulse'
                  : 'bg-rose-500'
              }`}
            ></span>
            <span>
              {isCheckingStatus && !status
                ? 'Đang kiểm tra...'
                : isOnline
                ? 'Google Sheets Online'
                : isConfigured
                ? 'Google Sheets Offline'
                : 'Chưa cấu hình URL'}
            </span>
          </span>
        </div>
      </div>

      {status && !status.connected && status.error && (
        <div className="p-3.5 rounded-2xl bg-amber-50 border border-amber-200 text-amber-900 text-xs space-y-1">
          <div className="font-bold flex items-center gap-1.5">
            <RefreshCw className="w-3.5 h-3.5 text-amber-600 shrink-0" />
            <span>Chi tiết trạng thái kết nối Google Sheets:</span>
          </div>
          <p className="text-[11.5px] text-amber-800 leading-relaxed">{status.error}</p>
        </div>
      )}

      {/* GOOGLE SHEETS & DRIVE SYNC SECTION */}
      <GoogleSheetsSyncSection
        debtors={debtors}
        transactions={transactions}
        parties={parties}
        settings={settings}
        onSaveSettings={async (newSettings) => {
          if (onSaveSettings) {
            return await onSaveSettings(newSettings);
          }
        }}
        onDataReload={() => {
          setLastSyncTime(new Date());
          onDataReload();
          checkStatus();
        }}
        showToast={showToast}
      />

      {/* Card 1: Thông Tin Hạ Tầng Google Sheets Cloud */}
      <div className="bg-slate-50/80 border border-slate-200/90 rounded-2xl p-4 space-y-3">
        <div className="flex items-center justify-between flex-wrap gap-2">
          <div className="flex items-center gap-2 text-xs font-bold uppercase tracking-wider text-slate-800">
            <Database className="w-4 h-4 text-blue-600" />
            <span>Thông Tin Hạ Tầng Google Sheets Cloud</span>
          </div>
          <button
            type="button"
            onClick={handlePingTest}
            disabled={isCheckingStatus}
            className="px-3 py-1.5 bg-white hover:bg-slate-100 active:bg-slate-200 text-slate-700 text-xs font-semibold rounded-xl border border-slate-200 shadow-2xs flex items-center gap-1.5 transition-all cursor-pointer disabled:opacity-50"
          >
            <Zap className={`w-3.5 h-3.5 text-amber-500 ${isCheckingStatus ? 'animate-spin' : ''}`} />
            <span>{isCheckingStatus ? 'Đang kiểm tra...' : 'Kiểm tra kết nối (Ping Test)'}</span>
          </button>
        </div>

        <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-3 pt-1">
          <div className="bg-white rounded-xl p-3 border border-slate-200/80 shadow-2xs">
            <div className="text-[11px] text-slate-500 font-medium">Cơ sở dữ liệu (CSDL)</div>
            <div className="text-xs font-bold text-slate-900 truncate mt-0.5 font-mono">
              {activeDbLabel}
            </div>
          </div>

          <div className="bg-white rounded-xl p-3 border border-slate-200/80 shadow-2xs">
            <div className="text-[11px] text-slate-500 font-medium">Nguồn kết nối</div>
            <div className="text-xs font-bold text-slate-800 truncate mt-0.5 font-mono">
              {activeSourceLabel}
            </div>
          </div>

          <div className="bg-white rounded-xl p-3 border border-slate-200/80 shadow-2xs">
            <div className="text-[11px] text-slate-500 font-medium">Lần kiểm tra gần nhất</div>
            <div className="text-xs font-bold text-slate-800 truncate mt-0.5">
              {formatSyncTime(lastSyncTime)}
            </div>
          </div>

          <div className="bg-white rounded-xl p-3 border border-slate-200/80 shadow-2xs">
            <div className="text-[11px] text-slate-500 font-medium">Độ trễ phản hồi (Latency)</div>
            <div className="text-xs font-bold text-emerald-600 truncate mt-0.5 flex items-center gap-1">
              <span>{latencyDisplay}</span>
            </div>
          </div>
        </div>
      </div>

      {/* Card 2: Quản Trị Dữ Liệu & Sao Lưu Sổ Nợ Toàn Diện */}
      <div className="bg-slate-50/80 border border-slate-200/90 rounded-2xl p-4 sm:p-5 space-y-4">
        <div className="flex items-center justify-between flex-wrap gap-2">
          <div className="flex items-center gap-2 text-xs font-bold uppercase tracking-wider text-slate-800">
            <ShieldCheck className="w-4 h-4 text-emerald-600" />
            <span>Quản Trị Dữ Liệu &amp; Sao Lưu Sổ Nợ</span>
          </div>
          <span className="text-[11px] text-slate-500 font-medium">
            Hiện có: <strong className="text-slate-800">{debtors.length}</strong> người nợ • <strong className="text-slate-800">{transactions.length}</strong> giao dịch • <strong className="text-slate-800">{parties?.length || 0}</strong> cuộc vui
          </span>
        </div>

        <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-3">
          {/* Action 1: Xuất Backup JSON */}
          <div className="bg-white border border-slate-200/90 rounded-xl p-3.5 flex flex-col justify-between hover:border-emerald-300 transition-all shadow-2xs">
            <div>
              <div className="flex items-center justify-between">
                <span className="text-xs font-bold text-slate-900">Xuất File Sao Lưu (.JSON)</span>
                <Download className="w-4 h-4 text-emerald-600" />
              </div>
              <p className="text-[11px] text-slate-500 mt-1 leading-relaxed">
                Tải tệp JSON lưu trữ an toàn (tự động loại trừ mật khẩu quản trị).
              </p>
            </div>
            <button
              type="button"
              onClick={handleExportJson}
              className="mt-3 w-full bg-emerald-600 hover:bg-emerald-700 active:bg-emerald-800 text-white font-bold text-xs py-2 px-3 rounded-lg flex items-center justify-center gap-1.5 transition-colors cursor-pointer"
            >
              <Download className="w-3.5 h-3.5" />
              <span>Tải File JSON</span>
            </button>
          </div>

          {/* Action 2: Khôi Phục Từ File JSON */}
          {onImportJsonFile && (
            <label className="bg-white border border-slate-200/90 rounded-xl p-3.5 flex flex-col justify-between hover:border-blue-300 transition-all shadow-2xs cursor-pointer group">
              <div>
                <div className="flex items-center justify-between">
                  <span className="text-xs font-bold text-slate-900 group-hover:text-blue-700">Khôi Phục Từ File JSON</span>
                  <Upload className="w-4 h-4 text-blue-600" />
                </div>
                <p className="text-[11px] text-slate-500 mt-1 leading-relaxed">
                  Nạp tệp JSON đã sao lưu trước đây để phục hồi lại dữ liệu.
                </p>
              </div>
              <div className="mt-3 w-full bg-blue-600 group-hover:bg-blue-700 active:bg-blue-800 text-white font-bold text-xs py-2 px-3 rounded-lg flex items-center justify-center gap-1.5 transition-colors">
                <Upload className="w-3.5 h-3.5" />
                <span>Nạp Tệp Phục Hồi</span>
              </div>
              <input
                type="file"
                accept=".json"
                onChange={onImportJsonFile}
                className="hidden"
              />
            </label>
          )}

          {/* Action 3: Quét dọn mồ côi */}
          <div className="bg-white border border-slate-200/90 rounded-xl p-3.5 flex flex-col justify-between hover:border-amber-300 transition-all shadow-2xs">
            <div>
              <div className="flex items-center justify-between">
                <span className="text-xs font-bold text-slate-900">Quét &amp; Dọn Dữ Liệu Rác</span>
                <Trash2 className="w-4 h-4 text-amber-500" />
              </div>
              <p className="text-[11px] text-slate-500 mt-1 leading-relaxed">
                Tự động tìm kiếm các giao dịch mồ côi hoặc sai lệch để làm sạch Cloud.
              </p>
            </div>
            <button
              type="button"
              onClick={handleCleanOrphans}
              disabled={isCleaningOrphans}
              className="mt-3 w-full bg-amber-500 hover:bg-amber-600 active:bg-amber-700 text-white font-bold text-xs py-2 px-3 rounded-lg flex items-center justify-center gap-1.5 transition-colors cursor-pointer disabled:opacity-50"
            >
              <ShieldCheck className={`w-3.5 h-3.5 ${isCleaningOrphans ? 'animate-spin' : ''}`} />
              <span>{isCleaningOrphans ? 'Đang Quét...' : 'Quét Dọn Rác'}</span>
            </button>
          </div>

          {/* Action 4: Xóa sạch tất cả dữ liệu */}
          {onOpenClearAllModal && (
            <div className="bg-white border border-slate-200/90 rounded-xl p-3.5 flex flex-col justify-between hover:border-rose-300 transition-all shadow-2xs">
              <div>
                <div className="flex items-center justify-between">
                  <span className="text-xs font-bold text-slate-900">Xóa Sạch Tất Cả Ghi Chép</span>
                  <Trash2 className="w-4 h-4 text-rose-600" />
                </div>
                <p className="text-[11px] text-slate-500 mt-1 leading-relaxed">
                  Xóa toàn bộ người nợ và lịch sử giao dịch để làm mới sổ về trạng thái trống.
                </p>
              </div>
              <button
                type="button"
                onClick={onOpenClearAllModal}
                className="mt-3 w-full bg-rose-600 hover:bg-rose-700 active:bg-rose-800 text-white font-bold text-xs py-2 px-3 rounded-lg flex items-center justify-center gap-1.5 transition-colors cursor-pointer"
              >
                <Trash2 className="w-3.5 h-3.5" />
                <span>Làm Mới Sổ Trống</span>
              </button>
            </div>
          )}
        </div>
      </div>
    </div>
  );
};
