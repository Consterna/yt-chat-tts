import crypto from 'node:crypto';

export interface CachedAudioEntry {
  id: string;
  buffer: Buffer;
  mimeType: string;
  provider: 'edge' | 'sapi';
  bytes: number;
}

export interface AudioCacheOptions {
  maxEntries?: number;
  maxBytes?: number;
}

export function buildAudioCacheId(params: {
  provider: 'edge' | 'sapi' | 'auto';
  voice: string;
  rate: string;
  pitch: string;
  text: string;
}): string {
  const hash = crypto
    .createHash('sha1')
    .update(`${params.provider}|${params.voice}|${params.rate}|${params.pitch}|${params.text}`)
    .digest('hex');
  return hash.slice(0, 20);
}

/**
 * Bounded LRU in-memory audio store keyed by short content hash, with active playback pinning.
 */
export class AudioLruCache {
  private readonly maxEntries: number;
  private readonly maxBytes: number;
  private readonly entries = new Map<string, CachedAudioEntry>();
  private totalBytes = 0;
  private pinnedId: string | null = null;

  constructor(options: AudioCacheOptions = {}) {
    this.maxEntries = options.maxEntries ?? 120;
    this.maxBytes = options.maxBytes ?? 15 * 1024 * 1024;
  }

  get size(): number {
    return this.entries.size;
  }

  get byteLength(): number {
    return this.totalBytes;
  }

  setPinnedId(id: string | null): void {
    this.pinnedId = id;
    this.evictIfNeeded(id ?? undefined);
  }

  get(id: string): CachedAudioEntry | undefined {
    const entry = this.entries.get(id);
    if (!entry) {
      return undefined;
    }
    this.entries.delete(id);
    this.entries.set(id, entry);
    return entry;
  }

  set(entry: Omit<CachedAudioEntry, 'bytes'>): CachedAudioEntry {
    const bytes = entry.buffer.byteLength;
    const stored: CachedAudioEntry = { ...entry, bytes };

    const existing = this.entries.get(stored.id);
    if (existing) {
      this.totalBytes -= existing.bytes;
      this.entries.delete(stored.id);
    }

    this.entries.set(stored.id, stored);
    this.totalBytes += bytes;
    this.evictIfNeeded(stored.id);
    return stored;
  }

  clear(): void {
    this.entries.clear();
    this.totalBytes = 0;
    this.pinnedId = null;
  }

  private evictIfNeeded(protectedId?: string): void {
    if (this.entries.size <= 1) {
      return;
    }

    for (const key of this.entries.keys()) {
      const withinCounts = this.entries.size <= this.maxEntries;
      const withinBytes = this.totalBytes <= this.maxBytes;
      if (withinCounts && withinBytes) {
        break;
      }
      if ((key === this.pinnedId || key === protectedId) && this.entries.size > 1) {
        continue;
      }
      const victim = this.entries.get(key);
      if (victim) {
        this.totalBytes -= victim.bytes;
        this.entries.delete(key);
      }
    }
  }
}
