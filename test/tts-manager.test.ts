import fs from 'node:fs/promises';
import { describe, expect, it } from 'vitest';
import { AudioLruCache } from '../src/tts/audio-cache.js';
import type { TtsProvider } from '../src/tts/edge-tts-provider.js';
import { ratePercentToSapiScale, SapiFallbackProvider } from '../src/tts/sapi-fallback.js';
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
});
