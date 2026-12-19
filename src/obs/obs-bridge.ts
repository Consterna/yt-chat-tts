import OBSWebSocket, { EventSubscription } from 'obs-websocket-js';
import type { ObsSettings } from '../shared/schemas.js';

export type ObsHotkeyAction = 'pause_resume' | 'skip' | 'clear_queue' | 'toggle_stream_audio';

export const OBS_MONITOR_ONLY = 'OBS_MONITORING_TYPE_MONITOR_ONLY';
export const OBS_MONITOR_AND_OUTPUT = 'OBS_MONITORING_TYPE_MONITOR_AND_OUTPUT';

export interface ObsClientLike {
  connect(
    url?: string,
    password?: string,
    identificationParams?: { eventSubscriptions?: number },
  ): Promise<unknown>;
  disconnect(): Promise<void>;
  call(
    requestType: 'SetInputAudioMonitorType',
    requestData: { inputName: string; monitorType: string },
  ): Promise<unknown>;
  call(
    requestType: 'GetInputAudioMonitorType',
    requestData: { inputName: string },
  ): Promise<{ monitorType: string }>;
  on(event: 'ConnectionClosed', listener: () => void): unknown;
  on(event: 'ConnectionError', listener: (err: unknown) => void): unknown;
  on(
    event: 'InputSettingsChanged',
    listener: (data: { inputName: string; inputSettings: Record<string, unknown> }) => void,
  ): unknown;
  on(
    event: 'InputAudioMonitorTypeChanged',
    listener: (data: { inputName: string; monitorType: string }) => void,
  ): unknown;
  removeAllListeners(): unknown;
}

export interface ObsBridgeCallbacks {
  onConnectionChange: (connected: boolean, streamAudio: boolean) => void;
  onHotkeyAction: (action: ObsHotkeyAction) => void;
  onLog?: (level: 'info' | 'warn', message: string) => void;
}

export interface ObsBridgeOptions {
  reconnectMs?: number;
  maxReconnectMs?: number;
  connectTimeoutMs?: number;
  requestTimeoutMs?: number;
  clientFactory?: () => ObsClientLike;
}

const VALID_ACTIONS = new Set<ObsHotkeyAction>([
  'pause_resume',
  'skip',
  'clear_queue',
  'toggle_stream_audio',
]);

export class ObsBridge {
  private readonly baseReconnectMs: number;
  private readonly maxReconnectMs: number;
  private readonly connectTimeoutMs: number;
  private readonly requestTimeoutMs: number;
  private readonly clientFactory: () => ObsClientLike;

  private client: ObsClientLike | null = null;
  private connectAbortController: AbortController | null = null;
  private rpcAbortController: AbortController | null = null;
  private settings: ObsSettings | null = null;
  private callbacks: ObsBridgeCallbacks | null = null;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private reconnectAttempts = 0;
  private connected = false;
  private streamAudio = false;
  private lastSignalEpoch: string | null = null;
  private lastSignalSeq = -1;
  private connecting = false;
  private stopped = true;
  private startEpoch = 0;
  private hasWarnedOffline = false;

  constructor(options: ObsBridgeOptions = {}) {
    this.baseReconnectMs = options.reconnectMs ?? 8_000;
    this.maxReconnectMs = options.maxReconnectMs ?? 60_000;
    this.connectTimeoutMs = options.connectTimeoutMs ?? 10_000;
    this.requestTimeoutMs = options.requestTimeoutMs ?? this.connectTimeoutMs;
    this.clientFactory =
      options.clientFactory ?? (() => new OBSWebSocket() as unknown as ObsClientLike);
  }

  isConnected(): boolean {
    return this.connected;
  }

  isStreamAudioEnabled(): boolean {
    return this.streamAudio;
  }

  async start(settings: ObsSettings, callbacks: ObsBridgeCallbacks): Promise<void> {
    const myStartEpoch = ++this.startEpoch;
    const targetChanged =
      !this.settings ||
      this.settings.url !== settings.url ||
      this.settings.password !== settings.password ||
      (!this.settings.enabled && settings.enabled);
    await this.stopInternal();
    if (myStartEpoch !== this.startEpoch) {
      return;
    }
    if (targetChanged) {
      this.hasWarnedOffline = false;
    }
    this.stopped = false;
    this.settings = settings;
    this.callbacks = callbacks;
    this.streamAudio = settings.streamAudioEnabled;
    this.lastSignalEpoch = null;
    this.lastSignalSeq = -1;
    this.reconnectAttempts = 0;

    if (!settings.enabled) {
      this.callbacks.onConnectionChange(false, this.streamAudio);
      return;
    }

    await this.connectOnce();
  }

  async stop(): Promise<void> {
    this.startEpoch += 1;
    await this.stopInternal();
  }

  private async stopInternal(): Promise<void> {
    this.stopped = true;
    this.connecting = false;
    this.clearReconnectTimer();
    this.reconnectAttempts = 0;
    this.connected = false;
    if (this.connectAbortController) {
      this.connectAbortController.abort();
      this.connectAbortController = null;
    }
    if (this.rpcAbortController) {
      this.rpcAbortController.abort(new Error('OBS WebSocket detenido'));
      this.rpcAbortController = null;
    }
    if (this.client) {
      const staleClient = this.client;
      this.client = null;
      try {
        staleClient.removeAllListeners();
        await this.disconnectWithTimeout(staleClient);
      } catch {
        // Ignore teardown failures
      }
    }
    this.callbacks?.onConnectionChange(false, this.streamAudio);
  }

  private async disconnectWithTimeout(client: ObsClientLike, timeoutMs = 1_500): Promise<void> {
    let settled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const disconnectPromise = client.disconnect();
      await new Promise<void>((resolve) => {
        const done = () => {
          if (settled) {
            return;
          }
          settled = true;
          resolve();
        };
        disconnectPromise.then(done, done);
        void Promise.resolve().then(() => {
          if (settled) {
            return;
          }
          timer = setTimeout(done, timeoutMs);
        });
      });
    } finally {
      settled = true;
      if (timer !== undefined) {
        clearTimeout(timer);
      }
    }
  }

  async setStreamAudioEnabled(enabled: boolean): Promise<boolean> {
    if (!this.client || !this.connected || !this.settings) {
      this.streamAudio = enabled;
      if (this.settings) {
        this.settings = { ...this.settings, streamAudioEnabled: enabled };
      }
      this.callbacks?.onConnectionChange(this.connected, this.streamAudio);
      return false;
    }

    const client = this.client;
    const rpcSignal = this.rpcAbortController?.signal;
    const inputName = this.settings.playerInputName;
    const monitorType = enabled ? OBS_MONITOR_AND_OUTPUT : OBS_MONITOR_ONLY;
    try {
      await this.callWithTimeout(
        client.call('SetInputAudioMonitorType', {
          inputName,
          monitorType,
        }),
        'SetInputAudioMonitorType',
        rpcSignal,
      );
      if (this.stopped || !this.connected || this.client !== client) {
        return false;
      }
      this.streamAudio = enabled;
      if (this.settings) {
        this.settings = { ...this.settings, streamAudioEnabled: enabled };
      }
      this.callbacks?.onConnectionChange(true, this.streamAudio);
      return true;
    } catch (err) {
      if (this.stopped || this.client !== client) {
        return false;
      }
      const msg = err instanceof Error ? err.message : String(err);
      this.callbacks?.onLog?.(
        'warn',
        `No se pudo cambiar monitoreo de "${inputName}" en OBS: ${msg}`,
      );
      if (this.connected) {
        this.callbacks?.onConnectionChange(true, this.streamAudio);
      }
      return false;
    }
  }

  private async callWithTimeout<T>(
    callPromise: Promise<T>,
    label: string,
    signal?: AbortSignal,
  ): Promise<T> {
    callPromise.catch(() => undefined);
    if (signal?.aborted) {
      const reason = signal.reason;
      throw reason instanceof Error ? reason : new Error(`OBS WebSocket ${label} abortado`);
    }

    return new Promise<T>((resolve, reject) => {
      let settled = false;
      let timeoutTimer: ReturnType<typeof setTimeout> | undefined;

      const cleanup = () => {
        if (timeoutTimer !== undefined) {
          clearTimeout(timeoutTimer);
          timeoutTimer = undefined;
        }
        signal?.removeEventListener('abort', onAbort);
      };

      const onAbort = () => {
        if (settled) {
          return;
        }
        settled = true;
        cleanup();
        const reason = signal?.reason;
        reject(reason instanceof Error ? reason : new Error(`OBS WebSocket ${label} abortado`));
      };

      if (signal) {
        signal.addEventListener('abort', onAbort, { once: true });
      }

      callPromise.then(
        (value) => {
          if (settled) {
            return;
          }
          settled = true;
          cleanup();
          resolve(value);
        },
        (err) => {
          if (settled) {
            return;
          }
          settled = true;
          cleanup();
          reject(err);
        },
      );

      if (this.requestTimeoutMs > 0 && Number.isFinite(this.requestTimeoutMs)) {
        void Promise.resolve().then(() => {
          if (settled) {
            return;
          }
          timeoutTimer = setTimeout(() => {
            if (settled) {
              return;
            }
            settled = true;
            cleanup();
            const timeoutErr = new Error(
              `OBS WebSocket ${label} timeout tras ${this.requestTimeoutMs}ms`,
            );
            timeoutErr.name = 'TimeoutError';
            reject(timeoutErr);
          }, this.requestTimeoutMs);
        });
      }
    });
  }

  private async connectOnce(): Promise<void> {
    const myStartEpoch = this.startEpoch;
    if (this.stopped || !this.settings || !this.settings.enabled) {
      return;
    }

    if (this.rpcAbortController) {
      this.rpcAbortController.abort(new Error('OBS WebSocket reconectando'));
      this.rpcAbortController = null;
    }
    if (this.client) {
      const staleClient = this.client;
      this.client = null;
      try {
        staleClient.removeAllListeners();
        await this.disconnectWithTimeout(staleClient);
      } catch {
        // Ignore stale client errors
      }
    }

    if (
      this.stopped ||
      !this.settings ||
      !this.settings.enabled ||
      myStartEpoch !== this.startEpoch
    ) {
      return;
    }

    const client = this.clientFactory();
    const rpcAbort = new AbortController();
    this.client = client;
    this.rpcAbortController = rpcAbort;
    this.connecting = true;

    client.on('ConnectionClosed', () => {
      if (this.stopped || this.connecting || this.client !== client) {
        return;
      }
      this.connected = false;
      if (this.rpcAbortController === rpcAbort) {
        this.rpcAbortController = null;
      }
      rpcAbort.abort(new Error('OBS WebSocket desconectado'));
      this.callbacks?.onConnectionChange(false, this.streamAudio);
      this.scheduleReconnect();
    });

    client.on('ConnectionError', (err) => {
      if (this.stopped || this.client !== client) {
        return;
      }
      if (!this.hasWarnedOffline) {
        this.hasWarnedOffline = true;
        const msg = err instanceof Error ? err.message : String(err);
        this.callbacks?.onLog?.('warn', `Error de conexión con OBS WebSocket: ${msg}`);
      }
      if (this.connecting) {
        return;
      }
      this.connected = false;
      if (this.rpcAbortController === rpcAbort) {
        this.rpcAbortController = null;
      }
      rpcAbort.abort(
        err instanceof Error
          ? err
          : new Error(`Error de conexión con OBS WebSocket: ${String(err)}`),
      );
      this.callbacks?.onConnectionChange(false, this.streamAudio);
      this.scheduleReconnect();
    });

    client.on('InputSettingsChanged', (data) => {
      if (this.stopped || !this.settings || this.client !== client) {
        return;
      }
      if (data.inputName !== this.settings.signalInputName) {
        return;
      }
      const epochRaw = data.inputSettings['epoch'];
      const epoch = typeof epochRaw === 'string' ? epochRaw : String(epochRaw ?? '');
      const seqRaw = data.inputSettings['seq'];
      const actionRaw = data.inputSettings['yt_tts_action'];
      const seq = typeof seqRaw === 'number' ? seqRaw : Number(seqRaw);

      if (epoch && epoch !== this.lastSignalEpoch) {
        this.lastSignalEpoch = epoch;
        this.lastSignalSeq = -1;
      }

      if (Number.isFinite(seq) && seq <= this.lastSignalSeq) {
        return;
      }
      if (Number.isFinite(seq)) {
        this.lastSignalSeq = seq;
      }
      if (typeof actionRaw === 'string' && VALID_ACTIONS.has(actionRaw as ObsHotkeyAction)) {
        this.callbacks?.onHotkeyAction(actionRaw as ObsHotkeyAction);
      }
    });

    client.on('InputAudioMonitorTypeChanged', (data) => {
      if (this.stopped || !this.settings || this.client !== client) {
        return;
      }
      if (data.inputName !== this.settings.playerInputName) {
        return;
      }
      this.streamAudio = data.monitorType === OBS_MONITOR_AND_OUTPUT;
      if (this.settings) {
        this.settings = { ...this.settings, streamAudioEnabled: this.streamAudio };
      }
      this.callbacks?.onConnectionChange(true, this.streamAudio);
    });

    const connectAbort = new AbortController();
    this.connectAbortController = connectAbort;

    try {
      const connectPromise = client.connect(
        this.settings.url,
        this.settings.password || undefined,
        {
          eventSubscriptions: EventSubscription.Inputs,
        },
      );
      connectPromise.catch(() => undefined);

      await new Promise<void>((resolve, reject) => {
        let settled = false;
        let timeoutTimer: ReturnType<typeof setTimeout> | undefined;

        const cleanup = () => {
          if (timeoutTimer !== undefined) {
            clearTimeout(timeoutTimer);
            timeoutTimer = undefined;
          }
          connectAbort.signal.removeEventListener('abort', onAbort);
        };

        const onAbort = () => {
          if (settled) {
            return;
          }
          settled = true;
          cleanup();
          reject(new Error('OBS connection aborted'));
        };

        if (connectAbort.signal.aborted) {
          onAbort();
          return;
        }
        connectAbort.signal.addEventListener('abort', onAbort, { once: true });

        connectPromise.then(
          () => {
            if (settled) {
              return;
            }
            settled = true;
            cleanup();
            resolve();
          },
          (err) => {
            if (settled) {
              return;
            }
            settled = true;
            cleanup();
            reject(err);
          },
        );

        if (this.connectTimeoutMs > 0 && Number.isFinite(this.connectTimeoutMs)) {
          void Promise.resolve().then(() => {
            if (settled) {
              return;
            }
            timeoutTimer = setTimeout(() => {
              if (settled) {
                return;
              }
              settled = true;
              cleanup();
              reject(new Error(`OBS WebSocket timeout tras ${this.connectTimeoutMs}ms`));
            }, this.connectTimeoutMs);
          });
        }
      });

      if (this.stopped || this.client !== client || myStartEpoch !== this.startEpoch) {
        if (this.client === client) {
          this.connecting = false;
          this.client = null;
        }
        if (this.rpcAbortController === rpcAbort) {
          this.rpcAbortController = null;
        }
        rpcAbort.abort(new Error('OBS WebSocket detenido'));
        try {
          client.removeAllListeners();
        } catch {
          // Ignore stale client cleanup
        }
        await this.disconnectWithTimeout(client).catch(() => undefined);
        return;
      }

      this.connecting = false;
      this.connected = true;
      this.hasWarnedOffline = false;
      this.reconnectAttempts = 0;
      await this.syncMonitorTypeOnConnect(client, this.settings, rpcAbort.signal);
      if (
        this.stopped ||
        !this.connected ||
        this.client !== client ||
        myStartEpoch !== this.startEpoch
      ) {
        return;
      }
      this.callbacks?.onConnectionChange(true, this.streamAudio);
      this.callbacks?.onLog?.('info', `Conectado a OBS WebSocket (${this.settings.url})`);
    } catch (err) {
      if (this.client === client) {
        this.connecting = false;
      }
      if (this.rpcAbortController === rpcAbort) {
        this.rpcAbortController = null;
      }
      rpcAbort.abort(err instanceof Error ? err : new Error(String(err)));
      if (this.stopped || this.client !== client || myStartEpoch !== this.startEpoch) {
        if (this.client === client) {
          this.client = null;
          this.connected = false;
        }
        try {
          client.removeAllListeners();
        } catch {
          // Ignore stale client cleanup
        }
        await this.disconnectWithTimeout(client).catch(() => undefined);
        return;
      }
      if (!this.hasWarnedOffline) {
        this.hasWarnedOffline = true;
        const msg = err instanceof Error ? err.message : String(err);
        this.callbacks?.onLog?.('warn', `Error de conexión con OBS WebSocket: ${msg}`);
      }
      try {
        client.removeAllListeners();
        void client.disconnect().catch(() => undefined);
      } catch {
        // Ignore stale client cleanup
      }
      if (this.client === client) {
        this.client = null;
      }
      this.connected = false;
      this.callbacks?.onConnectionChange(false, this.streamAudio);
      this.scheduleReconnect();
    } finally {
      if (this.connectAbortController === connectAbort) {
        this.connectAbortController = null;
      }
    }
  }

  private async syncMonitorTypeOnConnect(
    client: ObsClientLike,
    settings: ObsSettings,
    rpcSignal?: AbortSignal,
  ): Promise<void> {
    const desiredType = this.streamAudio ? OBS_MONITOR_AND_OUTPUT : OBS_MONITOR_ONLY;
    let shouldSet: boolean;
    let observedMonitorType: string | undefined;
    try {
      const current = await this.callWithTimeout(
        client.call('GetInputAudioMonitorType', {
          inputName: settings.playerInputName,
        }),
        'GetInputAudioMonitorType',
        rpcSignal,
      );
      observedMonitorType = current?.monitorType;
      shouldSet = observedMonitorType !== desiredType;
    } catch (err) {
      if (this.stopped || !this.connected || this.client !== client) {
        return;
      }
      if (err instanceof Error && err.name === 'TimeoutError') {
        this.callbacks?.onLog?.(
          'warn',
          `OBS conectado, pero la consulta de monitoreo de "${settings.playerInputName}" agotó el tiempo: ${err.message}`,
        );
        return;
      }
      // Fall back to applying desired monitor type directly when GetInputAudioMonitorType fails
      shouldSet = true;
    }

    if (this.stopped || !this.connected || this.client !== client || !shouldSet) {
      return;
    }

    try {
      await this.callWithTimeout(
        client.call('SetInputAudioMonitorType', {
          inputName: settings.playerInputName,
          monitorType: desiredType,
        }),
        'SetInputAudioMonitorType',
        rpcSignal,
      );
    } catch (err) {
      if (this.stopped || !this.connected || this.client !== client) {
        return;
      }
      if (
        observedMonitorType === OBS_MONITOR_AND_OUTPUT ||
        observedMonitorType === OBS_MONITOR_ONLY
      ) {
        this.streamAudio = observedMonitorType === OBS_MONITOR_AND_OUTPUT;
        if (this.settings) {
          this.settings = { ...this.settings, streamAudioEnabled: this.streamAudio };
        }
      }
      const msg = err instanceof Error ? err.message : String(err);
      this.callbacks?.onLog?.(
        'warn',
        `OBS conectado, pero la fuente "${settings.playerInputName}" aún no existe o no tiene monitoreo: ${msg}`,
      );
    }
  }

  private scheduleReconnect(): void {
    if (this.stopped || this.reconnectTimer !== null) {
      return;
    }
    const delay = Math.min(
      this.maxReconnectMs,
      this.baseReconnectMs * 2 ** Math.min(this.reconnectAttempts, 20),
    );
    this.reconnectAttempts += 1;
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      void this.connectOnce().catch((err) => {
        const msg = err instanceof Error ? err.message : String(err);
        console.error('[obs] Error inesperado al reconectar:', msg);
      });
    }, delay);
    if (typeof this.reconnectTimer.unref === 'function') {
      this.reconnectTimer.unref();
    }
  }

  private clearReconnectTimer(): void {
    if (this.reconnectTimer !== null) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
  }
}
