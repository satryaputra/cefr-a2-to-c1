import type { IncomingMessage, ServerResponse } from 'node:http';

/**
 * Local /api/sync/* handler for `vite dev` and `vite preview` — issue #1.
 *
 * Mirrors the Cloudflare Worker sync endpoints (worker/index.ts) with an
 * in-memory store, so Cloud Sync can be tested locally without deploying
 * or provisioning D1. The store lives only for the lifetime of the dev
 * server process; production uses D1 via the Worker.
 */

const MAX_SYNC_BODY_BYTES = 1_048_576; // 1 MiB, same as the Worker limit
const SYNC_ID_PATTERN = /^[A-Za-z0-9_-]{8,64}$/;

interface StoredSyncRow {
  stateJson: string;
  updatedAt: string;
}

const store = new Map<string, StoredSyncRow>();

export function clearSyncProxyStore(): void {
  store.clear();
}

function sendJson(res: ServerResponse, statusCode: number, payload: Record<string, unknown>): void {
  res.statusCode = statusCode;
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.setHeader('Cache-Control', 'no-store');
  res.end(JSON.stringify(payload));
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isValidSyncState(state: unknown): boolean {
  if (!isPlainObject(state)) return false;
  if (state.schemaVersion !== 1) return false;
  if (!isPlainObject(state.settings)) return false;
  if (state.progress !== undefined && !isPlainObject(state.progress)) return false;
  if (state.dailyActivity !== undefined && !isPlainObject(state.dailyActivity)) return false;
  if (state.reviewHistory !== undefined && !Array.isArray(state.reviewHistory)) return false;
  return true;
}

function readRequestBody(req: IncomingMessage, maxBytes = MAX_SYNC_BODY_BYTES): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let total = 0;
    req.on('data', (chunk: Buffer | string) => {
      const buf = typeof chunk === 'string' ? Buffer.from(chunk) : chunk;
      total += buf.length;
      if (total > maxBytes) {
        reject(new Error('PAYLOAD_TOO_LARGE'));
        req.destroy();
        return;
      }
      chunks.push(buf);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', (err) => reject(err));
  });
}

/** Handles /api/sync/* requests. Returns false when the URL is not a sync route. */
export async function handleSyncProxyRequest(
  req: IncomingMessage,
  res: ServerResponse
): Promise<boolean> {
  const rawUrl = req.url ?? '';
  const pathname = rawUrl.split('?')[0];
  if (!pathname.startsWith('/api/sync/')) return false;

  if (pathname === '/api/sync/status') {
    if (req.method !== 'GET') {
      sendJson(res, 405, { error: 'Method not allowed' });
      return true;
    }
    sendJson(res, 200, { provider: 'cloudflare-d1', configured: true, freePlan: true });
    return true;
  }

  if (pathname !== '/api/sync/state') return false;

  if (req.method === 'GET') {
    const url = new URL(rawUrl, 'http://localhost');
    const syncId = url.searchParams.get('syncId');
    if (!syncId || !SYNC_ID_PATTERN.test(syncId)) {
      sendJson(res, 400, { code: 'bad_request', error: 'Kode sinkronisasi tidak valid.' });
      return true;
    }
    const row = store.get(syncId);
    if (!row) {
      sendJson(res, 404, { code: 'not_found', error: 'Data sinkronisasi belum ada.' });
      return true;
    }
    sendJson(res, 200, {
      syncId,
      state: JSON.parse(row.stateJson) as unknown,
      updatedAt: row.updatedAt,
      schemaVersion: 1,
    });
    return true;
  }

  if (req.method === 'PUT') {
    let raw: string;
    try {
      raw = await readRequestBody(req);
    } catch (err) {
      const isTooLarge = err instanceof Error && err.message === 'PAYLOAD_TOO_LARGE';
      sendJson(res, isTooLarge ? 413 : 400, {
        code: 'bad_request',
        error: isTooLarge
          ? 'Data sinkronisasi terlalu besar (maksimal 1 MB).'
          : 'Payload JSON tidak valid.',
      });
      return true;
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      sendJson(res, 400, { code: 'bad_request', error: 'Payload JSON tidak valid.' });
      return true;
    }
    if (!isPlainObject(parsed) || typeof parsed.syncId !== 'string' || !SYNC_ID_PATTERN.test(parsed.syncId)) {
      sendJson(res, 400, { code: 'bad_request', error: 'Kode sinkronisasi tidak valid.' });
      return true;
    }
    if (!isValidSyncState(parsed.state)) {
      sendJson(res, 400, { code: 'bad_request', error: 'Data progres (AppState) tidak valid.' });
      return true;
    }
    const updatedAt =
      typeof parsed.updatedAt === 'string' && !Number.isNaN(Date.parse(parsed.updatedAt))
        ? parsed.updatedAt
        : new Date().toISOString();
    store.set(parsed.syncId, { stateJson: JSON.stringify(parsed.state), updatedAt });
    sendJson(res, 200, { syncId: parsed.syncId, updatedAt });
    return true;
  }

  sendJson(res, 405, { error: 'Method not allowed' });
  return true;
}
