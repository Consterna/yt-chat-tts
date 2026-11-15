import crypto from 'node:crypto';
import { ActionBus } from '../shared/action-bus.js';
import type { ConfigStore } from '../shared/db.js';
import { RingBuffer } from '../shared/ring-buffer.js';
import type {
  ActiveSpeechPayload,
  AppConfig,
  AppStats,
  ChatEvent,
  ConfigPatch,
  QueuedSpeechItem,
  RuntimeSnapshot,
  SourceStatus,
  WsClientMessage,
  WsServerMessage,
} from '../shared/schemas.js';
import { formatSpokenText, MessageFilterPipeline } from '../pipeline/filters.js';
import { TtsPriorityQueue } from '../pipeline/tts-queue.js';
import type { HybridChatSource } from '../sources/hybrid-source.js';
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
}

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
  private readonly playbackWatchdogMs: number;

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

  constructor(deps: RuntimeControllerDeps) {
    this.configStore = deps.configStore;
    this.chatSource = deps.chatSource;
    this.ttsManager = deps.ttsManager;
    this.obsBridge = deps.obsBridge;
    this.actionBus = deps.actionBus ?? new ActionBus();
    this.playbackWatchdogMs = deps.playbackWatchdogMs ?? 45_000;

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
    this.playerCount = Math.max(0, count);
    if (this.playerCount > 0 && this.currentSpeech && this.watchdogTimer === null) {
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
    return {
      config: this.config,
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
    await this.startObsBridge();
    await this.startChatSource();
  }

  async stop(): Promise<void> {
    this.clearWatchdog();
    this.currentSpeech = null;
    this.ttsManager.setPinnedAudio(null);
    await this.chatSource.stop();
    await this.obsBridge.stop();
    this.configStore.close();
  }

  async updateConfig(patch: ConfigPatch): Promise<AppConfig> {
    const prev = this.config;
    const next = this.configStore.updateConfig(patch);
    this.config = next;
    this.queue.setMaxSize(next.tts.maxQueueSize);

    const obsChanged =
      prev.obs.enabled !== next.obs.enabled ||
      prev.obs.url !== next.obs.url ||
      prev.obs.password !== next.obs.password ||
      prev.obs.playerInputName !== next.obs.playerInputName ||
      prev.obs.signalInputName !== next.obs.signalInputName;

    if (obsChanged) {
      await this.startObsBridge();
    } else if (prev.obs.streamAudioEnabled !== next.obs.streamAudioEnabled) {
      await this.obsBridge.setStreamAudioEnabled(next.obs.streamAudioEnabled);
    }

    const sourceChanged = prev.target !== next.target || prev.sourceMode !== next.sourceMode;
    if (sourceChanged) {
      await this.startChatSource();
    }

    if (!next.tts.enabled && this.currentSpeech) {
      this.skipCurrent();
    } else if (next.tts.enabled && !this.isPaused && !this.currentSpeech) {
      void this.advancePlayback();
    }

    this.broadcast({ type: 'snapshot', payload: this.getSnapshot() });
    return next;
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
    }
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

  private async startChatSource(): Promise<void> {
    await this.chatSource.start(this.config.target, this.config.sourceMode, {
      onEvent: (event) => {
        void this.onIncomingEvent(event);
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

  private async startObsBridge(): Promise<void> {
    await this.obsBridge.start(this.config.obs, {
      onConnectionChange: (connected, streamAudio) => {
        this.broadcast({ type: 'obs_status', payload: { connected, streamAudio } });
      },
      onHotkeyAction: (action) => {
        void this.handleObsHotkey(action);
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
    this.config = this.configStore.updateConfig({ obs: { streamAudioEnabled: enabled } });
    await this.obsBridge.setStreamAudioEnabled(enabled);
    this.broadcast({
      type: 'obs_status',
      payload: {
        connected: this.obsBridge.isConnected(),
        streamAudio: this.obsBridge.isStreamAudioEnabled(),
      },
    });
    this.broadcast({
      type: 'toast',
      payload: {
        level: 'info',
        message: enabled
          ? 'Audio de TTS habilitado también en el directo (OBS Monitor & Output)'
          : 'Audio de TTS privado solo en audífonos (OBS Monitor Only)',
      },
    });
  }

  private async onIncomingEvent(event: ChatEvent): Promise<void> {
    this.stats.received += 1;
    void this.actionBus.dispatch(event);

    const decision = this.filterPipeline.evaluate(event, this.config.filters);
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
    this.broadcast({
      type: 'queue_update',
      payload: { queue: this.queue.toArray(), isPaused: this.isPaused },
    });
    if (!paused) {
      void this.advancePlayback();
    }
  }

  private skipCurrent(itemId?: string): void {
    if (!this.currentSpeech) {
      return;
    }
    if (itemId && this.currentSpeech.item.id !== itemId) {
      return;
    }
    const skippedId = this.currentSpeech.item.id;
    this.clearWatchdog();
    this.currentSpeech = null;
    this.ttsManager.setPinnedAudio(null);
    this.broadcast({ type: 'stop_audio', payload: { itemId: skippedId } });
    void this.advancePlayback();
  }

  private clearQueue(): void {
    this.queue.clear();
    if (this.currentSpeech) {
      this.clearWatchdog();
      const currentId = this.currentSpeech.item.id;
      this.currentSpeech = null;
      this.ttsManager.setPinnedAudio(null);
      this.broadcast({ type: 'stop_audio', payload: { itemId: currentId } });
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

    void this.advancePlayback();
  }

  private async advancePlayback(): Promise<void> {
    if (this.advancing || this.isPaused || this.currentSpeech || !this.config.tts.enabled) {
      return;
    }

    const next = this.queue.dequeue();
    if (!next) {
      return;
    }

    this.advancing = true;
    this.broadcast({
      type: 'queue_update',
      payload: { queue: this.queue.toArray(), isPaused: this.isPaused },
    });

    try {
      const synth = await this.ttsManager.synthesize(next.spokenText, this.config.tts);
      if (synth.cacheHit) {
        this.stats.cacheHits += 1;
      }
      if (synth.usedFallback) {
        this.stats.ttsFallbacks += 1;
      }

      if (this.isPaused) {
        this.queue.enqueue(next);
        this.broadcast({
          type: 'queue_update',
          payload: { queue: this.queue.toArray(), isPaused: this.isPaused },
        });
        return;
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
      const reason = err instanceof Error ? err.message : String(err);
      this.recordAndBroadcastMessage({ event: next.event, status: 'error', reason });
      this.broadcast({
        type: 'toast',
        payload: { level: 'error', message: `TTS error: ${reason}` },
      });
    } finally {
      this.advancing = false;
      if (!this.currentSpeech && !this.isPaused && this.queue.size > 0) {
        void this.advancePlayback();
      }
    }
  }

  private armWatchdog(itemId: string): void {
    this.clearWatchdog();
    this.watchdogTimer = setTimeout(() => {
      this.watchdogTimer = null;
      if (this.currentSpeech?.item.id === itemId) {
        this.completePlayback(itemId, true, 'tiempo límite de reproducción alcanzado');
      }
    }, this.playbackWatchdogMs);
  }

  private clearWatchdog(): void {
    if (this.watchdogTimer !== null) {
      clearTimeout(this.watchdogTimer);
      this.watchdogTimer = null;
    }
  }

  private recordAndBroadcastMessage(entry: RuntimeSnapshot['recentMessages'][number]): void {
    this.recentMessages.push(entry);
    this.broadcast({ type: 'chat_message', payload: entry });
    this.broadcast({ type: 'stats_update', payload: { ...this.stats } });
  }

  private broadcast(msg: WsServerMessage): void {
    for (const listener of this.listeners) {
      listener(msg);
    }
  }
}
