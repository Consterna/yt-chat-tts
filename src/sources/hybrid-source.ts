import { BoundedIdSet } from '../shared/ring-buffer.js';
import type { ChatEvent, SourceMode, SourceStatus } from '../shared/schemas.js';
import { GrpcOfficialSource } from './grpc-source.js';
import { InnerTubeSource } from './innertube-source.js';
import { MockChatSource } from './mock-source.js';
import type { ChatSource, SourceCallbacks } from './types.js';

export interface HybridSourceOptions {
  apiKey?: string;
  baseBackoffMs?: number;
  maxBackoffMs?: number;
  maxInnertubeFailures?: number;
  dedupCapacity?: number;
  innertubeFactory?: () => ChatSource;
  grpcFactory?: (apiKey: string) => ChatSource;
  mockFactory?: () => ChatSource;
}

export class HybridChatSource {
  private readonly apiKey: string;
  private readonly baseBackoffMs: number;
  private readonly maxBackoffMs: number;
  private readonly maxInnertubeFailures: number;
  private readonly seenIds: BoundedIdSet;
  private readonly innertubeFactory: () => ChatSource;
  private readonly grpcFactory: (apiKey: string) => ChatSource;
  private readonly mockFactory: () => ChatSource;

  private activeSource: ChatSource | null = null;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private stopped = true;
  private currentTarget = '';
  private currentMode: SourceMode = 'auto';
  private callbacks: SourceCallbacks | null = null;
  private consecutiveFailures = 0;
  private status: SourceStatus = {
    state: 'disconnected',
    activeProvider: null,
    target: '',
    resolvedVideoId: null,
    message: 'Desconectado',
    reconnectAttempts: 0,
    quotaUnitsUsed: 0,
  };

  constructor(options: HybridSourceOptions = {}) {
    this.apiKey = (options.apiKey ?? '').trim();
    this.baseBackoffMs = options.baseBackoffMs ?? 2_000;
    this.maxBackoffMs = options.maxBackoffMs ?? 30_000;
    this.maxInnertubeFailures = options.maxInnertubeFailures ?? 2;
    this.seenIds = new BoundedIdSet(options.dedupCapacity ?? 2_000);
    this.innertubeFactory = options.innertubeFactory ?? (() => new InnerTubeSource());
    this.grpcFactory = options.grpcFactory ?? ((key) => new GrpcOfficialSource({ apiKey: key }));
    this.mockFactory = options.mockFactory ?? (() => new MockChatSource());
  }

  getStatus(): SourceStatus {
    return { ...this.status };
  }

  getSeenCount(): number {
    return this.seenIds.size;
  }

  async start(target: string, mode: SourceMode, callbacks: SourceCallbacks): Promise<void> {
    await this.stop();
    this.stopped = false;
    this.currentTarget = target.trim();
    this.currentMode = mode;
    this.callbacks = callbacks;
    this.consecutiveFailures = 0;

    if (mode !== 'mock' && !this.currentTarget) {
      this.publishStatus({
        state: 'disconnected',
        activeProvider: null,
        target: '',
        resolvedVideoId: null,
        message: 'Esperando URL, Video ID o @canal de YouTube',
        reconnectAttempts: 0,
        quotaUnitsUsed: 0,
      });
      return;
    }

    const initialProvider = this.selectInitialProvider(mode);
    await this.launchProvider(initialProvider, false);
  }

  async stop(): Promise<void> {
    this.stopped = true;
    this.clearReconnectTimer();
    if (this.activeSource) {
      await this.activeSource.stop();
      this.activeSource = null;
    }
    this.publishStatus({
      ...this.status,
      state: 'disconnected',
      activeProvider: null,
      message: 'Desconectado',
      reconnectAttempts: 0,
    });
  }

  clearSeenIds(): void {
    this.seenIds.clear();
  }

  private selectInitialProvider(mode: SourceMode): 'innertube' | 'grpc' | 'mock' {
    if (mode === 'mock') {
      return 'mock';
    }
    if (mode === 'grpc') {
      return 'grpc';
    }
    return 'innertube';
  }

  private async launchProvider(
    provider: 'innertube' | 'grpc' | 'mock',
    isFallbackTransition: boolean,
  ): Promise<void> {
    if (this.stopped || !this.callbacks) {
      return;
    }

    if (this.activeSource) {
      await this.activeSource.stop();
      this.activeSource = null;
    }

    let source: ChatSource;
    if (provider === 'mock') {
      source = this.mockFactory();
    } else if (provider === 'grpc') {
      if (!this.apiKey) {
        this.publishStatus({
          state: 'error',
          activeProvider: null,
          target: this.currentTarget,
          resolvedVideoId: this.status.resolvedVideoId,
          message: 'gRPC oficial requiere configurar YOUTUBE_API_KEY',
          reconnectAttempts: this.consecutiveFailures,
          quotaUnitsUsed: this.status.quotaUnitsUsed,
        });
        return;
      }
      source = this.grpcFactory(this.apiKey);
    } else {
      source = this.innertubeFactory();
    }

    this.activeSource = source;
    const sessionCallbacks = this.callbacks;

    try {
      await source.start(this.currentTarget, {
        onEvent: (event: ChatEvent) => {
          if (this.stopped) {
            return;
          }
          if (!this.seenIds.add(event.id)) {
            return;
          }
          sessionCallbacks.onEvent(event);
        },
        onStatus: (nextStatus: SourceStatus) => {
          if (this.stopped) {
            return;
          }
          if (nextStatus.state === 'connected') {
            this.consecutiveFailures = 0;
          }
          this.publishStatus({
            ...nextStatus,
            state:
              isFallbackTransition && nextStatus.state === 'connecting'
                ? 'fallback'
                : nextStatus.state,
            reconnectAttempts: this.consecutiveFailures,
          });
        },
        onError: (err: Error) => {
          if (this.stopped) {
            return;
          }
          void this.handleFailure(provider, err);
        },
      });
    } catch (err) {
      if (!this.stopped) {
        const normalized = err instanceof Error ? err : new Error(String(err));
        await this.handleFailure(provider, normalized);
      }
    }
  }

  private async handleFailure(
    failedProvider: 'innertube' | 'grpc' | 'mock',
    err: Error,
  ): Promise<void> {
    if (this.stopped) {
      return;
    }

    this.consecutiveFailures += 1;
    this.callbacks?.onError?.(err);

    const canFallbackToGrpc =
      this.currentMode === 'auto' &&
      failedProvider === 'innertube' &&
      Boolean(this.apiKey) &&
      this.consecutiveFailures >= this.maxInnertubeFailures;

    if (canFallbackToGrpc) {
      this.publishStatus({
        ...this.status,
        state: 'fallback',
        activeProvider: 'grpc',
        message: `InnerTube falló (${err.message}). Activando respaldo gRPC oficial...`,
        reconnectAttempts: this.consecutiveFailures,
      });
      this.scheduleReconnect('grpc', 50, true);
      return;
    }

    const delayMs = Math.min(
      this.maxBackoffMs,
      this.baseBackoffMs * 2 ** Math.max(0, this.consecutiveFailures - 1),
    );
    this.publishStatus({
      ...this.status,
      state: 'reconnecting',
      activeProvider: failedProvider,
      message: `Reconectando ${failedProvider} en ${Math.round(delayMs / 1000)}s: ${err.message}`,
      reconnectAttempts: this.consecutiveFailures,
    });
    this.scheduleReconnect(failedProvider, delayMs, false);
  }

  private scheduleReconnect(
    provider: 'innertube' | 'grpc' | 'mock',
    delayMs: number,
    isFallback: boolean,
  ): void {
    this.clearReconnectTimer();
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      void this.launchProvider(provider, isFallback);
    }, delayMs);
  }

  private clearReconnectTimer(): void {
    if (this.reconnectTimer !== null) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
  }

  private publishStatus(next: SourceStatus): void {
    this.status = next;
    this.callbacks?.onStatus({ ...next });
  }
}
