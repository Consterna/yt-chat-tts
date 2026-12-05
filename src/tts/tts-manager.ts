import type { TtsSettings } from '../shared/schemas.js';
import { AudioLruCache, buildAudioCacheId, type CachedAudioEntry } from './audio-cache.js';
import {
  EdgeTtsProvider,
  type TtsProvider,
  type TtsSynthesisOptions,
  type TtsSynthesisRequest,
} from './edge-tts-provider.js';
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
  edgeFailureThreshold?: number;
  edgeCooldownMs?: number;
  nowFn?: () => number;
}

export class TtsManager {
  private readonly edgeProvider: TtsProvider;
  private readonly sapiProvider: TtsProvider;
  private readonly cache: AudioLruCache;
  private readonly edgeFailureThreshold: number;
  private readonly edgeCooldownMs: number;
  private readonly nowFn: () => number;

  private consecutiveEdgeFailures = 0;
  private circuitOpenUntilMs = 0;

  constructor(options: TtsManagerOptions = {}) {
    this.edgeProvider = options.edgeProvider ?? new EdgeTtsProvider();
    this.sapiProvider = options.sapiProvider ?? new SapiFallbackProvider();
    this.cache = options.cache ?? new AudioLruCache();
    this.edgeFailureThreshold = options.edgeFailureThreshold ?? 3;
    this.edgeCooldownMs = options.edgeCooldownMs ?? 60_000;
    this.nowFn = options.nowFn ?? Date.now;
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

  async synthesize(
    text: string,
    settings: TtsSettings,
    options?: TtsSynthesisOptions,
  ): Promise<SynthesizedSpeech> {
    if (options?.signal?.aborted) {
      const abortErr = new Error('Operación de síntesis TTS abortada');
      abortErr.name = 'AbortError';
      throw abortErr;
    }

    const cleanText = text.trim();
    if (!cleanText) {
      throw new Error('No se puede sintetizar texto vacío');
    }

    const request: TtsSynthesisRequest = {
      text: cleanText,
      voice: settings.voice,
      rate: settings.rate,
      pitch: settings.pitch,
    };

    if (settings.engineMode === 'sapi') {
      const primaryCacheId = buildAudioCacheId({
        provider: 'sapi',
        voice: settings.voice,
        rate: settings.rate,
        pitch: settings.pitch,
        text: cleanText,
      });

      const cached = this.cache.get(primaryCacheId);
      if (cached) {
        return {
          audioId: cached.id,
          mimeType: cached.mimeType,
          provider: 'sapi',
          cacheHit: true,
          usedFallback: false,
        };
      }

      const result = await this.sapiProvider.synthesize(request, options);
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

    const primaryCacheId = buildAudioCacheId({
      provider: 'edge',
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

    const now = this.nowFn();
    const isCircuitOpen = this.circuitOpenUntilMs > now;

    if (settings.engineMode === 'auto' && isCircuitOpen) {
      return this.synthesizeSapiFallback(request, settings, options);
    }

    if (settings.engineMode === 'auto' && this.consecutiveEdgeFailures > 0) {
      const cachedFallback = this.getCachedSapiFallback(request, settings);
      if (cachedFallback) {
        return cachedFallback;
      }
    }

    const isHalfOpenProbe = this.circuitOpenUntilMs > 0 && this.circuitOpenUntilMs <= now;

    try {
      const result = await this.edgeProvider.synthesize(request, options);
      this.consecutiveEdgeFailures = 0;
      this.circuitOpenUntilMs = 0;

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
    } catch (edgeErr: unknown) {
      const isAbort =
        options?.signal?.aborted || (edgeErr as { name?: string })?.name === 'AbortError';
      if (isAbort) {
        throw edgeErr;
      }

      if (settings.engineMode === 'edge') {
        throw edgeErr;
      }

      this.consecutiveEdgeFailures += 1;
      if (isHalfOpenProbe || this.consecutiveEdgeFailures >= this.edgeFailureThreshold) {
        this.circuitOpenUntilMs = this.nowFn() + this.edgeCooldownMs;
      }

      return this.synthesizeSapiFallback(request, settings, options);
    }
  }

  private getCachedSapiFallback(
    request: TtsSynthesisRequest,
    settings: TtsSettings,
  ): SynthesizedSpeech | null {
    const fallbackId = buildAudioCacheId({
      provider: 'sapi',
      voice: settings.voice,
      rate: settings.rate,
      pitch: settings.pitch,
      text: request.text,
    });
    const cachedFallback = this.cache.get(fallbackId);
    if (!cachedFallback) {
      return null;
    }
    return {
      audioId: cachedFallback.id,
      mimeType: cachedFallback.mimeType,
      provider: 'sapi',
      cacheHit: true,
      usedFallback: true,
    };
  }

  private async synthesizeSapiFallback(
    request: TtsSynthesisRequest,
    settings: TtsSettings,
    options?: TtsSynthesisOptions,
  ): Promise<SynthesizedSpeech> {
    const cachedFallback = this.getCachedSapiFallback(request, settings);
    if (cachedFallback) {
      return cachedFallback;
    }

    const fallbackId = buildAudioCacheId({
      provider: 'sapi',
      voice: settings.voice,
      rate: settings.rate,
      pitch: settings.pitch,
      text: request.text,
    });

    const fallbackResult = await this.sapiProvider.synthesize(request, options);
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

  async dispose(): Promise<void> {
    await Promise.allSettled([this.edgeProvider.dispose?.(), this.sapiProvider.dispose?.()]);
    this.cache.clear();
  }
}
