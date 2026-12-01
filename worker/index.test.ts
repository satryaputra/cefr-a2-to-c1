import { describe, expect, it, vi } from 'vitest';
import { handleWorkerFetch, type WorkerEnv } from './index';

const VALID_VOICE_ID = 'Xb7hH8MSUJpSbSDYk0k2';

function createEnv(overrides: Partial<WorkerEnv> = {}): WorkerEnv {
  return {
    ASSETS: {
      fetch: vi.fn(async (req: Request) => new Response(`asset:${new URL(req.url).pathname}`, { status: 200 })),
    },
    ...overrides,
  };
}

describe('Cloudflare Worker (handleWorkerFetch)', () => {
  describe('GET /api/tts/status', () => {
    it('returns serverConfigured: true when ELEVENLABS_API_KEY is set', async () => {
      const env = createEnv({ ELEVENLABS_API_KEY: '  sk_worker_secret  ' });
      const res = await handleWorkerFetch(new Request('https://example.com/api/tts/status'), env);

      expect(res.status).toBe(200);
      expect(res.headers.get('cache-control')).toBe('no-store');
      expect(await res.json()).toEqual({
        provider: 'elevenlabs',
        serverConfigured: true,
      });
    });

    it('returns serverConfigured: false when ELEVENLABS_API_KEY is missing or blank', async () => {
      const envMissing = createEnv();
      const resMissing = await handleWorkerFetch(new Request('https://example.com/api/tts/status'), envMissing);
      expect(resMissing.status).toBe(200);
      expect(await resMissing.json()).toEqual({
        provider: 'elevenlabs',
        serverConfigured: false,
      });

      const envBlank = createEnv({ ELEVENLABS_API_KEY: '   ' });
      const resBlank = await handleWorkerFetch(new Request('https://example.com/api/tts/status'), envBlank);
      expect(resBlank.status).toBe(200);
      expect(await resBlank.json()).toEqual({
        provider: 'elevenlabs',
        serverConfigured: false,
      });
    });

    it('returns 405 for non-GET requests', async () => {
      const env = createEnv({ ELEVENLABS_API_KEY: 'sk_test' });
      const res = await handleWorkerFetch(
        new Request('https://example.com/api/tts/status', { method: 'POST' }),
        env
      );

      expect(res.status).toBe(405);
      expect(res.headers.get('cache-control')).toBe('no-store');
      expect(await res.json()).toEqual({ error: 'Method not allowed' });
    });
  });

  describe('POST /api/tts/elevenlabs', () => {
    it('returns 405 for non-POST requests', async () => {
      const env = createEnv({ ELEVENLABS_API_KEY: 'sk_test' });
      const res = await handleWorkerFetch(
        new Request('https://example.com/api/tts/elevenlabs', { method: 'GET' }),
        env
      );

      expect(res.status).toBe(405);
      expect(res.headers.get('cache-control')).toBe('no-store');
    });

    it('rejects cross-origin requests with 403 forbidden_origin', async () => {
      const env = createEnv({ ELEVENLABS_API_KEY: 'sk_test' });
      const res = await handleWorkerFetch(
        new Request('https://app.example.com/api/tts/elevenlabs', {
          method: 'POST',
          headers: {
            Origin: 'https://evil.example.com',
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({ text: 'Hello world', voiceId: VALID_VOICE_ID }),
        }),
        env
      );

      expect(res.status).toBe(403);
      expect(await res.json()).toEqual({
        code: 'forbidden_origin',
        error: 'Permintaan lintas origin tidak diizinkan.',
      });
    });

    it('returns 401 missing_key when neither server secret nor header key is present', async () => {
      const env = createEnv();
      const res = await handleWorkerFetch(
        new Request('https://app.example.com/api/tts/elevenlabs', {
          method: 'POST',
          headers: { Origin: 'https://app.example.com' },
          body: JSON.stringify({ text: 'Hello world', voiceId: VALID_VOICE_ID }),
        }),
        env
      );

      expect(res.status).toBe(401);
      expect(await res.json()).toEqual({
        code: 'missing_key',
        error: 'API key ElevenLabs belum diatur di server maupun Setelan Suara.',
      });
    });

    it('returns 413 when Content-Length or actual UTF-8 body exceeds 16,384 bytes', async () => {
      const env = createEnv({ ELEVENLABS_API_KEY: 'sk_test' });

      const largeHeaderRes = await handleWorkerFetch(
        new Request('https://app.example.com/api/tts/elevenlabs', {
          method: 'POST',
          headers: { 'Content-Length': '20000' },
          body: JSON.stringify({ text: 'short', voiceId: VALID_VOICE_ID }),
        }),
        env
      );
      expect(largeHeaderRes.status).toBe(413);
      expect(await largeHeaderRes.json()).toEqual({
        code: 'bad_request',
        error: 'Teks terlalu panjang.',
      });

      const oversizedBody = JSON.stringify({
        text: 'a'.repeat(17_000),
        voiceId: VALID_VOICE_ID,
      });
      const largeBodyRes = await handleWorkerFetch(
        new Request('https://app.example.com/api/tts/elevenlabs', {
          method: 'POST',
          body: oversizedBody,
        }),
        env
      );
      expect(largeBodyRes.status).toBe(413);
      expect(await largeBodyRes.json()).toEqual({
        code: 'bad_request',
        error: 'Teks terlalu panjang.',
      });
    });

    it('returns 400 for invalid JSON, empty/too-long text, or invalid voiceId', async () => {
      const env = createEnv({ ELEVENLABS_API_KEY: 'sk_test' });

      const invalidJsonRes = await handleWorkerFetch(
        new Request('https://app.example.com/api/tts/elevenlabs', {
          method: 'POST',
          body: '{not valid json',
        }),
        env
      );
      expect(invalidJsonRes.status).toBe(400);
      expect(await invalidJsonRes.json()).toEqual({
        code: 'bad_request',
        error: 'Payload JSON tidak valid.',
      });

      const emptyTextRes = await handleWorkerFetch(
        new Request('https://app.example.com/api/tts/elevenlabs', {
          method: 'POST',
          body: JSON.stringify({ text: '   ', voiceId: VALID_VOICE_ID }),
        }),
        env
      );
      expect(emptyTextRes.status).toBe(400);
      expect((await emptyTextRes.json()).code).toBe('bad_request');

      const longTextRes = await handleWorkerFetch(
        new Request('https://app.example.com/api/tts/elevenlabs', {
          method: 'POST',
          body: JSON.stringify({ text: 'x'.repeat(1001), voiceId: VALID_VOICE_ID }),
        }),
        env
      );
      expect(longTextRes.status).toBe(400);
      expect((await longTextRes.json()).code).toBe('bad_request');

      const badVoiceRes = await handleWorkerFetch(
        new Request('https://app.example.com/api/tts/elevenlabs', {
          method: 'POST',
          body: JSON.stringify({ text: 'Hello world', voiceId: '../admin/keys' }),
        }),
        env
      );
      expect(badVoiceRes.status).toBe(400);
      expect((await badVoiceRes.json()).code).toBe('bad_request');
    });

    it('maps upstream 401/403, 429, other errors, and network errors accurately', async () => {
      const env = createEnv({ ELEVENLABS_API_KEY: 'sk_test' });
      const makeRequest = () =>
        new Request('https://app.example.com/api/tts/elevenlabs', {
          method: 'POST',
          body: JSON.stringify({ text: 'Fair enough.', voiceId: VALID_VOICE_ID }),
        });

      const res401 = await handleWorkerFetch(
        makeRequest(),
        env,
        vi.fn().mockResolvedValue(new Response('denied', { status: 403 })) as unknown as typeof fetch
      );
      expect(res401.status).toBe(401);
      expect((await res401.json()).code).toBe('unauthorized');

      const res429 = await handleWorkerFetch(
        makeRequest(),
        env,
        vi.fn().mockResolvedValue(new Response('rate limit', { status: 429 })) as unknown as typeof fetch
      );
      expect(res429.status).toBe(429);
      expect((await res429.json()).code).toBe('quota_exceeded');

      const res502 = await handleWorkerFetch(
        makeRequest(),
        env,
        vi.fn().mockResolvedValue(new Response('bad gateway', { status: 500 })) as unknown as typeof fetch
      );
      expect(res502.status).toBe(502);
      expect((await res502.json()).code).toBe('upstream_error');

      const resNetwork = await handleWorkerFetch(
        makeRequest(),
        env,
        vi.fn().mockRejectedValue(new Error('network down')) as unknown as typeof fetch
      );
      expect(resNetwork.status).toBe(502);
      expect((await resNetwork.json()).code).toBe('network_error');
    });

    it('synthesizes audio on happy path with clamped speed and returns audio/mpeg', async () => {
      const fakeMp3 = new Uint8Array([0x49, 0x44, 0x33, 0x03, 0x00]);
      const mockFetch = vi.fn().mockResolvedValue(
        new Response(fakeMp3, {
          status: 200,
          headers: { 'Content-Type': 'audio/mpeg' },
        })
      );
      const env = createEnv();

      const res = await handleWorkerFetch(
        new Request('https://app.example.com/api/tts/elevenlabs', {
          method: 'POST',
          headers: {
            Origin: 'https://app.example.com',
            'x-elevenlabs-api-key': 'sk_byok_key',
          },
          body: JSON.stringify({
            text: '  It took me a while to get used to it.  ',
            voiceId: VALID_VOICE_ID,
            modelId: 'eleven_multilingual_v2',
            rate: 1.5,
          }),
        }),
        env,
        mockFetch as unknown as typeof fetch
      );

      expect(res.status).toBe(200);
      expect(res.headers.get('content-type')).toBe('audio/mpeg');
      expect(res.headers.get('cache-control')).toBe('private, max-age=86400');
      expect(new Uint8Array(await res.arrayBuffer())).toEqual(fakeMp3);

      expect(mockFetch).toHaveBeenCalledTimes(1);
      const [calledUrl, init] = mockFetch.mock.calls[0] as [string, RequestInit];
      expect(calledUrl).toBe(
        `https://api.elevenlabs.io/v1/text-to-speech/${VALID_VOICE_ID}?output_format=mp3_44100_128`
      );
      expect(init.headers).toEqual({
        Accept: 'audio/mpeg',
        'Content-Type': 'application/json',
        'xi-api-key': 'sk_byok_key',
      });
      expect(JSON.parse(String(init.body))).toEqual({
        text: 'It took me a while to get used to it.',
        model_id: 'eleven_multilingual_v2',
        voice_settings: {
          stability: 0.48,
          similarity_boost: 0.78,
          style: 0.08,
          use_speaker_boost: true,
          speed: 1.2,
        },
      });
    });
  });

  describe('Fallback routing', () => {
    it('returns 404 JSON for unknown /api/* routes', async () => {
      const env = createEnv();
      const res = await handleWorkerFetch(new Request('https://app.example.com/api/unknown'), env);

      expect(res.status).toBe(404);
      expect(res.headers.get('cache-control')).toBe('no-store');
      expect(await res.json()).toEqual({ error: 'Not found' });
      expect(env.ASSETS.fetch).not.toHaveBeenCalled();
    });

    it('delegates non-/api/* requests to env.ASSETS.fetch', async () => {
      const env = createEnv();
      const req = new Request('https://app.example.com/settings');
      const res = await handleWorkerFetch(req, env);

      expect(res.status).toBe(200);
      expect(await res.text()).toBe('asset:/settings');
      expect(env.ASSETS.fetch).toHaveBeenCalledTimes(1);
      expect(env.ASSETS.fetch).toHaveBeenCalledWith(req);
    });
  });

  describe('Cloud Sync (D1) — /api/sync/*', () => {
    const SYNC_ID = '550e8400-e29b-41d4-a716-446655440000';

    function createMockD1() {
      const rows = new Map<string, { state_json: string; updated_at: string; schema_version: number }>();
      const db = {
        rows,
        prepare(sql: string) {
          let bound: unknown[] = [];
          const stmt = {
            bind(...values: unknown[]) {
              bound = values;
              return stmt;
            },
            async first<T>() {
              if (/FROM sync_states/i.test(sql)) {
                return (rows.get(String(bound[0])) ?? null) as T | null;
              }
              return null as T | null;
            },
            async run() {
              if (/INSERT INTO sync_states/i.test(sql)) {
                rows.set(String(bound[0]), {
                  state_json: String(bound[1]),
                  updated_at: String(bound[2]),
                  schema_version: 1,
                });
              }
              return { success: true };
            },
          };
          return stmt;
        },
      };
      return db;
    }

    function validState() {
      return {
        schemaVersion: 1,
        settings: {
          phaseId: 'phase-1',
          activeDeckIds: ['fondasi'],
          dailyNewLimit: 10,
          showIndonesianHint: true,
          accent: 'en-US',
          speechRate: 1.0,
          ttsProvider: 'browser',
          elevenLabs: { modelId: 'eleven_flash_v2_5', ukVoiceId: 'v-uk', usVoiceId: 'v-us', customProxyUrl: '' },
          theme: 'light',
        },
        customDecks: [],
        customCards: [],
        progress: {
          'card-1': {
            due: '2026-12-02T00:00:00.000Z',
            stability: 2.5,
            difficulty: 5,
            elapsed_days: 1,
            scheduled_days: 1,
            learning_steps: 0,
            reps: 3,
            lapses: 0,
            state: 2,
            last_review: '2026-12-01T04:00:00.000Z',
          },
        },
        dailyActivity: {
          '2026-12-01': {
            dateKey: '2026-12-01',
            reviews: 5,
            newStudied: 2,
            againCount: 0,
            hardCount: 1,
            goodCount: 3,
            easyCount: 1,
            extraNewGranted: 0,
          },
        },
        reviewHistory: [],
        dailyStudy: {
          dateKey: '2026-12-01',
          pairedIds: ['card-1', 'card-2'],
          practiceIds: ['card-1'],
          listenedIds: ['card-1'],
          answeredIds: ['card-1'],
        },
      };
    }

    it('GET /api/sync/status reports configured from the DB binding', async () => {
      const withDb = createEnv({ DB: createMockD1() as unknown as WorkerEnv['DB'] });
      const res = await handleWorkerFetch(new Request('https://app.example.com/api/sync/status'), withDb);
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({
        provider: 'cloudflare-d1',
        configured: true,
        freePlan: true,
      });

      const withoutDb = createEnv();
      const res2 = await handleWorkerFetch(new Request('https://app.example.com/api/sync/status'), withoutDb);
      expect(res2.status).toBe(200);
      expect((await res2.json()).configured).toBe(false);
    });

    it('GET /api/sync/status returns 405 for non-GET', async () => {
      const env = createEnv({ DB: createMockD1() as unknown as WorkerEnv['DB'] });
      const res = await handleWorkerFetch(
        new Request('https://app.example.com/api/sync/status', { method: 'POST' }),
        env
      );
      expect(res.status).toBe(405);
    });

    it('GET /api/sync/state returns 404 before any PUT, 400 for bad syncId, 503 without DB', async () => {
      const env = createEnv({ DB: createMockD1() as unknown as WorkerEnv['DB'] });
      const missing = await handleWorkerFetch(
        new Request(`https://app.example.com/api/sync/state?syncId=${SYNC_ID}`),
        env
      );
      expect(missing.status).toBe(404);
      expect((await missing.json()).code).toBe('not_found');

      const badId = await handleWorkerFetch(
        new Request('https://app.example.com/api/sync/state?syncId=bad!'),
        env
      );
      expect(badId.status).toBe(400);

      const noDb = createEnv();
      const unavailable = await handleWorkerFetch(
        new Request(`https://app.example.com/api/sync/state?syncId=${SYNC_ID}`),
        noDb
      );
      expect(unavailable.status).toBe(503);
      expect((await unavailable.json()).code).toBe('sync_unavailable');
    });

    it('PUT then GET round-trips the full AppState including dailyStudy', async () => {
      const env = createEnv({ DB: createMockD1() as unknown as WorkerEnv['DB'] });
      const state = validState();
      const put = await handleWorkerFetch(
        new Request('https://app.example.com/api/sync/state', {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ syncId: SYNC_ID, state, updatedAt: '2026-12-01T04:20:00.000Z' }),
        }),
        env
      );
      expect(put.status).toBe(200);
      expect(await put.json()).toEqual({ syncId: SYNC_ID, updatedAt: '2026-12-01T04:20:00.000Z' });

      const got = await handleWorkerFetch(
        new Request(`https://app.example.com/api/sync/state?syncId=${SYNC_ID}`),
        env
      );
      expect(got.status).toBe(200);
      const payload = (await got.json()) as { state: typeof state; updatedAt: string };
      expect(payload.updatedAt).toBe('2026-12-01T04:20:00.000Z');
      expect(payload.state.dailyStudy).toEqual(state.dailyStudy);
      expect(payload.state.progress).toEqual(state.progress);
      expect(payload.state.dailyActivity).toEqual(state.dailyActivity);
    });

    it('PUT overwrites (last-write-wins) on a second PUT', async () => {
      const env = createEnv({ DB: createMockD1() as unknown as WorkerEnv['DB'] });
      const put = (updatedAt: string, reviews: number) =>
        handleWorkerFetch(
          new Request('https://app.example.com/api/sync/state', {
            method: 'PUT',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              syncId: SYNC_ID,
              state: {
                ...validState(),
                dailyActivity: {
                  '2026-12-01': { ...validState().dailyActivity['2026-12-01'], reviews },
                },
              },
              updatedAt,
            }),
          }),
          env
        );
      expect((await put('2026-12-01T04:20:00.000Z', 5)).status).toBe(200);
      expect((await put('2026-12-01T04:25:00.000Z', 9)).status).toBe(200);
      const got = await handleWorkerFetch(
        new Request(`https://app.example.com/api/sync/state?syncId=${SYNC_ID}`),
        env
      );
      const payload = (await got.json()) as { state: { dailyActivity: Record<string, { reviews: number }> } };
      expect(payload.state.dailyActivity['2026-12-01'].reviews).toBe(9);
    });

    it('PUT returns 400 for invalid JSON, bad syncId, or invalid state', async () => {
      const env = createEnv({ DB: createMockD1() as unknown as WorkerEnv['DB'] });
      const badJson = await handleWorkerFetch(
        new Request('https://app.example.com/api/sync/state', {
          method: 'PUT',
          body: '{not json',
        }),
        env
      );
      expect(badJson.status).toBe(400);

      const badId = await handleWorkerFetch(
        new Request('https://app.example.com/api/sync/state', {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ syncId: 'x', state: validState() }),
        }),
        env
      );
      expect(badId.status).toBe(400);

      const badState = await handleWorkerFetch(
        new Request('https://app.example.com/api/sync/state', {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ syncId: SYNC_ID, state: { schemaVersion: 2, settings: {} } }),
        }),
        env
      );
      expect(badState.status).toBe(400);
      expect((await badState.json()).code).toBe('bad_request');
    });

    it('PUT rejects cross-origin requests with 403 and oversized bodies with 413', async () => {
      const env = createEnv({ DB: createMockD1() as unknown as WorkerEnv['DB'] });
      const cross = await handleWorkerFetch(
        new Request('https://app.example.com/api/sync/state', {
          method: 'PUT',
          headers: { Origin: 'https://evil.example.com', 'Content-Type': 'application/json' },
          body: JSON.stringify({ syncId: SYNC_ID, state: validState() }),
        }),
        env
      );
      expect(cross.status).toBe(403);
      expect((await cross.json()).code).toBe('forbidden_origin');

      const hugeState = { ...validState(), customCards: [{ id: 'x', filler: 'a'.repeat(1_100_000) }] };
      const huge = await handleWorkerFetch(
        new Request('https://app.example.com/api/sync/state', {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ syncId: SYNC_ID, state: hugeState }),
        }),
        env
      );
      expect(huge.status).toBe(413);
    });

    it('DELETE on /api/sync/state returns 405', async () => {
      const env = createEnv({ DB: createMockD1() as unknown as WorkerEnv['DB'] });
      const res = await handleWorkerFetch(
        new Request('https://app.example.com/api/sync/state', { method: 'DELETE' }),
        env
      );
      expect(res.status).toBe(405);
    });
  });
});
