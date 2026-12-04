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
  private readonly clientFactory: () => ObsClientLike;

  private client: ObsClientLike | null = null;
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
    if (this.client) {
      try {
        this.client.removeAllListeners();
        await this.client.disconnect();
      } catch {
        // Ignore teardown failures
      }
      this.client = null;
    }
    this.callbacks?.onConnectionChange(false, this.streamAudio);
  }

  async setStreamAudioEnabled(enabled: boolean): Promise<boolean> {
    this.streamAudio = enabled;
    if (this.settings) {
      this.settings = { ...this.settings, streamAudioEnabled: enabled };
    }

    if (!this.client || !this.connected || !this.settings) {
      this.callbacks?.onConnectionChange(this.connected, this.streamAudio);
      return false;
    }

    const monitorType = enabled ? OBS_MONITOR_AND_OUTPUT : OBS_MONITOR_ONLY;
    try {
      await this.client.call('SetInputAudioMonitorType', {
        inputName: this.settings.playerInputName,
        monitorType,
      });
      this.callbacks?.onConnectionChange(true, this.streamAudio);
      return true;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.callbacks?.onLog?.(
        'warn',
        `No se pudo cambiar monitoreo de "${this.settings.playerInputName}" en OBS: ${msg}`,
      );
      this.callbacks?.onConnectionChange(this.connected, this.streamAudio);
      return false;
    }
  }

  private async connectOnce(): Promise<void> {
    if (this.stopped || !this.settings || !this.settings.enabled) {
      return;
    }

    if (this.client) {
      try {
        this.client.removeAllListeners();
        await this.client.disconnect();
      } catch {
        // Ignore stale client errors
      }
      this.client = null;
    }

    const client = this.clientFactory();
    this.client = client;
    this.connecting = true;

    client.on('ConnectionClosed', () => {
      if (this.stopped || this.connecting) {
        return;
      }
      this.connected = false;
      this.callbacks?.onConnectionChange(false, this.streamAudio);
      this.scheduleReconnect();
    });

    client.on('ConnectionError', (err) => {
      if (this.stopped) {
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
      this.callbacks?.onConnectionChange(false, this.streamAudio);
      this.scheduleReconnect();
    });

    client.on('InputSettingsChanged', (data) => {
      if (this.stopped || !this.settings) {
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
      if (this.stopped || !this.settings) {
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

    try {
      await client.connect(this.settings.url, this.settings.password || undefined, {
        eventSubscriptions: EventSubscription.Inputs,
      });
      if (this.stopped) {
        this.connecting = false;
        await client.disconnect().catch(() => undefined);
        return;
      }

      this.connecting = false;
      this.connected = true;
      this.hasWarnedOffline = false;
      this.reconnectAttempts = 0;
      await this.syncMonitorTypeOnConnect(client, this.settings);
      if (this.stopped || !this.connected || this.client !== client) {
        return;
      }
      this.callbacks?.onConnectionChange(true, this.streamAudio);
      this.callbacks?.onLog?.('info', `Conectado a OBS WebSocket (${this.settings.url})`);
    } catch {
      this.connecting = false;
      if (this.stopped) {
        return;
      }
      this.connected = false;
      this.callbacks?.onConnectionChange(false, this.streamAudio);
      this.scheduleReconnect();
    }
  }

  private async syncMonitorTypeOnConnect(
    client: ObsClientLike,
    settings: ObsSettings,
  ): Promise<void> {
    const desiredType = this.streamAudio ? OBS_MONITOR_AND_OUTPUT : OBS_MONITOR_ONLY;
    try {
      const current = await client.call('GetInputAudioMonitorType', {
        inputName: settings.playerInputName,
      });
      if (current?.monitorType !== desiredType) {
        await client.call('SetInputAudioMonitorType', {
          inputName: settings.playerInputName,
          monitorType: desiredType,
        });
      }
    } catch {
      try {
        await client.call('SetInputAudioMonitorType', {
          inputName: settings.playerInputName,
          monitorType: desiredType,
        });
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        this.callbacks?.onLog?.(
          'warn',
          `OBS conectado, pero la fuente "${settings.playerInputName}" aún no existe o no tiene monitoreo: ${msg}`,
        );
      }
    }
  }

  private scheduleReconnect(): void {
    if (this.stopped || this.reconnectTimer !== null) {
      return;
    }
    const delay = Math.min(
      this.maxReconnectMs,
      this.baseReconnectMs * Math.pow(2, this.reconnectAttempts),
    );
    this.reconnectAttempts += 1;
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      void this.connectOnce();
    }, delay);
  }

  private clearReconnectTimer(): void {
    if (this.reconnectTimer !== null) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
  }
}
