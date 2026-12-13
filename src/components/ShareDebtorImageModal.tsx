import React, { useState, useRef, useMemo, useEffect } from 'react';
import { createPortal } from 'react-dom';
import { motion } from 'motion/react';
import {
  X,
  Download,
  Copy,
  Check,
  Share2,
  FileSpreadsheet,
  ArrowDownWideNarrow,
  ArrowUpNarrowWide,
  CreditCard,
  ShieldCheck,
  MessageSquare,
  Maximize2,
  Minimize2,
  SlidersHorizontal,
  ChevronDown,
  ChevronUp,
} from 'lucide-react';
import { toPng, toBlob } from 'html-to-image';
import QRCode from 'qrcode';
import { Debtor, Transaction, AppSettings } from '../types';
import { formatVND, generateVietQrUrl } from '../utils/vietqr';
import { getDebtorStatement, recordAuditLog } from '../utils/storage';
import { resolveSplitBillDetails } from '../utils/splitBillHelper';
import { useModalScrollLock } from '../hooks/useModalScrollLock';

interface ShareDebtorImageModalProps {
  debtor: Debtor | null;
  transactions: Transaction[];
  settings: AppSettings;
  onClose: () => void;
}

export const ShareDebtorImageModal: React.FC<ShareDebtorImageModalProps> = ({
  debtor,
  transactions,
  settings,
  onClose,
}) => {
  useModalScrollLock(Boolean(debtor));
  // Capture Ref: container cố định 600px chuẩn xuất ảnh (không bị ảnh hưởng bởi viewport/scale)
  const captureCardRef = useRef<HTMLDivElement>(null);
  // Preview Container Ref: để đo chiều rộng khung xem trước và tính tỷ lệ scale vừa vặn
  const previewContainerRef = useRef<HTMLDivElement>(null);

  const [isGenerating, setIsGenerating] = useState(false);
  const [copiedStatus, setCopiedStatus] = useState<string | null>(null);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [viewMode, setViewMode] = useState<'fit' | 'actual'>('fit');
  const [showOptions, setShowOptions] = useState(false);
  const [scaleFactor, setScaleFactor] = useState(1);
  const [qrBase64, setQrBase64] = useState<string | null>(null);
  const [cardHeight, setCardHeight] = useState<number>(0);

  // Customization options
  const [txLimit, setTxLimit] = useState<'all' | '10' | '5'>('all');
  const [txSort, setTxSort] = useState<'asc' | 'desc'>('asc');
  const [showQr, setShowQr] = useState(true);
  const [showRunningBalance, setShowRunningBalance] = useState(true);
  const [showPin, setShowPin] = useState(true);
  const [showWatermark, setShowWatermark] = useState(true);
  const [noteMessage, setNoteMessage] = useState(
    'Nhờ bạn đối soát lại các giao dịch trên và thanh toán giúp mình sớm nhé. Cảm ơn bạn!'
  );

  const statement = useMemo(() => {
    if (!debtor) return [];
    return getDebtorStatement(debtor.id, transactions);
  }, [debtor, transactions]);

  // Calculate totals
  const totalDebt = useMemo(() => {
    if (!debtor) return 0;
    return transactions
      .filter((t) => t.debtorId === debtor.id && t.type === 'ADD')
      .reduce((sum, t) => {
        const amt = Number(t.amount);
        return sum + (Number.isFinite(amt) ? amt : 0);
      }, 0);
  }, [debtor, transactions]);

  const totalPaid = useMemo(() => {
    if (!debtor) return 0;
    return transactions
      .filter((t) => t.debtorId === debtor.id && t.type === 'SUB')
      .reduce((sum, t) => {
        const amt = Number(t.amount);
        return sum + (Number.isFinite(amt) ? amt : 0);
      }, 0);
  }, [debtor, transactions]);

  const currentBalance = totalDebt - totalPaid;

  const verificationHash = useMemo(() => {
    if (!debtor) return 'OK';
    const raw = `${debtor.id}-${currentBalance}-${statement.length}-${debtor.pin || ''}`;
    let hash = 0;
    for (let i = 0; i < raw.length; i++) {
      hash = (hash << 5) - hash + raw.charCodeAt(i);
      hash |= 0;
    }
    return Math.abs(hash).toString(36).toUpperCase().padStart(4, '0').slice(0, 5);
  }, [debtor, currentBalance, statement.length]);

  // Filter & sort transactions for display in image
  const displayItems = useMemo(() => {
    let list = [...statement];
    if (txSort === 'desc') {
      list.reverse();
    }
    if (txLimit === '5') {
      list = txSort === 'desc' ? list.slice(0, 5) : list.slice(-5);
    } else if (txLimit === '10') {
      list = txSort === 'desc' ? list.slice(0, 10) : list.slice(-10);
    }
    return list;
  }, [statement, txLimit, txSort]);

  // Tính toán scale factor để thẻ 600px luôn vừa vặn 100% trong khung nhìn trên điện thoại
  useEffect(() => {
    const calculateScale = () => {
      if (!previewContainerRef.current) return;
      const containerWidth = previewContainerRef.current.clientWidth;
      if (containerWidth <= 0) return;
      
      const targetCardWidth = 590; // bề rộng chuẩn của tờ sao kê
      const availableWidth = containerWidth - 24; // trừ lề padding 12px mỗi bên
      
      if (availableWidth < targetCardWidth) {
        const factor = Math.max(0.45, Math.min(1, availableWidth / targetCardWidth));
        setScaleFactor(factor);
      } else {
        setScaleFactor(1);
      }
    };

    calculateScale();
    window.addEventListener('resize', calculateScale);
    return () => window.removeEventListener('resize', calculateScale);
  }, [viewMode]);

  const qrUrl = useMemo(() => {
    if (!debtor || !settings.bankId || !settings.accountNumber) return null;
    return generateVietQrUrl({
      bankId: settings.bankId,
      accountNumber: settings.accountNumber,
      accountName: settings.accountName,
      amount: currentBalance > 0 ? currentBalance : undefined,
      template: settings.vietQrTemplate || 'compact2',
    });
  }, [debtor, settings, currentBalance]);

  // Preload VietQR thành Base64 Data URL qua server proxy (100% miễn nhiễm lỗi CORS)
  useEffect(() => {
    if (!qrUrl) {
      setQrBase64(null);
      return;
    }

    let isMounted = true;
    const loadQrBase64 = async () => {
      // 1. Thử qua endpoint proxy cục bộ (trả về trực tiếp Base64 PNG chuẩn từ VietQR v2)
      try {
        const proxyUrl = `/api/proxy-vietqr?url=${encodeURIComponent(qrUrl)}&format=json`;
        const res = await fetch(proxyUrl);
        if (res.ok) {
          const data = await res.json();
          if (data.success && data.dataUrl && isMounted) {
            setQrBase64(data.dataUrl);
            return;
          }
        }
      } catch (proxyErr) {
        console.warn('Proxy VietQR notice:', proxyErr);
      }

      // 2. Dự phòng: bóc tách embedded PNG data URL trực tiếp từ response nếu có
      try {
        const directRes = await fetch(qrUrl);
        if (directRes.ok) {
          const text = await directRes.text();
          const match = text.match(/href="(data:image\/png;base64,[^"]+)"/);
          if (match && isMounted) {
            setQrBase64(match[1]);
            return;
          }
        }
      } catch (directErr) {
        console.warn('Direct VietQR notice:', directErr);
      }

      // 3. Fallback tức thì hoàn toàn offline bằng thư viện qrcode raster chuẩn
      try {
        const offlineDataUrl = await QRCode.toDataURL(qrUrl, {
          errorCorrectionLevel: 'M',
          width: 360,
          margin: 1,
          color: { dark: '#0f172a', light: '#ffffff' },
        });
        if (isMounted) {
          setQrBase64(offlineDataUrl);
        }
      } catch (err) {
        console.warn('Offline QR generation error:', err);
      }
    };

    loadQrBase64();

    return () => {
      isMounted = false;
    };
  }, [qrUrl]);

  // Đảm bảo mã QR đã được chuyển đổi sang Base64 và decode hoàn chỉnh trước khi html-to-image chụp lại
  const ensureQrReady = async () => {
    if (!qrUrl) return;

    if (!qrBase64) {
      let resolvedBase64: string | null = null;
      try {
        const proxyUrl = `/api/proxy-vietqr?url=${encodeURIComponent(qrUrl)}&format=json`;
        const controller = new AbortController();
        const timeoutId = setTimeout(() => controller.abort(), 1500);
        const res = await fetch(proxyUrl, { signal: controller.signal });
        clearTimeout(timeoutId);
        if (res.ok) {
          const data = await res.json();
          if (data.success && data.dataUrl) {
            resolvedBase64 = data.dataUrl;
          }
        }
      } catch {
        // network or timeout
      }

      if (!resolvedBase64) {
        try {
          resolvedBase64 = await QRCode.toDataURL(qrUrl, {
            errorCorrectionLevel: 'M',
            width: 360,
            margin: 1,
            color: { dark: '#0f172a', light: '#ffffff' },
          });
        } catch {
          // ignore
        }
      }

      if (resolvedBase64) {
        setQrBase64(resolvedBase64);
        await new Promise((r) => setTimeout(r, 120));
      }
    }

    // Đảm bảo toàn bộ thẻ <img> trong khung sao kê đều đã tải và decode xong
    if (captureCardRef.current) {
      const imgs = Array.from(captureCardRef.current.querySelectorAll('img')) as HTMLImageElement[];
      await Promise.all(
        imgs.map(async (img) => {
          try {
            if (img.complete && img.naturalWidth > 0) {
              if (typeof img.decode === 'function') await img.decode();
            } else {
              await new Promise<void>((resolve) => {
                const onDone = () => {
                  if (typeof img.decode === 'function') {
                    img.decode().catch(() => {}).finally(() => resolve());
                  } else {
                    resolve();
                  }
                };
                img.addEventListener('load', onDone, { once: true });
                img.addEventListener('error', onDone, { once: true });
                setTimeout(resolve, 800);
              });
            }
          } catch {
            // ignore
          }
        })
      );
    }
  };

  if (!debtor) return null;

  const currentDateStr = new Intl.DateTimeFormat('vi-VN', {
    dateStyle: 'full',
    timeStyle: 'short',
  }).format(new Date());

  const logStatementExport = (method: string) => {
    try {
      recordAuditLog({
        action: 'EXPORT_STATEMENT',
        actor: 'Chủ Sổ (Admin)',
        title: `Xuất ảnh bảng kê công nợ: ${debtor.name}`,
        description: `Đã ${method.toLowerCase()} bảng kê chi tiết công nợ của "${debtor.name}" (Dư nợ: ${formatVND(currentBalance)}, hiển thị ${displayItems.length}/${statement.length} giao dịch${showQr ? ', kèm mã VietQR' : ''}).`,
        debtorId: debtor.id,
        debtorName: debtor.name,
        amount: Math.abs(currentBalance),
        beforeState: `Bảng kê ${debtor.name} (${statement.length} giao dịch)`,
        afterState: `Đã ${method} (Mã xác thực #${verificationHash})`,
        changes: [
          { fieldLabel: 'Hình thức xuất', before: '-', after: method },
          { fieldLabel: 'Số giao dịch trên phiếu', before: '-', after: `${displayItems.length} / ${statement.length} GD` },
          { fieldLabel: 'Số dư trên phiếu', before: '-', after: `${formatVND(currentBalance)}` },
          { fieldLabel: 'Tùy chọn', before: '-', after: `${showQr ? 'Có QR' : 'Ẩn QR'} · ${showPin ? 'Hiện PIN' : 'Ẩn PIN'} · Sắp xếp ${txSort === 'desc' ? 'Mới nhất' : 'Cũ nhất'}` },
        ],
        metadata: {
          method,
          verificationHash,
          balance: currentBalance,
          displayedTxCount: displayItems.length,
          totalTxCount: statement.length,
          txLimit,
          txSort,
          showQr,
          showPin,
        },
      });
    } catch {
      // ignore
    }
  };

  // Handle Download Image (Chụp từ captureCardRef kích thước chuẩn 590px đầy đủ)
  const handleDownloadImage = async () => {
    if (!captureCardRef.current) return;
    setIsGenerating(true);
    setErrorMsg(null);
    try {
      await ensureQrReady();
      await new Promise((r) => setTimeout(r, 200));
      const dataUrl = await toPng(captureCardRef.current, {
        cacheBust: false,
        skipFonts: true,
        pixelRatio: 2,
        backgroundColor: '#ffffff',
      });

      const safeName = debtor.name.replace(/[^a-zA-Z0-9à-ỹÀ-Ỹ]/g, '_');
      const link = document.createElement('a');
      link.download = `Bang_Ke_Giao_Dich_${safeName}.png`;
      link.href = dataUrl;
      link.click();
      logStatementExport('Tải ảnh PNG bảng kê');
      setCopiedStatus('downloaded');
      setTimeout(() => setCopiedStatus(null), 3000);
    } catch (err: any) {
      console.error('Lỗi tạo ảnh giao dịch:', err);
      const errDetail = err?.message || 'Không thể tạo file ảnh. Vui lòng thử lại.';
      setErrorMsg('Không thể tạo file ảnh. Vui lòng thử lại.');
      setTimeout(() => setErrorMsg(null), 5000);
      try {
        recordAuditLog({
          action: 'OPERATION_FAILED',
          actor: 'Chủ Sổ (Admin)',
          title: `Xuất ảnh bảng kê thất bại: ${debtor.name}`,
          description: `Không thể tạo/tải file ảnh PNG bảng kê cho "${debtor.name}": ${errDetail}`,
          debtorId: debtor.id,
          debtorName: debtor.name,
          metadata: {
            method: 'Tải ảnh PNG bảng kê',
            error: errDetail,
          },
        });
      } catch {
        // ignore
      }
    } finally {
      setIsGenerating(false);
    }
  };

  // Handle Copy to Clipboard (Directly pasteable into Zalo / Messenger)
  const handleCopyImage = async () => {
    if (!captureCardRef.current) return;
    setIsGenerating(true);
    try {
      await ensureQrReady();
      await new Promise((r) => setTimeout(r, 200));
      const blob = await toBlob(captureCardRef.current, {
        cacheBust: false,
        skipFonts: true,
        pixelRatio: 2,
        backgroundColor: '#ffffff',
      });

      if (!blob) {
        throw new Error('Không thể tạo blob ảnh');
      }

      if (navigator.clipboard && navigator.clipboard.write) {
        const item = new ClipboardItem({ 'image/png': blob });
        await navigator.clipboard.write([item]);
        logStatementExport('Sao chép ảnh bảng kê vào Clipboard');
        setCopiedStatus('copied');
        setTimeout(() => setCopiedStatus(null), 3000);
      } else {
        handleDownloadImage();
      }
    } catch (err: any) {
      console.warn('Lỗi chép ảnh vào clipboard:', err);
      handleDownloadImage();
    } finally {
      setIsGenerating(false);
    }
  };

  // Handle Web Share (Mobile)
  const handleShareMobile = async () => {
    if (!captureCardRef.current) return;
    setIsGenerating(true);
    try {
      await ensureQrReady();
      await new Promise((r) => setTimeout(r, 200));
      const blob = await toBlob(captureCardRef.current, {
        cacheBust: false,
        skipFonts: true,
        pixelRatio: 2,
        backgroundColor: '#ffffff',
      });

      if (blob && typeof navigator !== 'undefined' && 'canShare' in navigator) {
        const safeName = debtor.name.replace(/[^a-zA-Z0-9à-ỹÀ-Ỹ]/g, '_');
        const file = new File([blob], `Bang_ke_giao_dich_${safeName}.png`, { type: 'image/png' });
        if (navigator.canShare({ files: [file] })) {
          await navigator.share({
            files: [file],
            title: `Bảng kê giao dịch - ${debtor.name}`,
            text: `Gửi bạn ${debtor.name} bảng kê chi tiết các giao dịch công nợ.`,
          });
          logStatementExport('Chia sẻ ảnh bảng kê qua ứng dụng');
          return;
        }
      }
      handleDownloadImage();
    } catch (err: any) {
      console.warn('Lỗi chia sẻ file:', err);
      if (err?.name !== 'AbortError') {
        const errDetail = err?.message || 'Không thể chia sẻ ảnh bảng kê';
        setErrorMsg('Không thể chia sẻ ảnh. Vui lòng thử tải ảnh về máy.');
        setTimeout(() => setErrorMsg(null), 5000);
        try {
          recordAuditLog({
            action: 'OPERATION_FAILED',
            actor: 'Chủ Sổ (Admin)',
            title: `Chia sẻ ảnh bảng kê thất bại: ${debtor.name}`,
            description: `Lỗi khi chia sẻ ảnh bảng kê công nợ của "${debtor.name}": ${errDetail}`,
            debtorId: debtor.id,
            debtorName: debtor.name,
            metadata: {
              method: 'Chia sẻ ảnh bảng kê qua ứng dụng',
              error: errDetail,
            },
          });
        } catch {
          // ignore
        }
      }
    } finally {
      setIsGenerating(false);
    }
  };

  // Component render nội dung tờ bảng kê chi tiết
  const renderCardContent = () => (
    <div className="w-[590px] bg-white rounded-2xl border border-slate-300 overflow-hidden text-slate-800 font-sans p-5 space-y-4 relative shadow-sm">
      {/* Thanh viền trên trang nhã */}
      <div className="absolute top-0 left-0 right-0 h-2 bg-gradient-to-r from-blue-600 via-emerald-600 to-teal-600" />

      {/* Lớp vân chìm bảo vệ bản quyền & chống chỉnh sửa cắt ghép số tiền */}
      {showWatermark && (
        <div
          className="absolute inset-0 pointer-events-none select-none overflow-hidden z-0 opacity-[0.038] flex flex-wrap gap-x-10 gap-y-14 items-center justify-around -rotate-12 scale-110"
          style={{ userSelect: 'none' }}
          aria-hidden="true"
        >
          {Array.from({ length: 28 }).map((_, i) => (
            <div
              key={i}
              className="text-center font-black tracking-widest uppercase font-mono text-[10.5px] whitespace-nowrap text-slate-900"
            >
              {settings.appTitle || 'SỔ GHI NỢ'} · XÁC THỰC BẢN KÊ · {settings.ownerName || 'CHỦ SỔ'} · CHỐNG LÀM GIẢ
            </div>
          ))}
        </div>
      )}

      {/* Header phiếu */}
      <div className="flex items-start justify-between border-b border-slate-200 pb-3 pt-1">
        <div className="space-y-0.5">
          <div className="text-[10px] font-bold uppercase tracking-widest text-blue-700 flex items-center gap-1">
            <FileSpreadsheet className="w-3.5 h-3.5" />
            <span>BẢNG KÊ CHI TIẾT GIAO DỊCH &amp; ĐỐI SOÁT CÔNG NỢ</span>
          </div>
          <h1 className="text-xl font-black text-slate-900 tracking-tight">
            {settings.appTitle || 'SỔ GHI NỢ'}
          </h1>
          <div className="text-[11px] text-slate-500 font-medium">
            Ngày lập: {currentDateStr}
          </div>
        </div>

        <div className="text-right space-y-0.5">
          <span className="text-[10px] uppercase font-bold text-slate-400 block tracking-wider">
            Bên gửi (Chủ sổ)
          </span>
          <span className="text-sm font-bold text-slate-900 block">
            {settings.ownerName || 'Chủ Sổ'}
          </span>
          {settings.ownerPhone && (
            <span className="text-[11px] text-slate-500 block font-mono">
              SĐT: {settings.ownerPhone}
            </span>
          )}
        </div>
      </div>

      {/* Thông tin người nợ */}
      <div className="bg-slate-50 p-3 rounded-xl border border-slate-200 flex items-center justify-between">
        <div>
          <span className="text-[10px] uppercase font-bold text-slate-400 block tracking-wider">
            Người nợ
          </span>
          <div className="text-base font-black text-slate-900 mt-0.5">
            {debtor.name}
          </div>
        </div>
        {showPin && debtor.pin && (
          <div className="text-right">
            <span className="text-[10px] uppercase font-bold text-slate-400 block tracking-wider">
              Mã tra cứu trực tuyến
            </span>
            <span className="inline-block px-2.5 py-0.5 mt-0.5 bg-blue-100 text-blue-900 rounded-md font-mono font-bold text-xs border border-blue-200">
              {debtor.pin}
            </span>
          </div>
        )}
      </div>

      {/* Thanh tóm tắt tài chính 3 chỉ số */}
      <div className="grid grid-cols-3 gap-2.5 text-center">
        <div className="p-2.5 bg-rose-50/90 rounded-xl border border-rose-200">
          <span className="text-[10px] font-bold uppercase tracking-wider text-rose-700 block">
            Tổng Nợ (+)
          </span>
          <span className="text-sm font-black font-mono text-rose-800 mt-0.5 block">
            +{formatVND(totalDebt).replace(' VNĐ', '')}
          </span>
        </div>

        <div className="p-2.5 bg-emerald-50/90 rounded-xl border border-emerald-200">
          <span className="text-[10px] font-bold uppercase tracking-wider text-emerald-700 block">
            Đã Trả (-)
          </span>
          <span className="text-sm font-black font-mono text-emerald-800 mt-0.5 block">
            -{formatVND(totalPaid).replace(' VNĐ', '')}
          </span>
        </div>

        <div
          className={`p-2.5 rounded-xl border ${
            currentBalance > 0
              ? 'bg-rose-100/90 border-rose-300 text-rose-950'
              : currentBalance < 0
              ? 'bg-emerald-100/90 border-emerald-300 text-emerald-950'
              : 'bg-slate-100 border-slate-300 text-slate-800'
          }`}
        >
          <span className="text-[10px] font-bold uppercase tracking-wider block opacity-85">
            {currentBalance > 0
              ? 'Dư Nợ Còn Lại'
              : currentBalance < 0
              ? 'Bạn Đang Dư Tiền'
              : 'Đã Hết Nợ'}
          </span>
          <span className="text-sm font-black font-mono mt-0.5 block">
            {formatVND(Math.abs(currentBalance)).replace(' VNĐ', '')}
            <span className="text-[10px] font-normal ml-0.5">đ</span>
          </span>
        </div>
      </div>

      {/* BẢNG CHI TIẾT GIAO DỊCH */}
      <div className="space-y-1.5">
        <div className="text-[11px] font-bold uppercase tracking-wider text-slate-700 flex items-center justify-between">
          <span>
            CHI TIẾT CÁC GIAO DỊCH ({displayItems.length}/{statement.length})
          </span>
          <span className="text-[10px] text-slate-400 font-normal">
            Đơn vị tính: VNĐ
          </span>
        </div>

        <div className="border border-slate-300 rounded-xl overflow-hidden shadow-2xs">
          <table className="w-full text-xs text-left border-collapse">
            <thead>
              <tr className="bg-slate-100 text-slate-700 font-bold border-b border-slate-300 text-[11px]">
                <th className="py-2 px-2.5 w-8 text-center">#</th>
                <th className="py-2 px-2 w-22">Ngày</th>
                <th className="py-2 px-2.5">Nội dung giao dịch</th>
                <th className="py-2 px-2.5 text-right text-rose-700 whitespace-nowrap">
                  Ghi Nợ (+)
                </th>
                <th className="py-2 px-2.5 text-right text-emerald-700 whitespace-nowrap">
                  Đã Trả (-)
                </th>
                {showRunningBalance && (
                  <th className="py-2 px-2.5 text-right text-slate-800 whitespace-nowrap">
                    Dư Nợ
                  </th>
                )}
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-200">
              {displayItems.length === 0 ? (
                <tr>
                  <td
                    colSpan={showRunningBalance ? 6 : 5}
                    className="py-4 text-center text-slate-400 italic"
                  >
                    Chưa có giao dịch nào
                  </td>
                </tr>
              ) : (
                displayItems.map((item, index) => {
                  const tx = item.transaction;
                  const isAdd = tx.type === 'ADD';
                  const splitDetails = resolveSplitBillDetails(tx, debtor, undefined, undefined);
                  const displayTitle = splitDetails.isSplit
                    ? splitDetails.partyName
                    : tx.note || (isAdd ? 'Khoản nợ phát sinh' : 'Thanh toán nợ');
                  return (
                    <tr
                      key={tx.id}
                      className={index % 2 === 0 ? 'bg-white' : 'bg-slate-50/75'}
                    >
                      <td className="py-2 px-2.5 text-center text-slate-400 font-mono text-[11px]">
                        {index + 1}
                      </td>
                      <td className="py-2 px-2 text-slate-600 font-mono text-[11px] whitespace-nowrap">
                        {tx.date || tx.createdAt?.slice(0, 10)}
                      </td>
                      <td className="py-2 px-2.5">
                        <div className="font-semibold text-slate-800 break-words leading-tight">
                          {displayTitle}
                        </div>
                        {tx.category === 'PARTY_SPLIT' && (
                          <div className="mt-0.5 space-y-0.5">
                            <div className="flex flex-wrap items-center gap-1">
                              <span className="inline-block text-[9px] font-bold px-1.5 py-0.2 rounded bg-amber-100 text-amber-900 border border-amber-200">
                                Ăn chia nhóm
                              </span>
                              {tx.partyTotalAmount && (
                                <span className="text-[9.5px] font-extrabold text-amber-900">
                                  Tổng bill: {formatVND(tx.partyTotalAmount)}
                                </span>
                              )}
                              {tx.billImage && (
                                <span className="inline-block text-[9px] font-semibold px-1 py-0.2 rounded bg-emerald-50 text-emerald-800 border border-emerald-200">
                                  🧾 Có hóa đơn
                                </span>
                              )}
                            </div>
                            {Boolean(tx.partyParticipants?.length) && (() => {
                              const cleanParticipants = (tx.partyParticipants || []).filter((n) => !/^Bạn\s*\d+$/i.test(n.trim()));
                              const totalCount = tx.partyTotalPeople || tx.partyParticipants?.length || 0;
                              const extraCount = Math.max(0, totalCount - cleanParticipants.length);
                              return (
                                <div className="text-[8.5px] text-slate-500 leading-tight">
                                  Gồm {totalCount > 0 ? `${totalCount} người: ` : ''}
                                  {cleanParticipants.join(', ')}
                                  {extraCount > 0 ? ` và ${extraCount} người khác` : ''}
                                </div>
                              );
                            })()}
                          </div>
                        )}
                        {tx.category !== 'PARTY_SPLIT' && tx.billImage && (
                          <div className="mt-0.5">
                            <span className="inline-block text-[9px] font-semibold px-1.5 py-0.2 rounded bg-emerald-50 text-emerald-800 border border-emerald-200">
                              🧾 Có hóa đơn đính kèm
                            </span>
                          </div>
                        )}
                        {tx.category === 'PAYMENT_SETTLED' && (
                          <span className="inline-block text-[9px] font-bold px-1.5 py-0.2 rounded bg-emerald-100 text-emerald-800 mt-0.5">
                            Đã thanh toán
                          </span>
                        )}
                      </td>
                      <td className="py-2 px-2.5 text-right font-mono font-bold text-rose-700 whitespace-nowrap">
                        {isAdd ? `+${formatVND(tx.amount).replace(' VNĐ', '')}` : '-'}
                      </td>
                      <td className="py-2 px-2.5 text-right font-mono font-bold text-emerald-700 whitespace-nowrap">
                        {!isAdd ? `-${formatVND(tx.amount).replace(' VNĐ', '')}` : '-'}
                      </td>
                      {showRunningBalance && (
                        <td className="py-2 px-2.5 text-right font-mono font-semibold text-slate-800 whitespace-nowrap">
                          {formatVND(item.runningBalance).replace(' VNĐ', '')}
                        </td>
                      )}
                    </tr>
                  );
                })
              )}
            </tbody>
            <tfoot>
              <tr className="bg-slate-100/90 font-black border-t-2 border-slate-300 text-slate-900 text-xs">
                <td colSpan={3} className="py-2.5 px-2.5 text-right uppercase tracking-wide">
                  Tổng cộng:
                </td>
                <td className="py-2.5 px-2.5 text-right font-mono text-rose-700 whitespace-nowrap">
                  +{formatVND(totalDebt).replace(' VNĐ', '')}
                </td>
                <td className="py-2.5 px-2.5 text-right font-mono text-emerald-700 whitespace-nowrap">
                  -{formatVND(totalPaid).replace(' VNĐ', '')}
                </td>
                {showRunningBalance && (
                  <td className="py-2.5 px-2.5 text-right font-mono text-slate-950 whitespace-nowrap">
                    {formatVND(currentBalance).replace(' VNĐ', '')}
                  </td>
                )}
              </tr>
            </tfoot>
          </table>
        </div>
      </div>

      {/* Lời nhắn gửi kèm */}
      {noteMessage && (
        <div className="p-2.5 bg-amber-50/90 border border-amber-200/80 rounded-xl text-xs text-amber-950 leading-relaxed italic flex items-start gap-1.5">
          <MessageSquare className="w-3.5 h-3.5 text-amber-700 shrink-0 mt-0.5" />
          <span>"{noteMessage}"</span>
        </div>
      )}

      {/* Thông tin chuyển khoản VietQR */}
      {showQr && settings.accountNumber && (
        <div className="p-3 bg-slate-50 rounded-2xl border border-slate-200 space-y-2">
          <div className="text-[11px] font-bold uppercase tracking-wider text-slate-800 flex items-center gap-1.5">
            <CreditCard className="w-3.5 h-3.5 text-blue-600" />
            <span>THÔNG TIN THANH TOÁN CHUYỂN KHOẢN</span>
          </div>

          <div className="flex items-center gap-3.5">
            {(qrBase64 || qrUrl) && (
              <div className="w-24 h-24 bg-white p-1 rounded-xl border border-slate-300 shadow-2xs shrink-0 flex items-center justify-center overflow-hidden">
                <img
                  src={qrBase64 || (qrUrl ? `/api/proxy-vietqr?url=${encodeURIComponent(qrUrl)}` : '')}
                  alt="VietQR"
                  crossOrigin="anonymous"
                  className="w-full h-full object-contain rounded-lg"
                  onError={async (e) => {
                    if (qrUrl) {
                      try {
                        const fallbackUrl = await QRCode.toDataURL(qrUrl, {
                          errorCorrectionLevel: 'M',
                          width: 360,
                          margin: 1,
                          color: { dark: '#0f172a', light: '#ffffff' },
                        });
                        setQrBase64(fallbackUrl);
                        (e.target as HTMLImageElement).src = fallbackUrl;
                      } catch {
                        // ignore
                      }
                    }
                  }}
                />
              </div>
            )}

            <div className="text-xs space-y-1 min-w-0 flex-1">
              {settings.bankId && (
                <div className="text-slate-600 truncate">
                  Ngân hàng: <strong className="text-slate-900">{settings.bankId.toUpperCase()}</strong>
                </div>
              )}
              <div>
                <span className="text-slate-600">Số tài khoản: </span>
                <strong className="text-slate-900 font-mono text-sm block sm:inline">
                  {settings.accountNumber}
                </strong>
              </div>
              {settings.accountName && (
                <div className="text-slate-600 truncate">
                  Chủ TK: <strong className="text-slate-900">{settings.accountName.toUpperCase()}</strong>
                </div>
              )}
            </div>
          </div>
        </div>
      )}

      {/* Dấu mộc xác thực điện tử chống chỉnh sửa & bản quyền */}
      {showWatermark && (
        <div className="p-3 bg-gradient-to-r from-emerald-50/90 via-teal-50/70 to-slate-50 border border-emerald-200/90 rounded-2xl flex items-center justify-between gap-3 shadow-2xs relative z-10">
          <div className="flex items-center gap-2.5 min-w-0">
            <div className="w-10 h-10 rounded-xl bg-gradient-to-br from-emerald-600 to-teal-600 text-white flex items-center justify-center shadow-xs shrink-0 ring-2 ring-emerald-500/20">
              <ShieldCheck className="w-6 h-6 stroke-[2.2]" />
            </div>
            <div className="min-w-0">
              <div className="flex items-center gap-2 flex-wrap">
                <span className="text-[10px] font-black uppercase tracking-wider text-emerald-950 flex items-center gap-1">
                  <span>CHỨNG THỰC BẢN KÊ CHÍNH THỨC</span>
                </span>
                <span className="text-[9px] font-mono font-extrabold text-emerald-800 bg-white px-2 py-0.5 rounded-md border border-emerald-300 shadow-2xs">
                  MÃ: #XN-{(debtor.id || 'DEBT').slice(0, 5).toUpperCase()}-{verificationHash}
                </span>
              </div>
              <p className="text-[9.5px] text-slate-600 leading-tight mt-0.5">
                Trích xuất từ sổ nợ của <strong>{settings.ownerName || 'Chủ Sổ'}</strong> · Thời điểm:{' '}
                <strong className="text-slate-800">{currentDateStr}</strong>
              </p>
            </div>
          </div>

          <div className="text-right shrink-0 border-l border-emerald-200/70 pl-3">
            <div className="text-[9px] font-black uppercase text-emerald-800 tracking-wider">
              BẢO CHỨNG
            </div>
            <div className="text-[8.5px] text-slate-400 font-mono mt-0.5">
              CHỐNG LÀM GIẢ
            </div>
          </div>
        </div>
      )}

      {/* Chân trang xác thực */}
      <div className="border-t border-slate-200 pt-2 text-center text-[10px] text-slate-400 space-y-0.5 relative z-10">
        <div>
          Tra cứu trực tuyến chi tiết mọi lúc tại đường link cá nhân đã được cung cấp
        </div>
        <div className="font-semibold text-slate-600 flex items-center justify-center gap-1">
          <ShieldCheck className="w-3 h-3 text-emerald-600" />
          <span>Bản kê trích xuất tự động · Mọi hành vi tự ý chỉnh sửa số liệu đều không có giá trị đối soát</span>
        </div>
      </div>
    </div>
  );

  return typeof document !== 'undefined'
    ? createPortal(
        <motion.div
          id="share-debtor-image-modal-backdrop"
          initial={{ opacity: 0 }}
          animate={{ opacity: 1 }}
          exit={{ opacity: 0 }}
          transition={{ duration: 0.18 }}
          className="fixed inset-0 z-[110] flex items-center justify-center p-2 sm:p-4 overflow-hidden overscroll-none pointer-events-none"
        >
          <div
            aria-hidden="true"
            data-modal-scrim="true"
            onClick={onClose}
            className="absolute inset-0 bg-slate-900/35 backdrop-blur-xs touch-none pointer-events-auto"
          />
          {/* KHUNG CAPTURE CHUẨN XUẤT ẢNH: Kích thước 590px, nằm trong DOM hợp lệ nhưng vô hình để xuất ảnh nét 100% */}
          <div
            style={{
              position: 'absolute',
              top: 0,
              left: 0,
              width: '590px',
              opacity: 0,
              pointerEvents: 'none',
              zIndex: -10,
            }}
          >
            <div ref={captureCardRef}>
              {renderCardContent()}
            </div>
          </div>

          {/* MODAL GIAO DIỆN CHÍNH */}
          <motion.div
            initial={{ opacity: 0, scale: 0.95, y: 12 }}
            animate={{ opacity: 1, scale: 1, y: 0 }}
            exit={{ opacity: 0, scale: 0.95, y: 12 }}
            transition={{ duration: 0.22, ease: [0.16, 1, 0.3, 1] }}
            onClick={(e) => e.stopPropagation()}
            className="relative z-10 pointer-events-auto bg-white rounded-3xl shadow-2xl border border-slate-200 w-full max-w-2xl overflow-hidden my-auto flex flex-col max-h-[96vh] h-[92vh] sm:h-auto"
          >
            {/* Header Modal Gọn Gàng - Sáng & Tinh tế */}
            <div className="px-4 py-3 bg-slate-50 text-slate-900 flex items-center justify-between shrink-0 border-b border-slate-200 touch-none">
          <div className="flex items-center gap-2.5 min-w-0">
            <div className="w-8 h-8 rounded-xl bg-emerald-100 border border-emerald-200 text-emerald-700 flex items-center justify-center shrink-0">
              <FileSpreadsheet className="w-4 h-4" />
            </div>
            <div className="min-w-0">
              <h2 className="text-sm font-bold text-slate-900 truncate">
                Xuất Ảnh Bảng Kê - {debtor.name}
              </h2>
              <p className="text-[11px] text-slate-500 truncate">
                Đầy đủ chi tiết các giao dịch &amp; mã QR thanh toán
              </p>
            </div>
          </div>

          <div className="flex items-center gap-1.5 shrink-0">
            {/* Nút phóng to / thu nhỏ vừa màn hình */}
            <button
              type="button"
              onClick={() => setViewMode(viewMode === 'fit' ? 'actual' : 'fit')}
              className="inline-flex items-center gap-1 px-2.5 py-1.5 bg-white hover:bg-slate-100 text-slate-700 border border-slate-200 shadow-2xs rounded-xl text-xs font-medium transition-colors cursor-pointer"
              title={viewMode === 'fit' ? 'Xem kích thước thật 100%' : 'Thu nhỏ vừa màn hình'}
            >
              {viewMode === 'fit' ? (
                <>
                  <Maximize2 className="w-3.5 h-3.5 text-blue-600" />
                  <span className="hidden sm:inline">Phóng to</span>
                </>
              ) : (
                <>
                  <Minimize2 className="w-3.5 h-3.5 text-emerald-600" />
                  <span className="hidden sm:inline">Vừa màn hình</span>
                </>
              )}
            </button>

            {/* Nút bật/tắt menu tùy chỉnh */}
            <button
              type="button"
              onClick={() => setShowOptions(!showOptions)}
              className={`inline-flex items-center gap-1 px-2.5 py-1.5 rounded-xl text-xs font-medium border shadow-2xs transition-colors cursor-pointer ${
                showOptions
                  ? 'bg-blue-50 text-blue-700 border-blue-200'
                  : 'bg-white hover:bg-slate-100 text-slate-700 border-slate-200'
              }`}
              title="Tùy chỉnh nội dung hiển thị"
            >
              <SlidersHorizontal className="w-3.5 h-3.5" />
              <span className="hidden sm:inline">Tùy chọn</span>
              {showOptions ? <ChevronUp className="w-3 h-3" /> : <ChevronDown className="w-3 h-3" />}
            </button>

            {/* Nút đóng modal */}
            <button
              type="button"
              onClick={onClose}
              className="p-1.5 text-slate-400 hover:text-slate-700 hover:bg-slate-200/70 rounded-xl transition-colors cursor-pointer ml-1"
            >
              <X className="w-5 h-5" />
            </button>
          </div>
        </div>

        {/* Thanh Tùy Chọn Nội Dung (Có thể mở rộng / thu gọn) */}
        {showOptions && (
          <div className="p-3 bg-slate-50 border-b border-slate-200 text-xs space-y-2.5 shrink-0 animate-in slide-in-from-top-1 duration-150">
            <div className="flex flex-wrap items-center gap-3 justify-between">
              {/* Phạm vi giao dịch */}
              <div className="flex items-center gap-2 flex-wrap">
                <span className="font-semibold text-slate-700">Phạm vi:</span>
                <div className="flex items-center bg-white border border-slate-200 rounded-lg p-0.5 shadow-2xs">
                  <button
                    type="button"
                    onClick={() => setTxLimit('all')}
                    className={`px-2 py-1 rounded text-xs font-semibold cursor-pointer transition-colors ${
                      txLimit === 'all' ? 'bg-emerald-600 text-white font-bold' : 'text-slate-600 hover:text-slate-900'
                    }`}
                  >
                    Tất cả ({statement.length})
                  </button>
                  {statement.length > 10 && (
                    <button
                      type="button"
                      onClick={() => setTxLimit('10')}
                      className={`px-2 py-1 rounded text-xs font-semibold cursor-pointer transition-colors ${
                        txLimit === '10' ? 'bg-emerald-600 text-white font-bold' : 'text-slate-600 hover:text-slate-900'
                      }`}
                    >
                      10 gần nhất
                    </button>
                  )}
                  {statement.length > 5 && (
                    <button
                      type="button"
                      onClick={() => setTxLimit('5')}
                      className={`px-2 py-1 rounded text-xs font-semibold cursor-pointer transition-colors ${
                        txLimit === '5' ? 'bg-emerald-600 text-white font-bold' : 'text-slate-600 hover:text-slate-900'
                      }`}
                    >
                      5 gần nhất
                    </button>
                  )}
                </div>

                <div className="flex items-center bg-white border border-slate-200 rounded-lg p-0.5 shadow-2xs">
                  <button
                    type="button"
                    onClick={() => setTxSort('asc')}
                    className={`px-2 py-1 rounded text-xs font-semibold cursor-pointer transition-colors flex items-center gap-1 ${
                      txSort === 'asc' ? 'bg-emerald-600 text-white font-bold' : 'text-slate-600 hover:text-slate-900'
                    }`}
                    title="Cũ trước mới sau"
                  >
                    <ArrowUpNarrowWide className="w-3 h-3" />
                    <span>Cũ → Mới</span>
                  </button>
                  <button
                    type="button"
                    onClick={() => setTxSort('desc')}
                    className={`px-2 py-1 rounded text-xs font-semibold cursor-pointer transition-colors flex items-center gap-1 ${
                      txSort === 'desc' ? 'bg-emerald-600 text-white font-bold' : 'text-slate-600 hover:text-slate-900'
                    }`}
                    title="Mới nhất lên đầu"
                  >
                    <ArrowDownWideNarrow className="w-3 h-3" />
                    <span>Mới → Cũ</span>
                  </button>
                </div>
              </div>

              {/* Bật tắt các mục */}
              <div className="flex items-center gap-3 flex-wrap font-medium text-slate-600">
                <label className="flex items-center gap-1 cursor-pointer select-none">
                  <input
                    type="checkbox"
                    checked={showRunningBalance}
                    onChange={(e) => setShowRunningBalance(e.target.checked)}
                    className="rounded text-emerald-600 focus:ring-emerald-500 w-3.5 h-3.5"
                  />
                  <span>Cột dư nợ</span>
                </label>
                <label className="flex items-center gap-1 cursor-pointer select-none">
                  <input
                    type="checkbox"
                    checked={showQr}
                    onChange={(e) => setShowQr(e.target.checked)}
                    className="rounded text-emerald-600 focus:ring-emerald-500 w-3.5 h-3.5"
                  />
                  <span>Mã VietQR</span>
                </label>
                <label className="flex items-center gap-1 cursor-pointer select-none">
                  <input
                    type="checkbox"
                    checked={showPin}
                    onChange={(e) => setShowPin(e.target.checked)}
                    className="rounded text-emerald-600 focus:ring-emerald-500 w-3.5 h-3.5"
                  />
                  <span>Mã tra cứu</span>
                </label>
                <label className="flex items-center gap-1 cursor-pointer select-none text-emerald-800 font-bold">
                  <input
                    type="checkbox"
                    checked={showWatermark}
                    onChange={(e) => setShowWatermark(e.target.checked)}
                    className="rounded text-emerald-600 focus:ring-emerald-500 w-3.5 h-3.5"
                  />
                  <span>Dấu mộc &amp; Chống sửa</span>
                </label>
              </div>
            </div>

            {/* Ô chỉnh sửa lời nhắn */}
            <div className="flex items-center gap-2 pt-1 border-t border-slate-200/80">
              <span className="text-slate-500 whitespace-nowrap font-medium text-[11px]">Lời nhắn:</span>
              <input
                type="text"
                value={noteMessage}
                onChange={(e) => setNoteMessage(e.target.value)}
                placeholder="Nhập lời nhắn gửi kèm..."
                className="flex-1 text-xs px-2.5 py-1 bg-white border border-slate-200 rounded-lg text-slate-800 focus:outline-none focus:ring-1 focus:ring-emerald-500"
              />
            </div>
          </div>
        )}

        {/* Thanh chỉ báo chế độ xem */}
        <div className="px-3 py-1 bg-slate-100/90 border-b border-slate-200 text-[11px] text-slate-500 flex items-center justify-between shrink-0">
          <span>
            {viewMode === 'fit'
              ? 'Đang xem chế độ vừa màn hình (Ảnh xuất ra luôn sắc nét 100%)'
              : 'Đang xem kích thước thật 100% (Cuộn để xem hết)'}
          </span>
          <button
            type="button"
            onClick={() => setViewMode(viewMode === 'fit' ? 'actual' : 'fit')}
            className="text-blue-600 hover:text-blue-700 font-semibold cursor-pointer"
          >
            {viewMode === 'fit' ? 'Xem 100%' : 'Thu vừa màn hình'}
          </button>
        </div>

        {/* VÙNG XEM TRƯỚC (PREVIEW CONTAINER) - Tối ưu hiển thị trọn vẹn */}
        <div
          ref={previewContainerRef}
          className="flex-1 overflow-y-auto overflow-x-auto overscroll-contain p-3 bg-slate-200/60 flex flex-col items-center justify-start"
        >
          {viewMode === 'fit' && scaleFactor < 0.99 ? (
            // Chế độ Fit: Scale theo tỷ lệ để nhìn thấy trọn vẹn bề ngang không bị cắt, tự đo chiều cao chuẩn
            <div
              style={{
                width: `${590 * scaleFactor}px`,
                height: cardHeight > 0 ? `${Math.ceil(cardHeight * scaleFactor) + 16}px` : 'auto',
                overflow: 'visible',
              }}
              className="transition-all duration-200 my-2 shrink-0"
            >
              <div
                ref={(el) => {
                  if (el && el.offsetHeight > 0 && Math.abs(el.offsetHeight - cardHeight) > 2) {
                    setCardHeight(el.offsetHeight);
                  }
                }}
                style={{
                  transform: `scale(${scaleFactor})`,
                  transformOrigin: 'top left',
                  width: '590px',
                }}
              >
                {renderCardContent()}
              </div>
            </div>
          ) : (
            // Chế độ Actual: Kích thước 100% cuộn mượt mà
            <div className="w-full flex justify-center py-2 shrink-0">
              {renderCardContent()}
            </div>
          )}
        </div>

        {/* Footer Action Buttons */}
        <div className="p-3.5 sm:p-4 bg-white text-slate-900 flex flex-col sm:flex-row items-center justify-between gap-3 shrink-0 border-t border-slate-200 shadow-xs">
          <div className="text-xs text-slate-500 w-full sm:w-auto text-center sm:text-left">
            {errorMsg ? (
              <span className="text-rose-600 font-bold flex items-center justify-center sm:justify-start gap-1">
                {errorMsg}
              </span>
            ) : copiedStatus === 'copied' ? (
              <span className="text-emerald-700 font-bold flex items-center justify-center sm:justify-start gap-1">
                <Check className="w-4 h-4 text-emerald-600" />
                Đã sao chép ảnh! Bạn có thể dán (Ctrl+V) ngay vào Zalo / Messenger.
              </span>
            ) : copiedStatus === 'downloaded' ? (
              <span className="text-emerald-700 font-bold flex items-center justify-center sm:justify-start gap-1">
                <Check className="w-4 h-4 text-emerald-600" />
                Đã tải ảnh về máy thành công!
              </span>
            ) : (
              <span className="text-[11px] sm:text-xs">
                Nhấn <strong className="text-emerald-700 font-bold">Sao Chép</strong> để Dán (Ctrl+V) ngay vào Zalo hoặc tải ảnh về máy
              </span>
            )}
          </div>

          <div className="flex items-center gap-2 w-full sm:w-auto justify-end">
            {/* Sao chép ảnh */}
            <button
              type="button"
              onClick={handleCopyImage}
              disabled={isGenerating}
              className="flex-1 sm:flex-none inline-flex items-center justify-center gap-1.5 px-4 py-2.5 bg-emerald-600 hover:bg-emerald-700 active:bg-emerald-800 text-white rounded-xl text-xs font-bold transition-all shadow-xs cursor-pointer disabled:opacity-50 whitespace-nowrap"
              title="Sao chép ảnh để dán (Ctrl+V) vào Zalo / Messenger"
            >
              <Copy className="w-4 h-4" />
              <span>{isGenerating ? 'Đang tạo...' : 'Sao Chép Ảnh'}</span>
            </button>

            {/* Tải về */}
            <button
              type="button"
              onClick={handleDownloadImage}
              disabled={isGenerating}
              className="flex-1 sm:flex-none inline-flex items-center justify-center gap-1.5 px-4 py-2.5 bg-slate-100 hover:bg-slate-200 active:bg-slate-300 text-slate-700 font-bold rounded-xl text-xs border border-slate-200 transition-colors cursor-pointer disabled:opacity-50 whitespace-nowrap"
              title="Tải tệp ảnh PNG về điện thoại / máy tính"
            >
              <Download className="w-4 h-4" />
              <span>Tải Về</span>
            </button>

            {/* Nút share di động */}
            {typeof navigator !== 'undefined' && 'canShare' in navigator && (
              <button
                type="button"
                onClick={handleShareMobile}
                disabled={isGenerating}
                className="inline-flex sm:hidden items-center justify-center p-2.5 bg-slate-100 hover:bg-slate-200 text-slate-700 rounded-xl text-xs font-semibold border border-slate-200 cursor-pointer"
                title="Gửi trực tiếp qua Zalo/ứng dụng khác"
              >
                <Share2 className="w-4 h-4" />
              </button>
            )}
          </div>
        </div>
      </motion.div>
    </motion.div>,
    document.body
  )
: null;
};
