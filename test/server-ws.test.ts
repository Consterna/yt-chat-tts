import { EventEmitter } from 'node:events';
import net from 'node:net';
import { describe, expect, it } from 'vitest';
import {
  OBS_MONITOR_AND_OUTPUT,
  OBS_MONITOR_ONLY,
  ObsBridge,
  type ObsClientLike,
} from '../src/obs/obs-bridge.js';
import { RuntimeController } from '../src/pipeline/runtime.js';
import { buildServer } from '../src/server/app.js';
import { ConfigStore } from '../src/shared/db.js';
import { HybridChatSource } from '../src/sources/hybrid-source.js';
import type { ChatSource, SourceCallbacks } from '../src/sources/types.js';
import type { TtsProvider } from '../src/tts/edge-tts-provider.js';
import { TtsManager } from '../src/tts/tts-manager.js';

interface NativeWebSocket {
  readyState: number;
  onopen: (() => void) | null;
  onmessage: ((ev: { data: unknown }) => void) | null;
  onerror: ((ev: unknown) => void) | null;
  onclose: (() => void) | null;
  send(data: string): void;
  close(): void;
}

const NativeWS = (globalThis as unknown as { WebSocket: new (url: string) => NativeWebSocket })
  .WebSocket;

class FakeObsClient extends EventEmitter implements ObsClientLike {
  calls: Array<{ type: string; data: unknown }> = [];

  async connect(): Promise<void> {}
  async disconnect(): Promise<void> {}
  async call(type: any, data: any): Promise<any> {
    this.calls.push({ type, data });
    if (type === 'GetInputAudioMonitorType') {
      return { monitorType: OBS_MONITOR_ONLY };
    }
    return undefined;
  }
}

describe('Server + Runtime + OBS integration', () => {
  async function createHarness(options?: { obsPassword?: string; heartbeatIntervalMs?: number }) {
    let sourceCb: SourceCallbacks | null = null;
    const fakeSource: ChatSource = {
      name: 'mock',
      async start(_target, cb) {
        sourceCb = cb;
        cb.onStatus({
          state: 'connected',
          activeProvider: 'mock',
          target: 'mock',
          resolvedVideoId: 'MOCK_1',
          message: 'Mock OK',
          reconnectAttempts: 0,
          quotaUnitsUsed: 0,
        });
      },
      async stop() {},
    };

    const obsClient = new FakeObsClient();
    const obsBridge = new ObsBridge({
      reconnectMs: 50,
      clientFactory: () => obsClient,
    });

    const edgeProvider: TtsProvider = {
      name: 'edge',
      async synthesize(req) {
        return {
          buffer: Buffer.from(`MP3:${req.text}`),
          mimeType: 'audio/mpeg',
          provider: 'edge',
        };
      },
    };

    const configStore = new ConfigStore({
      dbPath: ':memory:',
      envDefaults: {
        target: 'mock',
        sourceMode: 'mock',
        obs: { password: options?.obsPassword ?? '' },
      },
    });
    const chatSource = new HybridChatSource({ mockFactory: () => fakeSource });
    const ttsManager = new TtsManager({ edgeProvider });

    const runtime = new RuntimeController({
      configStore,
      chatSource,
      ttsManager,
      obsBridge,
    });
    const app = await buildServer({
      runtime,
      heartbeatIntervalMs: options?.heartbeatIntervalMs,
    });
    await runtime.start();

    return {
      app,
      configStore,
      runtime,
      obsClient,
      emitChat: (text: string, id = 'c1', authorName = 'Tester', authorId = 'UC_test') =>
        sourceCb?.onEvent({
          id,
          source: 'mock',
          kind: 'text',
          priority: 'normal',
          authorId,
          authorName,
          isOwner: false,
          isModerator: false,
          isMember: false,
          isVerified: false,
          text,
          publishedAt: new Date().toISOString(),
        }),
    };
  }

  it('serves health, state, security headers, config PATCH, and audio endpoint', async () => {
    const h = await createHarness();
    try {
      const healthRes = await h.app.inject({ method: 'GET', url: '/api/health' });
      expect(healthRes.statusCode).toBe(200);
      expect(healthRes.headers['x-content-type-options']).toBe('nosniff');
      expect(healthRes.headers['cross-origin-resource-policy']).toBe('same-origin');
      const csp = String(healthRes.headers['content-security-policy'] ?? '');
      expect(csp).toContain("script-src 'self'");
      expect(csp).toContain("style-src 'self'");
      expect(csp).not.toContain("'unsafe-inline'");
      expect(healthRes.json()).toMatchObject({ ok: true, obsConnected: true, playerCount: 0 });

      const invalidAudioRes = await h.app.inject({ method: 'GET', url: '/api/audio/bad..id' });
      expect(invalidAudioRes.statusCode).toBe(400);

      const shortAudioRes = await h.app.inject({ method: 'GET', url: '/api/audio/abc123' });
      expect(shortAudioRes.statusCode).toBe(400);

      const badPatch = await h.app.inject({
        method: 'PATCH',
        url: '/api/config',
        payload: { tts: { maxQueueSize: 99999 } },
      });
      expect(badPatch.statusCode).toBe(400);

      await h.app.inject({
        method: 'POST',
        url: '/api/control/test_speech',
        payload: { text: '<img src=x onerror=alert(1)>' },
      });

      await new Promise((r) => setTimeout(r, 30));
      const snap = h.runtime.getSnapshot();
      expect(snap.currentSpeech?.item.spokenText).toContain('<img src=x onerror=alert(1)>');

      const voicesRes = await h.app.inject({ method: 'GET', url: '/api/voices' });
      expect(voicesRes.statusCode).toBe(200);
      const voicesJson = voicesRes.json() as {
        voices: Array<{ ShortName: string; Locale: string }>;
      };
      expect(voicesJson.voices.length).toBeGreaterThan(0);
      expect(voicesJson.voices.some((v) => v.ShortName === 'es-CO-GonzaloNeural')).toBe(true);
      const firstEs = voicesJson.voices.findIndex((v) => v.Locale.startsWith('es-'));
      const firstEn = voicesJson.voices.findIndex((v) => v.Locale.startsWith('en-'));
      if (firstEs !== -1 && firstEn !== -1) {
        expect(firstEs).toBeLessThan(firstEn);
      }

      const audioUrl = snap.currentSpeech!.audioUrl;
      const audioRes = await h.app.inject({ method: 'GET', url: audioUrl });
      expect(audioRes.statusCode).toBe(200);
      expect(audioRes.headers['content-type']).toContain('audio/mpeg');
      expect(audioRes.body).toContain('MP3:');
    } finally {
      await h.app.close();
      await h.runtime.stop();
    }
  });

  it('toggles OBS Monitor Only <-> Monitor & Output via REST control and handles OBS Lua hotkeys', async () => {
    const h = await createHarness();
    try {
      expect(h.obsClient.calls.at(-1)).toEqual({
        type: 'GetInputAudioMonitorType',
        data: { inputName: 'YT Chat TTS Player' },
      });

      const toggleRes = await h.app.inject({
        method: 'POST',
        url: '/api/control/toggle_stream_audio',
      });
      expect(toggleRes.statusCode).toBe(200);
      expect(h.obsClient.calls.at(-1)).toEqual({
        type: 'SetInputAudioMonitorType',
        data: { inputName: 'YT Chat TTS Player', monitorType: OBS_MONITOR_AND_OUTPUT },
      });

      h.obsClient.emit('InputSettingsChanged', {
        inputName: 'YT Chat TTS Signal',
        inputSettings: { yt_tts_action: 'pause_resume', seq: 1 },
      });
      await new Promise((r) => setTimeout(r, 20));
      expect(h.runtime.getSnapshot().isPaused).toBe(true);

      // Duplicate seq must be ignored
      h.obsClient.emit('InputSettingsChanged', {
        inputName: 'YT Chat TTS Signal',
        inputSettings: { yt_tts_action: 'pause_resume', seq: 1 },
      });
      await new Promise((r) => setTimeout(r, 20));
      expect(h.runtime.getSnapshot().isPaused).toBe(true);

      // New seq toggles back to active
      h.obsClient.emit('InputSettingsChanged', {
        inputName: 'YT Chat TTS Signal',
        inputSettings: { yt_tts_action: 'pause_resume', seq: 2 },
      });
      await new Promise((r) => setTimeout(r, 20));
      expect(h.runtime.getSnapshot().isPaused).toBe(false);
    } finally {
      await h.app.close();
      await h.runtime.stop();
    }
  });

  it('redacts obs.password in GET /api/state and PATCH /api/config while preserving or clearing explicitly', async () => {
    const h = await createHarness({ obsPassword: 'super-secret-password' });
    try {
      const stateRes = await h.app.inject({ method: 'GET', url: '/api/state' });
      expect(stateRes.statusCode).toBe(200);
      const stateJson = stateRes.json();
      expect(stateJson.hasObsPassword).toBe(true);
      expect(stateJson.config.hasObsPassword).toBe(true);
      expect('password' in stateJson.config.obs).toBe(false);

      // Sending empty password must preserve existing password in DB
      const patchKeepRes = await h.app.inject({
        method: 'PATCH',
        url: '/api/config',
        payload: { obs: { host: '127.0.0.1', password: '' } },
      });
      expect(patchKeepRes.statusCode).toBe(200);
      const patchKeepJson = patchKeepRes.json();
      expect(patchKeepJson.hasObsPassword).toBe(true);
      expect('password' in patchKeepJson.obs).toBe(false);
      expect(h.configStore.getConfig().obs.password).toBe('super-secret-password');

      // Explicit clearPassword clears stored secret
      const patchClearRes = await h.app.inject({
        method: 'PATCH',
        url: '/api/config',
        payload: { obs: { clearPassword: true } },
      });
      expect(patchClearRes.statusCode).toBe(200);
      const patchClearJson = patchClearRes.json();
      expect(patchClearJson.hasObsPassword).toBe(false);
      expect('password' in patchClearJson.obs).toBe(false);
      expect(h.configStore.getConfig().obs.password).toBe('');
    } finally {
      await h.app.close();
      await h.runtime.stop();
    }
  });

  it('mutes a user via POST /api/control/mute_user and rejects missing authorName', async () => {
    const h = await createHarness();
    try {
      const invalidRes = await h.app.inject({
        method: 'POST',
        url: '/api/control/mute_user',
        payload: {},
      });
      expect(invalidRes.statusCode).toBe(400);

      const whitespaceMuteRes = await h.app.inject({
        method: 'POST',
        url: '/api/control/mute_user',
        payload: { authorName: '   ' },
      });
      expect(whitespaceMuteRes.statusCode).toBe(400);

      const invalidObsUrlRes = await h.app.inject({
        method: 'PATCH',
        url: '/api/config',
        payload: { obs: { url: 'http://127.0.0.1:4455' } },
      });
      expect(invalidObsUrlRes.statusCode).toBe(400);

      const whitespaceBlockedRes = await h.app.inject({
        method: 'PATCH',
        url: '/api/config',
        payload: { filters: { blockedUsers: ['   '] } },
      });
      expect(whitespaceBlockedRes.statusCode).toBe(400);

      h.emitChat('spam message from troll', 'c-troll-1', 'TrollUser', 'UC_troll');
      const muteRes = await h.app.inject({
        method: 'POST',
        url: '/api/control/mute_user',
        payload: { authorName: 'TrollUser', authorId: 'UC_troll' },
      });
      expect(muteRes.statusCode).toBe(200);

      const stateRes = await h.app.inject({ method: 'GET', url: '/api/state' });
      const blocked: string[] = stateRes.json().config.filters.blockedUsers;
      expect(blocked).toContain('TrollUser');
      expect(h.runtime.getSnapshot().queue.some((q) => q.event.authorName === 'TrollUser')).toBe(
        false,
      );
    } finally {
      await h.app.close();
      await h.runtime.stop();
    }
  });

  it('broadcasts player_status, InputAudioMonitorTypeChanged sync, and cleans up stale/broken WebSockets safely', async () => {
    const h = await createHarness({ heartbeatIntervalMs: 45 });
    const address = await h.app.listen({ port: 0, host: '127.0.0.1' });
    const baseUrl = address.replace(/^http/, 'ws');
    const port = Number(new URL(address).port);

    const dockMessages: Array<{ type: string; payload?: any }> = [];
    let dockWs: NativeWebSocket | null = null;
    let playerWs: NativeWebSocket | null = null;
    let rawSocket: net.Socket | null = null;

    try {
      dockWs = await new Promise<NativeWebSocket>((resolve, reject) => {
        const ws = new NativeWS(`${baseUrl}/ws?role=dock`);
        ws.onmessage = (ev) => {
          dockMessages.push(JSON.parse(String(ev.data)) as { type: string; payload?: any });
        };
        ws.onopen = () => resolve(ws);
        ws.onerror = (err) => reject(err);
      });

      await expect.poll(() => dockMessages.some((m) => m.type === 'snapshot')).toBe(true);

      // Malformed WS frames must not crash the server
      dockWs.send('{not-valid-json');

      playerWs = await new Promise<NativeWebSocket>((resolve, reject) => {
        const ws = new NativeWS(`${baseUrl}/ws?role=player`);
        ws.onopen = () => resolve(ws);
        ws.onerror = (err) => reject(err);
      });

      await expect
        .poll(() =>
          dockMessages.some((m) => m.type === 'player_status' && m.payload?.playerCount === 1),
        )
        .toBe(true);

      // OBS external change to Monitor & Output syncs over WS obs_status
      h.obsClient.emit('InputAudioMonitorTypeChanged', {
        inputName: 'YT Chat TTS Player',
        monitorType: OBS_MONITOR_AND_OUTPUT,
      });
      await expect
        .poll(() =>
          dockMessages.some(
            (m) =>
              m.type === 'obs_status' &&
              m.payload?.connected === true &&
              m.payload?.streamAudio === true,
          ),
        )
        .toBe(true);

      // Connect a raw RFC 6455 player socket that never answers ping frames -> heartbeat drops it
      rawSocket = await new Promise<net.Socket>((resolve, reject) => {
        const sock = net.createConnection({ port, host: '127.0.0.1' }, () => {
          sock.write(
            'GET /ws?role=player HTTP/1.1\r\n' +
              'Host: 127.0.0.1\r\n' +
              'Upgrade: websocket\r\n' +
              'Connection: Upgrade\r\n' +
              'Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n' +
              'Sec-WebSocket-Version: 13\r\n\r\n',
          );
        });
        sock.once('data', (chunk) => {
          if (chunk.toString('utf8').includes('101 Switching Protocols')) {
            resolve(sock);
          } else {
            reject(new Error('Raw WS handshake failed'));
          }
        });
        sock.once('error', reject);
      });

      // Player count briefly reaches 2, then heartbeat evicts silent rawSocket back to 1
      await expect.poll(() => h.runtime.getPlayerCount()).toBe(2);
      await expect.poll(() => h.runtime.getPlayerCount(), { timeout: 1_500 }).toBe(1);

      // Close real playerWs cleanly -> drops back to 0
      playerWs.close();
      await expect.poll(() => h.runtime.getPlayerCount()).toBe(0);
    } finally {
      dockWs?.close();
      playerWs?.close();
      rawSocket?.destroy();
      await h.app.close();
      await h.runtime.stop();
    }
  });

  it('closes server promptly even with unresponsive raw WebSocket clients open', async () => {
    const h = await createHarness({ heartbeatIntervalMs: 30_000 });
    const address = await h.app.listen({ port: 0, host: '127.0.0.1' });
    const port = Number(new URL(address).port);

    let rawSocket: net.Socket | null = null;
    try {
      rawSocket = await new Promise<net.Socket>((resolve, reject) => {
        const sock = net.createConnection({ port, host: '127.0.0.1' }, () => {
          sock.write(
            'GET /ws?role=player HTTP/1.1\r\n' +
              'Host: 127.0.0.1\r\n' +
              'Upgrade: websocket\r\n' +
              'Connection: Upgrade\r\n' +
              'Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n' +
              'Sec-WebSocket-Version: 13\r\n\r\n',
          );
        });
        sock.once('data', (chunk) => {
          if (chunk.toString('utf8').includes('101 Switching Protocols')) {
            resolve(sock);
          } else {
            reject(new Error('Raw WS handshake failed'));
          }
        });
        sock.once('error', reject);
      });

      await expect.poll(() => h.runtime.getPlayerCount()).toBe(1);

      const closeOutcome = await Promise.race([
        h.app.close().then(() => 'closed'),
        new Promise<string>((r) => setTimeout(() => r('stalled'), 1_500)),
      ]);
      expect(closeOutcome).toBe('closed');
      expect(h.runtime.getPlayerCount()).toBe(0);
    } finally {
      rawSocket?.destroy();
      await h.runtime.stop();
    }
  });

  it('blocks CSRF and CSWSH via Origin, Sec-Fetch-Site, and Content-Type validation on /ws, /api/control/*, and /api/config', async () => {
    const h = await createHarness();
    const address = await h.app.listen({ port: 0, host: '127.0.0.1' });
    const port = Number(new URL(address).port);

    const rawWsHandshake = (extraHeaders: string): Promise<string> =>
      new Promise((resolve, reject) => {
        const sock = net.createConnection({ port, host: '127.0.0.1' }, () => {
          sock.write(
            'GET /ws?role=player HTTP/1.1\r\n' +
              `Host: 127.0.0.1:${port}\r\n` +
              'Upgrade: websocket\r\n' +
              'Connection: Upgrade\r\n' +
              'Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n' +
              'Sec-WebSocket-Version: 13\r\n' +
              extraHeaders +
              '\r\n',
          );
        });
        sock.once('data', (chunk) => {
          const text = chunk.toString('utf8');
          sock.destroy();
          resolve(text);
        });
        sock.once('error', (err) => {
          sock.destroy();
          reject(err);
        });
      });

    try {
      // 1) CSWSH: reject cross-origin, null origin, wrong port, and cross-site Sec-Fetch-Site BEFORE upgrade
      expect(await rawWsHandshake('Origin: https://evil.example\r\n')).toContain('403 Forbidden');
      expect(await rawWsHandshake('Origin: null\r\n')).toContain('403 Forbidden');
      expect(await rawWsHandshake('Origin: http://127.0.0.1:9999\r\n')).toContain('403 Forbidden');
      expect(await rawWsHandshake('Sec-Fetch-Site: cross-site\r\n')).toContain('403 Forbidden');
      expect(await rawWsHandshake('Sec-Fetch-Site: same-site\r\n')).toContain('403 Forbidden');
      expect(h.runtime.getPlayerCount()).toBe(0);

      // Same-origin WS upgrade is allowed
      expect(
        await rawWsHandshake(`Origin: http://127.0.0.1:${port}\r\nSec-Fetch-Site: same-origin\r\n`),
      ).toContain('101 Switching Protocols');

      // 2) CSRF on POST /api/control/* and PATCH /api/config
      const crossOriginPost = await h.app.inject({
        method: 'POST',
        url: '/api/control/skip',
        headers: {
          host: `127.0.0.1:${port}`,
          origin: 'https://evil.example',
          'content-type': 'application/json',
        },
        payload: '{}',
      });
      expect(crossOriginPost.statusCode).toBe(403);

      const crossSitePatch = await h.app.inject({
        method: 'PATCH',
        url: '/api/config',
        headers: {
          host: `127.0.0.1:${port}`,
          'sec-fetch-site': 'cross-site',
          'content-type': 'application/json',
        },
        payload: JSON.stringify({ tts: { volume: 0.2 } }),
      });
      expect(crossSitePatch.statusCode).toBe(403);

      // 3) Require Content-Type: application/json on mutating endpoints
      const textPlainPost = await h.app.inject({
        method: 'POST',
        url: '/api/control/skip',
        headers: {
          host: `127.0.0.1:${port}`,
          origin: `http://127.0.0.1:${port}`,
          'content-type': 'text/plain',
        },
        payload: '{}',
      });
      expect(textPlainPost.statusCode).toBe(415);

      const browserPostWithoutCt = await h.app.inject({
        method: 'POST',
        url: '/api/control/toggle_stream_audio',
        headers: {
          host: `127.0.0.1:${port}`,
          origin: `http://127.0.0.1:${port}`,
          'sec-fetch-site': 'same-origin',
        },
      });
      expect(browserPostWithoutCt.statusCode).toBe(415);

      const patchWithoutCt = await h.app.inject({
        method: 'PATCH',
        url: '/api/config',
        headers: {
          host: `127.0.0.1:${port}`,
          origin: `http://127.0.0.1:${port}`,
        },
      });
      expect(patchWithoutCt.statusCode).toBe(415);

      // Valid same-origin JSON requests succeed
      const okPatch = await h.app.inject({
        method: 'PATCH',
        url: '/api/config',
        headers: {
          host: `127.0.0.1:${port}`,
          origin: `http://127.0.0.1:${port}`,
          'sec-fetch-site': 'same-origin',
          'content-type': 'application/json; charset=utf-8',
        },
        payload: JSON.stringify({ filters: { ignoreOwner: true } }),
      });
      expect(okPatch.statusCode).toBe(200);
      expect(okPatch.json().filters.ignoreOwner).toBe(true);

      // 4) Strict header edge cases: empty Origin/Sec-Fetch-Site, non-canonical Origin (userinfo/path), Sec-Fetch-Dest, bad Content-Length
      expect(await rawWsHandshake('Origin: \r\n')).toContain('403 Forbidden');
      expect(await rawWsHandshake('Sec-Fetch-Site: \r\n')).toContain('403 Forbidden');
      expect(await rawWsHandshake(`Origin: http://user:pass@127.0.0.1:${port}/evil\r\n`)).toContain(
        '403 Forbidden',
      );

      const nonCanonicalOriginPost = await h.app.inject({
        method: 'POST',
        url: '/api/control/skip',
        headers: {
          host: `127.0.0.1:${port}`,
          origin: `http://127.0.0.1:${port}/evil`,
          'content-type': 'application/json',
        },
        payload: '{}',
      });
      expect(nonCanonicalOriginPost.statusCode).toBe(403);

      const emptyOriginPost = await h.app.inject({
        method: 'POST',
        url: '/api/control/skip',
        headers: {
          host: `127.0.0.1:${port}`,
          origin: '',
          'content-type': 'application/json',
        },
        payload: '{}',
      });
      expect(emptyOriginPost.statusCode).toBe(403);

      const fetchDestNoCt = await h.app.inject({
        method: 'POST',
        url: '/api/control/skip',
        headers: {
          host: `127.0.0.1:${port}`,
          'sec-fetch-dest': 'empty',
        },
      });
      expect(fetchDestNoCt.statusCode).toBe(415);

      const badContentLengthNoCt = await h.app.inject({
        method: 'POST',
        url: '/api/control/skip',
        headers: {
          host: `127.0.0.1:${port}`,
          'content-length': 'not-a-number',
        },
      });
      expect(badContentLengthNoCt.statusCode).toBe(415);

      // 5) DNS rebinding protection: foreign Host on loopback rejected even with matching Origin and same-origin Sec-Fetch-Site
      const rebindWsHandshake = await new Promise<string>((resolve, reject) => {
        const sock = net.createConnection({ port, host: '127.0.0.1' }, () => {
          sock.write(
            'GET /ws?role=player HTTP/1.1\r\n' +
              `Host: rebind.evil.example:${port}\r\n` +
              `Origin: http://rebind.evil.example:${port}\r\n` +
              'Sec-Fetch-Site: same-origin\r\n' +
              'Upgrade: websocket\r\n' +
              'Connection: Upgrade\r\n' +
              'Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n' +
              'Sec-WebSocket-Version: 13\r\n\r\n',
          );
        });
        sock.once('data', (chunk) => {
          const text = chunk.toString('utf8');
          sock.destroy();
          resolve(text);
        });
        sock.once('error', (err) => {
          sock.destroy();
          reject(err);
        });
      });
      expect(rebindWsHandshake).toContain('403 Forbidden');

      const rebindPatch = await h.app.inject({
        method: 'PATCH',
        url: '/api/config',
        headers: {
          host: `rebind.evil.example:${port}`,
          origin: `http://rebind.evil.example:${port}`,
          'sec-fetch-site': 'same-origin',
          'content-type': 'application/json',
        },
        payload: JSON.stringify({ tts: { volume: 0.1 } }),
      });
      expect(rebindPatch.statusCode).toBe(403);

      const rebindControl = await h.app.inject({
        method: 'POST',
        url: '/api/control/skip',
        headers: {
          host: `rebind.evil.example:${port}`,
          origin: `http://rebind.evil.example:${port}`,
          'sec-fetch-site': 'same-origin',
          'content-type': 'application/json',
        },
        payload: '{}',
      });
      expect(rebindControl.statusCode).toBe(403);

      // Legitimate localhost loopback Host + matching Origin succeeds
      const localhostPatch = await h.app.inject({
        method: 'PATCH',
        url: '/api/config',
        headers: {
          host: `localhost:${port}`,
          origin: `http://localhost:${port}`,
          'sec-fetch-site': 'same-origin',
          'content-type': 'application/json',
        },
        payload: JSON.stringify({ filters: { ignoreOwner: false } }),
      });
      expect(localhostPatch.statusCode).toBe(200);
      expect(localhostPatch.json().filters.ignoreOwner).toBe(false);
    } finally {
      await h.app.close();
      await h.runtime.stop();
    }
  });
});
