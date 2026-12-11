import { BoundedIdSet } from '../shared/ring-buffer.js';
import type { ChatEvent, SourceMode, SourceStatus } from '../shared/schemas.js';
import { GrpcOfficialSource } from './grpc-source.js';
import { InnerTubeSource } from './innertube-source.js';
import { MockChatSource } from './mock-source.js';
import {
  extractYouTubeTarget,
  isChannelOfflineError,
  isFatalSourceError,
  isNoActiveLiveChatError,
  type ChatModerationEvent,
  type ChatSource,
  type SourceCallbacks,
} from './types.js';

export interface HybridSourceOptions {
  apiKey?: string;
  baseBackoffMs?: number;
  maxBackoffMs?: number;
  maxInnertubeFailures?: number;
  dedupCapacity?: number;
  healthyResetMs?: number;
  innertubeCooldownMs?: number;
  maxInnertubeCooldownMs?: number;
  innertubeProbeTimeoutMs?: number;
  innertubeFactory?: () => ChatSource;
  grpcFactory?: (apiKey: string) => ChatSource;
  mockFactory?: () => ChatSource;
}

export class HybridChatSource {
  private readonly apiKey: string;
  private readonly baseBackoffMs: number;
  private readonly maxBackoffMs: number;
  private readonly maxInnertubeFailures: number;
  private readonly healthyResetMs: number;
  private readonly innertubeCooldownMs: number;
  private readonly maxInnertubeCooldownMs: number;
  private readonly innertubeProbeTimeoutMs: number;
  private readonly seenIds: BoundedIdSet;
  private readonly innertubeFactory: () => ChatSource;
  private readonly grpcFactory: (apiKey: string) => ChatSource;
  private readonly mockFactory: () => ChatSource;

  private activeSource: ChatSource | null = null;
  private probeSource: ChatSource | null = null;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private healthyResetTimer: ReturnType<typeof setTimeout> | null = null;
  private innertubeRecoveryTimer: ReturnType<typeof setTimeout> | null = null;
  private probeTimer: ReturnType<typeof setTimeout> | null = null;
  private stopped = true;
  private currentTarget = '';
  private currentMode: SourceMode = 'auto';
  private callbacks: SourceCallbacks | null = null;
  private consecutiveFailures = 0;
  private innertubeRecoveryFailures = 0;
  private cumulativeQuotaUnits = 0;
  private launchQuotaSeen = 0;
  private launchToken = 0;
  private probeSeq = 0;
  private handlingFailureToken: number | null = null;
  private startEpoch = 0;
  private lastResolvedVideoId: string | null = null;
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
    this.healthyResetMs = options.healthyResetMs ?? 15_000;
    this.innertubeCooldownMs = options.innertubeCooldownMs ?? 300_000;
    this.maxInnertubeCooldownMs =
      options.maxInnertubeCooldownMs ?? Math.max(this.innertubeCooldownMs, 3_600_000);
    this.innertubeProbeTimeoutMs = options.innertubeProbeTimeoutMs ?? 20_000;
    this.seenIds = new BoundedIdSet(options.dedupCapacity ?? 2_000);
    this.innertubeFactory = options.innertubeFactory ?? (() => new InnerTubeSource());
    this.grpcFactory = options.grpcFactory ?? ((key) => new GrpcOfficialSource({ apiKey: key }));
    this.mockFactory = options.mockFactory ?? (() => new MockChatSource());
  }

  getStatus(): SourceStatus {
    return { ...this.status, reconnectAttempts: this.consecutiveFailures };
  }

  getSeenCount(): number {
    return this.seenIds.size;
  }

  async start(target: string, mode: SourceMode, callbacks: SourceCallbacks): Promise<void> {
    const myStartEpoch = ++this.startEpoch;
    await this.stopInternal(false);
    if (myStartEpoch !== this.startEpoch) {
      return;
    }
    const prevTarget = this.currentTarget;
    this.stopped = false;
    this.currentTarget = target.trim();
    this.currentMode = mode;
    this.callbacks = callbacks;
    this.consecutiveFailures = 0;
    this.innertubeRecoveryFailures = 0;
    this.lastResolvedVideoId = null;
    if (mode === 'mock' || (prevTarget && prevTarget !== this.currentTarget)) {
      this.seenIds.clear();
    }
    this.status = {
      ...this.status,
      target: this.currentTarget,
      resolvedVideoId: null,
      quotaUnitsUsed: this.cumulativeQuotaUnits,
    };

    const parsed = extractYouTubeTarget(this.currentTarget);
    if (parsed?.kind === 'videoId') {
      this.lastResolvedVideoId = parsed.videoId;
    }

    if (mode !== 'mock' && !this.currentTarget) {
      this.publishStatus({
        state: 'disconnected',
        activeProvider: null,
        target: '',
        resolvedVideoId: null,
        message: 'Esperando URL, Video ID o @canal de YouTube',
        reconnectAttempts: 0,
        quotaUnitsUsed: this.cumulativeQuotaUnits,
      });
      return;
    }

    const initialProvider = this.selectInitialProvider(mode, this.currentTarget);
    await this.launchProvider(initialProvider, false);
  }

  async stop(): Promise<void> {
    this.startEpoch += 1;
    await this.stopInternal(true);
  }

  private async stopInternal(resetResolvedVideoId: boolean): Promise<void> {
    this.stopped = true;
    this.launchToken += 1;
    this.probeSeq += 1;
    this.clearReconnectTimer();
    this.clearHealthyResetTimer();
    this.clearInnertubeRecoveryTimer();
    await Promise.all([this.stopActiveSource(), this.stopProbeSource()]);
    this.publishStatus({
      ...this.status,
      state: 'disconnected',
      activeProvider: null,
      resolvedVideoId: resetResolvedVideoId ? null : this.status.resolvedVideoId,
      message: 'Desconectado',
      reconnectAttempts: 0,
      quotaUnitsUsed: this.cumulativeQuotaUnits,
    });
  }

  clearSeenIds(): void {
    this.seenIds.clear();
  }

  private selectInitialProvider(mode: SourceMode, target: string): 'innertube' | 'grpc' | 'mock' {
    if (mode === 'mock') {
      return 'mock';
    }
    if (mode === 'grpc') {
      return 'grpc';
    }
    if (mode === 'auto') {
      const parsed = extractYouTubeTarget(target);
      if (parsed?.kind === 'liveChatId' && this.apiKey) {
        return 'grpc';
      }
    }
    return 'innertube';
  }

  private async stopActiveSource(): Promise<void> {
    if (this.activeSource) {
      const src = this.activeSource;
      this.activeSource = null;
      try {
        await src.stop();
      } catch {
        // Ignore teardown failures
      }
    }
  }

  private async stopProbeSource(): Promise<void> {
    this.clearProbeTimer();
    if (this.probeSource) {
      const probe = this.probeSource;
      this.probeSource = null;
      try {
        await probe.stop();
      } catch {
        // Ignore probe teardown failures
      }
    }
  }

  private recordQuotaProgress(reportedQuota: number): void {
    if (Number.isFinite(reportedQuota) && reportedQuota > this.launchQuotaSeen) {
      this.cumulativeQuotaUnits += reportedQuota - this.launchQuotaSeen;
      this.launchQuotaSeen = reportedQuota;
    }
  }

  private async launchProvider(
    provider: 'innertube' | 'grpc' | 'mock',
    isFallbackTransition: boolean,
  ): Promise<void> {
    if (this.stopped || !this.callbacks) {
      return;
    }

    const currentToken = ++this.launchToken;
    this.probeSeq += 1;
    this.handlingFailureToken = null;
    this.launchQuotaSeen = 0;
    this.clearReconnectTimer();
    this.clearHealthyResetTimer();
    await Promise.all([this.stopActiveSource(), this.stopProbeSource()]);

    if (this.stopped || currentToken !== this.launchToken) {
      return;
    }

    if (this.currentMode === 'auto' && provider === 'grpc') {
      this.scheduleInnertubeRecovery();
    } else {
      this.clearInnertubeRecoveryTimer();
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
          resolvedVideoId: this.status.resolvedVideoId ?? this.lastResolvedVideoId,
          message: 'gRPC oficial requiere configurar YOUTUBE_API_KEY',
          reconnectAttempts: this.consecutiveFailures,
          quotaUnitsUsed: this.cumulativeQuotaUnits,
        });
        return;
      }
      source = this.grpcFactory(this.apiKey);
    } else {
      source = this.innertubeFactory();
    }

    this.activeSource = source;
    const sessionCallbacks = this.callbacks;
    const targetToPass =
      provider === 'grpc' ? (this.lastResolvedVideoId ?? this.currentTarget) : this.currentTarget;

    try {
      await source.start(targetToPass, {
        onEvent: (event: ChatEvent) => {
          if (this.stopped || currentToken !== this.launchToken) {
            return;
          }
          if (!this.seenIds.add(event.id)) {
            sessionCallbacks.onDuplicate?.(event);
            return;
          }
          this.consecutiveFailures = 0;
          this.status.reconnectAttempts = 0;
          this.clearHealthyResetTimer();
          sessionCallbacks.onEvent(event);
        },
        onStatus: (nextStatus: SourceStatus) => {
          if (this.stopped || currentToken !== this.launchToken) {
            return;
          }
          this.recordQuotaProgress(nextStatus.quotaUnitsUsed);
          if (nextStatus.resolvedVideoId) {
            this.lastResolvedVideoId = nextStatus.resolvedVideoId;
          }

          if (nextStatus.state === 'connected') {
            if (provider === 'innertube') {
              this.innertubeRecoveryFailures = 0;
            }
            if (this.consecutiveFailures > 0) {
              this.clearHealthyResetTimer();
              const timer = setTimeout(() => {
                if (this.stopped || currentToken !== this.launchToken) {
                  return;
                }
                this.consecutiveFailures = 0;
                this.healthyResetTimer = null;
                this.status.reconnectAttempts = 0;
                this.callbacks?.onStatus({ ...this.status });
              }, this.healthyResetMs);
              if (typeof timer.unref === 'function') {
                timer.unref();
              }
              this.healthyResetTimer = timer;
            }
          } else {
            this.clearHealthyResetTimer();
            if (nextStatus.state === 'disconnected') {
              this.clearReconnectTimer();
              this.clearInnertubeRecoveryTimer();
              this.probeSeq += 1;
              void this.stopProbeSource().catch(() => undefined);
            }
          }

          this.publishStatus({
            ...nextStatus,
            resolvedVideoId:
              nextStatus.resolvedVideoId ?? this.lastResolvedVideoId ?? this.status.resolvedVideoId,
            state:
              isFallbackTransition && nextStatus.state === 'connecting'
                ? 'fallback'
                : nextStatus.state,
            reconnectAttempts: this.consecutiveFailures,
            quotaUnitsUsed: this.cumulativeQuotaUnits,
          });
        },
        onError: (err: Error) => {
          if (this.stopped || currentToken !== this.launchToken) {
            return;
          }
          void this.handleFailure(provider, err, currentToken).catch((failureErr) => {
            console.error(
              '[chat] Error al gestionar fallo de origen:',
              failureErr instanceof Error ? failureErr.message : failureErr,
            );
          });
        },
        onDuplicate: (event: ChatEvent) => {
          if (this.stopped || currentToken !== this.launchToken) {
            return;
          }
          sessionCallbacks.onDuplicate?.(event);
        },
        onModeration: (moderation: ChatModerationEvent) => {
          if (this.stopped || currentToken !== this.launchToken) {
            return;
          }
          if (moderation.kind === 'delete_message' && moderation.messageId) {
            this.seenIds.add(moderation.messageId);
          }
          sessionCallbacks.onModeration?.(moderation);
        },
      });
    } catch (err) {
      if (!this.stopped && currentToken === this.launchToken) {
        const normalized = err instanceof Error ? err : new Error(String(err));
        await this.handleFailure(provider, normalized, currentToken);
      }
    }
  }

  private async handleFailure(
    failedProvider: 'innertube' | 'grpc' | 'mock',
    err: Error,
    token: number,
  ): Promise<void> {
    if (this.stopped || token !== this.launchToken || this.handlingFailureToken === token) {
      return;
    }
    this.handlingFailureToken = token;

    this.clearHealthyResetTimer();
    this.consecutiveFailures += 1;
    this.status.reconnectAttempts = this.consecutiveFailures;
    this.callbacks?.onError?.(err);

    await this.stopActiveSource();
    if (this.stopped || token !== this.launchToken) {
      return;
    }

    const isFatal = isFatalSourceError(err);
    const parsedTarget = extractYouTubeTarget(this.currentTarget);
    const isDynamicChannelTarget =
      parsedTarget?.kind === 'handle' || parsedTarget?.kind === 'channel';

    if (failedProvider === 'innertube' && isDynamicChannelTarget && isChannelOfflineError(err)) {
      this.lastResolvedVideoId = null;
      this.status = { ...this.status, resolvedVideoId: null };
    }

    const isStaleDynamicGrpcFallback =
      failedProvider === 'grpc' &&
      this.currentMode === 'auto' &&
      isDynamicChannelTarget &&
      isNoActiveLiveChatError(err);

    if (isStaleDynamicGrpcFallback) {
      this.lastResolvedVideoId = null;
      this.status = { ...this.status, resolvedVideoId: null };
      this.clearInnertubeRecoveryTimer();
      this.probeSeq += 1;
      void this.stopProbeSource().catch(() => undefined);
      const delayMs = Math.min(
        this.maxBackoffMs,
        this.baseBackoffMs * 2 ** Math.min(Math.max(0, this.consecutiveFailures - 1), 20),
      );
      this.publishStatus({
        ...this.status,
        state: 'reconnecting',
        activeProvider: 'innertube',
        resolvedVideoId: null,
        message: `La transmisión anterior finalizó; reconectando innertube en ${Math.round(delayMs / 1000)}s...`,
        reconnectAttempts: this.consecutiveFailures,
      });
      this.scheduleReconnect('innertube', delayMs, false);
      return;
    }

    const isLiveChatIdAutoFallback =
      isFatal &&
      this.currentMode === 'auto' &&
      failedProvider === 'innertube' &&
      Boolean(this.apiKey) &&
      parsedTarget?.kind === 'liveChatId';

    if (isFatal && !isLiveChatIdAutoFallback) {
      this.clearInnertubeRecoveryTimer();
      this.probeSeq += 1;
      void this.stopProbeSource().catch(() => undefined);
      this.publishStatus({
        ...this.status,
        state: 'error',
        activeProvider: failedProvider,
        message: err.message,
        reconnectAttempts: this.consecutiveFailures,
        quotaUnitsUsed: this.cumulativeQuotaUnits,
      });
      return;
    }

    const grpcCanHandleTarget =
      Boolean(this.lastResolvedVideoId) ||
      parsedTarget?.kind === 'videoId' ||
      parsedTarget?.kind === 'liveChatId';

    const canFallbackToGrpc =
      this.currentMode === 'auto' &&
      failedProvider === 'innertube' &&
      Boolean(this.apiKey) &&
      grpcCanHandleTarget &&
      (this.consecutiveFailures >= this.maxInnertubeFailures || isLiveChatIdAutoFallback);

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
      this.baseBackoffMs * 2 ** Math.min(Math.max(0, this.consecutiveFailures - 1), 20),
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
    const timer = setTimeout(() => {
      this.reconnectTimer = null;
      void this.launchProvider(provider, isFallback).catch((err) => {
        console.error(
          '[chat] Error al relanzar proveedor:',
          err instanceof Error ? err.message : err,
        );
      });
    }, delayMs);
    if (typeof timer.unref === 'function') {
      timer.unref();
    }
    this.reconnectTimer = timer;
  }

  private scheduleInnertubeRecovery(): void {
    this.clearInnertubeRecoveryTimer();
    const delayMs = Math.min(
      this.maxInnertubeCooldownMs,
      this.innertubeCooldownMs * 2 ** Math.min(this.innertubeRecoveryFailures, 6),
    );
    const timer = setTimeout(() => {
      this.innertubeRecoveryTimer = null;
      void this.probeInnertubeRecovery().catch((err) => {
        console.error(
          '[chat] Error en sonda de recuperación InnerTube:',
          err instanceof Error ? err.message : err,
        );
      });
    }, delayMs);
    if (typeof timer.unref === 'function') {
      timer.unref();
    }
    this.innertubeRecoveryTimer = timer;
  }

  private async probeInnertubeRecovery(): Promise<void> {
    if (this.stopped || this.currentMode !== 'auto' || !this.callbacks) {
      return;
    }
    if (this.status.state === 'disconnected' || this.status.state === 'error') {
      return;
    }
    const parsed = extractYouTubeTarget(this.currentTarget);
    if (parsed?.kind === 'liveChatId') {
      return;
    }

    const myProbeSeq = ++this.probeSeq;
    await this.stopProbeSource();
    if (this.stopped || myProbeSeq !== this.probeSeq || !this.callbacks) {
      return;
    }

    const probe = this.innertubeFactory();
    this.probeSource = probe;
    const sessionCallbacks = this.callbacks;

    let promoted = false;
    let promotedToken = 0;
    let probeAborted = false;

    const abortProbe = (err: Error) => {
      if (promoted || probeAborted || this.stopped || myProbeSeq !== this.probeSeq) {
        return;
      }
      probeAborted = true;
      this.clearProbeTimer();
      if (this.probeSource === probe) {
        this.probeSource = null;
      }
      void probe.stop().catch(() => undefined);

      this.innertubeRecoveryFailures += 1;
      if (
        !isFatalSourceError(err) &&
        !this.stopped &&
        this.currentMode === 'auto' &&
        this.status.state !== 'disconnected' &&
        this.status.state !== 'error'
      ) {
        this.scheduleInnertubeRecovery();
      }
    };

    if (this.innertubeProbeTimeoutMs > 0 && Number.isFinite(this.innertubeProbeTimeoutMs)) {
      const timeoutTimer = setTimeout(() => {
        this.probeTimer = null;
        abortProbe(new Error('Tiempo de espera agotado al probar recuperación de InnerTube'));
      }, this.innertubeProbeTimeoutMs);
      timeoutTimer.unref?.();
      this.probeTimer = timeoutTimer;
    }

    try {
      await probe.start(this.currentTarget, {
        onEvent: (event: ChatEvent) => {
          if (!promoted || this.stopped || promotedToken !== this.launchToken) {
            return;
          }
          if (!this.seenIds.add(event.id)) {
            sessionCallbacks.onDuplicate?.(event);
            return;
          }
          this.consecutiveFailures = 0;
          this.status.reconnectAttempts = 0;
          this.clearHealthyResetTimer();
          sessionCallbacks.onEvent(event);
        },
        onDuplicate: (event: ChatEvent) => {
          if (!promoted || this.stopped || promotedToken !== this.launchToken) {
            return;
          }
          sessionCallbacks.onDuplicate?.(event);
        },
        onModeration: (moderation: ChatModerationEvent) => {
          if (!promoted || this.stopped || promotedToken !== this.launchToken) {
            return;
          }
          if (moderation.kind === 'delete_message' && moderation.messageId) {
            this.seenIds.add(moderation.messageId);
          }
          sessionCallbacks.onModeration?.(moderation);
        },
        onStatus: (nextStatus: SourceStatus) => {
          if (this.stopped || probeAborted) {
            return;
          }
          if (!promoted) {
            if (myProbeSeq !== this.probeSeq) {
              return;
            }
            if (nextStatus.resolvedVideoId) {
              this.lastResolvedVideoId = nextStatus.resolvedVideoId;
            }
            if (nextStatus.state !== 'connected') {
              return;
            }

            promoted = true;
            this.clearProbeTimer();
            this.clearReconnectTimer();
            this.clearHealthyResetTimer();
            this.clearInnertubeRecoveryTimer();
            if (this.probeSource === probe) {
              this.probeSource = null;
            }

            const prevSource = this.activeSource;
            this.activeSource = probe;
            promotedToken = ++this.launchToken;
            this.handlingFailureToken = null;
            this.consecutiveFailures = 0;
            this.innertubeRecoveryFailures = 0;
            this.launchQuotaSeen = 0;

            if (prevSource && prevSource !== probe) {
              void prevSource.stop().catch(() => undefined);
            }

            this.publishStatus({
              ...nextStatus,
              resolvedVideoId:
                nextStatus.resolvedVideoId ??
                this.lastResolvedVideoId ??
                this.status.resolvedVideoId,
              reconnectAttempts: 0,
              quotaUnitsUsed: this.cumulativeQuotaUnits,
            });
            return;
          }

          if (promotedToken !== this.launchToken) {
            return;
          }
          if (nextStatus.resolvedVideoId) {
            this.lastResolvedVideoId = nextStatus.resolvedVideoId;
          }
          if (nextStatus.state === 'disconnected') {
            this.clearReconnectTimer();
            this.clearInnertubeRecoveryTimer();
            this.clearHealthyResetTimer();
          }
          this.publishStatus({
            ...nextStatus,
            resolvedVideoId:
              nextStatus.resolvedVideoId ?? this.lastResolvedVideoId ?? this.status.resolvedVideoId,
            reconnectAttempts: this.consecutiveFailures,
            quotaUnitsUsed: this.cumulativeQuotaUnits,
          });
        },
        onError: (err: Error) => {
          if (this.stopped) {
            return;
          }
          if (!promoted) {
            abortProbe(err);
            return;
          }
          if (promotedToken !== this.launchToken) {
            return;
          }
          void this.handleFailure('innertube', err, promotedToken).catch((failureErr) => {
            console.error(
              '[chat] Error al gestionar fallo de origen:',
              failureErr instanceof Error ? failureErr.message : failureErr,
            );
          });
        },
      });
    } catch (err) {
      const normalized = err instanceof Error ? err : new Error(String(err));
      if (!promoted) {
        abortProbe(normalized);
      } else if (!this.stopped && promotedToken === this.launchToken) {
        await this.handleFailure('innertube', normalized, promotedToken);
      }
    }
  }

  private clearProbeTimer(): void {
    if (this.probeTimer !== null) {
      clearTimeout(this.probeTimer);
      this.probeTimer = null;
    }
  }

  private clearReconnectTimer(): void {
    if (this.reconnectTimer !== null) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
  }

  private clearHealthyResetTimer(): void {
    if (this.healthyResetTimer !== null) {
      clearTimeout(this.healthyResetTimer);
      this.healthyResetTimer = null;
    }
  }

  private clearInnertubeRecoveryTimer(): void {
    if (this.innertubeRecoveryTimer !== null) {
      clearTimeout(this.innertubeRecoveryTimer);
      this.innertubeRecoveryTimer = null;
    }
  }

  private publishStatus(next: SourceStatus): void {
    this.status = {
      ...next,
      quotaUnitsUsed: this.cumulativeQuotaUnits,
    };
    this.callbacks?.onStatus({ ...this.status });
  }
}
