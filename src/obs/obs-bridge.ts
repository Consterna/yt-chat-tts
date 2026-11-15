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
  on(
    event: 'InputSettingsChanged',
    listener: (data: { inputName: string; inputSettings: Record<string, unknown> }) => void,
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
  clientFactory?: () => ObsClientLike;
}

const VALID_ACTIONS = new Set<ObsHotkeyAction>([
  'pause_resume',
  'skip',
  'clear_queue',
  'toggle_stream_audio',
]);

export class ObsBridge {
  private readonly reconnectMs: number;
  private readonly clientFactory: () => ObsClientLike;

  private client: ObsClientLike | null = null;
  private settings: ObsSettings | null = null;
  private callbacks: ObsBridgeCallbacks | null = null;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private connected = false;
  private streamAudio = false;
  private lastSignalSeq = -1;
  private stopped = true;

  constructor(options: ObsBridgeOptions = {}) {
    this.reconnectMs = options.reconnectMs ?? 8_000;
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
    await this.stop();
    this.stopped = false;
    this.settings = settings;
    this.callbacks = callbacks;
    this.streamAudio = settings.streamAudioEnabled;
    this.lastSignalSeq = -1;

    if (!settings.enabled) {
      this.callbacks.onConnectionChange(false, this.streamAudio);
      return;
    }

    await this.connectOnce();
  }

  async stop(): Promise<void> {
    this.stopped = true;
    this.clearReconnectTimer();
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

    client.on('ConnectionClosed', () => {
      if (this.stopped) {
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
      const seqRaw = data.inputSettings['seq'];
      const actionRaw = data.inputSettings['yt_tts_action'];
      const seq = typeof seqRaw === 'number' ? seqRaw : Number(seqRaw);
      if (Number.isFinite(seq) && seq === this.lastSignalSeq) {
        return;
      }
      if (Number.isFinite(seq)) {
        this.lastSignalSeq = seq;
      }
      if (typeof actionRaw === 'string' && VALID_ACTIONS.has(actionRaw as ObsHotkeyAction)) {
        this.callbacks?.onHotkeyAction(actionRaw as ObsHotkeyAction);
      }
    });

    try {
      await client.connect(this.settings.url, this.settings.password || undefined, {
        eventSubscriptions: EventSubscription.Inputs,
      });
      if (this.stopped) {
        await client.disconnect().catch(() => undefined);
        return;
      }

      this.connected = true;
      await this.syncMonitorTypeOnConnect(client, this.settings);
      this.callbacks?.onConnectionChange(true, this.streamAudio);
      this.callbacks?.onLog?.('info', `Conectado a OBS WebSocket (${this.settings.url})`);
    } catch {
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
    try {
      const targetType = this.streamAudio ? OBS_MONITOR_AND_OUTPUT : OBS_MONITOR_ONLY;
      await client.call('SetInputAudioMonitorType', {
        inputName: settings.playerInputName,
        monitorType: targetType,
      });
    } catch (err) {
      // Fallback: inspect if input exists cleanly without aborting OBS connection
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
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      void this.connectOnce();
    }, this.reconnectMs);
  }

  private clearReconnectTimer(): void {
    if (this.reconnectTimer !== null) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
  }
}
