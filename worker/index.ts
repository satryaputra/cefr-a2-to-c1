export const ELEVENLABS_API_BASE = 'https://api.elevenlabs.io/v1';
const VOICE_ID_PATTERN = /^[a-zA-Z0-9_-]{8,64}$/;
const ALLOWED_MODELS = new Set(['eleven_flash_v2_5', 'eleven_multilingual_v2']);
const MAX_TEXT_LENGTH = 1000;
const MAX_BODY_BYTES = 16_384;

// --- Cloud Sync (Cloudflare D1, free plan) — issue #1 -----------------------
// One row per sync code in the `sync_states` D1 table (see
// migrations/0001_create_sync_state.sql). The whole AppState is stored as a
// single JSON document; the client owns full validation via
// normalizeAppState() and the Worker only does a minimal shape check here.
export const SYNC_ID_PATTERN = /^[A-Za-z0-9_-]{8,64}$/;
export const MAX_SYNC_BODY_BYTES = 1_048_576; // 1 MiB — AppState JSON stays far below this

export function isValidSyncId(value: unknown): value is string {
  return typeof value === 'string' && SYNC_ID_PATTERN.test(value);
}

/** Minimal D1 surface used by the sync handlers (kept local so no extra dep). */
export interface D1PreparedStatement {
  bind(...values: unknown[]): D1PreparedStatement;
  first<T = Record<string, unknown>>(column?: string): Promise<T | null>;
  run(): Promise<unknown>;
}

export interface D1Database {
  prepare(query: string): D1PreparedStatement;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Minimal shape check for a synced AppState. Full validation/normalization
 * happens on the client (src/storage/state.ts normalizeAppState); this only
 * rejects payloads that cannot possibly be an AppState.
 */
export function isValidSyncState(state: unknown): boolean {
  if (!isPlainObject(state)) return false;
  if (state.schemaVersion !== 1) return false;
  if (!isPlainObject(state.settings)) return false;
  if (state.progress !== undefined && !isPlainObject(state.progress)) return false;
  if (state.dailyActivity !== undefined && !isPlainObject(state.dailyActivity)) return false;
  if (state.reviewHistory !== undefined && !Array.isArray(state.reviewHistory)) return false;
  if (state.customDecks !== undefined && !Array.isArray(state.customDecks)) return false;
  if (state.customCards !== undefined && !Array.isArray(state.customCards)) return false;
  return true;
}

function isValidIsoDate(value: unknown): value is string {
  return typeof value === 'string' && !Number.isNaN(Date.parse(value));
}

function rejectCrossOrigin(request: Request, url: URL): Response | null {
  const origin = request.headers.get('origin');
  if (origin && origin !== url.origin) {
    return jsonResponse(403, {
      code: 'forbidden_origin',
      error: 'Permintaan lintas origin tidak diizinkan.',
    });
  }
  return null;
}

async function readBodyWithinLimit(request: Request): Promise<{ ok: true; text: string } | { ok: false; response: Response }> {
  const contentLengthHeader = request.headers.get('content-length');
  if (contentLengthHeader !== null && /^\d+$/.test(contentLengthHeader.trim())) {
    if (Number.parseInt(contentLengthHeader.trim(), 10) > MAX_SYNC_BODY_BYTES) {
      return {
        ok: false,
        response: jsonResponse(413, {
          code: 'bad_request',
          error: 'Data sinkronisasi terlalu besar (maksimal 1 MB).',
        }),
      };
    }
  }
  const raw = await request.text();
  if (new TextEncoder().encode(raw).length > MAX_SYNC_BODY_BYTES) {
    return {
      ok: false,
      response: jsonResponse(413, {
        code: 'bad_request',
        error: 'Data sinkronisasi terlalu besar (maksimal 1 MB).',
      }),
    };
  }
  return { ok: true, text: raw };
}

async function handleSyncStatus(request: Request, env: WorkerEnv): Promise<Response> {
  if (request.method !== 'GET') {
    return jsonResponse(405, { error: 'Method not allowed' });
  }
  return jsonResponse(200, {
    provider: 'cloudflare-d1',
    configured: Boolean(env.DB),
    freePlan: true,
  });
}

async function handleSyncGetState(request: Request, url: URL, env: WorkerEnv): Promise<Response> {
  if (request.method !== 'GET') {
    return jsonResponse(405, { error: 'Method not allowed' });
  }
  const syncId = url.searchParams.get('syncId');
  if (!isValidSyncId(syncId)) {
    return jsonResponse(400, {
      code: 'bad_request',
      error: 'Kode sinkronisasi tidak valid.',
    });
  }
  if (!env.DB) {
    return jsonResponse(503, {
      code: 'sync_unavailable',
      error: 'Cloudflare D1 belum dikonfigurasi di server.',
    });
  }
  try {
    const row = await env.DB.prepare(
      'SELECT state_json, updated_at, schema_version FROM sync_states WHERE sync_id = ?'
    )
      .bind(syncId)
      .first<{ state_json: string; updated_at: string; schema_version: number }>();
    if (!row) {
      return jsonResponse(404, { code: 'not_found', error: 'Data sinkronisasi belum ada.' });
    }
    let state: unknown;
    try {
      state = JSON.parse(row.state_json);
    } catch {
      return jsonResponse(502, {
        code: 'corrupt_state',
        error: 'Data sinkronisasi di server rusak.',
      });
    }
    return jsonResponse(200, {
      syncId,
      state,
      updatedAt: row.updated_at,
      schemaVersion: row.schema_version,
    });
  } catch {
    return jsonResponse(502, {
      code: 'sync_error',
      error: 'Gagal membaca data sinkronisasi dari D1.',
    });
  }
}

async function handleSyncPutState(request: Request, url: URL, env: WorkerEnv): Promise<Response> {
  if (request.method !== 'PUT') {
    return jsonResponse(405, { error: 'Method not allowed' });
  }
  const crossOrigin = rejectCrossOrigin(request, url);
  if (crossOrigin) return crossOrigin;
  if (!env.DB) {
    return jsonResponse(503, {
      code: 'sync_unavailable',
      error: 'Cloudflare D1 belum dikonfigurasi di server.',
    });
  }
  const bodyResult = await readBodyWithinLimit(request);
  if (!bodyResult.ok) return bodyResult.response;

  let parsed: unknown;
  try {
    parsed = JSON.parse(bodyResult.text);
  } catch {
    return jsonResponse(400, {
      code: 'bad_request',
      error: 'Payload JSON tidak valid.',
    });
  }
  if (!isPlainObject(parsed)) {
    return jsonResponse(400, {
      code: 'bad_request',
      error: 'Payload JSON tidak valid.',
    });
  }
  if (!isValidSyncId(parsed.syncId)) {
    return jsonResponse(400, {
      code: 'bad_request',
      error: 'Kode sinkronisasi tidak valid.',
    });
  }
  if (!isValidSyncState(parsed.state)) {
    return jsonResponse(400, {
      code: 'bad_request',
      error: 'Data progres (AppState) tidak valid.',
    });
  }
  const updatedAt = isValidIsoDate(parsed.updatedAt)
    ? parsed.updatedAt
    : new Date().toISOString();
  const stateJson = JSON.stringify(parsed.state);
  if (new TextEncoder().encode(stateJson).length > MAX_SYNC_BODY_BYTES) {
    return jsonResponse(413, {
      code: 'bad_request',
      error: 'Data sinkronisasi terlalu besar (maksimal 1 MB).',
    });
  }
  try {
    await env.DB.prepare(
      `INSERT INTO sync_states (sync_id, state_json, updated_at, schema_version)
       VALUES (?, ?, ?, 1)
       ON CONFLICT(sync_id) DO UPDATE SET
         state_json = excluded.state_json,
         updated_at = excluded.updated_at,
         schema_version = excluded.schema_version`
    )
      .bind(parsed.syncId, stateJson, updatedAt)
      .run();
  } catch {
    return jsonResponse(502, {
      code: 'sync_error',
      error: 'Gagal menyimpan data sinkronisasi ke D1.',
    });
  }
  return jsonResponse(200, { syncId: parsed.syncId, updatedAt });
}

export interface AssetsFetcher {
  fetch(request: Request): Promise<Response>;
}

export interface WorkerEnv {
  ASSETS: AssetsFetcher;
  ELEVENLABS_API_KEY?: string;
  /** Cloudflare D1 binding (wrangler.jsonc `d1_databases`, binding "DB"). */
  DB?: D1Database;
}

export interface ElevenLabsProxyRequestBody {
  text?: unknown;
  voiceId?: unknown;
  modelId?: unknown;
  rate?: unknown;
}

function jsonResponse(status: number, payload: Record<string, unknown>): Response {
  return new Response(JSON.stringify(payload), {
    status,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
    },
  });
}

function clampSpeed(value: unknown): number {
  if (typeof value !== 'number' || Number.isNaN(value)) return 1.0;
  return Math.min(1.2, Math.max(0.7, Math.round(value * 100) / 100));
}

async function handleTtsStatus(request: Request, env: WorkerEnv): Promise<Response> {
  if (request.method !== 'GET') {
    return jsonResponse(405, { error: 'Method not allowed' });
  }

  return jsonResponse(200, {
    provider: 'elevenlabs',
    serverConfigured: Boolean(env.ELEVENLABS_API_KEY?.trim()),
  });
}

async function handleElevenLabsTts(
  request: Request,
  url: URL,
  env: WorkerEnv,
  fetchImpl: typeof fetch
): Promise<Response> {
  if (request.method !== 'POST') {
    return jsonResponse(405, { error: 'Method not allowed' });
  }

  const origin = request.headers.get('origin');
  if (origin && origin !== url.origin) {
    return jsonResponse(403, {
      code: 'forbidden_origin',
      error: 'Permintaan lintas origin tidak diizinkan.',
    });
  }

  const apiKey =
    env.ELEVENLABS_API_KEY?.trim() || request.headers.get('x-elevenlabs-api-key')?.trim() || '';

  if (!apiKey) {
    return jsonResponse(401, {
      code: 'missing_key',
      error: 'API key ElevenLabs belum diatur di server maupun Setelan Suara.',
    });
  }

  const contentLengthHeader = request.headers.get('content-length');
  if (contentLengthHeader !== null && /^\d+$/.test(contentLengthHeader.trim())) {
    const contentLength = Number.parseInt(contentLengthHeader.trim(), 10);
    if (contentLength > MAX_BODY_BYTES) {
      return jsonResponse(413, {
        code: 'bad_request',
        error: 'Teks terlalu panjang.',
      });
    }
  }

  const raw = await request.text();
  if (new TextEncoder().encode(raw).length > MAX_BODY_BYTES) {
    return jsonResponse(413, {
      code: 'bad_request',
      error: 'Teks terlalu panjang.',
    });
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return jsonResponse(400, {
      code: 'bad_request',
      error: 'Payload JSON tidak valid.',
    });
  }

  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return jsonResponse(400, {
      code: 'bad_request',
      error: 'Payload JSON tidak valid.',
    });
  }

  const body = parsed as ElevenLabsProxyRequestBody;
  const text = typeof body.text === 'string' ? body.text.trim() : '';
  const voiceId = typeof body.voiceId === 'string' ? body.voiceId.trim() : '';
  const modelId =
    typeof body.modelId === 'string' && ALLOWED_MODELS.has(body.modelId)
      ? body.modelId
      : 'eleven_flash_v2_5';
  const speed = clampSpeed(body.rate);

  if (!text || text.length > MAX_TEXT_LENGTH) {
    return jsonResponse(400, {
      code: 'bad_request',
      error: 'Teks audio wajib diisi (maksimal 1000 karakter).',
    });
  }

  if (!VOICE_ID_PATTERN.test(voiceId)) {
    return jsonResponse(400, {
      code: 'bad_request',
      error: 'Voice ID ElevenLabs tidak valid.',
    });
  }

  try {
    const upstreamUrl = `${ELEVENLABS_API_BASE}/text-to-speech/${encodeURIComponent(voiceId)}?output_format=mp3_44100_128`;
    const upstream = await fetchImpl(upstreamUrl, {
      method: 'POST',
      headers: {
        Accept: 'audio/mpeg',
        'Content-Type': 'application/json',
        'xi-api-key': apiKey,
      },
      body: JSON.stringify({
        text,
        model_id: modelId,
        voice_settings: {
          stability: 0.48,
          similarity_boost: 0.78,
          style: 0.08,
          use_speaker_boost: true,
          speed,
        },
      }),
    });

    if (!upstream.ok) {
      if (upstream.status === 401 || upstream.status === 403) {
        return jsonResponse(401, {
          code: 'unauthorized',
          error: 'API key ElevenLabs ditolak atau tidak valid.',
        });
      }
      if (upstream.status === 429) {
        return jsonResponse(429, {
          code: 'quota_exceeded',
          error: 'Kuota atau batas permintaan ElevenLabs sementara tercapai.',
        });
      }
      return jsonResponse(502, {
        code: 'upstream_error',
        error: `ElevenLabs mengembalikan status ${upstream.status}.`,
      });
    }

    const audioBytes = await upstream.arrayBuffer();
    return new Response(audioBytes, {
      status: 200,
      headers: {
        'Content-Type': upstream.headers.get('content-type') || 'audio/mpeg',
        'Cache-Control': 'private, max-age=86400',
      },
    });
  } catch {
    return jsonResponse(502, {
      code: 'network_error',
      error: 'Gagal menghubungi server ElevenLabs. Periksa koneksi internet Anda.',
    });
  }
}

/**
 * Cloudflare Worker entry handler for `/api/*` TTS + Cloud Sync routes and
 * static asset fallback.
 */
export async function handleWorkerFetch(
  request: Request,
  env: WorkerEnv,
  fetchImpl: typeof fetch = globalThis.fetch
): Promise<Response> {
  const url = new URL(request.url);

  if (url.pathname === '/api/sync/status') {
    return handleSyncStatus(request, env);
  }

  if (url.pathname === '/api/sync/state') {
    if (request.method === 'GET') return handleSyncGetState(request, url, env);
    if (request.method === 'PUT') return handleSyncPutState(request, url, env);
    return jsonResponse(405, { error: 'Method not allowed' });
  }

  if (url.pathname === '/api/tts/status') {
    return handleTtsStatus(request, env);
  }

  if (url.pathname === '/api/tts/elevenlabs') {
    return handleElevenLabsTts(request, url, env, fetchImpl);
  }

  if (url.pathname.startsWith('/api/')) {
    return jsonResponse(404, { error: 'Not found' });
  }

  return env.ASSETS.fetch(request);
}

export default {
  fetch(request: Request, env: WorkerEnv) {
    return handleWorkerFetch(request, env);
  },
};
