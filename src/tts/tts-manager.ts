import type { TtsSettings } from '../shared/schemas.js';
import { AudioLruCache, buildAudioCacheId, type CachedAudioEntry } from './audio-cache.js';
import { EdgeTtsProvider, type TtsProvider } from './edge-tts-provider.js';
import { SapiFallbackProvider } from './sapi-fallback.js';

export interface SynthesizedSpeech {
  audioId: string;
  mimeType: string;
  provider: 'edge' | 'sapi';
  cacheHit: boolean;
  usedFallback: boolean;
}

export interface TtsManagerOptions {
  edgeProvider?: TtsProvider;
  sapiProvider?: TtsProvider;
  cache?: AudioLruCache;
}

export class TtsManager {
  private readonly edgeProvider: TtsProvider;
  private readonly sapiProvider: TtsProvider;
  private readonly cache: AudioLruCache;

  constructor(options: TtsManagerOptions = {}) {
    this.edgeProvider = options.edgeProvider ?? new EdgeTtsProvider();
    this.sapiProvider = options.sapiProvider ?? new SapiFallbackProvider();
    this.cache = options.cache ?? new AudioLruCache();
  }

  getAudio(id: string): CachedAudioEntry | undefined {
    return this.cache.get(id);
  }

  setPinnedAudio(id: string | null): void {
    this.cache.setPinnedId(id);
  }

  getCacheStats(): { entries: number; bytes: number } {
    return {
      entries: this.cache.size,
      bytes: this.cache.byteLength,
    };
  }

  async synthesize(text: string, settings: TtsSettings): Promise<SynthesizedSpeech> {
    const cleanText = text.trim();
    if (!cleanText) {
      throw new Error('No se puede sintetizar texto vacío');
    }

    const primaryProvider = settings.engineMode === 'sapi' ? 'sapi' : 'edge';
    const primaryCacheId = buildAudioCacheId({
      provider: primaryProvider,
      voice: settings.voice,
      rate: settings.rate,
      pitch: settings.pitch,
      text: cleanText,
    });

    const cachedPrimary = this.cache.get(primaryCacheId);
    if (cachedPrimary) {
      return {
        audioId: cachedPrimary.id,
        mimeType: cachedPrimary.mimeType,
        provider: cachedPrimary.provider,
        cacheHit: true,
        usedFallback: false,
      };
    }

    const request = {
      text: cleanText,
      voice: settings.voice,
      rate: settings.rate,
      pitch: settings.pitch,
    };

    if (settings.engineMode === 'sapi') {
      const result = await this.sapiProvider.synthesize(request);
      this.cache.set({
        id: primaryCacheId,
        buffer: result.buffer,
        mimeType: result.mimeType,
        provider: 'sapi',
      });
      return {
        audioId: primaryCacheId,
        mimeType: result.mimeType,
        provider: 'sapi',
        cacheHit: false,
        usedFallback: false,
      };
    }

    try {
      const result = await this.edgeProvider.synthesize(request);
      this.cache.set({
        id: primaryCacheId,
        buffer: result.buffer,
        mimeType: result.mimeType,
        provider: 'edge',
      });
      return {
        audioId: primaryCacheId,
        mimeType: result.mimeType,
        provider: 'edge',
        cacheHit: false,
        usedFallback: false,
      };
    } catch (edgeErr) {
      if (settings.engineMode === 'edge') {
        throw edgeErr;
      }

      const fallbackId = buildAudioCacheId({
        provider: 'sapi',
        voice: 'sapi',
        rate: settings.rate,
        pitch: settings.pitch,
        text: cleanText,
      });
      const cachedFallback = this.cache.get(fallbackId);
      if (cachedFallback) {
        return {
          audioId: cachedFallback.id,
          mimeType: cachedFallback.mimeType,
          provider: 'sapi',
          cacheHit: true,
          usedFallback: true,
        };
      }

      const fallbackResult = await this.sapiProvider.synthesize(request);
      this.cache.set({
        id: fallbackId,
        buffer: fallbackResult.buffer,
        mimeType: fallbackResult.mimeType,
        provider: 'sapi',
      });
      return {
        audioId: fallbackId,
        mimeType: fallbackResult.mimeType,
        provider: 'sapi',
        cacheHit: false,
        usedFallback: true,
      };
    }
  }
}
