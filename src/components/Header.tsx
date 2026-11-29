import React, { useState } from 'react';
import { motion, AnimatePresence } from 'motion/react';
import {
  Wallet,
  Settings,
  LogOut,
  Copy,
  Check,
  User,
  LayoutDashboard,
  ArrowLeft,
  ClipboardList,
} from 'lucide-react';
import { AppSettings, Debtor } from '../types';
import { PWAInstallButton } from './PWAInstallButton';
import { triggerHaptic } from '../utils/haptic';
import { getAppBaseUrl } from '../utils/textTemplate';
import { recordAuditLog } from '../utils/storage';

interface HeaderProps {
  currentView: 'OWNER' | 'GUEST' | 'SETTINGS' | 'LOGS';
  isOwnerAuthenticated: boolean;
  isOwnerDataReady?: boolean;
  onViewChange: (view: 'OWNER' | 'GUEST' | 'SETTINGS' | 'LOGS') => void;
  onOwnerLogout: () => void;
  settings: AppSettings;
  activeGuestDebtor?: Debtor | null;
  onGuestLogout?: () => void;
}

export const Header: React.FC<HeaderProps> = ({
  currentView,
  isOwnerAuthenticated,
  isOwnerDataReady = true,
  onViewChange,
  onOwnerLogout,
  settings,
  activeGuestDebtor,
  onGuestLogout,
}) => {
  const [copiedLink, setCopiedLink] = useState(false);

  const copyGuestLink = () => {
    triggerHaptic('success');
    const url = getAppBaseUrl();
    navigator.clipboard.writeText(url);
    setCopiedLink(true);
    setTimeout(() => setCopiedLink(false), 2000);
    const actor = isOwnerAuthenticated
      ? `Chủ Sổ (${settings.ownerName || 'Admin'})`
      : activeGuestDebtor
      ? `Khách: ${activeGuestDebtor.name}`
      : 'Người dùng';
    recordAuditLog({
      action: 'SHARE_REMINDER',
      actor,
      title: 'Sao chép đường dẫn tra cứu sổ nợ',
      description: `${actor} đã sao chép đường link truy cập sổ nợ (${url}) từ thanh tiêu đề.`,
      debtorId: activeGuestDebtor?.id,
      debtorName: activeGuestDebtor?.name,
      beforeState: 'Đang mở ứng dụng',
      afterState: `Đã sao chép link: ${url}`,
      changes: [{ fieldLabel: 'Đường dẫn đã chép', before: '-', after: url }],
      metadata: {
        targetUrl: url,
        ...(activeGuestDebtor?.pin ? { pin: activeGuestDebtor.pin } : {}),
      },
    });
  };

  return (
    <header className="shrink-0 z-30 bg-white/80 backdrop-blur-xl border-b border-slate-200/60 text-slate-800 shadow-[0_1px_2px_rgba(0,0,0,0.02)] transition-all pt-[env(safe-area-inset-top,0px)]">
      <div className="max-w-6xl mx-auto px-3 sm:px-6">
        <div className="h-14 sm:h-16 flex items-center justify-between gap-2 sm:gap-4">
          
          {/* LEFT: Branding (Tên ứng dụng & Biểu tượng) */}
          <div className="flex items-center gap-2.5 sm:gap-3 min-w-0">
            <div
              onClick={() => {
                if (isOwnerAuthenticated) {
                  triggerHaptic('selection');
                  onViewChange('OWNER');
                }
              }}
              className="flex items-center gap-2.5 sm:gap-3 cursor-pointer min-w-0 group select-none"
              title={isOwnerAuthenticated ? 'Về trang quản lý' : settings.appTitle || 'OK Sổ Ghi Nợ'}
            >
              {/* App Icon */}
              <div className="w-9 h-9 sm:w-10 sm:h-10 rounded-xl bg-gradient-to-tr from-emerald-600 via-teal-600 to-emerald-500 flex items-center justify-center text-white shadow-xs shadow-emerald-500/20 ring-1 ring-emerald-500/20 group-hover:scale-105 active:scale-95 transition-all shrink-0">
                <Wallet className="w-5 h-5 text-white stroke-[2.2]" />
              </div>

              {/* Title & Subtitle */}
              <div className="min-w-0">
                <h1 className="font-bold text-base sm:text-lg text-slate-900 tracking-tight truncate group-hover:text-emerald-700 transition-colors leading-tight">
                  {settings.appTitle || 'AE Cây Khế'}
                </h1>
                <p className="text-[11px] text-slate-500 truncate max-w-[180px] sm:max-w-sm lg:max-w-md mt-0.5 leading-none">
                  {isOwnerAuthenticated
                    ? currentView === 'SETTINGS'
                      ? 'Cài đặt hệ thống'
                      : currentView === 'LOGS'
                      ? 'Nhật ký kiểm vết'
                      : `Chủ sổ · ${settings.ownerName}`
                    : activeGuestDebtor
                    ? `Sao kê · ${activeGuestDebtor.name}`
                    : 'Ghi chép & tra cứu sao kê'}
                </p>
              </div>
            </div>
          </div>

          {/* RIGHT: Navigation & Action Controls */}
          <div className="flex items-center gap-1.5 sm:gap-2 shrink-0">
            {/* PWA Install Button */}
            <PWAInstallButton variant="header" />
            
            {/* Copy Link Button */}
            <button
              type="button"
              onClick={copyGuestLink}
              title="Sao chép đường dẫn tra cứu"
              className={`h-9 px-2.5 sm:px-3 rounded-xl text-xs font-semibold transition-all border shadow-2xs cursor-pointer flex items-center justify-center gap-1.5 active:scale-95 shrink-0 whitespace-nowrap ${
                copiedLink
                  ? 'bg-emerald-50 text-emerald-700 border-emerald-200'
                  : 'bg-slate-100 hover:bg-slate-200/80 active:bg-slate-300 text-slate-700 border-slate-200/80'
              } ${activeGuestDebtor ? 'hidden sm:inline-flex' : 'inline-flex'}`}
            >
              <AnimatePresence mode="wait" initial={false}>
                {copiedLink ? (
                  <motion.span
                    key="copied"
                    initial={{ opacity: 0, scale: 0.7 }}
                    animate={{ opacity: 1, scale: 1 }}
                    exit={{ opacity: 0, scale: 0.7 }}
                    transition={{ duration: 0.14 }}
                    className="inline-flex items-center gap-1.5"
                  >
                    <Check className="w-4 h-4 text-emerald-600 shrink-0" />
                    <span className="hidden sm:inline">Đã sao chép</span>
                  </motion.span>
                ) : (
                  <motion.span
                    key="copy"
                    initial={{ opacity: 0, scale: 0.7 }}
                    animate={{ opacity: 1, scale: 1 }}
                    exit={{ opacity: 0, scale: 0.7 }}
                    transition={{ duration: 0.14 }}
                    className="inline-flex items-center gap-1.5"
                  >
                    <Copy className="w-4 h-4 text-slate-600 shrink-0" />
                    <span className="hidden sm:inline">Sao chép</span>
                  </motion.span>
                )}
              </AnimatePresence>
            </button>

            {/* OWNER MODE: Desktop-only Switcher & Logout (Mobile uses BottomNavBar) */}
            {isOwnerAuthenticated && (
              <>
                {isOwnerDataReady && (
                <div className="hidden sm:flex items-center bg-slate-100/90 p-1 rounded-xl border border-slate-200/80 shrink-0">
                  {[
                    {
                      id: 'OWNER' as const,
                      domId: 'nav-owner-mode-btn',
                      label: 'Tổng quan',
                      title: 'Trang quản lý',
                      icon: LayoutDashboard,
                      withHaptic: false,
                    },
                    {
                      id: 'LOGS' as const,
                      domId: 'nav-logs-mode-btn',
                      label: 'Nhật ký',
                      title: 'Nhật ký thao tác & Kiểm vết',
                      icon: ClipboardList,
                      withHaptic: true,
                    },
                    {
                      id: 'SETTINGS' as const,
                      domId: 'nav-settings-mode-btn',
                      label: 'Cài Đặt',
                      title: 'Cài đặt hệ thống',
                      icon: Settings,
                      withHaptic: false,
                    },
                  ].map((navItem) => {
                    const Icon = navItem.icon;
                    const isActive = currentView === navItem.id;
                    return (
                      <button
                        key={navItem.id}
                        type="button"
                        id={navItem.domId}
                        onClick={() => {
                          if (navItem.withHaptic) triggerHaptic('selection');
                          onViewChange(navItem.id);
                        }}
                        title={navItem.title}
                        aria-label={navItem.label}
                        className={`relative flex items-center justify-center gap-1.5 px-3.5 py-1.5 rounded-lg text-xs font-semibold transition-colors cursor-pointer whitespace-nowrap shrink-0 ${
                          isActive ? 'text-slate-900' : 'text-slate-600 hover:text-slate-900'
                        }`}
                      >
                        {isActive && (
                          <motion.span
                            layoutId="desktop-header-nav-pill"
                            transition={{ type: 'spring', stiffness: 520, damping: 38 }}
                            className="absolute inset-0 rounded-lg bg-white shadow-2xs border border-slate-200/60"
                          />
                        )}
                        <span className="relative z-10 flex items-center gap-1.5">
                          <Icon
                            className={`w-4 h-4 shrink-0 transition-colors ${
                              isActive ? 'text-emerald-600' : 'text-slate-500'
                            }`}
                          />
                          <span>{navItem.label}</span>
                        </span>
                      </button>
                    );
                  })}
                </div>
                )}

                {/* Owner Logout Button (Desktop only; Mobile uses BottomNavBar) */}
                <button
                  type="button"
                  onClick={onOwnerLogout}
                  title="Đăng xuất quản lý"
                  aria-label="Đăng xuất"
                  className="hidden sm:flex h-9 px-3 rounded-xl bg-slate-100/80 hover:bg-rose-50 text-slate-600 hover:text-rose-600 active:bg-rose-100 border border-slate-200/80 hover:border-rose-200 transition-all items-center justify-center gap-1.5 text-xs font-semibold cursor-pointer shadow-2xs active:scale-95 shrink-0 whitespace-nowrap"
                >
                  <LogOut className="w-4 h-4 text-inherit shrink-0" />
                  <span>Đăng xuất</span>
                </button>
              </>
            )}

            {/* DEBTOR STATEMENT MODE: Active Debtor chip & Exit */}
            {!isOwnerAuthenticated && activeGuestDebtor && (
              <div className="flex items-center gap-1.5 sm:gap-2">
                <div className="inline-flex items-center gap-1.5 px-2.5 py-1.5 bg-emerald-50 border border-emerald-200/90 rounded-xl text-xs font-bold text-emerald-800 max-w-[120px] sm:max-w-[180px] truncate shadow-2xs">
                  <User className="w-3.5 h-3.5 text-emerald-600 shrink-0" />
                  <span className="truncate">{activeGuestDebtor.name}</span>
                </div>

                {onGuestLogout && (
                  <button
                    type="button"
                    onClick={onGuestLogout}
                    className="h-9 px-2.5 sm:px-3 bg-slate-100 hover:bg-slate-200 active:bg-slate-300 text-slate-700 rounded-xl text-xs font-semibold border border-slate-200 transition-all cursor-pointer shadow-2xs shrink-0 flex items-center justify-center gap-1.5"
                    title="Thoát tra cứu sao kê cá nhân"
                    aria-label="Thoát"
                  >
                    <ArrowLeft className="w-4 h-4 text-slate-500 shrink-0" />
                    <span className="hidden sm:inline">Thoát</span>
                  </button>
                )}
              </div>
            )}

          </div>
        </div>
      </div>
    </header>
  );
};
