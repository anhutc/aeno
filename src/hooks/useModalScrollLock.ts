import { useEffect } from 'react';

let activeModalLockCount = 0;

interface SavedElementStyles {
  overflow: string;
  overflowY: string;
  overflowX: string;
  overscrollBehavior: string;
  touchAction: string;
}

let savedMainStyles: SavedElementStyles | null = null;
let savedStartupStyles: SavedElementStyles | null = null;
let savedHtmlOverflow: string | null = null;
let savedHtmlOverscroll: string | null = null;
let savedBodyOverflow: string | null = null;
let savedBodyOverscroll: string | null = null;
let focusResetTimer: number | null = null;

let lastTouchY = 0;
let lastTouchX = 0;

const SCROLL_CONTAINER_IDS = ['main-scroll-container', 'startup-scroll-container'] as const;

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

function isScrollableOverflow(value: string): boolean {
  return value === 'auto' || value === 'scroll' || value === 'overlay';
}

function canConsumeScrollDelta(target: HTMLElement | null, deltaX: number, deltaY: number): boolean {
  let el: HTMLElement | null = target;

  while (el) {
    if (
      el === document.body ||
      el === document.documentElement ||
      el.id === 'main-scroll-container' ||
      el.id === 'startup-scroll-container'
    ) {
      return false;
    }

    if (
      (el instanceof HTMLInputElement && el.type === 'range') ||
      el.hasAttribute('data-allow-touch')
    ) {
      return true;
    }

    const style = window.getComputedStyle(el);
    const canScrollY =
      isScrollableOverflow(style.overflowY) && el.scrollHeight > el.clientHeight + 1;
    const canScrollX =
      isScrollableOverflow(style.overflowX) && el.scrollWidth > el.clientWidth + 1;

    if (canScrollY) {
      if (deltaY > 0 && el.scrollTop > 0) return true;
      if (deltaY < 0 && el.scrollTop + el.clientHeight < el.scrollHeight - 1) return true;
    }

    if (canScrollX) {
      if (deltaX > 0 && el.scrollLeft > 0) return true;
      if (deltaX < 0 && el.scrollLeft + el.clientWidth < el.scrollWidth - 1) return true;
    }

    el = el.parentElement;
  }

  return false;
}

function getTargetElement(target: EventTarget | null): HTMLElement | null {
  let node: Node | null = target instanceof Node ? target : null;
  while (node) {
    if (node instanceof HTMLElement) return node;
    node = node.parentNode;
  }
  return null;
}

function handleTouchStart(e: TouchEvent) {
  if (e.touches.length === 1) {
    lastTouchY = e.touches[0].clientY;
    lastTouchX = e.touches[0].clientX;
  }
}

function handleTouchMove(e: TouchEvent) {
  if (e.touches.length > 1) return;

  const touch = e.touches[0];
  const deltaY = touch.clientY - lastTouchY;
  const deltaX = touch.clientX - lastTouchX;
  lastTouchY = touch.clientY;
  lastTouchX = touch.clientX;

  if (deltaY === 0 && deltaX === 0) return;

  const target = getTargetElement(e.target);
  if (!canConsumeScrollDelta(target, deltaX, deltaY)) {
    if (e.cancelable) {
      e.preventDefault();
    }
  }
}

function handleWheel(e: WheelEvent) {
  const target = getTargetElement(e.target);
  // Wheel deltaY > 0 scrolls down (equivalent to upward finger drag deltaY < 0)
  const fingerDeltaX = -e.deltaX;
  const fingerDeltaY = -e.deltaY;

  if (fingerDeltaX === 0 && fingerDeltaY === 0) return;

  if (!canConsumeScrollDelta(target, fingerDeltaX, fingerDeltaY)) {
    if (e.cancelable) {
      e.preventDefault();
    }
  }
}

function lockContainer(id: (typeof SCROLL_CONTAINER_IDS)[number]): SavedElementStyles | null {
  const el = document.getElementById(id);
  if (!el) return null;

  const saved: SavedElementStyles = {
    overflow: el.style.overflow,
    overflowY: el.style.overflowY,
    overflowX: el.style.overflowX,
    overscrollBehavior: el.style.overscrollBehavior,
    touchAction: el.style.touchAction,
  };

  el.style.overflow = 'hidden';
  el.style.overflowY = 'hidden';
  el.style.overflowX = 'hidden';
  el.style.overscrollBehavior = 'none';
  el.style.touchAction = 'none';

  return saved;
}

function restoreContainer(id: (typeof SCROLL_CONTAINER_IDS)[number], saved: SavedElementStyles | null) {
  const el = document.getElementById(id);
  if (!el) return;

  el.style.overflow = saved?.overflow ?? '';
  el.style.overflowY = saved?.overflowY ?? '';
  el.style.overflowX = saved?.overflowX ?? '';
  el.style.overscrollBehavior = saved?.overscrollBehavior ?? '';
  el.style.touchAction = saved?.touchAction ?? '';
}

/**
 * Locks background app scrolling (`#main-scroll-container`, `#startup-scroll-container`, `html`, `body`)
 * and blocks iOS Safari / Android PWA touch-scroll chaining while any modal is open.
 */
export function useModalScrollLock(isOpen: boolean): void {
  useEffect(() => {
    if (!isOpen || typeof document === 'undefined') return;

    activeModalLockCount += 1;

    if (activeModalLockCount === 1) {
      savedMainStyles = lockContainer('main-scroll-container');
      savedStartupStyles = lockContainer('startup-scroll-container');

      savedHtmlOverflow = document.documentElement.style.overflow;
      savedHtmlOverscroll = document.documentElement.style.overscrollBehavior;
      savedBodyOverflow = document.body.style.overflow;
      savedBodyOverscroll = document.body.style.overscrollBehavior;

      document.documentElement.style.overflow = 'hidden';
      document.documentElement.style.overscrollBehavior = 'none';
      document.body.style.overflow = 'hidden';
      document.body.style.overscrollBehavior = 'none';

      document.addEventListener('touchstart', handleTouchStart, { passive: true, capture: true });
      document.addEventListener('touchmove', handleTouchMove, { passive: false, capture: true });
      document.addEventListener('wheel', handleWheel, { passive: false, capture: true });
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

        document.removeEventListener('touchstart', handleTouchStart, true);
        document.removeEventListener('touchmove', handleTouchMove, true);
        document.removeEventListener('wheel', handleWheel, true);
        window.removeEventListener('focusout', handleFocusOut, true);
        window.visualViewport?.removeEventListener('resize', handleVisualViewportResize);

        restoreContainer('main-scroll-container', savedMainStyles);
        restoreContainer('startup-scroll-container', savedStartupStyles);

        document.documentElement.style.overflow = savedHtmlOverflow ?? '';
        document.documentElement.style.overscrollBehavior = savedHtmlOverscroll ?? '';
        document.body.style.overflow = savedBodyOverflow ?? '';
        document.body.style.overscrollBehavior = savedBodyOverscroll ?? '';

        savedMainStyles = null;
        savedStartupStyles = null;
        savedHtmlOverflow = null;
        savedHtmlOverscroll = null;
        savedBodyOverflow = null;
        savedBodyOverscroll = null;

        resetViewportOffset();
      }
    };
  }, [isOpen]);
}
