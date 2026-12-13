import { registerSW } from 'virtual:pwa-register';
import { getStoredOwnerToken } from './api';

export const PWA_UPDATE_READY_EVENT = 'pwa-update-ready';

const AUTO_RELOAD_GUARD_KEY = 'pwa_last_auto_reload_at';
const AUTO_RELOAD_COOLDOWN_MS = 10_000;
const UPDATE_CHECK_THROTTLE_MS = 15_000;
const UPDATE_POLL_INTERVAL_MS = 60_000;

let initialized = false;
let swRegistration: ServiceWorkerRegistration | undefined;
let updateSWFn: ((reloadPage?: boolean) => Promise<void>) | undefined;
let hadController = false;
let isReloading = false;
let pendingUpdate = false;
let activeSession = false;
let lastUpdateCheckAt = 0;
let listenersAttached = false;
let updatePollTimer: ReturnType<typeof setInterval> | null = null;

function isSessionProtected(): boolean {
  return activeSession || Boolean(getStoredOwnerToken());
}

function safeReload(force = false): void {
  if (typeof window === 'undefined' || isReloading) return;

  if (!force) {
    try {
      const lastReloadAt = Number(window.sessionStorage.getItem(AUTO_RELOAD_GUARD_KEY) || '0');
      if (lastReloadAt && Date.now() - lastReloadAt < AUTO_RELOAD_COOLDOWN_MS) {
        pendingUpdate = true;
        window.dispatchEvent(new CustomEvent(PWA_UPDATE_READY_EVENT));
        return;
      }
      window.sessionStorage.setItem(AUTO_RELOAD_GUARD_KEY, String(Date.now()));
    } catch {
      // ignore sessionStorage restrictions
    }
  }

  isReloading = true;
  pendingUpdate = false;
  window.location.reload();
}

function handleNewControllerOrReady(): void {
  if (!isSessionProtected()) {
    safeReload(false);
    return;
  }
  pendingUpdate = true;
  if (typeof window !== 'undefined') {
    window.dispatchEvent(new CustomEvent(PWA_UPDATE_READY_EVENT));
  }
}

export function hasPendingPwaUpdate(): boolean {
  return pendingUpdate;
}

export async function applyPwaUpdate(force = true): Promise<void> {
  if (typeof window === 'undefined') return;

  if (swRegistration?.waiting && updateSWFn) {
    try {
      await updateSWFn(true);
    } catch {
      // fallback reload below
    }
    setTimeout(() => {
      safeReload(force);
    }, 1200);
    return;
  }

  safeReload(force);
}

export function setPwaSessionActive(active: boolean): void {
  activeSession = active;
  if (!active && !getStoredOwnerToken() && pendingUpdate) {
    void applyPwaUpdate(false);
  }
}

export async function checkForPwaUpdate(force = false): Promise<void> {
  if (typeof window === 'undefined' || !swRegistration) return;
  if (typeof navigator !== 'undefined' && navigator.onLine === false) return;

  const now = Date.now();
  if (!force && now - lastUpdateCheckAt < UPDATE_CHECK_THROTTLE_MS) return;
  lastUpdateCheckAt = now;

  try {
    await swRegistration.update();
  } catch {
    // Ignore transient network errors when checking for SW updates
  }

  if (swRegistration.waiting) {
    if (!isSessionProtected() && updateSWFn) {
      try {
        await updateSWFn(true);
      } catch {
        // ignore
      }
    } else {
      handleNewControllerOrReady();
    }
  }
}

function attachUpdateCheckListeners(): void {
  if (listenersAttached || typeof window === 'undefined' || typeof document === 'undefined') return;
  listenersAttached = true;

  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') {
      void checkForPwaUpdate(false);
    }
  });

  window.addEventListener('focus', () => {
    void checkForPwaUpdate(false);
  });

  window.addEventListener('online', () => {
    void checkForPwaUpdate(true);
  });

  updatePollTimer = setInterval(() => {
    if (document.visibilityState === 'visible') {
      void checkForPwaUpdate(false);
    }
  }, UPDATE_POLL_INTERVAL_MS);
}

export function initPwaAutoUpdate(): void {
  if (initialized || typeof window === 'undefined' || !('serviceWorker' in navigator)) return;
  initialized = true;

  hadController = Boolean(navigator.serviceWorker.controller);

  navigator.serviceWorker.addEventListener('controllerchange', () => {
    if (!hadController) {
      hadController = true;
      return;
    }
    handleNewControllerOrReady();
  });

  updateSWFn = registerSW({
    immediate: true,
    onNeedRefresh() {
      if (!isSessionProtected()) {
        if (updateSWFn) {
          void updateSWFn(true).catch(() => safeReload(false));
        }
        setTimeout(() => {
          safeReload(false);
        }, 1500);
      } else {
        handleNewControllerOrReady();
      }
    },
    onRegisteredSW(_swUrl, registration) {
      swRegistration = registration;
      if (!registration) return;

      if (registration.waiting) {
        if (!isSessionProtected() && updateSWFn) {
          void updateSWFn(true).catch(() => {});
        } else {
          handleNewControllerOrReady();
        }
      }

      registration.addEventListener('updatefound', () => {
        const installing = registration.installing;
        if (!installing) return;

        installing.addEventListener('statechange', () => {
          if (installing.state === 'installed' && navigator.serviceWorker.controller) {
            setTimeout(() => {
              if (registration.waiting) {
                if (!isSessionProtected() && updateSWFn) {
                  void updateSWFn(true).catch(() => {});
                } else {
                  handleNewControllerOrReady();
                }
              }
            }, 400);
          }
        });
      });

      attachUpdateCheckListeners();
      void checkForPwaUpdate(true);
    },
    onRegisterError() {
      // Service worker unavailable (e.g. restricted browser context)
    },
  });
}

export function cleanupPwaUpdatePolling(): void {
  if (updatePollTimer) {
    clearInterval(updatePollTimer);
    updatePollTimer = null;
  }
}
