/**
 * ============================================================================
 * GHI CHÚ CHỈNH SỬA / CHANGELOG:
 * - Giữ lại đầy đủ các thông tin chuyển khoản: Tên ngân hàng, Số tài khoản,
 *   Chủ tài khoản, Số tiền cần chuyển, Mã QR quét thanh toán, SĐT liên hệ.
 * - Loại bỏ hoàn toàn trường "Nội dung chuyển khoản" (cú pháp ghi chú CK) theo yêu cầu.
 * ============================================================================
 */

import React, { useState, useEffect, useMemo, useRef } from 'react';
import { createPortal } from 'react-dom';
import { motion, AnimatePresence, useDragControls } from 'motion/react';
import {
  Calendar,
  CreditCard,
  Copy,
  Check,
  Receipt,
  Eye,
  EyeOff,
  QrCode,
  Megaphone,
  Phone,
  ArrowDownWideNarrow,
  ArrowUpNarrowWide,
  ArrowUpRight,
  ArrowDownLeft,
  User,
  Users,
  PlusCircle,
  MinusCircle,
  TrendingUp,
  TrendingDown,
  CheckCircle2,
  X,
  Search,
  Sparkles,
  ExternalLink,
  Download,
} from 'lucide-react';
import { Debtor, Transaction, AppSettings, PartySplit } from '../types';
import { formatVND, generateVietQrUrl } from '../utils/vietqr';
import { getDebtorBalance, getDebtorStatement, loadSettings, recordAuditLog } from '../utils/storage';
import { apiGuestLookup } from '../utils/api';
import { subscribeRealtimeSync, checkServerSyncRevision } from '../utils/realtimeSync';
import { DEFAULT_SETTLED_NOTE } from '../utils/textTemplate';
import { AnimatedCounter } from './AnimatedCounter';
import { triggerSettledCelebration } from '../utils/confetti';
import { PWAInstallButton } from './PWAInstallButton';
import { triggerHaptic } from '../utils/haptic';
import { resolveSplitBillDetails, getCustomSplitNote } from '../utils/splitBillHelper';
import { TransactionRow } from './TransactionRow';
import { useModalScrollLock } from '../hooks/useModalScrollLock';

interface GuestPortalProps {
  debtor?: Debtor | null;
  initialDebtor?: Debtor | null;
  onViewImage: (url: string, title?: string) => void;
  onGoToOwnerLogin?: () => void;
  isOwnerAuthenticated?: boolean;
  allTransactions?: Transaction[];
  appSettings?: AppSettings;
  allParties?: PartySplit[];
  allDebtors?: Debtor[];
}

export const GuestPortal: React.FC<GuestPortalProps> = ({
  debtor: propDebtor,
  initialDebtor,
  onViewImage,
  onGoToOwnerLogin,
  isOwnerAuthenticated = false,
  allTransactions = [],
  appSettings,
  allParties,
  allDebtors,
}) => {
  const [debtor, setDebtor] = useState<Debtor | null>(propDebtor || initialDebtor || null);
  const [transactions, setTransactions] = useState<Transaction[]>(() => {
    const active = propDebtor || initialDebtor;
    return active ? allTransactions.filter((t) => t.debtorId === active.id) : [];
  });

  // Privacy: Hide debtor PIN/Pass by default on screen
  const [showPin, setShowPin] = useState(false);
  const [sortOrder, setSortOrder] = useState<'newest' | 'oldest'>('newest');
  const [typeFilter, setTypeFilter] = useState<'ALL' | 'ADD' | 'SUB' | 'SPLIT'>('ALL');
  const [searchQuery, setSearchQuery] = useState('');

  // Quick Payment Modal state
  const [showQrModal, setShowQrModal] = useState(false);
  const [showContactModal, setShowContactModal] = useState(false);
  const qrDragControls = useDragControls();
  const contactDragControls = useDragControls();
  useModalScrollLock(showQrModal || showContactModal);

  // Copy state
  const [copiedAcc, setCopiedAcc] = useState(false);
  const [copiedAmount, setCopiedAmount] = useState(false);
  const [copiedPhone, setCopiedPhone] = useState(false);
  const [downloadedQr, setDownloadedQr] = useState(false);
  const [qrImgError, setQrImgError] = useState(false);

  // Sync if prop changes
  useEffect(() => {
    const base = propDebtor || initialDebtor || null;
    const resolved =
      base && allDebtors && allDebtors.length > 0
        ? allDebtors.find((d) => d.id === base.id) || base
        : base;
    setDebtor(resolved);
    if (resolved) {
      setTransactions(allTransactions.filter((t) => t.debtorId === resolved.id));
    }
  }, [propDebtor, initialDebtor, allTransactions, allDebtors]);

  // Local settings state so GuestPortal always reflects the newest settings
  const [liveSettings, setLiveSettings] = useState<AppSettings>(() => {
    return appSettings || loadSettings();
  });

  useEffect(() => {
    if (appSettings) {
      setLiveSettings(appSettings);
    } else {
      setLiveSettings(loadSettings());
    }
  }, [appSettings]);

  // Instant real-time sync + lightweight revision check for live guest view
  useEffect(() => {
    if (!debtor?.pin || isOwnerAuthenticated) return;

    let cancelled = false;
    let lastPollAt = 0;
    let pollCycle = 0;
    let rtDebounce: ReturnType<typeof setTimeout> | null = null;

    const poll = async (forceFresh = false, bypassThrottle = false) => {
      if (typeof document !== 'undefined' && document.visibilityState !== 'visible') return;
      const now = Date.now();
      if (!bypassThrottle && forceFresh && now - lastPollAt < 1000) return;
      lastPollAt = now;
      try {
        const res = await apiGuestLookup(debtor.pin, { silent: true, fresh: true });
        if (!cancelled && res.success) {
          if (res.debtor) {
            setDebtor(res.debtor);
          }
          if (Array.isArray(res.transactions)) {
            setTransactions(res.transactions);
          }
          if (res.settings) {
            setLiveSettings((prev) => ({ ...prev, ...res.settings }));
          }
        }
      } catch {
        // ignore silent background poll errors
      }
    };

    const unsubscribe = subscribeRealtimeSync((event) => {
      if (event.scope === 'logs') return;
      if (event.debtorId && event.debtorId !== debtor.id && event.scope === 'transactions') return;
      if (rtDebounce) clearTimeout(rtDebounce);
      rtDebounce = setTimeout(() => {
        poll(true, true);
      }, 120);
    });

    const handleTriggerPoll = () => {
      if (typeof document === 'undefined' || document.visibilityState === 'visible') {
        poll(true);
      }
    };

    const interval = setInterval(async () => {
      if (typeof document !== 'undefined' && document.visibilityState !== 'visible') return;
      pollCycle++;
      const revCheck = await checkServerSyncRevision(pollCycle % 2 === 0);
      if (revCheck.changed || pollCycle % 4 === 0) {
        poll(true, revCheck.changed);
      }
    }, 6000);
    window.addEventListener('focus', handleTriggerPoll);
    window.addEventListener('online', handleTriggerPoll);
    document.addEventListener('visibilitychange', handleTriggerPoll);

    return () => {
      cancelled = true;
      if (rtDebounce) clearTimeout(rtDebounce);
      unsubscribe();
      clearInterval(interval);
      window.removeEventListener('focus', handleTriggerPoll);
      window.removeEventListener('online', handleTriggerPoll);
      document.removeEventListener('visibilitychange', handleTriggerPoll);
    };
  }, [debtor?.pin, debtor?.id, isOwnerAuthenticated]);

  // --- Active Settings ---
  const activeSettings = liveSettings || loadSettings();

  const copyAccountNumber = () => {
    const acc = activeSettings?.accountNumber;
    if (acc) {
      triggerHaptic('success');
      navigator.clipboard.writeText(acc);
      setCopiedAcc(true);
      setTimeout(() => setCopiedAcc(false), 2000);
      if (debtor) {
        const bankLabel = activeSettings.bankName || activeSettings.bankId || 'Ngân hàng';
        const curBal = getDebtorBalance(debtor.id, transactions);
        recordAuditLog({
          action: 'SHARE_REMINDER',
          actor: `Khách: ${debtor.name}`,
          title: `Khách sao chép STK thanh toán: ${debtor.name}`,
          description: `Khách "${debtor.name}" (PIN: ${debtor.pin}) đã sao chép số tài khoản nhận tiền (${bankLabel}: ${acc} · Chủ TK: ${activeSettings.accountName || '-'}). Dư nợ hiện tại: ${formatVND(curBal)}.`,
          debtorId: debtor.id,
          debtorName: debtor.name,
          amount: curBal > 0 ? curBal : undefined,
          beforeState: 'Xem thông tin chuyển khoản',
          afterState: `Đã sao chép STK ${acc} (${bankLabel})`,
          changes: [
            { fieldLabel: 'Ngân hàng nhận', before: '-', after: bankLabel },
            { fieldLabel: 'Số tài khoản', before: '-', after: acc },
            ...(activeSettings.accountName ? [{ fieldLabel: 'Chủ tài khoản', before: '-', after: activeSettings.accountName }] : []),
            { fieldLabel: 'Dư nợ thời điểm chép', before: '-', after: formatVND(curBal) },
          ],
          metadata: {
            pin: debtor.pin,
            bankName: bankLabel,
            accountNumber: acc,
            balance: curBal,
          },
        });
      }
    }
  };

  const copyAmountToPay = (amt: number) => {
    if (amt > 0) {
      triggerHaptic('success');
      navigator.clipboard.writeText(String(amt));
      setCopiedAmount(true);
      setTimeout(() => setCopiedAmount(false), 2000);
      if (debtor) {
        recordAuditLog({
          action: 'SHARE_REMINDER',
          actor: `Khách: ${debtor.name}`,
          title: `Khách sao chép số tiền cần trả: ${debtor.name}`,
          description: `Khách "${debtor.name}" (PIN: ${debtor.pin}) đã sao chép số tiền thanh toán (${formatVND(amt)}).`,
          debtorId: debtor.id,
          debtorName: debtor.name,
          amount: amt,
          beforeState: 'Xem số dư nợ',
          afterState: `Đã sao chép số tiền ${formatVND(amt)}`,
          changes: [
            { fieldLabel: 'Số tiền đã chép', before: '-', after: formatVND(amt) },
            { fieldLabel: 'Mã PIN khách', before: '-', after: debtor.pin },
          ],
          metadata: {
            pin: debtor.pin,
            balance: amt,
          },
        });
      }
    }
  };

  if (!debtor) {
    return (
      <div className="min-h-[50vh] flex flex-col items-center justify-center p-6 text-center">
        <div className="w-14 h-14 rounded-3xl bg-slate-100 text-slate-400 flex items-center justify-center mb-3">
          <User className="w-7 h-7" />
        </div>
        <h3 className="text-base font-bold text-slate-800">Không tìm thấy thông tin</h3>
        <p className="text-xs text-slate-500 mt-1 max-w-xs">
          Vui lòng nhập lại mật khẩu tại màn hình chính.
        </p>
        {onGoToOwnerLogin && (
          <button
            type="button"
            onClick={onGoToOwnerLogin}
            className="mt-4 px-4 py-2 bg-emerald-600 hover:bg-emerald-700 text-white rounded-xl text-xs font-bold transition-all cursor-pointer"
          >
            Quay lại đăng nhập
          </button>
        )}
      </div>
    );
  }

  const contactPhone = (
    activeSettings.ownerPhone ||
    loadSettings()?.ownerPhone ||
    ''
  ).trim();

  const copyPhoneNumber = (e?: React.MouseEvent) => {
    e?.stopPropagation();
    if (contactPhone) {
      navigator.clipboard.writeText(contactPhone);
      setCopiedPhone(true);
      setTimeout(() => setCopiedPhone(false), 2000);
      if (debtor) {
        const curBal = getDebtorBalance(debtor.id, transactions);
        recordAuditLog({
          action: 'SHARE_REMINDER',
          actor: `Khách: ${debtor.name}`,
          title: `Khách sao chép SĐT chủ sổ: ${debtor.name}`,
          description: `Khách "${debtor.name}" (PIN: ${debtor.pin}) đã sao chép SĐT liên hệ của chủ sổ (${contactPhone}).`,
          debtorId: debtor.id,
          debtorName: debtor.name,
          amount: curBal !== 0 ? Math.abs(curBal) : undefined,
          beforeState: 'Xem thông tin liên hệ',
          afterState: `Đã sao chép SĐT ${contactPhone}`,
          changes: [
            { fieldLabel: 'Số điện thoại chủ sổ', before: '-', after: contactPhone },
            { fieldLabel: 'Mã PIN khách', before: '-', after: debtor.pin },
          ],
          metadata: {
            pin: debtor.pin,
            contactPhone,
            balance: curBal,
          },
        });
      }
    }
  };

  const handleToggleShowPin = () => {
    const next = !showPin;
    setShowPin(next);
    if (debtor) {
      triggerHaptic('selection');
      recordAuditLog({
        action: 'VIEW_RECEIPT',
        actor: `Khách: ${debtor.name}`,
        title: next
          ? `Khách mở xem mã PIN cá nhân: ${debtor.name}`
          : `Khách ẩn mã PIN cá nhân: ${debtor.name}`,
        description: `Khách "${debtor.name}" đã ${next ? 'bật hiển thị' : 'ẩn'} mã PIN tra cứu trực tuyến trên màn hình.`,
        debtorId: debtor.id,
        debtorName: debtor.name,
        beforeState: showPin ? 'Đang hiện PIN' : 'Đang ẩn PIN',
        afterState: next ? 'Đang hiện PIN' : 'Đang ẩn PIN',
        metadata: {
          pin: debtor.pin,
          hiddenPin: !next,
        },
      });
    }
  };

  const logGuestContact = (channel: 'Gọi điện' | 'Zalo') => {
    if (!debtor || !contactPhone) return;
    const curBal = getDebtorBalance(debtor.id, transactions);
    recordAuditLog({
      action: 'SHARE_REMINDER',
      actor: `Khách: ${debtor.name}`,
      title: `Khách liên hệ chủ sổ qua ${channel}: ${debtor.name}`,
      description: `Khách "${debtor.name}" (PIN: ${debtor.pin}) đã bấm ${channel} tới chủ sổ (${contactPhone}). Dư nợ hiện tại: ${formatVND(curBal)}.`,
      debtorId: debtor.id,
      debtorName: debtor.name,
      amount: curBal !== 0 ? Math.abs(curBal) : undefined,
      beforeState: 'Màn hình tra cứu cá nhân',
      afterState: `Mở liên hệ ${channel} (${contactPhone})`,
      changes: [
        { fieldLabel: 'Kênh liên hệ', before: '-', after: channel },
        { fieldLabel: 'SĐT chủ sổ', before: '-', after: contactPhone },
      ],
      metadata: {
        pin: debtor.pin,
        contactChannel: channel,
        contactPhone,
        balance: curBal,
      },
    });
  };

  const handleOpenQrModal = () => {
    triggerHaptic('light');
    setShowQrModal(true);
    if (debtor) {
      const curBal = getDebtorBalance(debtor.id, transactions);
      recordAuditLog({
        action: 'VIEW_RECEIPT',
        actor: `Khách: ${debtor.name}`,
        title: `Khách mở mã QR thanh toán: ${debtor.name}`,
        description: `Khách "${debtor.name}" (PIN: ${debtor.pin}) đã mở popup quét mã VietQR thanh toán số tiền ${formatVND(curBal)}.`,
        debtorId: debtor.id,
        debtorName: debtor.name,
        amount: curBal > 0 ? curBal : undefined,
        beforeState: 'Thanh công cụ đáy màn hình',
        afterState: 'Đang mở popup mã QR thanh toán',
        metadata: {
          pin: debtor.pin,
          qrTemplate: activeSettings.vietQrTemplate || 'compact2',
          balance: curBal,
        },
      });
    }
  };

  const handleOpenContactModal = () => {
    triggerHaptic('light');
    setShowContactModal(true);
    if (debtor) {
      const curBal = getDebtorBalance(debtor.id, transactions);
      recordAuditLog({
        action: 'SHARE_REMINDER',
        actor: `Khách: ${debtor.name}`,
        title: `Khách mở hộp thoại liên hệ nhận tiền: ${debtor.name}`,
        description: `Khách "${debtor.name}" (PIN: ${debtor.pin}) đã mở hộp thoại liên hệ chủ sổ để đối soát/nhận lại ${formatVND(Math.abs(curBal))}.`,
        debtorId: debtor.id,
        debtorName: debtor.name,
        amount: Math.abs(curBal),
        beforeState: 'Thanh công cụ đáy màn hình',
        afterState: 'Đang mở hộp thoại liên hệ chủ sổ',
        metadata: {
          pin: debtor.pin,
          contactPhone: contactPhone || undefined,
          balance: curBal,
        },
      });
    }
  };

  const currentBalance = getDebtorBalance(debtor.id, transactions);
  const statement = getDebtorStatement(debtor.id, transactions);

  const qrTemplate = activeSettings.vietQrTemplate || 'compact2';

  const handleDownloadQr = () => {
    const vietQr = generateVietQrUrl({
      bankId: activeSettings.bankId,
      accountNumber: activeSettings.accountNumber,
      accountName: activeSettings.accountName,
      amount: currentBalance > 0 ? currentBalance : undefined,
      memo: '',
      template: qrTemplate,
    });
    if (!vietQr) return;
    triggerHaptic('success');
    const a = document.createElement('a');
    a.href = vietQr;
    a.download = `VietQR_Thanh_Toan_${debtor?.name || 'So_No'}.png`;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    setDownloadedQr(true);
    setTimeout(() => setDownloadedQr(false), 2500);
    const qrFilename = `VietQR_Thanh_Toan_${debtor?.name || 'So_No'}.png`;
    recordAuditLog({
      action: 'EXPORT_STATEMENT',
      actor: `Khách: ${debtor.name}`,
      title: `Khách tải ảnh mã VietQR: ${debtor.name}`,
      description: `Khách "${debtor.name}" (PIN: ${debtor.pin}) đã tải mã VietQR thanh toán về thiết bị (Số tiền: ${currentBalance > 0 ? formatVND(currentBalance) : 'Tự nhập'} · Ngân hàng: ${activeSettings.bankName || activeSettings.bankId || '-'}).`,
      debtorId: debtor.id,
      debtorName: debtor.name,
      amount: currentBalance > 0 ? currentBalance : undefined,
      beforeState: 'Xem mã QR thanh toán',
      afterState: `Đã tải ảnh VietQR (${qrFilename})`,
      changes: [
        { fieldLabel: 'Tệp tải về', before: '-', after: qrFilename },
        { fieldLabel: 'Số tiền trên mã QR', before: '-', after: currentBalance > 0 ? formatVND(currentBalance) : 'Khách tự nhập' },
        { fieldLabel: 'Ngân hàng nhận', before: '-', after: `${activeSettings.bankName || activeSettings.bankId || '-'} (${activeSettings.accountNumber || '-'})` },
      ],
      metadata: {
        filename: qrFilename,
        pin: debtor.pin,
        balance: currentBalance,
        bankName: activeSettings.bankName || activeSettings.bankId,
        accountNumber: activeSettings.accountNumber,
      },
    });
  };

  // Tự động bắn pháo hoa ăn mừng khi tra cứu nếu đã hết nợ (số dư <= 0)
  const hasCelebratedOnMount = useRef(false);
  useEffect(() => {
    if (!hasCelebratedOnMount.current && currentBalance <= 0) {
      hasCelebratedOnMount.current = true;
      const timer = setTimeout(() => {
        triggerSettledCelebration();
      }, 400);
      return () => clearTimeout(timer);
    }
  }, [currentBalance]);

  // Và tự động bắn nếu vừa được cập nhật real-time từ còn nợ sang hết nợ
  const prevBalanceRef = useRef<number | null>(currentBalance);
  useEffect(() => {
    if (prevBalanceRef.current !== null && prevBalanceRef.current > 0 && currentBalance <= 0) {
      triggerSettledCelebration();
    }
    prevBalanceRef.current = currentBalance;
  }, [currentBalance]);

  // Statistics for quick mobile overview
  const totalAdded = useMemo(() => {
    return transactions
      .filter((t) => t.debtorId === debtor.id && t.type === 'ADD')
      .reduce((sum, t) => sum + t.amount, 0);
  }, [transactions, debtor.id]);

  const totalSubtracted = useMemo(() => {
    return transactions
      .filter((t) => t.debtorId === debtor.id && t.type === 'SUB')
      .reduce((sum, t) => sum + t.amount, 0);
  }, [transactions, debtor.id]);

  const splitCount = useMemo(() => {
    return statement.filter((item) =>
      Boolean(item.transaction.partyId || item.transaction.category === 'PARTY_SPLIT')
    ).length;
  }, [statement]);

  const debtorsMap = useMemo(
    () => new Map((allDebtors || []).map((d) => [d.id, d])),
    [allDebtors]
  );

  const displayedStatement = useMemo(() => {
    let list = [...statement];
    if (typeFilter === 'ADD') {
      list = list.filter(
        (item) =>
          item.transaction.type === 'ADD' &&
          !item.transaction.partyId &&
          item.transaction.category !== 'PARTY_SPLIT'
      );
    } else if (typeFilter === 'SUB') {
      list = list.filter((item) => item.transaction.type === 'SUB');
    } else if (typeFilter === 'SPLIT') {
      list = list.filter((item) =>
        Boolean(item.transaction.partyId || item.transaction.category === 'PARTY_SPLIT')
      );
    }
    return sortOrder === 'newest' ? [...list].reverse() : list;
  }, [statement, typeFilter, sortOrder]);

  // VietQR thanh toán kèm số tiền cần chuyển (không gài nội dung chuyển khoản)
  const vietQrUrl =
    activeSettings.bankId && activeSettings.accountNumber
      ? generateVietQrUrl({
          bankId: activeSettings.bankId,
          accountNumber: activeSettings.accountNumber,
          accountName: activeSettings.accountName,
          amount: currentBalance > 0 ? currentBalance : undefined,
          memo: undefined,
          template: qrTemplate,
        })
      : null;

  useEffect(() => {
    setQrImgError(false);
  }, [vietQrUrl]);

  return (
    <motion.div
      initial={{ opacity: 0, y: 12 }}
      animate={{ opacity: 1, y: 0 }}
      transition={{ duration: 0.28, ease: [0.16, 1, 0.3, 1] }}
      className={`max-w-xl md:max-w-2xl w-full mx-auto space-y-4 sm:space-y-6 ${
        currentBalance !== 0 ? 'pb-36 sm:pb-28' : 'pb-16'
      }`}
    >
      {/* Lời nhắn / Thông báo ghim của chủ sổ gửi khách */}
      {activeSettings.guestAnnouncement && (
        <div className="p-4 sm:p-5 bg-gradient-to-r from-blue-50 to-indigo-50 border border-blue-200 text-blue-900 rounded-2xl text-xs sm:text-sm flex items-start gap-3 shadow-2xs">
          <div className="w-8 h-8 rounded-xl bg-blue-100 text-blue-600 flex items-center justify-center shrink-0 mt-0.5">
            <Megaphone className="w-4 h-4 sm:w-5 sm:h-5" />
          </div>
          <div className="flex-1">
            <div className="font-bold uppercase tracking-wider text-xs sm:text-sm text-blue-800">
              Lời nhắn từ {activeSettings.ownerName}:
            </div>
            <div className="mt-1 text-slate-700 leading-relaxed font-normal whitespace-pre-line text-xs sm:text-sm">
              {activeSettings.guestAnnouncement}
            </div>
          </div>
        </div>
      )}

      {/* SỔ GIAO DỊCH CÁ NHÂN Card */}
      <div className="bg-white rounded-3xl border border-slate-200/90 shadow-sm overflow-hidden">
        {/* Header - Sáng & Tinh tế, tối ưu hàng ngang cho mobile và tablet */}
        <div className="bg-gradient-to-r from-slate-50/90 via-emerald-50/20 to-white text-slate-900 px-4 sm:px-6 py-3.5 sm:py-4 flex items-center justify-between gap-2.5 sm:gap-3 border-b border-slate-200/80">
          <div className="flex items-center gap-2.5 sm:gap-3.5 min-w-0">
            <div className="w-9 h-9 sm:w-11 sm:h-11 rounded-2xl bg-gradient-to-br from-emerald-500 to-teal-600 text-white font-black text-xs sm:text-base flex items-center justify-center shrink-0 shadow-xs ring-2 ring-emerald-500/10">
              {debtor.name ? debtor.name.trim().charAt(0).toUpperCase() : '👤'}
            </div>
            <div className="min-w-0">
              <span className="text-[10.5px] sm:text-xs uppercase tracking-wider text-emerald-700 font-extrabold font-mono block leading-tight">
                TRA CỨU GIAO DỊCH
              </span>
              <h1 className="text-base sm:text-xl md:text-2xl font-black text-slate-900 tracking-tight truncate leading-tight mt-0.5">
                {debtor.name}
              </h1>
            </div>
          </div>

          {/* Ẩn/Hiện Mật khẩu - Cố định cùng hàng bên phải */}
          <div className="inline-flex items-center gap-1.5 bg-slate-100/90 hover:bg-slate-200/60 px-2.5 sm:px-3 py-1.5 rounded-xl border border-slate-200/90 font-mono shadow-2xs shrink-0 select-none transition-colors">
            <span className="text-slate-500 text-xs sm:text-sm hidden xs:inline font-medium">Mật khẩu:</span>
            <span className="text-slate-500 text-xs xs:hidden font-medium">MK:</span>
            <AnimatePresence mode="wait" initial={false}>
              <motion.span
                key={showPin ? 'pin-visible' : 'pin-hidden'}
                initial={{ opacity: 0, filter: 'blur(4px)' }}
                animate={{ opacity: 1, filter: 'blur(0px)' }}
                exit={{ opacity: 0, filter: 'blur(4px)' }}
                transition={{ duration: 0.16 }}
                className="text-slate-900 font-black text-xs sm:text-sm tracking-wider inline-block"
              >
                {showPin ? debtor.pin : '••••'}
              </motion.span>
            </AnimatePresence>
            <button
              type="button"
              onClick={handleToggleShowPin}
              className="p-1 text-slate-400 hover:text-slate-700 active:scale-90 rounded-md hover:bg-slate-200/80 transition-all cursor-pointer"
              title={showPin ? 'Ẩn mật khẩu' : 'Hiện mật khẩu'}
            >
              {showPin ? <EyeOff className="w-3.5 h-3.5 sm:w-4 sm:h-4" /> : <Eye className="w-3.5 h-3.5 sm:w-4 sm:h-4" />}
            </button>
          </div>
        </div>

        {/* 💰 TỔNG SỐ DƯ HIỆN TẠI. */}
        <div className="p-5 sm:p-7 border-b border-slate-200/80">
          <div
            className={`p-5 sm:p-7 rounded-3xl border transition-all ${
              currentBalance > 0
                ? 'bg-gradient-to-br from-rose-50/90 via-rose-50/40 to-white border-rose-200 text-rose-950 shadow-xs'
                : currentBalance < 0
                ? 'bg-gradient-to-br from-emerald-50/90 via-emerald-50/40 to-white border-emerald-200 text-emerald-950 shadow-xs'
                : 'bg-slate-50/90 border-slate-200 text-slate-800'
            }`}
          >
            <div className="flex items-center justify-between gap-2">
              <span className="text-xs sm:text-sm uppercase font-extrabold tracking-wider opacity-75">
                {currentBalance > 0
                  ? '💰 SỐ TIỀN BẠN CẦN THANH TOÁN'
                  : currentBalance < 0
                  ? '💰 SỐ TIỀN CHỦ SỔ CẦN HOÀN LẠI BẠN'
                  : '💰 TẤT TOÁN HOÀN TẤT'}
              </span>
              <span
                className={`text-xs sm:text-sm font-extrabold px-3 sm:px-3.5 py-1 sm:py-1.5 rounded-full uppercase tracking-wider ${
                  currentBalance > 0
                    ? 'bg-rose-100 text-rose-800'
                    : currentBalance < 0
                    ? 'bg-emerald-100 text-emerald-800'
                    : 'bg-slate-200 text-slate-700'
                }`}
              >
                {currentBalance > 0
                  ? 'Đang còn nợ'
                  : currentBalance < 0
                  ? 'Chủ sổ nợ bạn'
                  : 'Sạch nợ (0 đ)'}
              </span>
            </div>

            <div className="mt-2.5 sm:mt-3">
              <div
                className={`text-3xl xs:text-4xl sm:text-5xl font-black font-mono tracking-tight leading-none ${
                  currentBalance > 0
                    ? 'text-rose-600'
                    : currentBalance < 0
                    ? 'text-emerald-600'
                    : 'text-slate-800'
                }`}
              >
                <AnimatedCounter
                  value={Math.abs(currentBalance)}
                  formatter={(val) => {
                    const formatted = formatVND(val);
                    if (currentBalance > 0) return formatted;
                    if (currentBalance < 0) return `+${formatted}`;
                    return formatted;
                  }}
                />
              </div>
            </div>

            <div className="mt-3.5 sm:mt-4 text-xs sm:text-sm md:text-base font-semibold pt-2.5 sm:pt-3 border-t border-black/5 flex flex-wrap items-center justify-between gap-2">
              {currentBalance > 0 ? (
                <span className="text-rose-700 inline-flex items-center gap-2">
                  <span className="w-2 h-2 rounded-full bg-rose-600 animate-pulse"></span>
                  <span>Bạn đang nợ {activeSettings.ownerName}</span>
                </span>
              ) : currentBalance < 0 ? (
                <span className="text-emerald-700 inline-flex items-center gap-2">
                  <span className="w-2 h-2 rounded-full bg-emerald-600"></span>
                  <span>{activeSettings.ownerName} đang nợ bạn {formatVND(Math.abs(currentBalance))}</span>
                </span>
              ) : (
                <span className="text-slate-600 inline-flex items-center gap-2">
                  <span>✨</span>
                  <span>Đã thanh toán hết, đôi bên không còn dư nợ</span>
                </span>
              )}
            </div>
          </div>
        </div>

        {/* 💳 THÔNG TIN CHUYỂN KHOẢN (ĐÃ LOẠI BỎ TRƯỜNG NỘI DUNG CHUYỂN KHOẢN) */}
        {currentBalance > 0 ? (
          <div className="p-5 sm:p-7 bg-slate-50/70 border-b border-slate-200/80 space-y-4">
            <div className="flex items-center justify-between gap-3">
              <div className="min-w-0">
                <h2 className="font-bold text-sm sm:text-base text-slate-900 tracking-tight">
                  Thông tin chuyển khoản
                </h2>
                <p className="text-xs sm:text-sm text-slate-500 mt-0.5">
                  Chuyển nhanh qua số tài khoản hoặc quét mã VietQR
                </p>
              </div>
              <span className="text-xs font-medium text-slate-500 whitespace-nowrap shrink-0 hidden sm:inline">
                Chuyển khoản 24/7
              </span>
            </div>

            {/* Grid for Bank Card and VietQR */}
            <div className={`grid grid-cols-1 ${vietQrUrl ? 'md:grid-cols-2' : ''} gap-4 items-stretch`}>
              {/* Thẻ Ngân Hàng Chuyển Khoản - Giao diện sáng */}
              <div className="relative overflow-hidden rounded-2xl bg-white text-slate-900 p-5 sm:p-6 shadow-xs border border-slate-200/90 flex flex-col justify-between gap-5">
                {/* Subtle light architectural curve accent */}
                <svg
                  aria-hidden="true"
                  className="pointer-events-none absolute inset-0 h-full w-full opacity-50"
                  viewBox="0 0 400 260"
                  fill="none"
                  preserveAspectRatio="none"
                >
                  <path
                    d="M-20 215 C 85 150, 185 245, 295 145 C 355 90, 395 45, 435 25"
                    stroke="url(#lightCardWave)"
                    strokeWidth="1.25"
                  />
                  <path
                    d="M-20 245 C 105 180, 205 268, 320 168 C 380 115, 415 78, 445 58"
                    stroke="url(#lightCardWave)"
                    strokeWidth="1"
                  />
                  <defs>
                    <linearGradient id="lightCardWave" x1="0" y1="0" x2="400" y2="260" gradientUnits="userSpaceOnUse">
                      <stop stopColor="#a7f3d0" />
                      <stop offset="1" stopColor="#e2e8f0" stopOpacity="0.4" />
                    </linearGradient>
                  </defs>
                </svg>

                {/* Card Header: Bank identity & contactless indicator */}
                <div className="relative flex items-start justify-between gap-3">
                  <div className="flex items-center gap-3 min-w-0">
                    <div className="w-10 h-10 rounded-xl bg-emerald-50 border border-emerald-200/80 flex items-center justify-center text-emerald-700 shrink-0">
                      <CreditCard className="w-5 h-5" />
                    </div>
                    <div className="min-w-0">
                      <div className="font-bold text-sm sm:text-base text-slate-900 tracking-tight truncate">
                        {activeSettings.bankName || activeSettings.bankId || 'Ngân hàng'}
                      </div>
                      <div className="text-xs text-slate-500 flex items-center gap-1.5 mt-0.5">
                        {activeSettings.bankId && activeSettings.bankName !== activeSettings.bankId && (
                          <>
                            <span className="font-mono font-semibold text-emerald-700">
                              {activeSettings.bankId}
                            </span>
                            <span aria-hidden="true">·</span>
                          </>
                        )}
                        <span>VietQR 24/7</span>
                      </div>
                    </div>
                  </div>

                  {/* Minimal contactless wave icon */}
                  <svg
                    aria-hidden="true"
                    viewBox="0 0 24 24"
                    fill="none"
                    className="w-5 h-5 text-emerald-600/60 shrink-0 mt-0.5"
                  >
                    <path
                      d="M8.5 16.5a6.5 6.5 0 0 0 0-9"
                      stroke="currentColor"
                      strokeWidth="1.75"
                      strokeLinecap="round"
                    />
                    <path
                      d="M11.5 18.5a9.5 9.5 0 0 0 0-13"
                      stroke="currentColor"
                      strokeWidth="1.75"
                      strokeLinecap="round"
                    />
                    <path
                      d="M14.5 20.5a12.5 12.5 0 0 0 0-17"
                      stroke="currentColor"
                      strokeWidth="1.75"
                      strokeLinecap="round"
                    />
                  </svg>
                </div>

                {/* Account Number Focal Zone */}
                <div className="relative space-y-2">
                  <div className="flex items-center justify-between gap-2">
                    <span className="text-xs font-medium text-slate-500">
                      Số tài khoản
                    </span>
                    <button
                      type="button"
                      onClick={copyAccountNumber}
                      className={`min-h-[44px] sm:min-h-[38px] px-3.5 py-2 rounded-lg text-xs font-bold inline-flex items-center gap-1.5 transition-all cursor-pointer whitespace-nowrap shrink-0 active:scale-[0.98] ${
                        copiedAcc
                          ? 'bg-emerald-50 text-emerald-800 border border-emerald-200'
                          : 'bg-emerald-600 hover:bg-emerald-700 text-white shadow-2xs'
                      }`}
                      title="Sao chép số tài khoản"
                    >
                      <AnimatePresence mode="wait" initial={false}>
                        {copiedAcc ? (
                          <motion.span
                            key="check-acc"
                            initial={{ scale: 0.6, opacity: 0 }}
                            animate={{ scale: 1, opacity: 1 }}
                            exit={{ scale: 0.6, opacity: 0 }}
                            transition={{ duration: 0.14 }}
                            className="inline-flex"
                          >
                            <Check className="w-3.5 h-3.5 text-emerald-600" />
                          </motion.span>
                        ) : (
                          <motion.span
                            key="copy-acc"
                            initial={{ scale: 0.6, opacity: 0 }}
                            animate={{ scale: 1, opacity: 1 }}
                            exit={{ scale: 0.6, opacity: 0 }}
                            transition={{ duration: 0.14 }}
                            className="inline-flex"
                          >
                            <Copy className="w-3.5 h-3.5" />
                          </motion.span>
                        )}
                      </AnimatePresence>
                      <span>{copiedAcc ? 'Đã sao chép' : 'Sao chép STK'}</span>
                    </button>
                  </div>

                  <div className="font-mono tabular-nums text-2xl sm:text-[26px] font-extrabold tracking-[0.06em] text-slate-900 select-all break-all leading-tight">
                    {activeSettings.accountNumber || '—'}
                  </div>
                </div>

                {/* Recipient & Amount Footer */}
                <div className="relative pt-4 border-t border-slate-100 space-y-3.5">
                  <div className="flex flex-wrap items-end justify-between gap-x-4 gap-y-3">
                    <div className="min-w-0">
                      <span className="text-[11px] font-medium text-slate-500 block">
                        Chủ tài khoản
                      </span>
                      <span className="font-bold text-sm text-slate-900 uppercase tracking-wide block mt-0.5 break-words">
                        {activeSettings.accountName || activeSettings.ownerName || '—'}
                      </span>
                    </div>

                    <div className="min-w-0 sm:text-right">
                      <span className="text-[11px] font-medium text-slate-500 block">
                        Số tiền cần chuyển
                      </span>
                      <button
                        type="button"
                        onClick={() => copyAmountToPay(currentBalance)}
                        className="mt-0.5 min-h-[44px] sm:min-h-[36px] -mx-2 px-2 py-1 rounded-lg hover:bg-rose-50/70 inline-flex items-center gap-1.5 font-mono tabular-nums text-base sm:text-lg font-extrabold text-rose-600 hover:text-rose-700 transition-colors cursor-pointer group"
                        title="Chạm để sao chép số tiền"
                      >
                        <span>{formatVND(currentBalance)}</span>
                        <AnimatePresence mode="wait" initial={false}>
                          {copiedAmount ? (
                            <motion.span
                              key="check-amt"
                              initial={{ scale: 0.6, opacity: 0 }}
                              animate={{ scale: 1, opacity: 1 }}
                              exit={{ scale: 0.6, opacity: 0 }}
                              transition={{ duration: 0.14 }}
                              className="inline-flex"
                            >
                              <Check className="w-3.5 h-3.5 text-emerald-600 shrink-0" />
                            </motion.span>
                          ) : (
                            <motion.span
                              key="copy-amt"
                              initial={{ scale: 0.6, opacity: 0 }}
                              animate={{ scale: 1, opacity: 1 }}
                              exit={{ scale: 0.6, opacity: 0 }}
                              transition={{ duration: 0.14 }}
                              className="inline-flex"
                            >
                              <Copy className="w-3.5 h-3.5 text-slate-400 group-hover:text-rose-600 shrink-0 transition-colors" />
                            </motion.span>
                          )}
                        </AnimatePresence>
                      </button>
                    </div>
                  </div>

                  {contactPhone && (
                    <div className="pt-3 border-t border-slate-100 flex flex-wrap items-center justify-between gap-2">
                      <div className="min-w-0">
                        <span className="text-[11px] text-slate-500 block">SĐT liên hệ</span>
                        <span className="font-mono tabular-nums text-xs sm:text-sm font-semibold text-slate-800">
                          {contactPhone}
                        </span>
                      </div>
                      <div className="flex items-center gap-1.5 shrink-0">
                        <button
                          type="button"
                          onClick={copyPhoneNumber}
                          className="min-h-[44px] sm:min-h-[36px] px-3 py-1.5 rounded-lg bg-slate-100 hover:bg-slate-200/80 border border-slate-200/80 text-xs font-semibold text-slate-700 inline-flex items-center gap-1 cursor-pointer whitespace-nowrap transition-colors"
                          title="Sao chép số điện thoại"
                        >
                          <AnimatePresence mode="wait" initial={false}>
                            {copiedPhone ? (
                              <motion.span
                                key="check-phone"
                                initial={{ scale: 0.6, opacity: 0 }}
                                animate={{ scale: 1, opacity: 1 }}
                                exit={{ scale: 0.6, opacity: 0 }}
                                transition={{ duration: 0.14 }}
                                className="inline-flex"
                              >
                                <Check className="w-3.5 h-3.5 text-emerald-600" />
                              </motion.span>
                            ) : (
                              <motion.span
                                key="copy-phone"
                                initial={{ scale: 0.6, opacity: 0 }}
                                animate={{ scale: 1, opacity: 1 }}
                                exit={{ scale: 0.6, opacity: 0 }}
                                transition={{ duration: 0.14 }}
                                className="inline-flex"
                              >
                                <Copy className="w-3.5 h-3.5 text-slate-500" />
                              </motion.span>
                            )}
                          </AnimatePresence>
                          <span>{copiedPhone ? 'Đã chép' : 'Chép SĐT'}</span>
                        </button>
                        <a
                          href={`tel:${contactPhone.replace(/\s+/g, '')}`}
                          onClick={() => logGuestContact('Gọi điện')}
                          className="min-h-[44px] sm:min-h-[36px] px-3 py-1.5 rounded-lg bg-emerald-50 hover:bg-emerald-100 border border-emerald-200/80 text-xs font-semibold text-emerald-700 inline-flex items-center gap-1 whitespace-nowrap transition-colors"
                          title="Gọi điện cho chủ sổ"
                        >
                          <Phone className="w-3.5 h-3.5" />
                          <span>Gọi</span>
                        </a>
                      </div>
                    </div>
                  )}
                </div>
              </div>

              {/* MÃ VIETQR QUÉT NHANH & NÚT LƯU ẢNH */}
              {vietQrUrl && (
                <div className="p-5 sm:p-6 bg-white rounded-2xl border border-slate-200/90 shadow-xs flex flex-col justify-between gap-4">
                  <div className="flex items-center justify-between gap-2 pb-3 border-b border-slate-100">
                    <div className="flex items-center gap-2 text-sm font-bold text-slate-900 min-w-0">
                      <QrCode className="w-4 h-4 text-emerald-600 shrink-0" />
                      <span className="truncate">Mã QR quét nhanh</span>
                    </div>
                    <span className="text-xs font-medium text-slate-500 truncate max-w-[140px]">
                      {activeSettings.ownerName}
                    </span>
                  </div>

                  {/* QR image */}
                  <div className="flex-1 flex flex-col items-center justify-center bg-slate-50/80 rounded-xl p-4">
                    {!qrImgError ? (
                      <img
                        src={vietQrUrl}
                        alt="Mã VietQR thanh toán"
                        referrerPolicy="no-referrer"
                        onError={() => setQrImgError(true)}
                        className="max-h-52 sm:max-h-56 max-w-full object-contain rounded-xl bg-white p-2 shadow-xs"
                        loading="lazy"
                      />
                    ) : (
                      <div className="w-full py-8 px-4 text-center space-y-1.5 text-slate-500">
                        <QrCode className="w-10 h-10 mx-auto text-slate-300" />
                        <p className="text-xs font-semibold text-slate-600">
                          Không tải được ảnh mã QR
                        </p>
                        <p className="text-[11px] text-slate-400">
                          Vui lòng sao chép số tài khoản bên cạnh để chuyển khoản
                        </p>
                      </div>
                    )}
                    <p className="mt-3 text-xs font-semibold text-slate-700 text-center">
                      Mở ứng dụng ngân hàng để quét mã
                    </p>
                    <p className="mt-0.5 text-[11px] text-slate-500 text-center tabular-nums">
                      Số tiền {formatVND(currentBalance)} đã điền sẵn trong QR
                    </p>
                  </div>

                  <button
                    type="button"
                    onClick={handleDownloadQr}
                    className="w-full min-h-[44px] py-2.5 px-4 bg-emerald-600 hover:bg-emerald-700 active:scale-[0.98] text-white rounded-xl text-xs sm:text-sm font-bold inline-flex items-center justify-center gap-2 transition-all cursor-pointer whitespace-nowrap shadow-2xs"
                  >
                    {downloadedQr ? (
                      <Check className="w-4 h-4" />
                    ) : (
                      <Download className="w-4 h-4" />
                    )}
                    <span>{downloadedQr ? 'Đã tải ảnh QR về máy' : 'Lưu ảnh QR thanh toán'}</span>
                  </button>
                </div>
              )}
            </div>
          </div>
        ) : (
          <div className="p-4 sm:p-5 bg-slate-50/70 border-b border-slate-200/80">
            {currentBalance < 0 ? (
              <div className="p-3.5 sm:p-4 bg-emerald-50/80 text-emerald-950 rounded-2xl border border-emerald-200/80 shadow-2xs flex items-center justify-between gap-3 text-xs sm:text-sm">
                <div className="flex items-center gap-3 min-w-0">
                  <div className="w-8 h-8 rounded-xl bg-emerald-100 text-emerald-700 flex items-center justify-center shrink-0">
                    <Sparkles className="w-4 h-4 text-emerald-600" />
                  </div>
                  <div className="min-w-0">
                    <div className="font-extrabold text-emerald-950 text-xs sm:text-sm truncate">
                      {activeSettings.ownerName} cần hoàn trả lại tiền cho bạn
                    </div>
                    <p className="text-xs sm:text-sm text-emerald-800/80 mt-0.5 leading-relaxed">
                      Vui lòng gửi số tài khoản của bạn cho <strong>{activeSettings.ownerName}</strong> để nhận lại tiền nhé!
                    </p>
                  </div>
                </div>
              </div>
            ) : (
              <div className="p-4 sm:p-5 bg-slate-100 text-slate-700 rounded-2xl border border-slate-200 text-xs sm:text-sm font-medium leading-relaxed whitespace-pre-line text-center">
                {activeSettings.settledThankYouNote || DEFAULT_SETTLED_NOTE}
              </div>
            )}
          </div>
        )}

        {/* 📜 LỊCH SỬ BIẾN ĐỘNG (CỘNG / TRỪ) - Mobile Optimized Timeline Feed */}
        <div className="p-4 sm:p-7">
          {/* Header section with count & sorting */}
          <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 mb-3.5">
            <h2 className="font-black text-xs sm:text-sm md:text-base text-slate-900 uppercase tracking-wide flex items-center gap-2">
              <Calendar className="w-4 h-4 sm:w-5 sm:h-5 text-slate-600" />
              <span>GIAO DỊCH ({statement.length})</span>
            </h2>
            <div className="flex items-center self-start sm:self-auto bg-slate-100 p-1 rounded-xl text-xs sm:text-sm font-semibold text-slate-600 border border-slate-200/80">
              <button
                type="button"
                onClick={() => setSortOrder('newest')}
                className={`relative px-3 py-1 rounded-lg transition-colors cursor-pointer flex items-center gap-1.5 whitespace-nowrap shrink-0 ${
                  sortOrder === 'newest'
                    ? 'text-slate-900 font-bold'
                    : 'hover:text-slate-900 text-slate-500'
                }`}
                title="Sắp xếp mới nhất lên đầu"
              >
                {sortOrder === 'newest' && (
                  <motion.span
                    layoutId="guest-sort-pill"
                    transition={{ type: 'spring', stiffness: 460, damping: 32 }}
                    className="absolute inset-0 bg-white rounded-lg shadow-xs"
                  />
                )}
                <ArrowDownWideNarrow className="relative z-10 w-3.5 h-3.5 sm:w-4 sm:h-4 text-emerald-600" />
                <span className="relative z-10">Mới nhất</span>
              </button>
              <button
                type="button"
                onClick={() => setSortOrder('oldest')}
                className={`relative px-3 py-1 rounded-lg transition-colors cursor-pointer flex items-center gap-1.5 whitespace-nowrap shrink-0 ${
                  sortOrder === 'oldest'
                    ? 'text-slate-900 font-bold'
                    : 'hover:text-slate-900 text-slate-500'
                }`}
                title="Sắp xếp cũ nhất lên đầu"
              >
                {sortOrder === 'oldest' && (
                  <motion.span
                    layoutId="guest-sort-pill"
                    transition={{ type: 'spring', stiffness: 460, damping: 32 }}
                    className="absolute inset-0 bg-white rounded-lg shadow-xs"
                  />
                )}
                <ArrowUpNarrowWide className="relative z-10 w-3.5 h-3.5 sm:w-4 sm:h-4 text-slate-400" />
                <span className="relative z-10">Cũ nhất</span>
              </button>
            </div>
          </div>

          {/* 🔘 Segmented Control Bố Cục Thống Nhất - Tối Ưu Mobile Vuốt Ngang & Desktop Dàn Đều */}
          <div className="flex items-center gap-1.5 p-1 bg-slate-100/90 rounded-2xl mb-4 text-xs sm:text-sm font-bold border border-slate-200/60 overflow-x-auto scrollbar-none">
            <button
              type="button"
              onClick={() => setTypeFilter('ALL')}
              className={`relative py-2 sm:py-2.5 px-3 sm:px-2 rounded-xl transition-colors cursor-pointer flex items-center justify-center gap-1.5 text-center shrink-0 sm:flex-1 whitespace-nowrap ${
                typeFilter === 'ALL'
                  ? 'text-slate-900 font-black'
                  : 'text-slate-600 hover:text-slate-900 hover:bg-white/50'
              }`}
            >
              {typeFilter === 'ALL' && (
                <motion.span
                  layoutId="guest-tx-filter-pill"
                  transition={{ type: 'spring', stiffness: 450, damping: 32 }}
                  className="absolute inset-0 bg-white rounded-xl shadow-sm border border-slate-200/80"
                />
              )}
              <span className="relative z-10">Tất cả</span>
              <span
                className={`relative z-10 text-[10.5px] sm:text-xs px-2 py-0.5 rounded-full font-mono ${
                  typeFilter === 'ALL' ? 'bg-slate-100 text-slate-800' : 'bg-slate-200/70 text-slate-600'
                }`}
              >
                {statement.length}
              </span>
            </button>

            <button
              type="button"
              onClick={() => setTypeFilter('ADD')}
              className={`relative py-2 sm:py-2.5 px-3 sm:px-2 rounded-xl transition-colors cursor-pointer flex items-center justify-center gap-1.5 text-center shrink-0 sm:flex-1 whitespace-nowrap ${
                typeFilter === 'ADD'
                  ? 'text-white font-black'
                  : 'text-rose-700 hover:bg-rose-50/70'
              }`}
            >
              {typeFilter === 'ADD' && (
                <motion.span
                  layoutId="guest-tx-filter-pill"
                  transition={{ type: 'spring', stiffness: 450, damping: 32 }}
                  className="absolute inset-0 bg-rose-500 rounded-xl shadow-sm"
                />
              )}
              <TrendingUp className="relative z-10 w-3.5 h-3.5 shrink-0 hidden xs:inline" />
              <span className="relative z-10">Tiền nợ</span>
              <span
                className={`relative z-10 text-[10.5px] sm:text-xs px-2 py-0.5 rounded-full font-mono font-bold ${
                  typeFilter === 'ADD' ? 'bg-white/20 text-white' : 'bg-rose-100 text-rose-800'
                }`}
              >
                +{formatVND(totalAdded)}
              </span>
            </button>

            <button
              type="button"
              onClick={() => setTypeFilter('SUB')}
              className={`relative py-2 sm:py-2.5 px-3 sm:px-2 rounded-xl transition-colors cursor-pointer flex items-center justify-center gap-1.5 text-center shrink-0 sm:flex-1 whitespace-nowrap ${
                typeFilter === 'SUB'
                  ? 'text-white font-black'
                  : 'text-emerald-700 hover:bg-emerald-50/70'
              }`}
            >
              {typeFilter === 'SUB' && (
                <motion.span
                  layoutId="guest-tx-filter-pill"
                  transition={{ type: 'spring', stiffness: 450, damping: 32 }}
                  className="absolute inset-0 bg-emerald-600 rounded-xl shadow-sm"
                />
              )}
              <TrendingDown className="relative z-10 w-3.5 h-3.5 shrink-0 hidden xs:inline" />
              <span className="relative z-10">Đã trả</span>
              <span
                className={`relative z-10 text-[10.5px] sm:text-xs px-2 py-0.5 rounded-full font-mono font-bold ${
                  typeFilter === 'SUB' ? 'bg-white/20 text-white' : 'bg-emerald-100 text-emerald-800'
                }`}
              >
                -{formatVND(totalSubtracted)}
              </span>
            </button>

            {splitCount > 0 && (
              <button
                type="button"
                onClick={() => setTypeFilter('SPLIT')}
                className={`relative py-2 sm:py-2.5 px-3 sm:px-2 rounded-xl transition-colors cursor-pointer flex items-center justify-center gap-1.5 text-center shrink-0 sm:flex-1 whitespace-nowrap ${
                  typeFilter === 'SPLIT'
                    ? 'text-white font-black'
                    : 'text-amber-800 hover:bg-amber-50/70'
                }`}
              >
                {typeFilter === 'SPLIT' && (
                  <motion.span
                    layoutId="guest-tx-filter-pill"
                    transition={{ type: 'spring', stiffness: 450, damping: 32 }}
                    className="absolute inset-0 bg-amber-600 rounded-xl shadow-sm"
                  />
                )}
                <Users className="relative z-10 w-3.5 h-3.5 shrink-0 hidden xs:inline" />
                <span className="relative z-10">Cuộc vui</span>
                <span
                  className={`relative z-10 text-[10.5px] sm:text-xs px-2 py-0.5 rounded-full font-mono font-bold ${
                    typeFilter === 'SPLIT' ? 'bg-white/20 text-white' : 'bg-amber-100 text-amber-900'
                  }`}
                >
                  {splitCount}
                </span>
              </button>
            )}
          </div>

          {displayedStatement.length === 0 ? (
            <div className="text-center py-10 sm:py-12 bg-slate-50/70 rounded-3xl border border-dashed border-slate-200 text-slate-400">
              <Receipt className="w-10 h-10 mx-auto text-slate-300 mb-2 stroke-1" />
              <p className="text-sm sm:text-base font-semibold text-slate-600">
                {typeFilter === 'ALL'
                  ? 'Chưa có phát sinh giao dịch nào'
                  : typeFilter === 'ADD'
                  ? 'Không có khoản nợ nào'
                  : typeFilter === 'SUB'
                  ? 'Không có khoản thanh toán nào'
                  : 'Không có giao dịch cuộc vui chia tiền nào'}
              </p>
              <p className="text-xs sm:text-sm text-slate-400 mt-1">
                Mọi khoản cộng và trừ sẽ được hiển thị minh bạch tại đây
              </p>
            </div>
          ) : (
            <div className="space-y-3 sm:space-y-3.5">
              {displayedStatement.map((item, idx) => {
                const tx = item.transaction;
                const runningBalance =
                  typeof item.runningBalance === 'number' && !isNaN(item.runningBalance)
                    ? item.runningBalance
                    : (typeof (item as any).balanceAfter === 'number' &&
                      !isNaN((item as any).balanceAfter))
                    ? (item as any).balanceAfter
                    : undefined;

                return (
                  <TransactionRow
                    key={tx.id || idx}
                    transaction={tx}
                    currentDebtor={debtor}
                    debtors={allDebtors}
                    debtorsMap={debtorsMap}
                    parties={allParties}
                    runningBalance={runningBalance}
                    showDebtorName={false}
                    onViewImage={onViewImage}
                    readOnly={true}
                  />
                );
              })}
            </div>
          )}
        </div>
      </div>

      {/* 📱 PWA Install Card for Quick Access */}
      <PWAInstallButton variant="card" />

      {/* ⚡ THANH CỐ ĐỊNH DÍNH ĐÁY CHO MOBILE (Thanh toán khi còn nợ, Liên hệ khi chủ sổ cần trả) */}
      {currentBalance !== 0 && (
        <div
          className="fixed bottom-0 left-0 right-0 z-40 bg-white/95 backdrop-blur-md border-t border-slate-200/90 shadow-[0_-4px_20px_rgba(0,0,0,0.08)] px-4 py-2.5 sm:py-3.5 select-none"
          style={{
            paddingBottom: 'max(calc(env(safe-area-inset-bottom, 0px) + 12px), 18px)',
          }}
        >
          <div className="max-w-xl md:max-w-2xl mx-auto flex items-center justify-between gap-2.5 sm:gap-3">
            {currentBalance > 0 ? (
              // Trạng thái 1: Khách nợ chủ sổ -> Cần thanh toán
              <>
                <div className="min-w-0">
                  <span className="text-[10.5px] sm:text-xs text-slate-500 uppercase font-extrabold block leading-tight tracking-wider">
                    Cần thanh toán
                  </span>
                  <span className="font-mono text-base sm:text-xl font-black text-rose-600 tracking-tight truncate block">
                    {formatVND(currentBalance)}
                  </span>
                </div>

                <div className="flex items-center gap-1.5 sm:gap-2 shrink-0">
                  <button
                    type="button"
                    onClick={copyAccountNumber}
                    className="px-2.5 sm:px-3.5 py-2 sm:py-2.5 bg-slate-100 hover:bg-slate-200 active:bg-slate-300 text-slate-700 rounded-xl text-xs sm:text-sm font-bold transition-all flex items-center gap-1.5 cursor-pointer border border-slate-200/80 active:scale-95"
                    title="Sao chép số tài khoản ngân hàng"
                  >
                    <AnimatePresence mode="wait" initial={false}>
                      {copiedAcc ? (
                        <motion.span
                          key="sticky-check"
                          initial={{ scale: 0.6, opacity: 0 }}
                          animate={{ scale: 1, opacity: 1 }}
                          exit={{ scale: 0.6, opacity: 0 }}
                          transition={{ duration: 0.14 }}
                          className="inline-flex"
                        >
                          <Check className="w-3.5 h-3.5 sm:w-4 sm:h-4 text-emerald-600" />
                        </motion.span>
                      ) : (
                        <motion.span
                          key="sticky-copy"
                          initial={{ scale: 0.6, opacity: 0 }}
                          animate={{ scale: 1, opacity: 1 }}
                          exit={{ scale: 0.6, opacity: 0 }}
                          transition={{ duration: 0.14 }}
                          className="inline-flex"
                        >
                          <Copy className="w-3.5 h-3.5 sm:w-4 sm:h-4" />
                        </motion.span>
                      )}
                    </AnimatePresence>
                    <span>{copiedAcc ? 'Đã chép STK' : 'Chép STK'}</span>
                  </button>

                  <button
                    type="button"
                    onClick={handleOpenQrModal}
                    className="px-3 sm:px-4 py-2 sm:py-2.5 bg-emerald-600 hover:bg-emerald-700 active:bg-emerald-800 text-white rounded-xl text-xs sm:text-sm font-extrabold transition-all flex items-center gap-1.5 cursor-pointer shadow-sm active:scale-95"
                  >
                    <QrCode className="w-4 h-4 sm:w-4.5 sm:h-4.5" />
                    <span>Mã QR</span>
                  </button>
                </div>
              </>
            ) : (
              // Trạng thái 2: Chủ sổ nợ khách -> Hiển thị thông tin liên hệ ngay ở thanh bottom
              <>
                <div className="min-w-0">
                  <span className="text-[10.5px] sm:text-xs text-emerald-700 uppercase font-extrabold block leading-tight tracking-wider flex items-center gap-1">
                    <span className="w-1.5 h-1.5 rounded-full bg-emerald-500 animate-pulse"></span>
                    <span>Được thanh toán</span>
                  </span>
                  <span className="font-mono text-base sm:text-xl font-black text-emerald-600 tracking-tight truncate block">
                    +{formatVND(Math.abs(currentBalance))}
                  </span>
                </div>

                <div className="flex items-center gap-1.5 sm:gap-2 shrink-0">
                  {contactPhone && (
                    <button
                      type="button"
                      onClick={copyPhoneNumber}
                      className="px-2.5 sm:px-3.5 py-2 sm:py-2.5 bg-slate-100 hover:bg-slate-200 active:bg-slate-300 text-slate-700 rounded-xl text-xs sm:text-sm font-bold transition-all flex items-center gap-1.5 cursor-pointer border border-slate-200/80 active:scale-95"
                      title="Sao chép số điện thoại chủ sổ"
                    >
                      {copiedPhone ? (
                        <Check className="w-3.5 h-3.5 sm:w-4 sm:h-4 text-emerald-600" />
                      ) : (
                        <Copy className="w-3.5 h-3.5 sm:w-4 sm:h-4" />
                      )}
                      <span>{copiedPhone ? 'Đã chép' : 'Chép SĐT'}</span>
                    </button>
                  )}

                  {contactPhone ? (
                    <div className="flex items-center gap-1.5">
                      <a
                        href={`tel:${contactPhone.replace(/\s+/g, '')}`}
                        onClick={() => logGuestContact('Gọi điện')}
                        className="px-3 sm:px-4 py-2 sm:py-2.5 bg-emerald-600 hover:bg-emerald-700 active:bg-emerald-800 text-white rounded-xl text-xs sm:text-sm font-extrabold transition-all flex items-center gap-1.5 cursor-pointer shadow-sm active:scale-95"
                        title="Bấm để gọi điện ngay cho chủ sổ"
                      >
                        <Phone className="w-3.5 h-3.5 sm:w-4 sm:h-4" />
                        <span>Gọi điện</span>
                      </a>
                      <a
                        href={`https://zalo.me/${contactPhone.replace(/\D/g, '')}`}
                        target="_blank"
                        rel="noopener noreferrer"
                        onClick={() => logGuestContact('Zalo')}
                        className="px-2.5 sm:px-3 py-2 sm:py-2.5 bg-blue-50 hover:bg-blue-100 active:bg-blue-200 text-blue-700 border border-blue-200/80 rounded-xl text-xs sm:text-sm font-bold transition-all hidden xs:inline-flex items-center gap-1 active:scale-95"
                        title="Nhắn tin qua Zalo cho chủ sổ"
                      >
                        <span>Zalo</span>
                      </a>
                    </div>
                  ) : (
                    <button
                      type="button"
                      onClick={handleOpenContactModal}
                      className="px-3 py-2 bg-emerald-600 hover:bg-emerald-700 text-white rounded-xl text-xs sm:text-sm font-bold transition-all flex items-center gap-1.5 cursor-pointer shadow-sm"
                    >
                      <Phone className="w-3.5 h-3.5" />
                      <span>Liên hệ</span>
                    </button>
                  )}
                </div>
              </>
            )}
          </div>
        </div>
      )}

      {/* 📱 POPUP / BOTTOM SHEET XEM NHANH MÃ QR VÀ CHI TIẾT CHUYỂN KHOẢN */}
      {typeof document !== 'undefined' &&
        createPortal(
          <AnimatePresence>
            {showQrModal && (
              <div
                className="fixed inset-0 z-[70] flex items-end sm:items-center justify-center p-0 sm:p-4 bg-slate-900/35 backdrop-blur-xs overflow-hidden overscroll-none"
                onClick={(e) => {
                  if (e.target === e.currentTarget) setShowQrModal(false);
                }}
              >
                <motion.div
                  drag="y"
                  dragControls={qrDragControls}
                  dragListener={false}
                  dragConstraints={{ top: 0, bottom: 0 }}
                  dragElastic={{ top: 0, bottom: 0.45 }}
                  onDragEnd={(_e, info) => {
                    if (info.offset.y > 100 || info.velocity.y > 350) {
                      triggerHaptic('selection');
                      setShowQrModal(false);
                    }
                  }}
                  initial={{ opacity: 0, scale: 0.96, y: 20 }}
                  animate={{ opacity: 1, scale: 1, y: 0 }}
                  exit={{ opacity: 0, scale: 0.96, y: 20 }}
                  transition={{ duration: 0.2, ease: [0.16, 1, 0.3, 1] }}
                  onClick={(e) => e.stopPropagation()}
                  className="bg-white rounded-t-[28px] sm:rounded-3xl border border-slate-200/90 max-w-md w-full shadow-2xl relative max-h-[90dvh] sm:max-h-[92vh] flex flex-col overflow-hidden shrink-0"
                >
                  {/* Mobile Drag Handle */}
                  <div
                    onPointerDown={(e) => qrDragControls.start(e)}
                    className="pt-2.5 pb-1.5 sm:hidden shrink-0 flex items-center justify-center cursor-grab active:cursor-grabbing touch-none"
                  >
                    <div className="w-10 h-1.5 bg-slate-200/90 rounded-full" />
                  </div>

                  {/* Fixed Header */}
                  <div className="flex items-center justify-between px-4 sm:px-6 py-3 sm:py-4 border-b border-slate-100 shrink-0">
                    <div className="flex items-center gap-2 text-slate-900 font-extrabold text-sm sm:text-base uppercase">
                      <div className="w-7 h-7 sm:w-8 sm:h-8 rounded-lg bg-emerald-100 text-emerald-700 flex items-center justify-center shrink-0">
                        <QrCode className="w-4 h-4 sm:w-5 sm:h-5" />
                      </div>
                      <span>Quét QR Thanh Toán</span>
                    </div>
                    <button
                      type="button"
                      onClick={() => setShowQrModal(false)}
                      className="p-1.5 text-slate-400 hover:text-slate-700 rounded-xl hover:bg-slate-100 transition-colors cursor-pointer"
                      title="Đóng popup"
                    >
                      <X className="w-4 h-4 sm:w-5 sm:h-5" />
                    </button>
                  </div>

                  {/* Scrollable Body */}
                  <div className="flex-1 min-h-0 overflow-y-auto overscroll-contain px-4 sm:px-6 py-3.5 sm:py-5 space-y-3.5">
                    {/* VietQR Image Container */}
                    {vietQrUrl ? (
                      <div className="flex flex-col items-center justify-center p-3 bg-slate-50 rounded-2xl border border-slate-200/80">
                        {!qrImgError ? (
                          <div className="bg-white p-2 rounded-xl shadow-xs border border-slate-200/60 inline-flex items-center justify-center">
                            <img
                              src={vietQrUrl}
                              alt="Mã QR thanh toán"
                              referrerPolicy="no-referrer"
                              onError={() => setQrImgError(true)}
                              className="w-40 h-40 xs:w-44 xs:h-44 sm:w-52 sm:h-52 max-w-full object-contain"
                            />
                          </div>
                        ) : (
                          <div className="py-5 px-3 text-center space-y-1 text-slate-500">
                            <QrCode className="w-9 h-9 mx-auto text-slate-300" />
                            <p className="text-xs font-semibold text-slate-600">
                              Không tải được ảnh mã QR
                            </p>
                            <p className="text-[11px] text-slate-400">
                              Vui lòng sao chép số tài khoản bên dưới
                            </p>
                          </div>
                        )}
                        <p className="mt-2 text-xs font-semibold text-slate-600 text-center">
                          Mở ứng dụng ngân hàng để quét mã thanh toán
                        </p>
                      </div>
                    ) : (
                      <div className="p-4 bg-slate-50 text-slate-500 rounded-2xl text-xs sm:text-sm text-center">
                        Chưa cấu hình tài khoản ngân hàng để tạo mã QR.
                      </div>
                    )}

                    {/* Quick Details & Copy Rows */}
                    <div className="space-y-1.5 text-xs sm:text-sm text-slate-700 bg-slate-50 p-3 sm:p-4 rounded-2xl border border-slate-200/70">
                      <div className="flex items-start justify-between gap-3 py-1 border-b border-slate-200/60">
                        <span className="text-slate-500 font-medium shrink-0">Ngân hàng:</span>
                        <strong className="text-slate-900 font-bold text-right break-words min-w-0">
                          {activeSettings.bankName || activeSettings.bankId || '—'}
                        </strong>
                      </div>

                      <div className="flex items-start justify-between gap-3 py-1 border-b border-slate-200/60">
                        <span className="text-slate-500 font-medium shrink-0">Chủ tài khoản:</span>
                        <strong className="text-slate-900 font-bold uppercase text-right break-words min-w-0">
                          {activeSettings.accountName || activeSettings.ownerName || '—'}
                        </strong>
                      </div>

                      <div className="flex items-center justify-between gap-2 py-1 border-b border-slate-200/60">
                        <span className="text-slate-500 font-medium shrink-0">Số tài khoản:</span>
                        <div className="flex items-center gap-1.5 min-w-0">
                          <button
                            type="button"
                            onClick={copyAccountNumber}
                            className="px-2 py-0.5 text-[11px] bg-white border border-slate-200 rounded-md font-bold text-slate-700 hover:bg-slate-100 transition-colors cursor-pointer shrink-0 inline-flex items-center gap-1"
                          >
                            {copiedAcc ? (
                              <>
                                <Check className="w-3 h-3 text-emerald-600" />
                                <span className="text-emerald-700">Đã chép</span>
                              </>
                            ) : (
                              <>
                                <Copy className="w-3 h-3" />
                                <span>Chép</span>
                              </>
                            )}
                          </button>
                          <strong className="font-mono text-slate-900 font-bold tracking-wide truncate">
                            {activeSettings.accountNumber || '—'}
                          </strong>
                        </div>
                      </div>

                      <div className="flex items-center justify-between gap-2 py-1">
                        <span className="text-slate-500 font-medium shrink-0">Số tiền cần trả:</span>
                        <button
                          type="button"
                          onClick={() => copyAmountToPay(currentBalance)}
                          className="inline-flex items-center gap-1.5 font-mono text-rose-600 font-black text-sm sm:text-base cursor-pointer hover:opacity-80"
                          title="Chạm để sao chép số tiền"
                        >
                          <span>{formatVND(currentBalance)}</span>
                          {copiedAmount ? (
                            <Check className="w-3.5 h-3.5 text-emerald-600 shrink-0" />
                          ) : (
                            <Copy className="w-3.5 h-3.5 text-slate-400 shrink-0" />
                          )}
                        </button>
                      </div>
                    </div>
                  </div>

                  {/* Pinned Bottom Action Bar */}
                  <div
                    className="px-4 sm:px-6 pt-2.5 pb-3 sm:py-3.5 border-t border-slate-100 bg-white shrink-0 flex items-center gap-2"
                    style={{
                      paddingBottom: 'max(calc(env(safe-area-inset-bottom, 0px) + 12px), 12px)',
                    }}
                  >
                    {vietQrUrl && (
                      <button
                        type="button"
                        onClick={handleDownloadQr}
                        className="flex-1 py-2.5 px-3 bg-emerald-600 hover:bg-emerald-700 active:scale-[0.98] text-white rounded-xl text-xs sm:text-sm font-bold inline-flex items-center justify-center gap-1.5 transition-all cursor-pointer shadow-xs whitespace-nowrap"
                      >
                        {downloadedQr ? <Check className="w-4 h-4" /> : <Download className="w-4 h-4" />}
                        <span>{downloadedQr ? 'Đã lưu ảnh QR' : 'Lưu ảnh QR'}</span>
                      </button>
                    )}
                    <button
                      type="button"
                      onClick={() => setShowQrModal(false)}
                      className={`${vietQrUrl ? 'px-5 sm:px-6' : 'w-full'} py-2.5 bg-slate-100 hover:bg-slate-200 active:bg-slate-300 text-slate-700 hover:text-slate-900 rounded-xl text-xs sm:text-sm font-bold transition-all cursor-pointer text-center border border-slate-200`}
                    >
                      Đóng
                    </button>
                  </div>
                </motion.div>
              </div>
            )}
          </AnimatePresence>,
          document.body
        )}

      {/* 📱 POPUP / BOTTOM SHEET LIÊN HỆ CHỦ SỔ NHẬN TIỀN */}
      {typeof document !== 'undefined' &&
        createPortal(
          <AnimatePresence>
            {showContactModal && (
              <div
                className="fixed inset-0 z-[70] flex items-end sm:items-center justify-center p-0 sm:p-4 bg-slate-900/35 backdrop-blur-xs overflow-hidden overscroll-none"
                onClick={(e) => {
                  if (e.target === e.currentTarget) setShowContactModal(false);
                }}
              >
                <motion.div
                  drag="y"
                  dragControls={contactDragControls}
                  dragListener={false}
                  dragConstraints={{ top: 0, bottom: 0 }}
                  dragElastic={{ top: 0, bottom: 0.45 }}
                  onDragEnd={(_e, info) => {
                    if (info.offset.y > 100 || info.velocity.y > 350) {
                      triggerHaptic('selection');
                      setShowContactModal(false);
                    }
                  }}
                  initial={{ opacity: 0, scale: 0.96, y: 20 }}
                  animate={{ opacity: 1, scale: 1, y: 0 }}
                  exit={{ opacity: 0, scale: 0.96, y: 20 }}
                  transition={{ duration: 0.2, ease: [0.16, 1, 0.3, 1] }}
                  onClick={(e) => e.stopPropagation()}
                  className="bg-white rounded-t-[28px] sm:rounded-3xl border border-slate-200/90 max-w-md w-full shadow-2xl relative max-h-[90dvh] sm:max-h-[92vh] flex flex-col overflow-hidden shrink-0"
                >
                  {/* Mobile Drag Handle */}
                  <div
                    onPointerDown={(e) => contactDragControls.start(e)}
                    className="pt-2.5 pb-1.5 sm:hidden shrink-0 flex items-center justify-center cursor-grab active:cursor-grabbing touch-none"
                  >
                    <div className="w-10 h-1.5 bg-slate-200/90 rounded-full" />
                  </div>

                  {/* Header */}
                  <div className="flex items-center justify-between px-4 sm:px-6 py-3 sm:py-4 border-b border-slate-100 shrink-0">
                    <div className="flex items-center gap-2 text-slate-900 font-extrabold text-sm sm:text-base uppercase">
                      <div className="w-7 h-7 sm:w-8 sm:h-8 rounded-lg bg-emerald-100 text-emerald-700 flex items-center justify-center shrink-0">
                        <Phone className="w-4 h-4 sm:w-5 sm:h-5" />
                      </div>
                      <span>Thông Tin Liên Hệ</span>
                    </div>
                    <button
                      type="button"
                      onClick={() => setShowContactModal(false)}
                      className="p-1.5 text-slate-400 hover:text-slate-700 rounded-xl hover:bg-slate-100 transition-colors cursor-pointer"
                      title="Đóng popup"
                    >
                      <X className="w-4 h-4 sm:w-5 sm:h-5" />
                    </button>
                  </div>

                  {/* Scrollable Body */}
                  <div className="flex-1 min-h-0 overflow-y-auto overscroll-contain px-4 sm:px-6 py-4 space-y-4">
                    {/* Amount info */}
                    <div className="p-3.5 sm:p-4 bg-emerald-50 rounded-2xl border border-emerald-100 text-center">
                      <span className="text-xs sm:text-sm text-emerald-700 font-bold uppercase block">
                        Số tiền bạn được nhận lại
                      </span>
                      <span className="text-xl sm:text-3xl font-black font-mono text-emerald-700 block mt-0.5">
                        +{formatVND(Math.abs(currentBalance))}
                      </span>
                      <p className="text-xs sm:text-sm text-slate-600 mt-1">
                        Hãy gửi STK ngân hàng của bạn cho <strong>{activeSettings.ownerName}</strong> để nhận lại tiền nhé!
                      </p>
                    </div>

                    {/* Contact actions */}
                    <div className="space-y-2.5">
                      {contactPhone ? (
                        <>
                          <div className="flex items-center justify-between p-3 sm:p-3.5 bg-slate-50 rounded-2xl border border-slate-200/80">
                            <div>
                              <span className="text-xs text-slate-400 uppercase font-bold block">SĐT / Zalo Chủ Sổ</span>
                              <strong className="text-sm sm:text-base font-mono font-bold text-slate-900">{contactPhone}</strong>
                            </div>
                            <button
                              type="button"
                              onClick={copyPhoneNumber}
                              className="px-3 py-1.5 bg-white border border-slate-200 hover:bg-slate-100 text-slate-700 rounded-xl text-xs sm:text-sm font-bold transition-all shadow-2xs cursor-pointer flex items-center gap-1 active:scale-95"
                            >
                              {copiedPhone ? (
                                <>
                                  <Check className="w-3.5 h-3.5 text-emerald-600" />
                                  <span>Đã chép</span>
                                </>
                              ) : (
                                <>
                                  <Copy className="w-3.5 h-3.5" />
                                  <span>Sao chép</span>
                                </>
                              )}
                            </button>
                          </div>

                          <div className="grid grid-cols-2 gap-2 sm:gap-2.5">
                            <a
                              href={`tel:${contactPhone.replace(/\s+/g, '')}`}
                              onClick={() => logGuestContact('Gọi điện')}
                              className="py-2.5 sm:py-3 px-3 bg-emerald-600 hover:bg-emerald-700 text-white rounded-xl text-xs sm:text-sm font-extrabold flex items-center justify-center gap-1.5 transition-all shadow-xs active:scale-95"
                            >
                              <Phone className="w-4 h-4" />
                              <span>Gọi điện ngay</span>
                            </a>
                            <a
                              href={`https://zalo.me/${contactPhone.replace(/\D/g, '')}`}
                              target="_blank"
                              rel="noopener noreferrer"
                              onClick={() => logGuestContact('Zalo')}
                              className="py-2.5 sm:py-3 px-3 bg-blue-600 hover:bg-blue-700 text-white rounded-xl text-xs sm:text-sm font-extrabold flex items-center justify-center gap-1.5 transition-all shadow-xs active:scale-95"
                            >
                              <ExternalLink className="w-4 h-4" />
                              <span>Nhắn Zalo</span>
                            </a>
                          </div>
                        </>
                      ) : (
                        <div className="p-3 sm:p-4 bg-slate-50 rounded-2xl border border-slate-200 text-center text-xs sm:text-sm text-slate-500">
                          Chủ sổ chưa cập nhật số điện thoại liên hệ.
                        </div>
                      )}
                    </div>
                  </div>

                  {/* Pinned Footer */}
                  <div
                    className="px-4 sm:px-6 pt-2.5 pb-3 sm:py-3.5 border-t border-slate-100 bg-white shrink-0"
                    style={{
                      paddingBottom: 'max(calc(env(safe-area-inset-bottom, 0px) + 12px), 12px)',
                    }}
                  >
                    <button
                      type="button"
                      onClick={() => setShowContactModal(false)}
                      className="w-full py-2.5 sm:py-3 bg-slate-100 hover:bg-slate-200 active:bg-slate-300 text-slate-700 hover:text-slate-900 rounded-xl text-xs sm:text-sm font-bold transition-all cursor-pointer text-center border border-slate-200"
                    >
                      Đóng
                    </button>
                  </div>
                </motion.div>
              </div>
            )}
          </AnimatePresence>,
          document.body
        )}
    </motion.div>
  );
};
