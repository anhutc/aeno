import { useEffect } from 'react';

let activeModalLockCount = 0;
let savedMainOverflowY: string | null = null;
let savedHtmlOverflow: string | null = null;
let savedBodyOverflow: string | null = null;
let savedBodyOverscroll: string | null = null;
let focusResetTimer: number | null = null;

function resetViewportOffset() {
  if (typeof window === 'undefined') return;
  if (window.scrollY !== 0 || window.scrollX !== 0) {
    window.scrollTo(0, 0);
  }
  if (document.documentElement.scrollTop !== 0) {
    document.documentElement.scrollTop = 0;
  }
  if (document.body.scrollTop !== 0) {
    document.body.scrollTop = 0;
  }
}

function handleFocusOut() {
  if (focusResetTimer !== null) {
    window.clearTimeout(focusResetTimer);
  }
  focusResetTimer = window.setTimeout(() => {
    focusResetTimer = null;
    const activeTag = document.activeElement?.tagName;
    if (activeTag !== 'INPUT' && activeTag !== 'TEXTAREA' && activeTag !== 'SELECT') {
      resetViewportOffset();
    }
  }, 80);
}

function handleVisualViewportResize() {
  const activeTag = document.activeElement?.tagName;
  if (activeTag !== 'INPUT' && activeTag !== 'TEXTAREA' && activeTag !== 'SELECT') {
    resetViewportOffset();
  }
}

/**
 * Locks background app scrolling (`#main-scroll-container`, `html`, `body`)
 * while any modal is open and prevents iOS Safari / PWA keyboard scroll drift.
 */
export function useModalScrollLock(isOpen: boolean): void {
  useEffect(() => {
    if (!isOpen || typeof document === 'undefined') return;

    activeModalLockCount += 1;

    if (activeModalLockCount === 1) {
      const mainScroll = document.getElementById('main-scroll-container');
      if (mainScroll) {
        savedMainOverflowY = mainScroll.style.overflowY;
        mainScroll.style.overflowY = 'hidden';
      }

      savedHtmlOverflow = document.documentElement.style.overflow;
      savedBodyOverflow = document.body.style.overflow;
      savedBodyOverscroll = document.body.style.overscrollBehavior;

      document.documentElement.style.overflow = 'hidden';
      document.body.style.overflow = 'hidden';
      document.body.style.overscrollBehavior = 'none';

      window.addEventListener('focusout', handleFocusOut, true);
      window.visualViewport?.addEventListener('resize', handleVisualViewportResize);
      resetViewportOffset();
    }

    return () => {
      activeModalLockCount = Math.max(0, activeModalLockCount - 1);

      if (activeModalLockCount === 0) {
        if (focusResetTimer !== null) {
          window.clearTimeout(focusResetTimer);
          focusResetTimer = null;
        }

        window.removeEventListener('focusout', handleFocusOut, true);
        window.visualViewport?.removeEventListener('resize', handleVisualViewportResize);

        const mainScroll = document.getElementById('main-scroll-container');
        if (mainScroll) {
          mainScroll.style.overflowY = savedMainOverflowY ?? '';
        }

        document.documentElement.style.overflow = savedHtmlOverflow ?? '';
        document.body.style.overflow = savedBodyOverflow ?? '';
        document.body.style.overscrollBehavior = savedBodyOverscroll ?? '';

        savedMainOverflowY = null;
        savedHtmlOverflow = null;
        savedBodyOverflow = null;
        savedBodyOverscroll = null;

        resetViewportOffset();
      }
    };
  }, [isOpen]);
}
