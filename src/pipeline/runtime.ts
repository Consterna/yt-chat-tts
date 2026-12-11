import crypto from 'node:crypto';
import { ActionBus } from '../shared/action-bus.js';
import type { ConfigStore } from '../shared/db.js';
import { RingBuffer } from '../shared/ring-buffer.js';
import {
  redactAppConfig,
  type ActiveSpeechPayload,
  type AppConfig,
  type AppStats,
  type ChatEvent,
  type ConfigPatch,
  type PublicAppConfig,
  type QueuedSpeechItem,
  type RuntimeSnapshot,
  type SourceStatus,
  type WsClientMessage,
  type WsServerMessage,
} from '../shared/schemas.js';
import {
  formatSpokenText,
  MessageFilterPipeline,
  normalizeUserHandle,
} from '../pipeline/filters.js';
import { TtsPriorityQueue } from '../pipeline/tts-queue.js';
import type { HybridChatSource } from '../sources/hybrid-source.js';
import type { ChatModerationEvent } from '../sources/types.js';
import type { ObsBridge, ObsHotkeyAction } from '../obs/obs-bridge.js';
import type { TtsManager } from '../tts/tts-manager.js';

export type RuntimeBroadcastListener = (message: WsServerMessage) => void;

export interface RuntimeControllerDeps {
  configStore: ConfigStore;
  chatSource: HybridChatSource;
  ttsManager: TtsManager;
  obsBridge: ObsBridge;
  actionBus?: ActionBus;
  playbackWatchdogMs?: number;
  moderationSuppressMs?: number;
}

const MAX_MODERATED_AUTHORS = 500;

export class RuntimeController {
  private readonly configStore: ConfigStore;
  private readonly chatSource: HybridChatSource;
  private readonly ttsManager: TtsManager;
  private readonly obsBridge: ObsBridge;
  readonly actionBus: ActionBus;

  private readonly filterPipeline = new MessageFilterPipeline();
  private readonly queue: TtsPriorityQueue;
  private readonly recentMessages = new RingBuffer<RuntimeSnapshot['recentMessages'][number]>(200);
  private readonly listeners = new Set<RuntimeBroadcastListener>();
  private readonly moderatedAuthors = new Map<string, number>();
  private readonly playbackWatchdogMs: number;
  private readonly moderationSuppressMs: number;

  private config: AppConfig;
  private sourceStatus: SourceStatus;
  private isPaused = false;
  private currentSpeech: ActiveSpeechPayload | null = null;
  private advancing = false;
  private playerCount = 0;
  private watchdogTimer: ReturnType<typeof setTimeout> | null = null;
  private stats: AppStats = {
    received: 0,
    spoken: 0,
    filtered: 0,
    deduplicated: 0,
    cacheHits: 0,
    ttsFallbacks: 0,
  };

  private playbackEpoch = 0;
  private synthesizingAbort: AbortController | null = null;
  private synthesizingItem: QueuedSpeechItem | null = null;
  private stopped = false;
  private startPromise: Promise<unknown> | null = null;
  private stopPromise: Promise<void> | null = null;
  private configMutexChain: Promise<unknown> = Promise.resolve();
  private obsTransitionChain: Promise<unknown> = Promise.resolve();
  private sourceTransitionChain: Promise<unknown> = Promise.resolve();
  private obsDesiredEpoch = 0;
  private sourceDesiredEpoch = 0;

  constructor(deps: RuntimeControllerDeps) {
    this.configStore = deps.configStore;
    this.chatSource = deps.chatSource;
    this.ttsManager = deps.ttsManager;
    this.obsBridge = deps.obsBridge;
    this.actionBus = deps.actionBus ?? new ActionBus();
    this.playbackWatchdogMs = deps.playbackWatchdogMs ?? 45_000;
    this.moderationSuppressMs = deps.moderationSuppressMs ?? 30_000;

    this.config = this.configStore.getConfig();
    this.queue = new TtsPriorityQueue(this.config.tts.maxQueueSize);
    this.sourceStatus = this.chatSource.getStatus();
  }

  subscribe(listener: RuntimeBroadcastListener): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  setPlayerCount(count: number): void {
    const next = Math.max(0, count);
    if (next !== this.playerCount) {
      this.playerCount = next;
      this.broadcast({ type: 'player_status', payload: { playerCount: this.playerCount } });
    }
    if (this.playerCount === 0) {
      this.clearWatchdog();
    } else if (this.currentSpeech && this.watchdogTimer === null) {
      this.armWatchdog(this.currentSpeech.item.id);
    }
  }

  getPlayerCount(): number {
    return this.playerCount;
  }

  getAudio(id: string) {
    return this.ttsManager.getAudio(id);
  }

  getSnapshot(): RuntimeSnapshot {
    const publicConfig = redactAppConfig(this.config);
    return {
      config: publicConfig,
      hasObsPassword: publicConfig.hasObsPassword,
      playerCount: this.playerCount,
      sourceStatus: { ...this.sourceStatus },
      queue: this.queue.toArray(),
      isPaused: this.isPaused,
      currentSpeech: this.currentSpeech,
      obsConnected: this.obsBridge.isConnected(),
      obsStreamAudio: this.obsBridge.isStreamAudioEnabled(),
      recentMessages: this.recentMessages.toArray(),
      stats: { ...this.stats },
    };
  }

  async start(): Promise<void> {
    this.stopped = false;
    this.stopPromise = null;
    const { obs, target, sourceMode, obsEpoch, sourceEpoch } = await this.runWithConfigMutex(
      async () => ({
        obs: this.config.obs,
        target: this.config.target,
        sourceMode: this.config.sourceMode,
        obsEpoch: ++this.obsDesiredEpoch,
        sourceEpoch: ++this.sourceDesiredEpoch,
      }),
    );
    if (this.stopped) {
      return;
    }
    this.startPromise = Promise.allSettled([
      this.runWithObsMutex(async () => {
        if (this.stopped || obsEpoch !== this.obsDesiredEpoch) {
          return;
        }
        await this.startObsBridge(obs);
      }),
      this.runWithSourceMutex(async () => {
        if (this.stopped || sourceEpoch !== this.sourceDesiredEpoch) {
          return;
        }
        await this.startChatSource(target, sourceMode);
      }),
    ]);
    await this.startPromise;
  }

  async stop(): Promise<void> {
    if (this.stopPromise) {
      return this.stopPromise;
    }
    this.stopPromise = this.performStop();
    return this.stopPromise;
  }

  private async performStop(): Promise<void> {
    this.stopped = true;
    this.obsDesiredEpoch += 1;
    this.sourceDesiredEpoch += 1;
    this.playbackEpoch += 1;
    if (this.synthesizingAbort) {
      this.synthesizingAbort.abort();
      this.synthesizingAbort = null;
      this.synthesizingItem = null;
    }
    this.clearWatchdog();
    this.moderatedAuthors.clear();
    this.currentSpeech = null;
    this.ttsManager.setPinnedAudio(null);

    await Promise.allSettled([this.chatSource.stop(), this.obsBridge.stop()]);

    if (this.startPromise) {
      await this.startPromise.catch(() => undefined);
    }
    await Promise.allSettled([
      this.configMutexChain,
      this.obsTransitionChain,
      this.sourceTransitionChain,
    ]);

    await Promise.allSettled([
      this.chatSource.stop(),
      this.obsBridge.stop(),
      this.ttsManager.dispose?.(),
    ]);
    this.configStore.close();
  }

  async updateConfig(patch: ConfigPatch): Promise<PublicAppConfig> {
    const plan = await this.runWithConfigMutex(async () => this.applyConfigPatchUnlocked(patch));

    const sideEffects: Array<Promise<unknown>> = [];

    if (plan.obsChanged) {
      const obsEpoch = plan.obsEpoch;
      sideEffects.push(
        (async () => {
          if (!this.stopped && obsEpoch === this.obsDesiredEpoch) {
            await this.obsBridge.stop().catch(() => undefined);
          }
          await this.runWithObsMutex(async () => {
            if (this.stopped || obsEpoch !== this.obsDesiredEpoch) {
              return;
            }
            await this.startObsBridge(this.config.obs);
          });
        })(),
      );
    } else if (plan.streamAudioChanged) {
      const nextStreamAudio = plan.nextStreamAudio;
      sideEffects.push(
        this.runWithObsMutex(async () => {
          if (this.stopped) {
            return;
          }
          await this.obsBridge.setStreamAudioEnabled(nextStreamAudio);
        }),
      );
    }

    if (plan.sourceChanged) {
      const sourceEpoch = plan.sourceEpoch;
      sideEffects.push(
        (async () => {
          if (!this.stopped && sourceEpoch === this.sourceDesiredEpoch) {
            await this.chatSource.stop().catch(() => undefined);
          }
          await this.runWithSourceMutex(async () => {
            if (this.stopped || sourceEpoch !== this.sourceDesiredEpoch) {
              return;
            }
            await this.startChatSource(this.config.target, this.config.sourceMode);
          });
        })(),
      );
    }

    if (sideEffects.length > 0) {
      await Promise.allSettled(sideEffects);
      return this.runWithConfigMutex(async () => redactAppConfig(this.config));
    }

    return plan.publicConfig;
  }

  private applyConfigPatchUnlocked(patch: ConfigPatch): {
    publicConfig: PublicAppConfig;
    obsChanged: boolean;
    streamAudioChanged: boolean;
    sourceChanged: boolean;
    nextStreamAudio: boolean;
    obsEpoch: number;
    sourceEpoch: number;
  } {
    if (this.stopped) {
      return {
        publicConfig: redactAppConfig(this.config),
        obsChanged: false,
        streamAudioChanged: false,
        sourceChanged: false,
        nextStreamAudio: this.config.obs.streamAudioEnabled,
        obsEpoch: this.obsDesiredEpoch,
        sourceEpoch: this.sourceDesiredEpoch,
      };
    }
    const prev = this.config;
    const next = this.configStore.updateConfig(patch);
    this.config = next;
    const droppedByResize = this.queue.setMaxSize(next.tts.maxQueueSize);
    for (const dropped of droppedByResize) {
      this.recordAndBroadcastMessage({
        event: dropped.event,
        status: 'dropped',
        reason: 'queue_overflow',
      });
    }
    if (droppedByResize.length > 0) {
      this.broadcast({
        type: 'queue_update',
        payload: { queue: this.queue.toArray(), isPaused: this.isPaused },
      });
    }

    const obsChanged =
      prev.obs.enabled !== next.obs.enabled ||
      prev.obs.url !== next.obs.url ||
      prev.obs.password !== next.obs.password ||
      prev.obs.playerInputName !== next.obs.playerInputName ||
      prev.obs.signalInputName !== next.obs.signalInputName;

    const streamAudioChanged =
      !obsChanged && prev.obs.streamAudioEnabled !== next.obs.streamAudioEnabled;
    const sourceChanged = prev.target !== next.target || prev.sourceMode !== next.sourceMode;

    const obsEpoch = obsChanged ? ++this.obsDesiredEpoch : this.obsDesiredEpoch;
    const sourceEpoch = sourceChanged ? ++this.sourceDesiredEpoch : this.sourceDesiredEpoch;

    if (!next.tts.enabled) {
      if (this.synthesizingItem) {
        const item = this.synthesizingItem;
        this.playbackEpoch += 1;
        this.synthesizingAbort?.abort();
        this.synthesizingAbort = null;
        this.synthesizingItem = null;
        this.requeueInterruptedItem(item);
        this.broadcast({
          type: 'queue_update',
          payload: { queue: this.queue.toArray(), isPaused: this.isPaused },
        });
      }
      if (this.currentSpeech) {
        this.skipCurrent();
      }
    } else if (next.tts.enabled && !this.isPaused && !this.currentSpeech) {
      this.triggerAdvancePlayback();
    }

    this.broadcast({ type: 'snapshot', payload: this.getSnapshot() });
    return {
      publicConfig: redactAppConfig(next),
      obsChanged,
      streamAudioChanged,
      sourceChanged,
      nextStreamAudio: next.obs.streamAudioEnabled,
      obsEpoch,
      sourceEpoch,
    };
  }

  private requeueInterruptedItem(item: QueuedSpeechItem): void {
    const prep = this.queue.prepend(item);
    if (!prep.accepted) {
      this.recordAndBroadcastMessage({
        event: item.event,
        status: 'dropped',
        reason: 'queue_full',
      });
    } else if (prep.droppedItem) {
      this.recordAndBroadcastMessage({
        event: prep.droppedItem.event,
        status: 'dropped',
        reason: 'queue_overflow',
      });
    }
  }

  async handleClientMessage(msg: WsClientMessage): Promise<void> {
    switch (msg.type) {
      case 'pause':
        this.setPaused(true);
        break;
      case 'resume':
        this.setPaused(false);
        break;
      case 'toggle_pause':
        this.setPaused(!this.isPaused);
        break;
      case 'skip':
        this.skipCurrent(msg.itemId);
        break;
      case 'clear_queue':
        this.clearQueue();
        break;
      case 'reconnect_source':
        await this.reconnectSource();
        break;
      case 'toggle_stream_audio':
        await this.setStreamAudio(!this.obsBridge.isStreamAudioEnabled());
        break;
      case 'set_stream_audio':
        await this.setStreamAudio(msg.enabled);
        break;
      case 'playback_ended':
        this.completePlayback(msg.itemId, false);
        break;
      case 'playback_error':
        this.completePlayback(msg.itemId, true, msg.reason);
        break;
      case 'mute_user':
        await this.handleMuteUser(msg.authorName, msg.authorId);
        break;
    }
  }

  async reconnectSource(): Promise<void> {
    if (this.stopped) {
      return;
    }
    const { target, sourceMode, sourceEpoch } = await this.runWithConfigMutex(async () => ({
      target: this.config.target,
      sourceMode: this.config.sourceMode,
      sourceEpoch: ++this.sourceDesiredEpoch,
    }));
    if (this.stopped || sourceEpoch !== this.sourceDesiredEpoch) {
      return;
    }
    await this.chatSource.stop().catch(() => undefined);
    await this.runWithSourceMutex(async () => {
      if (this.stopped || sourceEpoch !== this.sourceDesiredEpoch) {
        return;
      }
      await this.startChatSource(target, sourceMode);
    });
  }

  async speakTestMessage(text: string): Promise<void> {
    const clean = text.trim() || 'Prueba de sonido en audífonos del lector de chat';
    const testEvent: ChatEvent = {
      id: `test-${crypto.randomBytes(5).toString('hex')}`,
      source: 'mock',
      kind: 'text',
      priority: 'normal',
      authorId: 'local_tester',
      authorName: 'Prueba',
      isOwner: true,
      isModerator: false,
      isMember: false,
      isVerified: true,
      text: clean,
      publishedAt: new Date().toISOString(),
    };
    await this.enqueueEventDirect(testEvent, clean);
  }

  private runWithConfigMutex<T>(fn: () => Promise<T>): Promise<T> {
    const next = this.configMutexChain.then(fn, fn);
    this.configMutexChain = next.then(
      () => {},
      () => {},
    );
    return next;
  }

  private runWithObsMutex<T>(fn: () => Promise<T>): Promise<T> {
    const next = this.obsTransitionChain.then(fn, fn);
    this.obsTransitionChain = next.then(
      () => {},
      () => {},
    );
    return next;
  }

  private runWithSourceMutex<T>(fn: () => Promise<T>): Promise<T> {
    const next = this.sourceTransitionChain.then(fn, fn);
    this.sourceTransitionChain = next.then(
      () => {},
      () => {},
    );
    return next;
  }

  private async handleMuteUser(authorName: string, authorId?: string): Promise<void> {
    const trimmedName = authorName.trim();
    const trimmedId = authorId?.trim() ?? '';
    if (!trimmedName && !trimmedId) {
      return;
    }
    const normTarget = normalizeUserHandle(trimmedName);
    const normTargetId = trimmedId.toLowerCase();

    const removed = this.queue.removeByUser(trimmedName, trimmedId || undefined);
    for (const item of removed) {
      this.recordAndBroadcastMessage({
        event: item.event,
        status: 'filtered',
        reason: 'blocked_user',
      });
    }

    this.broadcast({
      type: 'queue_update',
      payload: { queue: this.queue.toArray(), isPaused: this.isPaused },
    });

    const matchesUser = (event: ChatEvent): boolean => {
      if (normTarget && normalizeUserHandle(event.authorName) === normTarget) {
        return true;
      }
      if (normTargetId && event.authorId && event.authorId.trim().toLowerCase() === normTargetId) {
        return true;
      }
      return false;
    };

    if (this.currentSpeech && matchesUser(this.currentSpeech.item.event)) {
      this.skipCurrent(this.currentSpeech.item.id, {
        status: 'filtered',
        reason: 'blocked_user',
      });
    } else if (this.synthesizingItem && matchesUser(this.synthesizingItem.event)) {
      this.skipCurrent(this.synthesizingItem.id, {
        status: 'filtered',
        reason: 'blocked_user',
      });
    }

    await this.runWithConfigMutex(async () => {
      if (this.stopped) {
        return;
      }
      const nextBlocked = [...this.config.filters.blockedUsers];
      let changed = false;

      if (trimmedName) {
        const hasName = nextBlocked.some((u) => normalizeUserHandle(u) === normTarget);
        if (!hasName) {
          nextBlocked.push(trimmedName);
          changed = true;
        }
      }

      if (trimmedId) {
        const hasId = nextBlocked.some(
          (u) => u.trim().toLowerCase() === normTargetId || normalizeUserHandle(u) === normTargetId,
        );
        if (!hasId) {
          nextBlocked.push(trimmedId);
          changed = true;
        }
      }

      if (changed) {
        this.applyConfigPatchUnlocked({ filters: { blockedUsers: nextBlocked } });
      }
      const lateRemoved = this.queue.removeByUser(trimmedName, trimmedId || undefined);
      if (lateRemoved.length > 0) {
        for (const item of lateRemoved) {
          this.recordAndBroadcastMessage({
            event: item.event,
            status: 'filtered',
            reason: 'blocked_user',
          });
        }
        this.broadcast({
          type: 'queue_update',
          payload: { queue: this.queue.toArray(), isPaused: this.isPaused },
        });
      }
      if (this.currentSpeech && matchesUser(this.currentSpeech.item.event)) {
        this.skipCurrent(this.currentSpeech.item.id, {
          status: 'filtered',
          reason: 'blocked_user',
        });
      } else if (this.synthesizingItem && matchesUser(this.synthesizingItem.event)) {
        this.skipCurrent(this.synthesizingItem.id, {
          status: 'filtered',
          reason: 'blocked_user',
        });
      }
    });
  }

  private recordModeratedAuthor(authorId: string, authorName: string, nowMs = Date.now()): void {
    if (this.moderationSuppressMs <= 0) {
      return;
    }
    const expiresAt = nowMs + this.moderationSuppressMs;
    const keys: string[] = [];
    if (authorId) {
      keys.push(`id:${authorId.toLowerCase()}`);
    }
    const normName = normalizeUserHandle(authorName);
    if (normName) {
      keys.push(`name:${normName}`);
    }
    for (const key of keys) {
      this.moderatedAuthors.delete(key);
      if (this.moderatedAuthors.size >= MAX_MODERATED_AUTHORS) {
        for (const [existingKey, exp] of this.moderatedAuthors.entries()) {
          if (exp <= nowMs) {
            this.moderatedAuthors.delete(existingKey);
          }
        }
        if (this.moderatedAuthors.size >= MAX_MODERATED_AUTHORS) {
          const oldest = this.moderatedAuthors.keys().next();
          if (!oldest.done) {
            this.moderatedAuthors.delete(oldest.value);
          }
        }
      }
      this.moderatedAuthors.set(key, expiresAt);
    }
  }

  private isRecentlyModeratedAuthor(event: ChatEvent, nowMs = Date.now()): boolean {
    if (this.moderatedAuthors.size === 0) {
      return false;
    }
    const checkKey = (key: string): boolean => {
      const exp = this.moderatedAuthors.get(key);
      if (exp === undefined) {
        return false;
      }
      if (exp > nowMs) {
        return true;
      }
      this.moderatedAuthors.delete(key);
      return false;
    };
    const normId = event.authorId ? event.authorId.trim().toLowerCase() : '';
    if (normId && checkKey(`id:${normId}`)) {
      return true;
    }
    const normName = normalizeUserHandle(event.authorName);
    if (normName && checkKey(`name:${normName}`)) {
      return true;
    }
    return false;
  }

  private handleModeration(moderation: ChatModerationEvent): void {
    if (this.stopped) {
      return;
    }

    if (moderation.kind === 'delete_message') {
      const targetId = moderation.messageId.trim();
      if (!targetId) {
        return;
      }
      const removed = this.queue.removeByMessageId(targetId);
      for (const item of removed) {
        this.recordAndBroadcastMessage({
          event: item.event,
          status: 'filtered',
          reason: 'moderator_deleted',
        });
      }
      if (removed.length > 0) {
        this.broadcast({
          type: 'queue_update',
          payload: { queue: this.queue.toArray(), isPaused: this.isPaused },
        });
      }

      if (this.currentSpeech && this.currentSpeech.item.event.id === targetId) {
        this.skipCurrent(this.currentSpeech.item.id, {
          status: 'filtered',
          reason: 'moderator_deleted',
        });
      } else if (this.synthesizingItem && this.synthesizingItem.event.id === targetId) {
        this.skipCurrent(this.synthesizingItem.id, {
          status: 'filtered',
          reason: 'moderator_deleted',
        });
      }
      return;
    }

    const authorId = moderation.authorId.trim();
    const authorName = moderation.authorName?.trim() ?? '';
    if (!authorId && !authorName) {
      return;
    }

    this.recordModeratedAuthor(authorId, authorName);

    const normId = authorId.toLowerCase();
    const normName = normalizeUserHandle(authorName);
    const removed = this.queue.removeByUser(authorName, authorId || undefined);
    for (const item of removed) {
      this.recordAndBroadcastMessage({
        event: item.event,
        status: 'filtered',
        reason: 'moderator_deleted',
      });
    }
    if (removed.length > 0) {
      this.broadcast({
        type: 'queue_update',
        payload: { queue: this.queue.toArray(), isPaused: this.isPaused },
      });
    }

    const matchesAuthor = (event: ChatEvent): boolean => {
      if (normId && event.authorId && event.authorId.trim().toLowerCase() === normId) {
        return true;
      }
      if (normName && normalizeUserHandle(event.authorName) === normName) {
        return true;
      }
      return false;
    };

    if (this.currentSpeech && matchesAuthor(this.currentSpeech.item.event)) {
      this.skipCurrent(this.currentSpeech.item.id, {
        status: 'filtered',
        reason: 'moderator_deleted',
      });
    } else if (this.synthesizingItem && matchesAuthor(this.synthesizingItem.event)) {
      this.skipCurrent(this.synthesizingItem.id, {
        status: 'filtered',
        reason: 'moderator_deleted',
      });
    }
  }

  private async startChatSource(
    target = this.config.target,
    sourceMode = this.config.sourceMode,
  ): Promise<void> {
    await this.chatSource.start(target, sourceMode, {
      onEvent: (event) => {
        void this.onIncomingEvent(event).catch((err) => {
          this.handleBackgroundError('evento de chat', err);
        });
      },
      onModeration: (moderation) => {
        this.handleModeration(moderation);
      },
      onDuplicate: () => {
        this.stats.deduplicated += 1;
        this.broadcast({ type: 'stats_update', payload: { ...this.stats } });
      },
      onStatus: (status) => {
        this.sourceStatus = status;
        this.broadcast({ type: 'source_status', payload: status });
      },
      onError: (err) => {
        this.broadcast({
          type: 'toast',
          payload: { level: 'warn', message: `Chat: ${err.message}` },
        });
      },
    });
  }

  private async startObsBridge(obsSettings = this.config.obs): Promise<void> {
    await this.obsBridge.start(obsSettings, {
      onConnectionChange: (connected, streamAudio) => {
        if (!this.stopped && connected && this.config.obs.streamAudioEnabled !== streamAudio) {
          void this.runWithConfigMutex(async () => {
            if (this.stopped || this.config.obs.streamAudioEnabled === streamAudio) {
              return;
            }
            this.config = this.configStore.updateConfig({
              obs: { streamAudioEnabled: streamAudio },
            });
          }).catch((err) => {
            this.handleBackgroundError('sincronización OBS', err);
          });
        }
        this.broadcast({ type: 'obs_status', payload: { connected, streamAudio } });
      },
      onHotkeyAction: (action) => {
        void this.handleObsHotkey(action).catch((err) => {
          this.handleBackgroundError(`atajo OBS (${action})`, err);
        });
      },
      onLog: (level, message) => {
        this.broadcast({ type: 'toast', payload: { level, message } });
      },
    });
  }

  private async handleObsHotkey(action: ObsHotkeyAction): Promise<void> {
    switch (action) {
      case 'pause_resume':
        this.setPaused(!this.isPaused);
        break;
      case 'skip':
        this.skipCurrent();
        break;
      case 'clear_queue':
        this.clearQueue();
        break;
      case 'toggle_stream_audio':
        await this.setStreamAudio(!this.obsBridge.isStreamAudioEnabled());
        break;
    }
  }

  private async setStreamAudio(enabled: boolean): Promise<void> {
    if (this.stopped) {
      return;
    }

    await this.runWithObsMutex(async () => {
      if (this.stopped) {
        return;
      }
      const applied = await this.obsBridge.setStreamAudioEnabled(enabled);
      const actualStreamAudio = this.obsBridge.isStreamAudioEnabled();
      await this.runWithConfigMutex(async () => {
        if (this.stopped) {
          return;
        }
        if (this.config.obs.streamAudioEnabled !== actualStreamAudio) {
          this.config = this.configStore.updateConfig({
            obs: { streamAudioEnabled: actualStreamAudio },
          });
        }
      });
      const obsConnected = this.obsBridge.isConnected();
      this.broadcast({
        type: 'obs_status',
        payload: {
          connected: obsConnected,
          streamAudio: actualStreamAudio,
        },
      });
      if (applied) {
        this.broadcast({
          type: 'toast',
          payload: {
            level: 'info',
            message: actualStreamAudio
              ? 'Audio de TTS habilitado también en el directo (OBS Monitor & Output)'
              : 'Audio de TTS privado solo en audífonos (OBS Monitor Only)',
          },
        });
      } else if (!obsConnected) {
        this.broadcast({
          type: 'toast',
          payload: {
            level: 'info',
            message: actualStreamAudio
              ? 'Preferencia guardada: Enviar al directo (se aplicará al conectar OBS)'
              : 'Preferencia guardada: Solo audífonos (se aplicará al conectar OBS)',
          },
        });
      }
    });
  }

  private async onIncomingEvent(event: ChatEvent): Promise<void> {
    this.stats.received += 1;

    if (this.isRecentlyModeratedAuthor(event)) {
      this.stats.filtered += 1;
      this.recordAndBroadcastMessage({
        event,
        status: 'filtered',
        reason: 'moderator_deleted',
      });
      return;
    }

    const decision = this.filterPipeline.evaluate(event, this.config.filters);

    if (decision.allowed || decision.reason === 'bot_command') {
      void this.actionBus.dispatch(event).catch((err) => {
        this.handleBackgroundError('ActionBus', err);
      });
    }

    if (!decision.allowed) {
      this.stats.filtered += 1;
      this.recordAndBroadcastMessage({ event, status: 'filtered', reason: decision.reason });
      return;
    }

    if (!this.config.tts.enabled) {
      this.recordAndBroadcastMessage({ event, status: 'filtered', reason: 'tts_disabled' });
      return;
    }

    await this.enqueueEventDirect(event, decision.sanitizedText);
  }

  private async enqueueEventDirect(event: ChatEvent, sanitizedText: string): Promise<void> {
    const spokenText = formatSpokenText(event, sanitizedText, this.config.tts);
    if (!spokenText.trim()) {
      this.recordAndBroadcastMessage({ event, status: 'filtered', reason: 'empty_after_sanitize' });
      return;
    }
    const item: QueuedSpeechItem = {
      id: `${event.id}-${crypto.randomBytes(3).toString('hex')}`,
      event,
      spokenText,
      priority: event.priority,
      enqueuedAt: Date.now(),
    };

    const result = this.queue.enqueue(item);
    if (result.droppedItem) {
      this.recordAndBroadcastMessage({
        event: result.droppedItem.event,
        status: 'dropped',
        reason: 'queue_overflow',
      });
    }

    if (!result.accepted) {
      this.recordAndBroadcastMessage({ event, status: 'dropped', reason: 'queue_full' });
      return;
    }

    this.recordAndBroadcastMessage({ event, status: 'queued' });
    this.broadcast({
      type: 'queue_update',
      payload: { queue: this.queue.toArray(), isPaused: this.isPaused },
    });

    await this.advancePlayback();
  }

  private setPaused(paused: boolean): void {
    this.isPaused = paused;
    if (paused) {
      if (this.synthesizingItem) {
        const item = this.synthesizingItem;
        this.playbackEpoch += 1;
        this.synthesizingAbort?.abort();
        this.synthesizingAbort = null;
        this.synthesizingItem = null;
        this.requeueInterruptedItem(item);
      }
    }
    this.broadcast({
      type: 'queue_update',
      payload: { queue: this.queue.toArray(), isPaused: this.isPaused },
    });
    if (!paused) {
      this.triggerAdvancePlayback();
    }
  }

  private skipCurrent(
    itemId?: string,
    overrideRecord?: { status: 'dropped' | 'filtered'; reason: string },
  ): void {
    const recordStatus = overrideRecord?.status ?? 'dropped';
    const recordReason = overrideRecord?.reason ?? 'skipped';

    if (this.currentSpeech) {
      if (itemId && this.currentSpeech.item.id !== itemId) {
        return;
      }
      const skippedSpeech = this.currentSpeech;
      this.clearWatchdog();
      this.currentSpeech = null;
      this.ttsManager.setPinnedAudio(null);
      this.recordAndBroadcastMessage({
        event: skippedSpeech.item.event,
        status: recordStatus,
        reason: recordReason,
      });
      this.broadcast({ type: 'stop_audio', payload: { itemId: skippedSpeech.item.id } });
      this.triggerAdvancePlayback();
      return;
    }

    if (this.synthesizingItem) {
      if (itemId && this.synthesizingItem.id !== itemId) {
        return;
      }
      const skipped = this.synthesizingItem;
      this.playbackEpoch += 1;
      this.synthesizingAbort?.abort();
      this.synthesizingAbort = null;
      this.synthesizingItem = null;
      this.recordAndBroadcastMessage({
        event: skipped.event,
        status: recordStatus,
        reason: recordReason,
      });
      this.broadcast({
        type: 'queue_update',
        payload: { queue: this.queue.toArray(), isPaused: this.isPaused },
      });
      this.triggerAdvancePlayback();
    }
  }

  private clearQueue(): void {
    const clearedQueued = this.queue.toArray();
    this.queue.clear();
    for (const item of clearedQueued) {
      this.recordAndBroadcastMessage({
        event: item.event,
        status: 'dropped',
        reason: 'queue_cleared',
      });
    }
    if (this.synthesizingItem) {
      const aborted = this.synthesizingItem;
      this.playbackEpoch += 1;
      this.synthesizingAbort?.abort();
      this.synthesizingAbort = null;
      this.synthesizingItem = null;
      this.recordAndBroadcastMessage({
        event: aborted.event,
        status: 'dropped',
        reason: 'queue_cleared',
      });
    }
    if (this.currentSpeech) {
      this.clearWatchdog();
      const clearedSpeech = this.currentSpeech;
      this.currentSpeech = null;
      this.ttsManager.setPinnedAudio(null);
      this.recordAndBroadcastMessage({
        event: clearedSpeech.item.event,
        status: 'dropped',
        reason: 'queue_cleared',
      });
      this.broadcast({ type: 'stop_audio', payload: { itemId: clearedSpeech.item.id } });
    }
    this.broadcast({
      type: 'queue_update',
      payload: { queue: this.queue.toArray(), isPaused: this.isPaused },
    });
  }

  private completePlayback(itemId: string, hadError: boolean, reason?: string): void {
    if (!this.currentSpeech || this.currentSpeech.item.id !== itemId) {
      return;
    }
    this.clearWatchdog();
    const completed = this.currentSpeech;
    this.currentSpeech = null;
    this.ttsManager.setPinnedAudio(null);

    if (hadError) {
      this.recordAndBroadcastMessage({
        event: completed.item.event,
        status: 'error',
        reason: reason ?? 'playback_error',
      });
      this.broadcast({
        type: 'toast',
        payload: {
          level: 'warn',
          message: `Reproducción interrumpida: ${reason ?? 'autoplay bloqueado o error de audio'}`,
        },
      });
    } else {
      this.stats.spoken += 1;
      this.recordAndBroadcastMessage({ event: completed.item.event, status: 'spoken' });
    }

    this.triggerAdvancePlayback();
  }

  private triggerAdvancePlayback(): void {
    void this.advancePlayback().catch((err) => {
      this.handleBackgroundError('reproducción TTS', err);
    });
  }

  private async advancePlayback(): Promise<void> {
    if (
      this.advancing ||
      this.isPaused ||
      this.currentSpeech ||
      !this.config.tts.enabled ||
      this.stopped
    ) {
      return;
    }

    const next = this.queue.dequeue();
    if (!next) {
      return;
    }

    this.advancing = true;
    const currentEpoch = ++this.playbackEpoch;
    const abortController = new AbortController();
    this.synthesizingAbort = abortController;
    this.synthesizingItem = next;

    try {
      this.broadcast({
        type: 'queue_update',
        payload: { queue: this.queue.toArray(), isPaused: this.isPaused },
      });

      const synth = await this.ttsManager.synthesize(next.spokenText, this.config.tts, {
        signal: abortController.signal,
      });

      if (
        this.stopped ||
        this.playbackEpoch !== currentEpoch ||
        this.isPaused ||
        !this.config.tts.enabled
      ) {
        return;
      }

      if (synth.cacheHit) {
        this.stats.cacheHits += 1;
      }
      if (synth.usedFallback) {
        this.stats.ttsFallbacks += 1;
      }

      this.ttsManager.setPinnedAudio(synth.audioId);
      const payload: ActiveSpeechPayload = {
        item: next,
        audioUrl: `/api/audio/${synth.audioId}`,
        provider: synth.provider,
        mimeType: synth.mimeType,
      };
      this.currentSpeech = payload;
      this.broadcast({ type: 'play_audio', payload });
      this.broadcast({ type: 'stats_update', payload: { ...this.stats } });

      if (this.playerCount > 0) {
        this.armWatchdog(next.id);
      }
    } catch (err) {
      if (
        this.stopped ||
        this.playbackEpoch !== currentEpoch ||
        this.isPaused ||
        !this.config.tts.enabled ||
        abortController.signal.aborted
      ) {
        return;
      }

      const reason = err instanceof Error ? err.message : String(err);
      this.recordAndBroadcastMessage({ event: next.event, status: 'error', reason });
      this.broadcast({
        type: 'toast',
        payload: { level: 'error', message: `TTS error: ${reason}` },
      });
    } finally {
      if (this.synthesizingAbort === abortController) {
        this.synthesizingAbort = null;
        this.synthesizingItem = null;
      }
      this.advancing = false;
      if (
        !this.stopped &&
        !this.currentSpeech &&
        !this.isPaused &&
        this.config.tts.enabled &&
        this.queue.size > 0
      ) {
        this.triggerAdvancePlayback();
      }
    }
  }

  private armWatchdog(itemId: string): void {
    this.clearWatchdog();
    this.watchdogTimer = setTimeout(() => {
      this.watchdogTimer = null;
      if (this.currentSpeech?.item.id === itemId) {
        this.broadcast({ type: 'stop_audio', payload: { itemId } });
        this.completePlayback(itemId, true, 'tiempo límite de reproducción alcanzado');
      }
    }, this.playbackWatchdogMs);
    this.watchdogTimer.unref?.();
  }

  private clearWatchdog(): void {
    if (this.watchdogTimer !== null) {
      clearTimeout(this.watchdogTimer);
      this.watchdogTimer = null;
    }
  }

  private recordAndBroadcastMessage(entry: RuntimeSnapshot['recentMessages'][number]): void {
    const existing = this.recentMessages.toArray().findLast((e) => e.event.id === entry.event.id);
    if (existing) {
      existing.status = entry.status;
      existing.reason = entry.reason;
      existing.event = entry.event;
    } else {
      this.recentMessages.push(entry);
    }
    this.broadcast({ type: 'chat_message', payload: existing ?? entry });
    this.broadcast({ type: 'stats_update', payload: { ...this.stats } });
  }

  private handleBackgroundError(context: string, err: unknown): void {
    const message = err instanceof Error ? err.message : String(err);
    console.error(`[runtime] Error en ${context}:`, message);
    if (!this.stopped) {
      try {
        this.broadcast({
          type: 'toast',
          payload: { level: 'error', message: `Error en ${context}: ${message}` },
        });
      } catch {
        // Ignore listener errors while surfacing background failures
      }
    }
  }

  private broadcast(msg: WsServerMessage): void {
    for (const listener of this.listeners) {
      listener(msg);
    }
  }
}
