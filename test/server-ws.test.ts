import { EventEmitter } from 'node:events';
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
  async function createHarness() {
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
      envDefaults: { target: 'mock', sourceMode: 'mock' },
    });
    const chatSource = new HybridChatSource({ mockFactory: () => fakeSource });
    const ttsManager = new TtsManager({ edgeProvider });

    const runtime = new RuntimeController({
      configStore,
      chatSource,
      ttsManager,
      obsBridge,
    });
    const app = await buildServer({ runtime });
    await runtime.start();

    return {
      app,
      runtime,
      obsClient,
      emitChat: (text: string, id = 'c1') =>
        sourceCb?.onEvent({
          id,
          source: 'mock',
          kind: 'text',
          priority: 'normal',
          authorId: 'UC_test',
          authorName: 'Tester',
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
      expect(healthRes.json()).toMatchObject({ ok: true, obsConnected: true });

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
        type: 'SetInputAudioMonitorType',
        data: { inputName: 'YT Chat TTS Player', monitorType: OBS_MONITOR_ONLY },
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
});
