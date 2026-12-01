import { describe, expect, it, vi } from 'vitest';
import {
  fetchSyncState,
  getOrCreateSyncId,
  getSyncMeta,
  getSyncStatus,
  isNewerThan,
  isSyncEnabled,
  isValidSyncId,
  pushSyncState,
  setSyncEnabled,
  setSyncId,
  setSyncMeta,
  SyncError,
  SYNC_ENABLED_KEY,
  SYNC_ID_KEY,
  SYNC_META_KEY,
} from './sync';
import { createInitialAppState, type StorageLike } from '../storage/state';

function memoryStorage(initial: Record<string, string> = {}): StorageLike {
  const map = new Map(Object.entries(initial));
  return {
    getItem: (key) => map.get(key) ?? null,
    setItem: (key, value) => {
      map.set(key, value);
    },
    removeItem: (key) => {
      map.delete(key);
    },
  };
}

function jsonResponse(status: number, payload: unknown): Response {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

describe('Cloud Sync client (src/cloud/sync.ts)', () => {
  describe('syncId handling', () => {
    it('accepts UUIDs and rejects short / unsafe ids', () => {
      expect(isValidSyncId('550e8400-e29b-41d4-a716-446655440000')).toBe(true);
      expect(isValidSyncId('abc12345')).toBe(true);
      expect(isValidSyncId('short')).toBe(false);
      expect(isValidSyncId('bad id!')).toBe(false);
      expect(isValidSyncId('')).toBe(false);
      expect(isValidSyncId(undefined)).toBe(false);
    });

    it('getOrCreateSyncId persists and reuses the same id', () => {
      const storage = memoryStorage();
      const first = getOrCreateSyncId(storage);
      expect(isValidSyncId(first)).toBe(true);
      expect(getOrCreateSyncId(storage)).toBe(first);
      expect(storage.getItem(SYNC_ID_KEY)).toBe(first);
    });

    it('setSyncId rejects invalid ids and clears the sync meta on change', () => {
      const storage = memoryStorage({
        [SYNC_ID_KEY]: '550e8400-e29b-41d4-a716-446655440000',
        [SYNC_META_KEY]: JSON.stringify({
          syncId: '550e8400-e29b-41d4-a716-446655440000',
          updatedAt: '2026-12-01T04:00:00.000Z',
        }),
      });
      expect(setSyncId('no', storage)).toBe(false);
      expect(storage.getItem(SYNC_ID_KEY)).toBe('550e8400-e29b-41d4-a716-446655440000');
      expect(setSyncId('123e4567-e89b-12d3-a456-426614174000', storage)).toBe(true);
      expect(storage.getItem(SYNC_ID_KEY)).toBe('123e4567-e89b-12d3-a456-426614174000');
      expect(storage.getItem(SYNC_META_KEY)).toBeNull();
    });
  });

  describe('enabled flag and meta', () => {
    it('sync is OFF by default (opt-in) and can be toggled', () => {
      const storage = memoryStorage();
      expect(isSyncEnabled(storage)).toBe(false);
      setSyncEnabled(true, storage);
      expect(isSyncEnabled(storage)).toBe(true);
      expect(storage.getItem(SYNC_ENABLED_KEY)).toBe('1');
      setSyncEnabled(false, storage);
      expect(isSyncEnabled(storage)).toBe(false);
    });

    it('getSyncMeta returns null for missing or corrupt meta', () => {
      expect(getSyncMeta(memoryStorage())).toBeNull();
      expect(getSyncMeta(memoryStorage({ [SYNC_META_KEY]: 'not json' }))).toBeNull();
      expect(
        getSyncMeta(memoryStorage({ [SYNC_META_KEY]: JSON.stringify({ syncId: 'x', updatedAt: 'nope' }) }))
      ).toBeNull();
      const meta = { syncId: '550e8400-e29b-41d4-a716-446655440000', updatedAt: '2026-12-01T04:00:00.000Z' };
      const storage = memoryStorage();
      setSyncMeta(meta, storage);
      expect(getSyncMeta(storage)).toEqual(meta);
    });
  });

  describe('isNewerThan (last-write-wins)', () => {
    it('compares ISO timestamps, treating a missing base as older', () => {
      expect(isNewerThan('2026-12-01T04:25:00.000Z', '2026-12-01T04:20:00.000Z')).toBe(true);
      expect(isNewerThan('2026-12-01T04:20:00.000Z', '2026-12-01T04:25:00.000Z')).toBe(false);
      expect(isNewerThan('2026-12-01T04:20:00.000Z', '2026-12-01T04:20:00.000Z')).toBe(false);
      expect(isNewerThan('2026-12-01T04:20:00.000Z', null)).toBe(true);
      expect(isNewerThan('not-a-date', '2026-12-01T04:20:00.000Z')).toBe(false);
    });
  });

  describe('getSyncStatus', () => {
    it('returns provider/configured/freePlan on 200 and throws SyncError otherwise', async () => {
      const okFetch = vi.fn().mockResolvedValue(
        jsonResponse(200, { provider: 'cloudflare-d1', configured: true, freePlan: true })
      );
      await expect(getSyncStatus(okFetch as unknown as typeof fetch)).resolves.toEqual({
        provider: 'cloudflare-d1',
        configured: true,
        freePlan: true,
      });

      const downFetch = vi.fn().mockResolvedValue(
        jsonResponse(503, { code: 'sync_unavailable', error: 'D1 belum dikonfigurasi.' })
      );
      await expect(getSyncStatus(downFetch as unknown as typeof fetch)).rejects.toMatchObject({
        code: 'sync_unavailable',
        status: 503,
      } satisfies Partial<SyncError>);
    });
  });

  describe('fetchSyncState', () => {
    const SYNC_ID = '550e8400-e29b-41d4-a716-446655440000';

    it('returns null on 404 and a normalized state on 200', async () => {
      const notFound = vi.fn().mockResolvedValue(jsonResponse(404, { code: 'not_found' }));
      await expect(fetchSyncState(SYNC_ID, notFound as unknown as typeof fetch)).resolves.toBeNull();

      const state = {
        ...createInitialAppState(),
        dailyStudy: {
          dateKey: '2026-12-01',
          pairedIds: ['card-1'],
          practiceIds: [],
          listenedIds: [],
          answeredIds: [],
        },
      };
      const okFetch = vi.fn().mockResolvedValue(
        jsonResponse(200, { syncId: SYNC_ID, state, updatedAt: '2026-12-01T04:20:00.000Z' })
      );
      const result = await fetchSyncState(SYNC_ID, okFetch as unknown as typeof fetch);
      expect(result?.updatedAt).toBe('2026-12-01T04:20:00.000Z');
      expect(result?.state.dailyStudy?.pairedIds).toEqual(['card-1']);
      expect(okFetch).toHaveBeenCalledWith(`/api/sync/state?syncId=${SYNC_ID}`);
    });

    it('throws on invalid syncId without calling fetch', async () => {
      const fetchMock = vi.fn();
      await expect(fetchSyncState('bad!', fetchMock as unknown as typeof fetch)).rejects.toMatchObject({
        code: 'invalid_sync_id',
      });
      expect(fetchMock).not.toHaveBeenCalled();
    });
  });

  describe('pushSyncState', () => {
    const SYNC_ID = '550e8400-e29b-41d4-a716-446655440000';

    it('PUTs the state and returns the server updatedAt', async () => {
      const fetchMock = vi.fn().mockResolvedValue(
        jsonResponse(200, { syncId: SYNC_ID, updatedAt: '2026-12-01T04:30:00.000Z' })
      );
      const state = createInitialAppState();
      const result = await pushSyncState(
        SYNC_ID,
        state,
        fetchMock as unknown as typeof fetch,
        '2026-12-01T04:30:00.000Z'
      );
      expect(result).toEqual({ syncId: SYNC_ID, updatedAt: '2026-12-01T04:30:00.000Z' });
      expect(fetchMock).toHaveBeenCalledTimes(1);
      const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
      expect(url).toBe('/api/sync/state');
      expect(init.method).toBe('PUT');
      const sent = JSON.parse(String(init.body));
      expect(sent.syncId).toBe(SYNC_ID);
      expect(sent.state.schemaVersion).toBe(1);
      expect(sent.updatedAt).toBe('2026-12-01T04:30:00.000Z');
    });

    it('throws SyncError on a 400 from the server and never sends an ElevenLabs API key', async () => {
      const fetchMock = vi.fn().mockResolvedValue(
        jsonResponse(400, { code: 'bad_request', error: 'Data progres (AppState) tidak valid.' })
      );
      await expect(
        pushSyncState(SYNC_ID, createInitialAppState(), fetchMock as unknown as typeof fetch)
      ).rejects.toMatchObject({ code: 'bad_request', status: 400 });
      // AppState has no place for the ElevenLabs API key (it lives in its own
      // localStorage key) — assert the serialized state contains no key field.
      const sent = JSON.parse(String(fetchMock.mock.calls[0][1].body));
      expect(JSON.stringify(sent.state)).not.toContain('ELEVENLABS_API_KEY');
      expect(JSON.stringify(sent.state)).not.toContain('sk-');
    });

    it('refuses payloads over 1 MiB before any network call', async () => {
      const fetchMock = vi.fn();
      const huge = { ...createInitialAppState(), customCards: [] as never[] };
      (huge as unknown as Record<string, unknown>).customCards = [
        { id: 'x', filler: 'a'.repeat(1_100_000) },
      ];
      await expect(
        pushSyncState(SYNC_ID, huge as never, fetchMock as unknown as typeof fetch)
      ).rejects.toMatchObject({ code: 'payload_too_large' });
      expect(fetchMock).not.toHaveBeenCalled();
    });
  });
});
