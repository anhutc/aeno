export type SyncScope =
  | 'all'
  | 'debtors'
  | 'transactions'
  | 'parties'
  | 'settings'
  | 'logs';

export interface SyncSignalEvent {
  revision: number;
  scope: SyncScope;
  debtorId?: string;
  at: string;
  source: 'sse' | 'broadcast' | 'storage' | 'poll';
}

export interface RealtimeConnectionStatus {
  sseConnected: boolean;
  lastRevision: number;
  lastEventAt: string | null;
  lastScope: SyncScope | null;
}

const CHANNEL_NAME = 'aeno-realtime-sync';
const STORAGE_SIGNAL_KEY = 'aeno_sync_signal_v1';

const listeners = new Set<(event: SyncSignalEvent) => void>();
const statusListeners = new Set<(status: RealtimeConnectionStatus) => void>();

let eventSource: EventSource | null = null;
let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
let broadcastChannel: BroadcastChannel | null = null;
let storageBound = false;
let initialized = false;
let lastSeenRevision = 0;

let currentStatus: RealtimeConnectionStatus = {
  sseConnected: false,
  lastRevision: 0,
  lastEventAt: null,
  lastScope: null,
};

function notifyStatusListeners() {
  const snapshot = { ...currentStatus };
  statusListeners.forEach((cb) => {
    try {
      cb(snapshot);
    } catch {
      // ignore listener errors
    }
  });
}

function emitSyncEvent(event: SyncSignalEvent) {
  if (event.revision > lastSeenRevision) {
    lastSeenRevision = event.revision;
  }
  currentStatus = {
    ...currentStatus,
    lastRevision: Math.max(currentStatus.lastRevision, event.revision),
    lastEventAt: event.at || new Date().toISOString(),
    lastScope: event.scope,
  };
  notifyStatusListeners();

  listeners.forEach((cb) => {
    try {
      cb(event);
    } catch {
      // ignore listener errors
    }
  });
}

function connectEventSource() {
  if (typeof window === 'undefined' || typeof EventSource === 'undefined') return;
  if (eventSource && eventSource.readyState !== EventSource.CLOSED) return;

  try {
    const es = new EventSource('/api/sync/events');
    eventSource = es;

    es.onopen = () => {
      currentStatus = { ...currentStatus, sseConnected: true };
      notifyStatusListeners();
    };

    es.addEventListener('ready', (msg: MessageEvent) => {
      currentStatus = { ...currentStatus, sseConnected: true };
      try {
        const parsed = JSON.parse(msg.data || '{}');
        const rev = Number(parsed?.revision || 0);
        if (rev > lastSeenRevision) {
          const prev = lastSeenRevision;
          lastSeenRevision = rev;
          currentStatus = {
            ...currentStatus,
            lastRevision: rev,
            lastEventAt: parsed?.at || currentStatus.lastEventAt,
          };
          // If server restarted/advanced while disconnected, notify subscribers to sync
          if (prev > 0) {
            emitSyncEvent({
              revision: rev,
              scope: 'all',
              at: parsed?.at || new Date().toISOString(),
              source: 'sse',
            });
          } else {
            notifyStatusListeners();
          }
          return;
        }
      } catch {
        // ignore parse errors
      }
      notifyStatusListeners();
    });

    es.addEventListener('sync', (msg: MessageEvent) => {
      try {
        const parsed = JSON.parse(msg.data || '{}');
        const rev = Number(parsed?.revision || Date.now());
        emitSyncEvent({
          revision: rev,
          scope: (parsed?.scope || 'all') as SyncScope,
          debtorId: parsed?.debtorId,
          at: parsed?.at || new Date().toISOString(),
          source: 'sse',
        });
      } catch {
        emitSyncEvent({
          revision: Date.now(),
          scope: 'all',
          at: new Date().toISOString(),
          source: 'sse',
        });
      }
    });

    es.onerror = () => {
      currentStatus = { ...currentStatus, sseConnected: false };
      notifyStatusListeners();
      try {
        es.close();
      } catch {
        // ignore
      }
      if (eventSource === es) {
        eventSource = null;
      }
      if (reconnectTimer) clearTimeout(reconnectTimer);
      reconnectTimer = setTimeout(() => {
        reconnectTimer = null;
        if (listeners.size > 0 && typeof document !== 'undefined' && document.visibilityState !== 'hidden') {
          connectEventSource();
        }
      }, 3000);
    };
  } catch {
    currentStatus = { ...currentStatus, sseConnected: false };
    notifyStatusListeners();
  }
}

function ensureInitialized() {
  if (initialized || typeof window === 'undefined') return;
  initialized = true;

  if (typeof BroadcastChannel !== 'undefined') {
    try {
      broadcastChannel = new BroadcastChannel(CHANNEL_NAME);
      broadcastChannel.onmessage = (ev) => {
        const data = ev?.data;
        if (data && data.scope) {
          emitSyncEvent({
            revision: Number(data.revision || Date.now()),
            scope: data.scope as SyncScope,
            debtorId: data.debtorId,
            at: data.at || new Date().toISOString(),
            source: 'broadcast',
          });
        }
      };
    } catch {
      broadcastChannel = null;
    }
  }

  if (!storageBound) {
    storageBound = true;
    window.addEventListener('storage', (e) => {
      if (e.key === STORAGE_SIGNAL_KEY && e.newValue) {
        try {
          const data = JSON.parse(e.newValue);
          if (data && data.scope) {
            emitSyncEvent({
              revision: Number(data.revision || Date.now()),
              scope: data.scope as SyncScope,
              debtorId: data.debtorId,
              at: data.at || new Date().toISOString(),
              source: 'storage',
            });
          }
        } catch {
          // ignore
        }
      }
    });

    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'visible' && listeners.size > 0) {
        connectEventSource();
      }
    });
  }

  connectEventSource();
}

export function subscribeRealtimeSync(callback: (event: SyncSignalEvent) => void): () => void {
  ensureInitialized();
  listeners.add(callback);
  connectEventSource();
  return () => {
    listeners.delete(callback);
  };
}

export function subscribeRealtimeStatus(callback: (status: RealtimeConnectionStatus) => void): () => void {
  ensureInitialized();
  statusListeners.add(callback);
  callback({ ...currentStatus });
  return () => {
    statusListeners.delete(callback);
  };
}

export function getRealtimeSyncStatus(): RealtimeConnectionStatus {
  return { ...currentStatus };
}

export function publishLocalSyncSignal(scope: SyncScope = 'all', debtorId?: string): void {
  if (typeof window === 'undefined') return;
  ensureInitialized();
  const payload = {
    revision: Date.now(),
    scope,
    ...(debtorId ? { debtorId } : {}),
    at: new Date().toISOString(),
  };

  if (broadcastChannel) {
    try {
      broadcastChannel.postMessage(payload);
    } catch {
      // ignore
    }
  }

  try {
    window.localStorage?.setItem(STORAGE_SIGNAL_KEY, JSON.stringify(payload));
  } catch {
    // ignore storage quota/private mode errors
  }
}

export async function checkServerSyncRevision(checkRemote = false): Promise<{
  changed: boolean;
  revision: number;
  scope: SyncScope;
  at: string | null;
}> {
  try {
    const res = await fetch(checkRemote ? '/api/sync/version?remote=1' : '/api/sync/version', {
      cache: 'no-store',
    });
    if (!res.ok) {
      return { changed: false, revision: lastSeenRevision, scope: 'all', at: null };
    }
    const data = await res.json().catch(() => null);
    const rev = Number(data?.revision || 0);
    const scope = (data?.scope || 'all') as SyncScope;
    const at = typeof data?.at === 'string' ? data.at : null;
    if (rev > 0 && lastSeenRevision > 0 && rev > lastSeenRevision) {
      lastSeenRevision = rev;
      currentStatus = {
        ...currentStatus,
        lastRevision: rev,
        lastEventAt: at || new Date().toISOString(),
        lastScope: scope,
      };
      notifyStatusListeners();
      return { changed: true, revision: rev, scope, at };
    }
    if (rev > lastSeenRevision) {
      lastSeenRevision = rev;
      currentStatus = { ...currentStatus, lastRevision: rev };
      notifyStatusListeners();
    }
    return { changed: false, revision: rev, scope, at };
  } catch {
    return { changed: false, revision: lastSeenRevision, scope: 'all', at: null };
  }
}
