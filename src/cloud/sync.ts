import type { AppState } from '../types';
import { normalizeAppState, type StorageLike } from '../storage/state';

/**
 * Cloud Sync client — Cloudflare D1 (free plan), issue #1.
 *
 * The whole AppState (progres FSRS, sesi harian `dailyStudy`, aktivitas,
 * setelan, kartu/deck kustom) is synced as one JSON document keyed by a
 * user-owned sync code (`syncId`). There is no account/login: whoever holds
 * the code can read/write that row, so treat the code like a password and
 * only share it with your own devices.
 *
 * Privacy: AppState never contains the ElevenLabs API key — that key lives
 * in its own dedicated localStorage key (see src/speech/elevenlabs.ts) and
 * is never sent to the cloud. Sync is opt-in (default OFF); with sync off,
 * everything stays in localStorage exactly as before.
 *
 * Conflict rule: last-write-wins by `updatedAt` (ISO timestamp). The client
 * only replaces local state with cloud state when the cloud copy is newer
 * than the last synced timestamp recorded locally.
 */

export const SYNC_ID_KEY = 'pagikata_sync_id_v1';
export const SYNC_ENABLED_KEY = 'pagikata_sync_enabled_v1';
export const SYNC_META_KEY = 'pagikata_sync_meta_v1';
export const MAX_SYNC_BODY_BYTES = 1_048_576; // 1 MiB, mirrors the Worker limit
export const SYNC_ID_PATTERN = /^[A-Za-z0-9_-]{8,64}$/;

export function isValidSyncId(value: unknown): value is string {
  return typeof value === 'string' && SYNC_ID_PATTERN.test(value);
}

export interface SyncMeta {
  syncId: string;
  updatedAt: string;
}

export interface SyncStatus {
  provider: string;
  configured: boolean;
  freePlan: boolean;
}

export interface SyncStateResult {
  syncId: string;
  state: AppState;
  updatedAt: string;
}

export interface SyncPushResult {
  syncId: string;
  updatedAt: string;
}

export class SyncError extends Error {
  readonly code: string;
  readonly status: number;

  constructor(code: string, message: string, status = 0) {
    super(message);
    this.name = 'SyncError';
    this.code = code;
    this.status = status;
  }
}

type FetchImpl = typeof fetch;

function getBrowserStorage(): StorageLike | null {
  try {
    if (typeof window !== 'undefined' && window.localStorage) {
      return window.localStorage;
    }
  } catch {
    return null;
  }
  return null;
}

function generateSyncId(): string {
  try {
    if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
      return crypto.randomUUID();
    }
  } catch {
    // fall through to the manual fallback below
  }
  const bytes = new Uint8Array(16);
  if (typeof crypto !== 'undefined' && typeof crypto.getRandomValues === 'function') {
    crypto.getRandomValues(bytes);
  } else {
    for (let i = 0; i < bytes.length; i += 1) {
      bytes[i] = Math.floor(Math.random() * 256);
    }
  }
  return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
}

export function getOrCreateSyncId(storage: StorageLike | null = getBrowserStorage()): string {
  if (storage) {
    try {
      const existing = storage.getItem(SYNC_ID_KEY);
      if (isValidSyncId(existing)) return existing;
    } catch {
      // storage unreadable — fall through and return a fresh in-memory id
    }
  }
  const fresh = generateSyncId();
  if (storage) {
    try {
      storage.setItem(SYNC_ID_KEY, fresh);
    } catch {
      // storage unwritable — the caller still gets a usable id for this session
    }
  }
  return fresh;
}

export function setSyncId(syncId: string, storage: StorageLike | null = getBrowserStorage()): boolean {
  if (!isValidSyncId(syncId)) return false;
  if (storage) {
    try {
      storage.setItem(SYNC_ID_KEY, syncId);
      storage.removeItem(SYNC_META_KEY);
    } catch {
      return false;
    }
  }
  return true;
}

export function isSyncEnabled(storage: StorageLike | null = getBrowserStorage()): boolean {
  if (!storage) return false;
  try {
    return storage.getItem(SYNC_ENABLED_KEY) === '1';
  } catch {
    return false;
  }
}

export function setSyncEnabled(enabled: boolean, storage: StorageLike | null = getBrowserStorage()): void {
  if (!storage) return;
  try {
    storage.setItem(SYNC_ENABLED_KEY, enabled ? '1' : '0');
  } catch {
    // ignore — sync simply stays off for this session
  }
}

export function getSyncMeta(storage: StorageLike | null = getBrowserStorage()): SyncMeta | null {
  if (!storage) return null;
  try {
    const raw = storage.getItem(SYNC_META_KEY);
    if (!raw) return null;
    const parsed: unknown = JSON.parse(raw);
    if (
      typeof parsed === 'object' &&
      parsed !== null &&
      isValidSyncId((parsed as Record<string, unknown>).syncId) &&
      typeof (parsed as Record<string, unknown>).updatedAt === 'string' &&
      !Number.isNaN(Date.parse((parsed as Record<string, unknown>).updatedAt as string))
    ) {
      return parsed as SyncMeta;
    }
    return null;
  } catch {
    return null;
  }
}

export function setSyncMeta(meta: SyncMeta, storage: StorageLike | null = getBrowserStorage()): void {
  if (!storage) return;
  try {
    storage.setItem(SYNC_META_KEY, JSON.stringify(meta));
  } catch {
    // ignore
  }
}

/** True when `candidate` is strictly newer than `base` (ISO timestamps). */
export function isNewerThan(candidate: string, base: string | null | undefined): boolean {
  if (!base) return true;
  const a = Date.parse(candidate);
  const b = Date.parse(base);
  if (Number.isNaN(a)) return false;
  if (Number.isNaN(b)) return true;
  return a > b;
}

async function parseJsonResponse(res: Response): Promise<Record<string, unknown>> {
  try {
    const parsed: unknown = await res.json();
    return typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : {};
  } catch {
    return {};
  }
}

function toSyncError(res: Response, payload: Record<string, unknown>, fallback: string): SyncError {
  const code = typeof payload.code === 'string' ? payload.code : 'sync_error';
  const message = typeof payload.error === 'string' ? payload.error : fallback;
  return new SyncError(code, message, res.status);
}

export async function getSyncStatus(fetchImpl: FetchImpl = globalThis.fetch): Promise<SyncStatus> {
  const res = await fetchImpl('/api/sync/status');
  const payload = await parseJsonResponse(res);
  if (!res.ok) throw toSyncError(res, payload, 'Gagal memeriksa status sinkronisasi.');
  return {
    provider: typeof payload.provider === 'string' ? payload.provider : 'cloudflare-d1',
    configured: payload.configured === true,
    freePlan: payload.freePlan === true,
  };
}

export async function fetchSyncState(
  syncId: string,
  fetchImpl: FetchImpl = globalThis.fetch
): Promise<SyncStateResult | null> {
  if (!isValidSyncId(syncId)) {
    throw new SyncError('invalid_sync_id', 'Kode sinkronisasi tidak valid.', 400);
  }
  const res = await fetchImpl(`/api/sync/state?syncId=${encodeURIComponent(syncId)}`);
  if (res.status === 404) return null;
  const payload = await parseJsonResponse(res);
  if (!res.ok) throw toSyncError(res, payload, 'Gagal mengambil data dari cloud.');
  if (typeof payload.updatedAt !== 'string' || payload.state === undefined) {
    throw new SyncError('invalid_response', 'Respons sinkronisasi dari server tidak valid.', 502);
  }
  return {
    syncId,
    state: normalizeAppState(payload.state),
    updatedAt: payload.updatedAt,
  };
}

export async function pushSyncState(
  syncId: string,
  state: AppState,
  fetchImpl: FetchImpl = globalThis.fetch,
  updatedAt: string = new Date().toISOString()
): Promise<SyncPushResult> {
  if (!isValidSyncId(syncId)) {
    throw new SyncError('invalid_sync_id', 'Kode sinkronisasi tidak valid.', 400);
  }
  const body = JSON.stringify({ syncId, state, updatedAt });
  if (new TextEncoder().encode(body).length > MAX_SYNC_BODY_BYTES) {
    throw new SyncError(
      'payload_too_large',
      'Data sinkronisasi terlalu besar (maksimal 1 MB).',
      413
    );
  }
  const res = await fetchImpl('/api/sync/state', {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body,
  });
  const payload = await parseJsonResponse(res);
  if (!res.ok) throw toSyncError(res, payload, 'Gagal menyimpan data ke cloud.');
  return {
    syncId,
    updatedAt: typeof payload.updatedAt === 'string' ? payload.updatedAt : updatedAt,
  };
}
