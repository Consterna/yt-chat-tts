import { EventEmitter } from 'node:events';
import fs from 'node:fs/promises';
import http from 'node:http';
import readline from 'node:readline';
import { PassThrough } from 'node:stream';
import { describe, expect, it, vi } from 'vitest';
import { AudioLruCache } from '../src/tts/audio-cache.js';
import {
  EdgeTtsProvider,
  formatEdgeVoiceName,
  generateSecMsGecV2,
  listEdgeVoices,
  resetEdgeDrmStateForTesting,
  SEC_MS_GEC_VERSION,
  type EdgeWebSocketFactory,
  type EdgeWebSocketLike,
  type TtsProvider,
} from '../src/tts/edge-tts-provider.js';
import {
  ratePercentToSapiScale,
  SapiFallbackProvider,
  type SapiSpawnFn,
} from '../src/tts/sapi-fallback.js';
import { TtsManager } from '../src/tts/tts-manager.js';
import { TtsSettingsSchema } from '../src/shared/schemas.js';

describe('AudioLruCache', () => {
  it('respects maxBytes eviction while preserving pinned active audio', () => {
    const cache = new AudioLruCache({ maxEntries: 10, maxBytes: 12 });
    cache.set({ id: 'a1', buffer: Buffer.alloc(6, 1), mimeType: 'audio/mpeg', provider: 'edge' });
    cache.setPinnedId('a1');
    cache.set({ id: 'a2', buffer: Buffer.alloc(6, 2), mimeType: 'audio/mpeg', provider: 'edge' });
    cache.set({ id: 'a3', buffer: Buffer.alloc(6, 3), mimeType: 'audio/mpeg', provider: 'edge' });

    expect(cache.get('a1')).toBeDefined();
    expect(cache.get('a2')).toBeUndefined();
    expect(cache.get('a3')).toBeDefined();
  });

  it('does not self-evict newly inserted entry even if it exceeds maxBytes along with pinned item', () => {
    const cache = new AudioLruCache({ maxEntries: 10, maxBytes: 10 });
    cache.set({ id: 'p1', buffer: Buffer.alloc(6, 1), mimeType: 'audio/mpeg', provider: 'edge' });
    cache.setPinnedId('p1');

    // p1 is 6 bytes. Adding n1 of 8 bytes (total = 14 > 10).
    // n1 must not be evicted during set().
    cache.set({ id: 'n1', buffer: Buffer.alloc(8, 2), mimeType: 'audio/mpeg', provider: 'edge' });

    expect(cache.get('p1')).toBeDefined();
    expect(cache.get('n1')).toBeDefined();
  });

  it('purges deferred excess bytes when pin is released with setPinnedId(null)', () => {
    const cache = new AudioLruCache({ maxEntries: 10, maxBytes: 10 });
    cache.set({ id: 'p1', buffer: Buffer.alloc(6, 1), mimeType: 'audio/mpeg', provider: 'edge' });
    cache.setPinnedId('p1');
    cache.set({ id: 'n1', buffer: Buffer.alloc(8, 2), mimeType: 'audio/mpeg', provider: 'edge' });

    expect(cache.byteLength).toBe(14);
    cache.setPinnedId(null);

    // After unpinning, p1 should be evicted because n1 was accessed/set more recently
    expect(cache.get('p1')).toBeUndefined();
    expect(cache.get('n1')).toBeDefined();
    expect(cache.byteLength).toBeLessThanOrEqual(10);
  });
});

describe('EdgeTtsProvider', () => {
  it('accepts timeoutMs as number or options object', () => {
    const p1 = new EdgeTtsProvider(5000);
    const p2 = new EdgeTtsProvider({ timeoutMs: 3000 });
    expect(p1).toBeInstanceOf(EdgeTtsProvider);
    expect(p2).toBeInstanceOf(EdgeTtsProvider);
  });

  it('synthesizes audio chunks through stream iterator', async () => {
    class MockCommunicate {
      stream() {
        return {
          async *[Symbol.asyncIterator]() {
            yield { type: 'audio', data: Buffer.from('CHUNK_A') };
            yield { type: 'audio', data: Buffer.from('CHUNK_B') };
          },
        };
      }
    }

    const provider = new EdgeTtsProvider({
      timeoutMs: 2000,
      communicateClass: MockCommunicate as any,
    });

    const res = await provider.synthesize({
      text: 'Texto de prueba',
      voice: 'es-CO-GonzaloNeural',
      rate: '+0%',
      pitch: '+0Hz',
    });

    expect(res.provider).toBe('edge');
    expect(res.mimeType).toBe('audio/mpeg');
    expect(res.buffer.toString()).toBe('CHUNK_ACHUNK_B');
  });

  it('handles hard timeout end-to-end when stream hangs', async () => {
    class StallingCommunicate {
      stream() {
        return {
          async *[Symbol.asyncIterator]() {
            await new Promise((resolve) => setTimeout(resolve, 500));
            yield { type: 'audio', data: Buffer.from('TOO_LATE') };
          },
        };
      }
    }

    const provider = new EdgeTtsProvider({
      timeoutMs: 40,
      communicateClass: StallingCommunicate as any,
    });

    await expect(
      provider.synthesize({
        text: 'Lento',
        voice: 'es-CO-GonzaloNeural',
        rate: '+0%',
        pitch: '+0Hz',
      }),
    ).rejects.toThrow(/timeout tras 40ms/);
  });

  it('cancels immediately when AbortSignal is aborted without unhandled rejection', async () => {
    const controller = new AbortController();

    class InfiniteCommunicate {
      stream() {
        return {
          async *[Symbol.asyncIterator]() {
            yield* [];
            await new Promise(() => {});
          },
        };
      }
    }

    const provider = new EdgeTtsProvider({
      timeoutMs: 10_000,
      communicateClass: InfiniteCommunicate as any,
    });

    const promise = provider.synthesize(
      {
        text: 'Abortable',
        voice: 'es-CO-GonzaloNeural',
        rate: '+0%',
        pitch: '+0Hz',
      },
      { signal: controller.signal },
    );

    controller.abort();
    await expect(promise).rejects.toThrow(/abortada/);
  });

  it('generates valid Sec-MS-GEC v2 tokens and formats Edge voice names', () => {
    resetEdgeDrmStateForTesting();
    expect(SEC_MS_GEC_VERSION).toMatch(/^2-\d+\.\d+\.\d+\.\d+$/);

    const t1 = generateSecMsGecV2(1_700_000_100);
    const t2 = generateSecMsGecV2(1_700_000_250); // same 5-minute window
    const t3 = generateSecMsGecV2(1_700_000_400); // next 5-minute window
    expect(t1).toMatch(/^[0-9A-F]{16}-[0-9A-F]{64}$/);
    expect(t1).toBe(t2);
    expect(t3).not.toBe(t1);

    expect(formatEdgeVoiceName('es-CO-GonzaloNeural')).toBe(
      'Microsoft Server Speech Text to Speech Voice (es-CO, GonzaloNeural)',
    );
    expect(formatEdgeVoiceName('zh-CN-liaoning-XiaobeiNeural')).toBe(
      'Microsoft Server Speech Text to Speech Voice (zh-CN-liaoning, XiaobeiNeural)',
    );
  });

  it('synthesizes via native WebSocket with Sec-MS-GEC v2, escapes XML, and fails fast on handshake error', async () => {
    resetEdgeDrmStateForTesting();

    class FakeEdgeWebSocket implements EdgeWebSocketLike {
      readyState = 0;
      sent: string[] = [];
      closed = false;
      private listeners = new Map<string, Set<(...args: any[]) => void>>();

      addEventListener(type: string, listener: (...args: any[]) => void): void {
        let set = this.listeners.get(type);
        if (!set) {
          set = new Set();
          this.listeners.set(type, set);
        }
        set.add(listener);
      }

      removeEventListener(type: string, listener: (...args: any[]) => void): void {
        this.listeners.get(type)?.delete(listener);
      }

      emit(type: string, ev?: unknown): void {
        for (const fn of [...(this.listeners.get(type) ?? [])]) {
          fn(ev);
        }
      }

      send(data: string): void {
        this.sent.push(data);
      }

      close(): void {
        this.closed = true;
        this.readyState = 3;
      }
    }

    function makeBinaryAudioFrame(payload: string): Buffer {
      const hdr = Buffer.from('Path:audio\r\nContent-Type:audio/mpeg\r\n\r\n', 'utf8');
      const lenBuf = Buffer.alloc(2);
      lenBuf.writeUInt16BE(hdr.byteLength, 0);
      return Buffer.concat([lenBuf, hdr, Buffer.from(payload, 'utf8')]);
    }

    // 1) Happy path via native WebSocket
    let capturedUrl = '';
    let capturedHeaders: Record<string, string> = {};
    let createdSocket: FakeEdgeWebSocket | null = null;

    const okFactory: EdgeWebSocketFactory = (url, headers) => {
      capturedUrl = url;
      capturedHeaders = headers;
      const ws = new FakeEdgeWebSocket();
      createdSocket = ws;
      queueMicrotask(() => {
        ws.readyState = 1;
        ws.emit('open');
        ws.emit('message', { data: makeBinaryAudioFrame('MP3_PART_1') });
        ws.emit('message', { data: makeBinaryAudioFrame('MP3_PART_2') });
        ws.emit('message', { data: 'Path:turn.end\r\n\r\n' });
        // Trailing abrupt close after turn.end must be ignored
        ws.emit('close', { code: 1006 });
      });
      return ws;
    };

    const okProvider = new EdgeTtsProvider({
      timeoutMs: 8_000,
      webSocketFactory: okFactory,
    });
    const res = await okProvider.synthesize({
      text: 'Hola <script> & "chat"',
      voice: 'es-CO-GonzaloNeural',
      rate: '+10%',
      pitch: '-2Hz',
    });

    expect(capturedUrl).toContain(`Sec-MS-GEC-Version=${SEC_MS_GEC_VERSION}`);
    expect(capturedUrl).toMatch(/Sec-MS-GEC=[0-9A-F]{16}-[0-9A-F]{64}/);
    expect(capturedHeaders.Cookie).toMatch(/^muid=[0-9A-F]{32};$/);
    expect(createdSocket!.sent).toHaveLength(2);
    expect(createdSocket!.sent[1]).toContain('Hola &lt;script&gt; &amp; &quot;chat&quot;');
    expect(res.buffer.toString('utf8')).toBe('MP3_PART_1MP3_PART_2');
    expect(res.mimeType).toBe('audio/mpeg');

    // 2) Fast failure on pre-open handshake error (must NOT stall for timeoutMs: 8_000)
    const fastFailStart = Date.now();
    const failProvider = new EdgeTtsProvider({
      timeoutMs: 8_000,
      webSocketFactory: () => {
        const ws = new FakeEdgeWebSocket();
        queueMicrotask(() => {
          ws.emit('error', { message: 'Unexpected server response: 403' });
        });
        return ws;
      },
      fetchFn: async () =>
        new Response(null, { status: 200, headers: { date: new Date().toUTCString() } }),
    });

    await expect(
      failProvider.synthesize({
        text: 'Fallo rápido',
        voice: 'es-CO-GonzaloNeural',
        rate: '+0%',
        pitch: '+0Hz',
      }),
    ).rejects.toThrow(/handshake WebSocket/i);
    expect(Date.now() - fastFailStart).toBeLessThan(1_000);

    // 3) Clock skew recovery: 1x retry when server Date differs by > 60s
    resetEdgeDrmStateForTesting();
    let attempts = 0;
    const skewedProvider = new EdgeTtsProvider({
      timeoutMs: 8_000,
      webSocketFactory: () => {
        attempts += 1;
        const ws = new FakeEdgeWebSocket();
        queueMicrotask(() => {
          if (attempts === 1) {
            ws.emit('error', { message: '403 clock skew' });
          } else {
            ws.readyState = 1;
            ws.emit('open');
            ws.emit('message', { data: makeBinaryAudioFrame('SKEW_FIXED_MP3') });
            ws.emit('message', { data: 'Path:turn.end\r\n\r\n' });
          }
        });
        return ws;
      },
      fetchFn: async () =>
        new Response(null, {
          status: 200,
          headers: { date: new Date(Date.now() + 600_000).toUTCString() },
        }),
    });

    const recovered = await skewedProvider.synthesize({
      text: 'Reloj desfasado',
      voice: 'es-CO-GonzaloNeural',
      rate: '+0%',
      pitch: '+0Hz',
    });
    expect(attempts).toBe(2);
    expect(recovered.buffer.toString('utf8')).toBe('SKEW_FIXED_MP3');
    resetEdgeDrmStateForTesting();
  });

  it('formats BCP-47 script-subtag voices, throttles repeated clock-skew probes, awaits Blob frames on close, and fast-fails on real HTTP 403', async () => {
    expect(formatEdgeVoiceName('iu-Latn-CA-SiqiniqNeural')).toBe(
      'Microsoft Server Speech Text to Speech Voice (iu-Latn-CA, SiqiniqNeural)',
    );
    expect(formatEdgeVoiceName('zh-CN-liaoning-XiaobeiNeural')).toBe(
      'Microsoft Server Speech Text to Speech Voice (zh-CN-liaoning, XiaobeiNeural)',
    );

    // 1) Repeated 403 handshake errors do NOT re-run HEAD clock-skew probe on every phrase
    resetEdgeDrmStateForTesting();
    let headProbeCalls = 0;
    const repeated403Provider = new EdgeTtsProvider({
      timeoutMs: 8_000,
      webSocketFactory: () => {
        const listeners = new Map<string, Set<(...args: any[]) => void>>();
        let readyState = 0;
        const ws: EdgeWebSocketLike = {
          get readyState() {
            return readyState;
          },
          send() {},
          close() {
            readyState = 3;
          },
          addEventListener(type: string, fn: (...args: any[]) => void) {
            if (!listeners.has(type)) listeners.set(type, new Set());
            listeners.get(type)!.add(fn);
          },
          removeEventListener(type: string, fn: (...args: any[]) => void) {
            listeners.get(type)?.delete(fn);
          },
        };
        queueMicrotask(() => {
          for (const fn of listeners.get('error') ?? []) {
            fn({ message: 'Unexpected server response: 403' });
          }
        });
        return ws;
      },
      fetchFn: async () => {
        headProbeCalls += 1;
        return new Response(null, { status: 200, headers: { date: new Date().toUTCString() } });
      },
    });

    await expect(
      repeated403Provider.synthesize({
        text: 'Uno',
        voice: 'es-CO-GonzaloNeural',
        rate: '+0%',
        pitch: '+0Hz',
      }),
    ).rejects.toThrow(/handshake/i);
    await expect(
      repeated403Provider.synthesize({
        text: 'Dos',
        voice: 'es-CO-GonzaloNeural',
        rate: '+0%',
        pitch: '+0Hz',
      }),
    ).rejects.toThrow(/handshake/i);
    expect(headProbeCalls).toBe(1);

    // 2) Blob audio frames followed by clean close (code 1000) resolve cleanly after arrayBuffer() completes
    const makeBlobAudioFrame = (payload: string) => {
      const header = Buffer.from('Path:audio\r\nContent-Type:audio/mpeg\r\n', 'utf8');
      const len = Buffer.alloc(2);
      len.writeUInt16BE(header.byteLength, 0);
      return new Blob([Buffer.concat([len, header, Buffer.from(payload, 'utf8')])]);
    };

    const blobProvider = new EdgeTtsProvider({
      timeoutMs: 4_000,
      webSocketFactory: () => {
        const listeners = new Map<string, Set<(...args: any[]) => void>>();
        const emit = (type: string, ev?: unknown) => {
          for (const fn of [...(listeners.get(type) ?? [])]) fn(ev);
        };
        let readyState = 0;
        const ws: EdgeWebSocketLike = {
          get readyState() {
            return readyState;
          },
          send() {},
          close() {
            readyState = 3;
          },
          addEventListener(type: string, fn: (...args: any[]) => void) {
            if (!listeners.has(type)) listeners.set(type, new Set());
            listeners.get(type)!.add(fn);
          },
          removeEventListener(type: string, fn: (...args: any[]) => void) {
            listeners.get(type)?.delete(fn);
          },
        };
        queueMicrotask(() => {
          readyState = 1;
          emit('open');
          emit('message', { data: makeBlobAudioFrame('BLOB_AUDIO_OK') });
          emit('close', { code: 1000, reason: '' });
        });
        return ws;
      },
    });
    const blobRes = await blobProvider.synthesize({
      text: 'Blob test',
      voice: 'es-CO-GonzaloNeural',
      rate: '+0%',
      pitch: '+0Hz',
    });
    expect(blobRes.buffer.toString('utf8')).toBe('BLOB_AUDIO_OK');

    // 3) Real Node WebSocket handshake against local HTTP 403 server rejects fast (< 1s, not 8s)
    const server403 = http.createServer((_req, res) => {
      res.writeHead(403, { Date: new Date().toUTCString() });
      res.end('Forbidden');
    });
    await new Promise<void>((resolve) => server403.listen(0, '127.0.0.1', resolve));
    const port403 = (server403.address() as { port: number }).port;
    try {
      const t0 = Date.now();
      const realWs403 = new EdgeTtsProvider({
        timeoutMs: 8_000,
        webSocketFactory: (_url, headers) => {
          const NodeWS = globalThis.WebSocket as unknown as new (
            url: string,
            opts: { headers: Record<string, string> },
          ) => EdgeWebSocketLike;
          return new NodeWS(`ws://127.0.0.1:${port403}/edge/v1`, { headers });
        },
        fetchFn: async () =>
          new Response(null, { status: 200, headers: { date: new Date().toUTCString() } }),
      });
      await expect(
        realWs403.synthesize({
          text: 'Real 403',
          voice: 'es-CO-GonzaloNeural',
          rate: '+0%',
          pitch: '+0Hz',
        }),
      ).rejects.toThrow(/handshake/i);
      expect(Date.now() - t0).toBeLessThan(1_000);
    } finally {
      await new Promise<void>((resolve) => server403.close(() => resolve()));
      resetEdgeDrmStateForTesting();
    }
  });

  it('recovers from HTTP 403 clock skew in listEdgeVoices() using server Date header', async () => {
    resetEdgeDrmStateForTesting();
    const seenUrls: string[] = [];
    const voices = await listEdgeVoices({
      timeoutMs: 2_000,
      fetchFn: async (input) => {
        seenUrls.push(String(input));
        if (seenUrls.length === 1) {
          return new Response('Forbidden', {
            status: 403,
            headers: { date: new Date(Date.now() + 600_000).toUTCString() },
          });
        }
        return new Response(
          JSON.stringify([{ ShortName: 'es-CO-GonzaloNeural', Gender: 'Male', Locale: 'es-CO' }]),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      },
    });
    expect(seenUrls).toHaveLength(2);
    expect(seenUrls[0]).not.toBe(seenUrls[1]);
    expect(voices).toEqual([{ ShortName: 'es-CO-GonzaloNeural', Gender: 'Male', Locale: 'es-CO' }]);
    resetEdgeDrmStateForTesting();
  });

  it('rejects listEdgeVoices() on timeout even if fetchFn or res.json() ignores AbortSignal, and aborts clock-skew probe cleanly', async () => {
    resetEdgeDrmStateForTesting();

    await expect(
      listEdgeVoices({
        timeoutMs: 40,
        fetchFn: () => new Promise(() => {}),
      }),
    ).rejects.toMatchObject({
      name: 'TimeoutError',
      message: 'Edge voices list timeout tras 40ms',
    });

    await expect(
      listEdgeVoices({
        timeoutMs: 40,
        fetchFn: async () =>
          ({
            ok: true,
            status: 200,
            headers: new Headers(),
            json: () => new Promise(() => {}),
          }) as unknown as Response,
      }),
    ).rejects.toMatchObject({
      name: 'TimeoutError',
      message: 'Edge voices list timeout tras 40ms',
    });

    const controller = new AbortController();
    let probeStarted!: () => void;
    const probeStartedPromise = new Promise<void>((resolve) => {
      probeStarted = resolve;
    });
    const abortingProvider = new EdgeTtsProvider({
      timeoutMs: 0,
      webSocketFactory: () => {
        const listeners = new Map<string, (...args: any[]) => void>();
        const ws: EdgeWebSocketLike = {
          readyState: 0,
          send() {},
          close() {},
          addEventListener(type, fn) {
            listeners.set(type, fn);
          },
          removeEventListener(type) {
            listeners.delete(type);
          },
        };
        queueMicrotask(() => listeners.get('error')?.({ message: '403' }));
        return ws;
      },
      fetchFn: () => {
        probeStarted();
        return new Promise(() => {});
      },
    });

    const synthPromise = abortingProvider.synthesize(
      {
        text: 'Abortar durante probe',
        voice: 'es-CO-GonzaloNeural',
        rate: '+0%',
        pitch: '+0Hz',
      },
      { signal: controller.signal },
    );

    await probeStartedPromise;
    controller.abort();
    await expect(synthPromise).rejects.toMatchObject({ name: 'AbortError' });
    resetEdgeDrmStateForTesting();
  });
});

describe('TtsManager', () => {
  const settings = TtsSettingsSchema.parse({});

  it('hits in-RAM cache for repeated phrases and avoids redundant synthesis', async () => {
    let calls = 0;
    const edgeMock: TtsProvider = {
      name: 'edge',
      async synthesize() {
        calls += 1;
        return { buffer: Buffer.from('FAKE_MP3'), mimeType: 'audio/mpeg', provider: 'edge' };
      },
    };
    const sapiMock: TtsProvider = {
      name: 'sapi',
      async synthesize() {
        return { buffer: Buffer.from('FAKE_WAV'), mimeType: 'audio/wav', provider: 'sapi' };
      },
    };

    const manager = new TtsManager({ edgeProvider: edgeMock, sapiProvider: sapiMock });
    const first = await manager.synthesize('Hola mundo', settings);
    const second = await manager.synthesize('Hola mundo', settings);

    expect(first.cacheHit).toBe(false);
    expect(second.cacheHit).toBe(true);
    expect(first.audioId).toBe(second.audioId);
    expect(calls).toBe(1);
  });

  it('automatically falls back to SAPI5 when Edge TTS fails in auto mode', async () => {
    const edgeFailing: TtsProvider = {
      name: 'edge',
      async synthesize() {
        throw new Error('403 Forbidden Sec-MS-GEC');
      },
    };
    const sapiMock: TtsProvider = {
      name: 'sapi',
      async synthesize() {
        return { buffer: Buffer.from('RIFF_WAV'), mimeType: 'audio/wav', provider: 'sapi' };
      },
    };

    const manager = new TtsManager({ edgeProvider: edgeFailing, sapiProvider: sapiMock });
    const result = await manager.synthesize('Prueba respaldo', settings);

    expect(result.provider).toBe('sapi');
    expect(result.mimeType).toBe('audio/wav');
    expect(result.usedFallback).toBe(true);
    expect(manager.getAudio(result.audioId)?.buffer.toString()).toBe('RIFF_WAV');
  });

  it('does NOT fall back to SAPI and does NOT trip breaker when aborted via AbortSignal', async () => {
    let edgeCalls = 0;
    let sapiCalls = 0;

    const edgeMock: TtsProvider = {
      name: 'edge',
      async synthesize(_req, opts) {
        edgeCalls += 1;
        if (opts?.signal?.aborted) {
          const err = new Error('Operación de síntesis TTS abortada');
          err.name = 'AbortError';
          throw err;
        }
        throw new Error('Edge fatal error');
      },
    };

    const sapiMock: TtsProvider = {
      name: 'sapi',
      async synthesize() {
        sapiCalls += 1;
        return { buffer: Buffer.from('RIFF_WAV'), mimeType: 'audio/wav', provider: 'sapi' };
      },
    };

    const manager = new TtsManager({
      edgeProvider: edgeMock,
      sapiProvider: sapiMock,
      edgeFailureThreshold: 3,
    });

    const controller = new AbortController();
    controller.abort();

    await expect(
      manager.synthesize('Prueba abort', settings, { signal: controller.signal }),
    ).rejects.toThrow(/abortada/);

    expect(edgeCalls).toBe(0);
    expect(sapiCalls).toBe(0);
  });

  it('distinguishes language and voice in SAPI fallback cache keys', async () => {
    const capturedVoices: string[] = [];
    const edgeFailing: TtsProvider = {
      name: 'edge',
      async synthesize() {
        throw new Error('Edge connection failed');
      },
    };
    const sapiMock: TtsProvider = {
      name: 'sapi',
      async synthesize(req) {
        capturedVoices.push(req.voice);
        return {
          buffer: Buffer.from(`SAPI_${req.voice}`),
          mimeType: 'audio/wav',
          provider: 'sapi',
        };
      },
    };

    const manager = new TtsManager({ edgeProvider: edgeFailing, sapiProvider: sapiMock });

    const spanish = await manager.synthesize('Hola', {
      ...settings,
      voice: 'es-CO-GonzaloNeural',
    });
    const english = await manager.synthesize('Hola', {
      ...settings,
      voice: 'en-US-JennyNeural',
    });

    expect(spanish.audioId).not.toBe(english.audioId);
    expect(capturedVoices).toEqual(['es-CO-GonzaloNeural', 'en-US-JennyNeural']);
  });

  it('circuit breaker opens after 3 failures, bypasses Edge during cooldown, probes half-open and closes on success', async () => {
    let now = 1000;
    let edgeCalls = 0;
    let edgeShouldFail = true;
    let sapiCalls = 0;

    const edgeMock: TtsProvider = {
      name: 'edge',
      async synthesize() {
        edgeCalls += 1;
        if (edgeShouldFail) {
          throw new Error('Edge 503 Service Unavailable');
        }
        return { buffer: Buffer.from('EDGE_AUDIO'), mimeType: 'audio/mpeg', provider: 'edge' };
      },
    };

    const sapiMock: TtsProvider = {
      name: 'sapi',
      async synthesize() {
        sapiCalls += 1;
        return { buffer: Buffer.from('SAPI_AUDIO'), mimeType: 'audio/wav', provider: 'sapi' };
      },
    };

    const manager = new TtsManager({
      edgeProvider: edgeMock,
      sapiProvider: sapiMock,
      edgeFailureThreshold: 3,
      edgeCooldownMs: 60_000,
      nowFn: () => now,
    });

    // 1st failure
    const r1 = await manager.synthesize('Frase 1', settings);
    expect(r1.usedFallback).toBe(true);
    expect(edgeCalls).toBe(1);
    expect(sapiCalls).toBe(1);

    // 2nd failure
    const r2 = await manager.synthesize('Frase 2', settings);
    expect(r2.usedFallback).toBe(true);
    expect(edgeCalls).toBe(2);
    expect(sapiCalls).toBe(2);

    // 3rd failure -> circuit breaker opens!
    const r3 = await manager.synthesize('Frase 3', settings);
    expect(r3.usedFallback).toBe(true);
    expect(edgeCalls).toBe(3);
    expect(sapiCalls).toBe(3);

    // Advance 10s (within 60s cooldown): circuit is open -> Edge is bypassed completely
    now += 10_000;
    const r4 = await manager.synthesize('Frase 4', settings);
    expect(r4.usedFallback).toBe(true);
    expect(edgeCalls).toBe(3); // Edge not invoked!
    expect(sapiCalls).toBe(4);

    // Advance past cooldown (65s elapsed): half-open probe
    now += 55_000;
    edgeShouldFail = false; // Edge restored

    const r5 = await manager.synthesize('Frase 5', settings);
    expect(r5.usedFallback).toBe(false);
    expect(r5.provider).toBe('edge');
    expect(edgeCalls).toBe(4); // Edge probed
    expect(sapiCalls).toBe(4); // SAPI not needed

    // Circuit is now closed, normal operation resumed
    const r6 = await manager.synthesize('Frase 6', settings);
    expect(r6.usedFallback).toBe(false);
    expect(r6.provider).toBe('edge');
    expect(edgeCalls).toBe(5);
  });

  it('half-open probe re-opens circuit breaker if probe fails', async () => {
    let now = 1000;
    let edgeCalls = 0;

    const edgeFailing: TtsProvider = {
      name: 'edge',
      async synthesize() {
        edgeCalls += 1;
        throw new Error('Edge fail');
      },
    };

    const sapiMock: TtsProvider = {
      name: 'sapi',
      async synthesize() {
        return { buffer: Buffer.from('SAPI_AUDIO'), mimeType: 'audio/wav', provider: 'sapi' };
      },
    };

    const manager = new TtsManager({
      edgeProvider: edgeFailing,
      sapiProvider: sapiMock,
      edgeFailureThreshold: 3,
      edgeCooldownMs: 60_000,
      nowFn: () => now,
    });

    // Trip circuit with 3 failures
    await manager.synthesize('M1', settings);
    await manager.synthesize('M2', settings);
    await manager.synthesize('M3', settings);
    expect(edgeCalls).toBe(3);

    // Advance past cooldown: half-open probe executes and fails
    now += 65_000;
    await manager.synthesize('M4', settings);
    expect(edgeCalls).toBe(4);

    // Circuit must re-open for another cooldown window: Edge bypassed
    now += 5_000;
    await manager.synthesize('M5', settings);
    expect(edgeCalls).toBe(4); // Edge skipped
  });

  it('serves already-cached SAPI5 fallback phrases without blocking on Edge while Edge is failing or half-open', async () => {
    let now = 1_000;
    let edgeCalls = 0;
    let sapiCalls = 0;
    let edgeShouldFail = true;

    const edgeMock: TtsProvider = {
      name: 'edge',
      async synthesize() {
        edgeCalls += 1;
        if (edgeShouldFail) {
          throw new Error('Edge 403');
        }
        return { buffer: Buffer.from('EDGE_OK'), mimeType: 'audio/mpeg', provider: 'edge' };
      },
    };
    const sapiMock: TtsProvider = {
      name: 'sapi',
      async synthesize(req) {
        sapiCalls += 1;
        return { buffer: Buffer.from(`SAPI:${req.text}`), mimeType: 'audio/wav', provider: 'sapi' };
      },
    };

    const manager = new TtsManager({
      edgeProvider: edgeMock,
      sapiProvider: sapiMock,
      edgeFailureThreshold: 3,
      edgeCooldownMs: 60_000,
      nowFn: () => now,
    });

    // 1st failure caches "Hola" in SAPI
    const r1 = await manager.synthesize('Hola', settings);
    expect(r1).toMatchObject({ provider: 'sapi', cacheHit: false, usedFallback: true });
    expect(edgeCalls).toBe(1);
    expect(sapiCalls).toBe(1);

    // Repeating "Hola" while Edge is failing (consecutiveEdgeFailures === 1) must NOT call Edge again
    const r2 = await manager.synthesize('Hola', settings);
    expect(r2).toMatchObject({ provider: 'sapi', cacheHit: true, usedFallback: true });
    expect(edgeCalls).toBe(1);
    expect(sapiCalls).toBe(1);

    // Trip breaker with 2 more uncached failures
    await manager.synthesize('Otra 1', settings);
    await manager.synthesize('Otra 2', settings);
    expect(edgeCalls).toBe(3);

    // Advance past cooldown (half-open window): cached SAPI phrase "Hola" STILL returns without probing Edge
    now += 65_000;
    const r3 = await manager.synthesize('Hola', settings);
    expect(r3).toMatchObject({ provider: 'sapi', cacheHit: true, usedFallback: true });
    expect(edgeCalls).toBe(3);

    // Uncached phrase probes Edge; when Edge recovers, subsequent "Hola" returns to Edge
    edgeShouldFail = false;
    const r4 = await manager.synthesize('Nueva frase', settings);
    expect(r4).toMatchObject({ provider: 'edge', cacheHit: false, usedFallback: false });
    expect(edgeCalls).toBe(4);

    const r5 = await manager.synthesize('Hola', settings);
    expect(r5).toMatchObject({ provider: 'edge', cacheHit: false, usedFallback: false });
    expect(edgeCalls).toBe(5);
  });

  it('dispose() delegates to edge and sapi providers', async () => {
    let edgeDisposed = false;
    let sapiDisposed = false;

    const edgeMock: TtsProvider = {
      name: 'edge',
      synthesize: async () => ({ buffer: Buffer.alloc(0), mimeType: '', provider: 'edge' }),
      dispose: async () => {
        edgeDisposed = true;
      },
    };

    const sapiMock: TtsProvider = {
      name: 'sapi',
      synthesize: async () => ({ buffer: Buffer.alloc(0), mimeType: '', provider: 'sapi' }),
      dispose: async () => {
        sapiDisposed = true;
      },
    };

    const manager = new TtsManager({ edgeProvider: edgeMock, sapiProvider: sapiMock });
    await manager.dispose();

    expect(edgeDisposed).toBe(true);
    expect(sapiDisposed).toBe(true);
  });
});

describe('SapiFallbackProvider', () => {
  it('passes chat text safely through environment variables with windowsHide=true and cleans up temp file', async () => {
    let capturedText = '';
    let capturedOutPath = '';
    let wasHidden = false;

    const provider = new SapiFallbackProvider({
      platform: 'win32',
      execFn: async (_file, _args, opts) => {
        capturedText = opts.env.YT_TTS_TEXT ?? '';
        capturedOutPath = opts.env.YT_TTS_OUT ?? '';
        wasHidden = opts.windowsHide;
        await fs.writeFile(capturedOutPath, Buffer.from('RIFF_TEST_WAV'));
        return { stdout: '', stderr: '' };
      },
    });

    const payload = "texto malicioso '; Remove-Item C:\\nope #";
    const res = await provider.synthesize({
      text: payload,
      voice: 'es-CO-GonzaloNeural',
      rate: '+20%',
      pitch: '+0Hz',
    });

    expect(wasHidden).toBe(true);
    expect(capturedText).toBe(payload);
    expect(res.mimeType).toBe('audio/wav');
    expect(res.buffer.toString()).toBe('RIFF_TEST_WAV');
    await expect(fs.stat(capturedOutPath)).rejects.toThrow();
    expect(ratePercentToSapiScale('+50%')).toBe(5);
    expect(ratePercentToSapiScale('-30%')).toBe(-3);
  });

  it('uses persistent worker for multiple phrases with a single spawn', async () => {
    let spawnCount = 0;
    const stdin = new PassThrough();
    const stdout = new PassThrough();
    const mockChild = new EventEmitter() as any;
    mockChild.stdin = stdin;
    mockChild.stdout = stdout;
    mockChild.stderr = new PassThrough();
    mockChild.exitCode = null;
    mockChild.kill = vi.fn(() => {
      mockChild.exitCode = 0;
      mockChild.emit('exit', 0, null);
    });

    const rl = readline.createInterface({ input: stdin, terminal: false });
    const receivedRequests: any[] = [];
    rl.on('line', async (line) => {
      const parsed = JSON.parse(line);
      receivedRequests.push(parsed);
      await fs.writeFile(parsed.outPath, Buffer.from(`WAV_${parsed.id}`));
      stdout.write(JSON.stringify({ id: parsed.id, ok: true }) + '\n');
    });

    const spawnFn: SapiSpawnFn = (_cmd, _args, _opts) => {
      spawnCount += 1;
      return mockChild;
    };

    const provider = new SapiFallbackProvider({
      platform: 'win32',
      spawnFn,
    });

    const res1 = await provider.synthesize({
      text: 'Primera frase',
      voice: 'es-CO-GonzaloNeural',
      rate: '+10%',
      pitch: '+0Hz',
    });
    const res2 = await provider.synthesize({
      text: 'Segunda frase',
      voice: 'es-CO-GonzaloNeural',
      rate: '-10%',
      pitch: '+0Hz',
    });

    expect(spawnCount).toBe(1);
    expect(receivedRequests).toHaveLength(2);
    expect(receivedRequests[0].text).toBe('Primera frase');
    expect(receivedRequests[0].rate).toBe(1);
    expect(receivedRequests[1].text).toBe('Segunda frase');
    expect(receivedRequests[1].rate).toBe(-1);
    expect(res1.buffer.toString()).toBe(`WAV_${receivedRequests[0].id}`);
    expect(res2.buffer.toString()).toBe(`WAV_${receivedRequests[1].id}`);

    await provider.dispose();
    expect(mockChild.kill).toHaveBeenCalled();
  });

  it('recovers cleanly by discarding worker on timeout and auto-respawning on next phrase', async () => {
    let spawnCount = 0;

    const spawnFn: SapiSpawnFn = () => {
      spawnCount += 1;
      const stdin = new PassThrough();
      const stdout = new PassThrough();
      const child = new EventEmitter() as any;
      child.stdin = stdin;
      child.stdout = stdout;
      child.stderr = new PassThrough();
      child.exitCode = null;
      child.kill = vi.fn(() => {
        child.exitCode = 1;
        child.emit('exit', 1, 'SIGKILL');
      });

      const rl = readline.createInterface({ input: stdin, terminal: false });
      rl.on('line', async (line) => {
        const req = JSON.parse(line);
        if (req.text === 'Timeout me') {
          // Do not reply, simulate hang
          return;
        }
        await fs.writeFile(req.outPath, Buffer.from('RECOVERED_WAV'));
        stdout.write(JSON.stringify({ id: req.id, ok: true }) + '\n');
      });

      return child;
    };

    const provider = new SapiFallbackProvider({
      platform: 'win32',
      timeoutMs: 50,
      spawnFn,
    });

    // 1st call hangs and times out
    await expect(
      provider.synthesize({
        text: 'Timeout me',
        voice: 'es-CO-GonzaloNeural',
        rate: '+0%',
        pitch: '+0Hz',
      }),
    ).rejects.toThrow(/timeout tras 50ms/);

    expect(spawnCount).toBe(1);

    // 2nd call auto-respawns a clean worker and succeeds
    const recovered = await provider.synthesize({
      text: 'Recuperado',
      voice: 'es-CO-GonzaloNeural',
      rate: '+0%',
      pitch: '+0Hz',
    });

    expect(spawnCount).toBe(2);
    expect(recovered.buffer.toString()).toBe('RECOVERED_WAV');

    await provider.dispose();
  });

  it.runIf(process.platform === 'win32')(
    'synthesizes real SAPI audio using persistent powershell worker on Windows',
    async () => {
      const provider = new SapiFallbackProvider();
      const res = await provider.synthesize({
        text: 'Prueba de voz en español con tildes',
        voice: 'es-CO-GonzaloNeural',
        rate: '+0%',
        pitch: '+0Hz',
      });
      expect(res.provider).toBe('sapi');
      expect(res.mimeType).toBe('audio/wav');
      expect(res.buffer.byteLength).toBeGreaterThan(1000);
      expect(res.buffer.subarray(0, 4).toString('ascii')).toBe('RIFF');
      expect(res.buffer.readUInt32LE(4)).toBe(res.buffer.byteLength - 8);
      await provider.dispose();
    },
    15_000,
  );

  it('rejects queued requests and does not spawn a worker after dispose()', async () => {
    let spawnCount = 0;
    const spawnFn: any = () => {
      spawnCount += 1;
      const stdin = new PassThrough();
      const stdout = new PassThrough();
      const child: any = new EventEmitter();
      child.stdin = stdin;
      child.stdout = stdout;
      child.stderr = new PassThrough();
      child.exitCode = null;
      child.kill = () => {
        child.exitCode = 1;
        child.emit('exit', 1, 'SIGKILL');
      };
      return child;
    };

    const provider = new SapiFallbackProvider({
      platform: 'win32',
      timeoutMs: 2_000,
      spawnFn,
    });

    const p1 = provider.synthesize({
      text: 'En curso',
      voice: 'es-CO-GonzaloNeural',
      rate: '+0%',
      pitch: '+0Hz',
    });
    const p2 = provider.synthesize({
      text: 'En cola sin signal',
      voice: 'es-CO-GonzaloNeural',
      rate: '+0%',
      pitch: '+0Hz',
    });

    const p1Promise = p1.then(
      () => null,
      (err: Error) => err,
    );
    const p2Promise = p2.then(
      () => null,
      (err: Error) => err,
    );

    await new Promise((r) => setTimeout(r, 15));
    await provider.dispose();

    expect((await p1Promise)?.message).toMatch(/desechado/i);
    expect((await p2Promise)?.message).toMatch(/desechado/i);
    await expect(
      provider.synthesize({
        text: 'Post dispose',
        voice: 'es-CO-GonzaloNeural',
        rate: '+0%',
        pitch: '+0Hz',
      }),
    ).rejects.toThrow(/desechado/i);
    expect(spawnCount).toBe(1);
  });

  it('rejects immediately if worker stdin is destroyed/non-writable', async () => {
    const spawnFn: SapiSpawnFn = () => {
      const stdin = new PassThrough();
      stdin.destroy();
      const stdout = new PassThrough();
      const child: any = new EventEmitter();
      child.stdin = stdin;
      child.stdout = stdout;
      child.stderr = new PassThrough();
      child.exitCode = null;
      child.kill = vi.fn();
      return child;
    };

    const provider = new SapiFallbackProvider({
      platform: 'win32',
      timeoutMs: 5_000,
      spawnFn,
    });

    await expect(
      provider.synthesize({
        text: 'Fallo inmediato',
        voice: 'es-CO-GonzaloNeural',
        rate: '+0%',
        pitch: '+0Hz',
      }),
    ).rejects.toThrow(/stdin no disponible/i);

    await provider.dispose();
  });

  it('ignores delayed exit from a timed-out discarded worker so next worker completes cleanly', async () => {
    let spawnCount = 0;

    const spawnFn: SapiSpawnFn = () => {
      spawnCount += 1;
      const mySpawn = spawnCount;
      const stdin = new PassThrough();
      const stdout = new PassThrough();
      const child: any = new EventEmitter();
      child.stdin = stdin;
      child.stdout = stdout;
      child.stderr = new PassThrough();
      child.exitCode = null;
      child.kill = () => {
        setTimeout(() => {
          child.exitCode = 1;
          child.emit('exit', 1, 'SIGKILL');
        }, 25);
      };

      const rl = readline.createInterface({ input: stdin, terminal: false });
      rl.on('line', async (line) => {
        const req = JSON.parse(line);
        if (mySpawn === 1) {
          return;
        }
        await new Promise((r) => setTimeout(r, 55));
        await fs.writeFile(req.outPath, Buffer.from('WORKER2_OK'));
        stdout.write(JSON.stringify({ id: req.id, ok: true }) + '\n');
      });

      return child;
    };

    const provider = new SapiFallbackProvider({
      platform: 'win32',
      timeoutMs: 120,
      spawnFn,
    });

    await expect(
      provider.synthesize({
        text: 'Timeout 1',
        voice: 'es-CO-GonzaloNeural',
        rate: '+0%',
        pitch: '+0Hz',
      }),
    ).rejects.toThrow(/timeout tras 120ms/);

    const res2 = await provider.synthesize({
      text: 'Debe sobrevivir al exit tardío del worker 1',
      voice: 'es-CO-GonzaloNeural',
      rate: '+0%',
      pitch: '+0Hz',
    });
    expect(spawnCount).toBe(2);
    expect(res2.buffer.toString()).toBe('WORKER2_OK');

    await provider.dispose();
  });

  it('aborts a mutex-queued request immediately without waiting for an in-flight worker call', async () => {
    let releaseFirst: (() => void) | null = null;
    const spawnFn: SapiSpawnFn = () => {
      const stdin = new PassThrough();
      const stdout = new PassThrough();
      const child: any = new EventEmitter();
      child.stdin = stdin;
      child.stdout = stdout;
      child.stderr = new PassThrough();
      child.exitCode = null;
      child.kill = vi.fn();

      const rl = readline.createInterface({ input: stdin, terminal: false });
      rl.on('line', async (line) => {
        const req = JSON.parse(line);
        if (req.text === 'Lento 1') {
          await new Promise<void>((resolve) => {
            releaseFirst = resolve;
          });
        }
        await fs.writeFile(req.outPath, Buffer.from(`WAV:${req.text}`));
        stdout.write(JSON.stringify({ id: req.id, ok: true }) + '\n');
      });

      return child;
    };

    const provider = new SapiFallbackProvider({
      platform: 'win32',
      timeoutMs: 5_000,
      spawnFn,
    });

    const p1 = provider.synthesize({
      text: 'Lento 1',
      voice: 'es-CO-GonzaloNeural',
      rate: '+0%',
      pitch: '+0Hz',
    });

    await expect.poll(() => releaseFirst !== null).toBe(true);

    const abort2 = new AbortController();
    const p2 = provider.synthesize(
      {
        text: 'Abortado en cola',
        voice: 'es-CO-GonzaloNeural',
        rate: '+0%',
        pitch: '+0Hz',
      },
      { signal: abort2.signal },
    );

    abort2.abort();
    const p2Outcome = await Promise.race([
      p2.then(
        () => 'resolved',
        (err: Error) => err.name,
      ),
      new Promise<string>((r) => setTimeout(() => r('hung'), 100)),
    ]);
    expect(p2Outcome).toBe('AbortError');

    // First call and subsequent third call must still succeed without deadlocking the mutex
    releaseFirst!();
    const res1 = await p1;
    expect(res1.buffer.toString()).toBe('WAV:Lento 1');

    const res3 = await provider.synthesize({
      text: 'Tercero OK',
      voice: 'es-CO-GonzaloNeural',
      rate: '+0%',
      pitch: '+0Hz',
    });
    expect(res3.buffer.toString()).toBe('WAV:Tercero OK');

    await provider.dispose();
  });

  it.runIf(process.platform === 'win32')(
    'cleans up temp WAV file on real Windows mid-Speak abort without leaking files',
    async () => {
      const os = await import('node:os');
      const path = await import('node:path');
      const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'yt-sapi-abort-'));
      try {
        const provider = new SapiFallbackProvider({ tempDir: tmpDir, timeoutMs: 8_000 });
        // Warm up the worker first so the second call enters Speak() immediately
        await provider.synthesize({
          text: 'Inicio',
          voice: 'es-CO-GonzaloNeural',
          rate: '+0%',
          pitch: '+0Hz',
        });

        const longText =
          'Esta es una oración suficientemente larga para forzar un aborto durante la escritura del archivo WAV. '.repeat(
            40,
          );
        const controller = new AbortController();
        const promise = provider.synthesize(
          {
            text: longText,
            voice: 'es-CO-GonzaloNeural',
            rate: '-50%',
            pitch: '+0Hz',
          },
          { signal: controller.signal },
        );
        setTimeout(() => controller.abort(), 30);

        await expect(promise).rejects.toThrow(/abortada/i);
        const leftovers = await fs.readdir(tmpDir);
        expect(leftovers).toEqual([]);
        await provider.dispose();
      } finally {
        await fs.rm(tmpDir, { recursive: true, force: true });
      }
    },
    15_000,
  );
});
