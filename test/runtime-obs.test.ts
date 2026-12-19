import { EventEmitter } from 'node:events';
import { readFileSync } from 'node:fs';
import { describe, expect, it, vi } from 'vitest';
import {
  OBS_MONITOR_AND_OUTPUT,
  OBS_MONITOR_ONLY,
  ObsBridge,
  type ObsClientLike,
} from '../src/obs/obs-bridge.js';
import { RuntimeController } from '../src/pipeline/runtime.js';
import { ActionBus } from '../src/shared/action-bus.js';
import { ConfigStore } from '../src/shared/db.js';
import type { ChatEvent, WsServerMessage } from '../src/shared/schemas.js';
import { HybridChatSource } from '../src/sources/hybrid-source.js';
import type { ChatSource, SourceCallbacks } from '../src/sources/types.js';
import type { TtsProvider } from '../src/tts/edge-tts-provider.js';
import { TtsManager } from '../src/tts/tts-manager.js';

class MockObsClient extends EventEmitter implements ObsClientLike {
  calls: Array<{ type: string; data: unknown }> = [];
  monitorType: string = OBS_MONITOR_ONLY;
  throwOnGet = false;
  failConnectCount = 0;

  async connect(): Promise<void> {
    if (this.failConnectCount > 0) {
      this.failConnectCount -= 1;
      throw new Error('OBS offline');
    }
  }
  async disconnect(): Promise<void> {}
  async call(type: any, data: any): Promise<any> {
    this.calls.push({ type, data });
    if (type === 'GetInputAudioMonitorType') {
      if (this.throwOnGet) {
        throw new Error('Input not found');
      }
      return { monitorType: this.monitorType };
    }
    if (type === 'SetInputAudioMonitorType' && data?.monitorType) {
      this.monitorType = data.monitorType;
    }
    return undefined;
  }
}

function makeChatEvent(
  id: string,
  text: string,
  authorName = 'Viewer',
  authorId = 'UC_v1',
): ChatEvent {
  return {
    id,
    source: 'mock',
    kind: 'text',
    priority: 'normal',
    authorId,
    authorName,
    isOwner: false,
    isModerator: false,
    isMember: false,
    isVerified: false,
    text,
    publishedAt: new Date().toISOString(),
  };
}

describe('RuntimeController lifecycle, cancellation, mute_user, and ActionBus', () => {
  it('aborts in-flight synthesis on pause (re-queueing to front), skip, clear, disable, and stop', async () => {
    let sourceCb: SourceCallbacks | null = null;
    const fakeSource: ChatSource = {
      name: 'mock',
      async start(_t, cb) {
        sourceCb = cb;
      },
      async stop() {},
    };

    const pendingSyntheses: Array<{
      text: string;
      signal?: AbortSignal;
      resolve: (buf: Buffer) => void;
      reject: (err: Error) => void;
    }> = [];

    const slowEdge: TtsProvider = {
      name: 'edge',
      synthesize(req, opts) {
        return new Promise((resolve, reject) => {
          const entry = {
            text: req.text,
            signal: opts?.signal,
            resolve: (buffer: Buffer) =>
              resolve({ buffer, mimeType: 'audio/mpeg', provider: 'edge' }),
            reject,
          };
          pendingSyntheses.push(entry);
          opts?.signal?.addEventListener('abort', () => {
            reject(new Error('Aborted'));
          });
        });
      },
    };

    const sapiProvider: TtsProvider = {
      name: 'sapi',
      async synthesize() {
        return { buffer: Buffer.from('SAPI'), mimeType: 'audio/wav', provider: 'sapi' };
      },
      dispose: vi.fn(async () => undefined),
    };

    const configStore = new ConfigStore({
      dbPath: ':memory:',
      envDefaults: { target: 'mock', sourceMode: 'mock', obs: { enabled: false } },
    });
    const chatSource = new HybridChatSource({ mockFactory: () => fakeSource });
    const ttsManager = new TtsManager({ edgeProvider: slowEdge, sapiProvider });
    const obsBridge = new ObsBridge({ clientFactory: () => new MockObsClient() });

    const runtime = new RuntimeController({ configStore, chatSource, ttsManager, obsBridge });
    const messages: WsServerMessage[] = [];
    runtime.subscribe((m) => messages.push(m));
    await runtime.start();

    sourceCb!.onEvent(makeChatEvent('e1', 'Primera frase', 'Ana', 'UC_1'));
    await new Promise((r) => setTimeout(r, 15));
    expect(pendingSyntheses).toHaveLength(1);
    expect(pendingSyntheses[0]!.signal?.aborted).toBe(false);

    // Pause during synthesis aborts in-flight and puts item back at front of queue
    await runtime.handleClientMessage({ type: 'pause' });
    expect(pendingSyntheses[0]!.signal?.aborted).toBe(true);
    expect(runtime.getSnapshot().queue.map((q) => q.event.id)).toEqual(['e1']);
    expect(messages.some((m) => m.type === 'play_audio')).toBe(false);

    // Resume restarts synthesis; skip during synthesis marks dropped/skipped and doesn't emit play_audio
    await runtime.handleClientMessage({ type: 'resume' });
    await new Promise((r) => setTimeout(r, 15));
    expect(pendingSyntheses).toHaveLength(2);
    await runtime.handleClientMessage({ type: 'skip' });
    expect(pendingSyntheses[1]!.signal?.aborted).toBe(true);
    expect(runtime.getSnapshot().recentMessages.map((r) => [r.event.id, r.status])).toEqual([
      ['e1', 'dropped'],
    ]);

    // Enqueue and disable TTS mid-synthesis -> re-queued, aborted
    sourceCb!.onEvent(makeChatEvent('e2', 'Segunda frase', 'Luis', 'UC_2'));
    await new Promise((r) => setTimeout(r, 15));
    expect(pendingSyntheses).toHaveLength(3);
    await runtime.updateConfig({ tts: { enabled: false } });
    expect(pendingSyntheses[2]!.signal?.aborted).toBe(true);
    expect(runtime.getSnapshot().queue.map((q) => q.event.id)).toEqual(['e2']);

    // Re-enable and complete, verifying single recentMessage row (upsert without duplicates)
    await runtime.updateConfig({ tts: { enabled: true } });
    await new Promise((r) => setTimeout(r, 15));
    expect(pendingSyntheses).toHaveLength(4);
    pendingSyntheses[3]!.resolve(Buffer.from('AUDIO_OK'));
    await new Promise((r) => setTimeout(r, 15));
    const currentId = runtime.getSnapshot().currentSpeech!.item.id;
    await runtime.handleClientMessage({ type: 'playback_ended', itemId: currentId });
    expect(runtime.getSnapshot().recentMessages.filter((r) => r.event.id === 'e2')).toHaveLength(1);
    expect(runtime.getSnapshot().recentMessages.find((r) => r.event.id === 'e2')?.status).toBe(
      'spoken',
    );

    await runtime.stop();
    expect(sapiProvider.dispose).toHaveBeenCalledTimes(1);
  });

  it('handles mute_user (purges queue + skips active), stats.deduplicated, ActionBus post-filter, and player_status', async () => {
    let sourceCb: SourceCallbacks | null = null;
    const fakeSource: ChatSource = {
      name: 'mock',
      async start(_t, cb) {
        sourceCb = cb;
      },
      async stop() {},
    };

    const actionEvents: string[] = [];
    const actionBus = new ActionBus();
    actionBus.register({
      name: 'cmd-spy',
      handle(ev) {
        actionEvents.push(ev.id);
      },
    });

    const edgeProvider: TtsProvider = {
      name: 'edge',
      async synthesize(req) {
        return { buffer: Buffer.from(req.text), mimeType: 'audio/mpeg', provider: 'edge' };
      },
    };

    const configStore = new ConfigStore({
      dbPath: ':memory:',
      envDefaults: {
        target: 'mock',
        sourceMode: 'mock',
        filters: { blockedWords: ['groseria'], cooldownMs: 0 },
        obs: { enabled: false },
      },
    });
    const chatSource = new HybridChatSource({ mockFactory: () => fakeSource });
    const ttsManager = new TtsManager({ edgeProvider });
    const obsBridge = new ObsBridge({ clientFactory: () => new MockObsClient() });

    const runtime = new RuntimeController({
      configStore,
      chatSource,
      ttsManager,
      obsBridge,
      actionBus,
    });
    const wsEvents: WsServerMessage[] = [];
    runtime.subscribe((m) => wsEvents.push(m));
    await runtime.start();

    // Blocked user & blocked word must NOT reach ActionBus; valid !cmd must reach ActionBus
    sourceCb!.onEvent(makeChatEvent('b1', '!alerta hola', 'Nightbot', 'UC_nb'));
    sourceCb!.onEvent(makeChatEvent('b2', '!alerta groseria', 'GoodUser', 'UC_g'));
    sourceCb!.onEvent(makeChatEvent('ok1', '!alerta gol', 'GoodUser', 'UC_g'));
    // Duplicate ID increments stats.deduplicated
    sourceCb!.onEvent(makeChatEvent('ok1', '!alerta gol', 'GoodUser', 'UC_g'));
    await new Promise((r) => setTimeout(r, 20));
    expect(actionEvents).toEqual(['ok1']);
    expect(runtime.getSnapshot().stats.deduplicated).toBe(1);

    // Pause, enqueue multiple messages from SpamUser and CleanUser, then mute SpamUser
    await runtime.handleClientMessage({ type: 'pause' });
    sourceCb!.onEvent(makeChatEvent('s1', 'spam uno', 'SpamUser', 'UC_spam'));
    sourceCb!.onEvent(makeChatEvent('c1', 'mensaje limpio', 'CleanUser', 'UC_clean'));
    sourceCb!.onEvent(makeChatEvent('s2', 'spam dos', 'SpamUser', 'UC_spam'));
    await new Promise((r) => setTimeout(r, 20));

    // Resume so s1 starts playing
    await runtime.handleClientMessage({ type: 'resume' });
    await new Promise((r) => setTimeout(r, 20));
    expect(runtime.getSnapshot().currentSpeech?.item.event.authorName).toBe('SpamUser');

    // Mute SpamUser: adds to blockedUsers, purges s2 from queue, skips active s1
    await runtime.handleClientMessage({
      type: 'mute_user',
      authorName: 'SpamUser',
      authorId: 'UC_spam',
    });
    await new Promise((r) => setTimeout(r, 20));

    const snap = runtime.getSnapshot();
    expect(snap.config.filters.blockedUsers).toContain('SpamUser');
    expect(snap.queue.some((q) => q.event.authorName === 'SpamUser')).toBe(false);
    expect(snap.currentSpeech?.item.event.id).toBe('c1');
    expect(wsEvents.some((e) => e.type === 'stop_audio')).toBe(true);
    expect(snap.recentMessages.find((r) => r.event.id === 's1')).toMatchObject({
      status: 'filtered',
      reason: 'blocked_user',
    });

    // Normal skip on active currentSpeech (c1) marks recentMessages as dropped (skipped)
    await runtime.handleClientMessage({ type: 'skip', itemId: 'c1' });
    await runtime.handleClientMessage({ type: 'skip' });
    expect(runtime.getSnapshot().recentMessages.find((r) => r.event.id === 'c1')).toMatchObject({
      status: 'dropped',
      reason: 'skipped',
    });

    // player_status emits only when count changes, and snapshot has redacted obs.password
    runtime.setPlayerCount(1);
    runtime.setPlayerCount(1);
    runtime.setPlayerCount(2);
    const playerStatusMsgs = wsEvents.filter((e) => e.type === 'player_status');
    expect(playerStatusMsgs).toEqual([
      { type: 'player_status', payload: { playerCount: 1 } },
      { type: 'player_status', payload: { playerCount: 2 } },
    ]);
    expect((snap.config.obs as Record<string, unknown>).password).toBeUndefined();
    expect(snap.hasObsPassword).toBe(false);

    await runtime.stop();
  });

  it('preserves truthful streamAudio state when OBS rejects SetInputAudioMonitorType and clears watchdog when playerCount drops to 0', async () => {
    let sourceCb: SourceCallbacks | null = null;
    const fakeSource: ChatSource = {
      name: 'mock',
      async start(_t, cb) {
        sourceCb = cb;
      },
      async stop() {},
    };

    const obsClient = new MockObsClient();
    obsClient.monitorType = OBS_MONITOR_AND_OUTPUT;
    let failSetMonitor = false;
    const origCall = obsClient.call.bind(obsClient);
    obsClient.call = async (type: any, data: any) => {
      if (type === 'SetInputAudioMonitorType' && failSetMonitor) {
        throw new Error('No source was found');
      }
      return origCall(type, data);
    };

    const configStore = new ConfigStore({
      dbPath: ':memory:',
      envDefaults: {
        target: 'mock',
        sourceMode: 'mock',
        filters: { cooldownMs: 0 },
        obs: { enabled: true, streamAudioEnabled: true },
      },
    });
    const runtime = new RuntimeController({
      configStore,
      chatSource: new HybridChatSource({ mockFactory: () => fakeSource }),
      ttsManager: new TtsManager({
        edgeProvider: {
          name: 'edge',
          synthesize: async (req) => ({
            buffer: Buffer.from(req.text),
            mimeType: 'audio/mpeg',
            provider: 'edge',
          }),
        },
      }),
      obsBridge: new ObsBridge({ clientFactory: () => obsClient }),
      playbackWatchdogMs: 50,
    });

    await runtime.start();
    expect(runtime.getSnapshot().obsConnected).toBe(true);
    expect(runtime.getSnapshot().obsStreamAudio).toBe(true);

    // Reject OBS SetInputAudioMonitorType when trying to toggle off -> must stay true honestly!
    failSetMonitor = true;
    await runtime.handleClientMessage({ type: 'set_stream_audio', enabled: false });
    expect(runtime.getSnapshot().obsStreamAudio).toBe(true);
    expect(runtime.getSnapshot().config.obs.streamAudioEnabled).toBe(true);

    // Watchdog must be cleared when playerCount drops to 0, then fire cleanly after reconnect
    runtime.setPlayerCount(1);
    sourceCb!.onEvent(makeChatEvent('wd-disconnect', 'mensaje activo', 'Viewer', 'UC_wd'));
    await expect
      .poll(() => runtime.getSnapshot().currentSpeech?.item.event.id)
      .toBe('wd-disconnect');
    runtime.setPlayerCount(0);
    await new Promise((r) => setTimeout(r, 80));
    expect(runtime.getSnapshot().currentSpeech?.item.event.id).toBe('wd-disconnect');

    runtime.setPlayerCount(1);
    await expect
      .poll(
        () =>
          runtime.getSnapshot().recentMessages.find((r) => r.event.id === 'wd-disconnect')?.status,
      )
      .toBe('error');

    await runtime.stop();
  });
});

describe('ObsBridge epoch/seq, monitor sync, and exponential backoff', () => {
  it('avoids redundant SetInputAudioMonitorType, syncs InputAudioMonitorTypeChanged, and validates epoch+seq', async () => {
    const client = new MockObsClient();
    client.monitorType = OBS_MONITOR_ONLY;

    const actions: string[] = [];
    const changes: Array<{ connected: boolean; streamAudio: boolean }> = [];
    const bridge = new ObsBridge({
      reconnectMs: 20,
      clientFactory: () => client,
    });

    await bridge.start(
      {
        enabled: true,
        url: 'ws://127.0.0.1:4455',
        password: '',
        playerInputName: 'YT Chat TTS Player',
        signalInputName: 'YT Chat TTS Signal',
        streamAudioEnabled: false,
      },
      {
        onConnectionChange: (connected, streamAudio) => changes.push({ connected, streamAudio }),
        onHotkeyAction: (action) => actions.push(action),
      },
    );

    // GetInputAudioMonitorType matched desiredType -> no redundant SetInputAudioMonitorType
    expect(client.calls.map((c) => c.type)).toEqual(['GetInputAudioMonitorType']);

    // InputAudioMonitorTypeChanged updates bridge state
    client.emit('InputAudioMonitorTypeChanged', {
      inputName: 'YT Chat TTS Player',
      monitorType: OBS_MONITOR_AND_OUTPUT,
    });
    expect(bridge.isStreamAudioEnabled()).toBe(true);
    expect(changes.at(-1)).toEqual({ connected: true, streamAudio: true });

    // Monotonic epoch + seq handling
    client.emit('InputSettingsChanged', {
      inputName: 'YT Chat TTS Signal',
      inputSettings: { epoch: 'e1', seq: 1, yt_tts_action: 'pause_resume' },
    });
    client.emit('InputSettingsChanged', {
      inputName: 'YT Chat TTS Signal',
      inputSettings: { epoch: 'e1', seq: 1, yt_tts_action: 'skip' },
    });
    client.emit('InputSettingsChanged', {
      inputName: 'YT Chat TTS Signal',
      inputSettings: { epoch: 'e2', seq: 1, yt_tts_action: 'clear_queue' },
    });
    expect(actions).toEqual(['pause_resume', 'clear_queue']);

    await bridge.stop();
  });

  it('accepts reset seq across same-second OBS hotkey script reload epochs', async () => {
    const script = readFileSync(
      new URL('../obs-scripts/yt-chat-tts-hotkeys.lua', import.meta.url),
      'utf8',
    );
    expect(script).not.toContain('\r');
    expect(script).not.toMatch(/\bmath\.randomseed\s*\(/);
    expect(script).not.toMatch(/\bmath\.random\s*\(/);
    expect(script).toMatch(/\bobs\.os_gettime_ns\s*\(/);
    expect(script).toContain('signal_epoch_counter');
    expect(script).toMatch(/\bobs\.obs_source_get_settings\s*\(/);
    expect(script).toMatch(/\bobs\.obs_data_addref\s*\(/);
    expect(script).toMatch(/\bobs\.obs_data_release\s*\(/);

    const client = new MockObsClient();
    const actions: string[] = [];
    const bridge = new ObsBridge({
      reconnectMs: 20,
      clientFactory: () => client,
    });

    await bridge.start(
      {
        enabled: true,
        url: 'ws://127.0.0.1:4455',
        password: '',
        playerInputName: 'YT Chat TTS Player',
        signalInputName: 'YT Chat TTS Signal',
        streamAudioEnabled: false,
      },
      {
        onConnectionChange: () => undefined,
        onHotkeyAction: (action) => actions.push(action),
      },
    );

    const emitSignal = (epoch: string, seq: number, action: string) => {
      client.emit('InputSettingsChanged', {
        inputName: 'YT Chat TTS Signal',
        inputSettings: { epoch, seq, yt_tts_action: action },
      });
    };

    // Legacy epoch format prior to reload
    emitSignal('1797658519-123456', 1, 'pause_resume');
    emitSignal('1797658519-123456', 5, 'skip');
    emitSignal('1797658519-123456', 3, 'clear_queue');

    // Reload in the same second even if monotonic ns matches the previous random suffix
    emitSignal('1797658519-123456-1', 1, 'clear_queue');
    // Reload in the same second with incremented monotonic ns
    emitSignal('1797658519-500000-2', 1, 'toggle_stream_audio');
    emitSignal('1797658519-500000-2', 1, 'skip');
    // Reload in the same second with identical monotonic ns and incremented counter
    emitSignal('1797658519-500000-3', 1, 'pause_resume');
    // Reload at > 2^53 ns uptime where only the counter distinguishes two loads
    emitSignal('1797658519-43200000000000000-4', 4, 'skip');
    emitSignal('1797658519-43200000000000000-5', 1, 'clear_queue');
    emitSignal('1797658519-43200000000000000-5', 2, 'pause_resume');
    emitSignal('1797658519-43200000000000000-5', 1, 'skip');
    // Preload bump flushed on unload across source deletion + reload, full uint64 ns, and int32 wrap-around
    emitSignal('1797658519-18446744073709551615-2147483647', 3, 'skip');
    emitSignal('1797658519-18446744073709551615-1', 1, 'clear_queue');
    emitSignal('1797658519-18446744073709551615-2', 1, 'toggle_stream_audio');

    expect(actions).toEqual([
      'pause_resume',
      'skip',
      'clear_queue',
      'toggle_stream_audio',
      'pause_resume',
      'skip',
      'clear_queue',
      'pause_resume',
      'skip',
      'clear_queue',
      'toggle_stream_audio',
    ]);

    await bridge.stop();
  });

  it('uses exponential backoff on reconnect failures', async () => {
    const client = new MockObsClient();
    client.failConnectCount = 5;

    const bridge = new ObsBridge({
      reconnectMs: 25,
      maxReconnectMs: 100,
      clientFactory: () => client,
    });

    const timerDelays: number[] = [];
    const origSetTimeout = globalThis.setTimeout;
    const spy = vi.spyOn(globalThis, 'setTimeout').mockImplementation(((
      fn: (...args: any[]) => void,
      ms?: number,
      ...rest: any[]
    ) => {
      if (typeof ms === 'number' && ms >= 25) {
        timerDelays.push(ms);
      }
      return origSetTimeout(fn, 5, ...rest);
    }) as typeof setTimeout);

    try {
      await bridge.start(
        {
          enabled: true,
          url: 'ws://127.0.0.1:4455',
          password: '',
          playerInputName: 'P',
          signalInputName: 'S',
          streamAudioEnabled: false,
        },
        {
          onConnectionChange: () => undefined,
          onHotkeyAction: () => undefined,
        },
      );
      await new Promise((r) => origSetTimeout(r, 80));
      await bridge.stop();
    } finally {
      spy.mockRestore();
    }

    expect(timerDelays.slice(0, 4)).toEqual([25, 50, 100, 100]);
  });

  it('does not emit connected status when stopped mid-sync and allows idempotent runtime.stop()', async () => {
    const client = new MockObsClient();
    let resolveMonitorCheck: (() => void) | null = null;
    client.call = async (type: any, data: any) => {
      client.calls.push({ type, data });
      if (type === 'GetInputAudioMonitorType') {
        await new Promise<void>((resolve) => {
          resolveMonitorCheck = resolve;
        });
        return { monitorType: OBS_MONITOR_ONLY };
      }
      return undefined;
    };

    const changes: Array<{ connected: boolean; streamAudio: boolean }> = [];
    const bridge = new ObsBridge({
      reconnectMs: 25,
      clientFactory: () => client,
    });

    const startPromise = bridge.start(
      {
        enabled: true,
        url: 'ws://127.0.0.1:4455',
        password: '',
        playerInputName: 'P',
        signalInputName: 'S',
        streamAudioEnabled: false,
      },
      {
        onConnectionChange: (connected, streamAudio) => changes.push({ connected, streamAudio }),
        onHotkeyAction: () => undefined,
      },
    );

    await expect.poll(() => resolveMonitorCheck !== null).toBe(true);
    await bridge.stop();
    resolveMonitorCheck!();
    await startPromise;

    expect(changes.some((c) => c.connected)).toBe(false);

    // Concurrent mute_user calls must preserve both muted users, and double runtime.stop() must not throw
    const fakeSource: ChatSource = {
      name: 'mock',
      async start() {},
      async stop() {},
    };
    const configStore = new ConfigStore({
      dbPath: ':memory:',
      envDefaults: { target: 'mock', sourceMode: 'mock', obs: { enabled: false } },
    });
    const runtime = new RuntimeController({
      configStore,
      chatSource: new HybridChatSource({ mockFactory: () => fakeSource }),
      ttsManager: new TtsManager({
        edgeProvider: {
          name: 'edge',
          synthesize: async () => ({
            buffer: Buffer.from('x'),
            mimeType: 'audio/mpeg',
            provider: 'edge',
          }),
        },
      }),
      obsBridge: new ObsBridge({ clientFactory: () => new MockObsClient() }),
    });
    await runtime.start();

    await Promise.all([
      runtime.handleClientMessage({ type: 'mute_user', authorName: 'UserA', authorId: 'UC_A' }),
      runtime.handleClientMessage({ type: 'mute_user', authorName: 'UserB', authorId: 'UC_B' }),
    ]);
    expect(runtime.getSnapshot().config.filters.blockedUsers).toEqual(
      expect.arrayContaining(['UserA', 'UserB']),
    );

    await expect(Promise.all([runtime.stop(), runtime.stop()])).resolves.toBeDefined();
  });

  it('does not block mute_user/updateConfig on slow InnerTube/ObsBridge start and aborts on stop()', async () => {
    const { InnerTubeSource } = await import('../src/sources/innertube-source.js');
    let obsDisconnected = false;

    const hangingObsClient: ObsClientLike = {
      connect: () => new Promise(() => {}),
      disconnect: async () => {
        obsDisconnected = true;
      },
      call: async () => ({ monitorType: OBS_MONITOR_ONLY }) as any,
      on: () => hangingObsClient,
      removeAllListeners: () => hangingObsClient,
    };

    const configStore = new ConfigStore({
      dbPath: ':memory:',
      envDefaults: {
        target: 'dQw4w9WgXcQ',
        sourceMode: 'innertube',
        obs: { enabled: true },
      },
    });
    const chatSource = new HybridChatSource({
      innertubeFactory: () =>
        new InnerTubeSource({
          youtubeiLoader: () => new Promise(() => {}),
          connectTimeoutMs: 10_000,
        }),
    });
    const ttsManager = new TtsManager({
      edgeProvider: {
        name: 'edge',
        synthesize: async () => ({
          buffer: Buffer.from('a'),
          mimeType: 'audio/mpeg',
          provider: 'edge',
        }),
      },
    });
    const obsBridge = new ObsBridge({
      connectTimeoutMs: 5_000,
      reconnectMs: 5_000,
      clientFactory: () => hangingObsClient,
    });

    const runtime = new RuntimeController({ configStore, chatSource, ttsManager, obsBridge });
    const startPromise = runtime.start();

    // Wait one tick so start() launches both slow InnerTube and slow ObsBridge
    await new Promise((r) => setTimeout(r, 15));

    // mute_user and updateConfig (non-source/non-obs fields) resolve immediately despite hanging connections
    const mutedResult = await Promise.race([
      runtime
        .handleClientMessage({ type: 'mute_user', authorName: 'FastMuteUser' })
        .then(() => 'done'),
      new Promise((r) => setTimeout(() => r('timeout'), 150)),
    ]);
    expect(mutedResult).toBe('done');
    expect(runtime.getSnapshot().config.filters.blockedUsers).toContain('FastMuteUser');

    const patchResult = await Promise.race([
      runtime.updateConfig({ tts: { volume: 0.5 } }).then((c) => c.tts.volume),
      new Promise((r) => setTimeout(() => r('timeout'), 150)),
    ]);
    expect(patchResult).toBe(0.5);

    // runtime.stop() aborts hanging InnerTube and ObsBridge connections promptly without waiting for timeouts
    const stopResult = await Promise.race([
      runtime.stop().then(() => 'stopped'),
      new Promise((r) => setTimeout(() => r('timeout'), 300)),
    ]);
    expect(stopResult).toBe('stopped');
    await expect(startPromise).resolves.toBeUndefined();
    expect(obsDisconnected).toBe(true);
  });

  it('times out hanging ObsBridge.connect() via connectTimeoutMs and schedules reconnect', async () => {
    let connectAttempts = 0;
    const client: ObsClientLike = {
      connect: () => {
        connectAttempts += 1;
        return new Promise(() => {});
      },
      disconnect: async () => {},
      call: async () => ({ monitorType: OBS_MONITOR_ONLY }) as any,
      on: () => client,
      removeAllListeners: () => client,
    };

    const bridge = new ObsBridge({
      connectTimeoutMs: 25,
      reconnectMs: 25,
      maxReconnectMs: 50,
      clientFactory: () => client,
    });

    const logs: string[] = [];
    await bridge.start(
      {
        enabled: true,
        url: 'ws://127.0.0.1:4455',
        password: '',
        playerInputName: 'P',
        signalInputName: 'S',
        streamAudioEnabled: false,
      },
      {
        onConnectionChange: () => {},
        onHotkeyAction: () => {},
        onLog: (_lvl, msg) => logs.push(msg),
      },
    );

    await expect.poll(() => connectAttempts, { timeout: 1_000 }).toBeGreaterThanOrEqual(2);
    expect(logs.some((m) => m.includes('timeout'))).toBe(true);
    await bridge.stop();
  });

  it('preserves custom settings across mute_user, partial updateConfig, and OBS monitor sync', async () => {
    const fakeSource: ChatSource = {
      name: 'mock',
      async start() {},
      async stop() {},
    };
    const obsClient = new MockObsClient();
    obsClient.monitorType = OBS_MONITOR_AND_OUTPUT;

    const configStore = new ConfigStore({
      dbPath: ':memory:',
      envDefaults: {
        target: 'mock',
        sourceMode: 'mock',
        tts: {
          volume: 0.45,
          voice: 'es-MX-JorgeNeural',
          maxQueueSize: 15,
        },
        filters: {
          blockedWords: ['groseria'],
          cooldownMs: 8_000,
          readMembersOnly: true,
        },
        obs: {
          enabled: true,
          url: 'ws://192.168.1.50:4455',
          playerInputName: 'CustomPlayer',
          signalInputName: 'CustomSignal',
          streamAudioEnabled: true,
        },
      },
    });

    const runtime = new RuntimeController({
      configStore,
      chatSource: new HybridChatSource({ mockFactory: () => fakeSource }),
      ttsManager: new TtsManager({
        edgeProvider: {
          name: 'edge',
          synthesize: async () => ({
            buffer: Buffer.from('x'),
            mimeType: 'audio/mpeg',
            provider: 'edge',
          }),
        },
      }),
      obsBridge: new ObsBridge({ clientFactory: () => obsClient }),
    });

    await runtime.start();
    await runtime.handleClientMessage({ type: 'mute_user', authorName: 'Troll99' });
    await runtime.updateConfig({ tts: { speakAuthor: false } });
    obsClient.emit('InputAudioMonitorTypeChanged', {
      inputName: 'CustomPlayer',
      monitorType: OBS_MONITOR_ONLY,
    });
    await new Promise((r) => setTimeout(r, 30));

    const snap = runtime.getSnapshot();
    expect(snap.config.tts.volume).toBe(0.45);
    expect(snap.config.tts.voice).toBe('es-MX-JorgeNeural');
    expect(snap.config.tts.maxQueueSize).toBe(15);
    expect(snap.config.tts.speakAuthor).toBe(false);
    expect(snap.config.filters.blockedUsers).toContain('Troll99');
    expect(snap.config.filters.blockedWords).toEqual(['groseria']);
    expect(snap.config.filters.cooldownMs).toBe(8_000);
    expect(snap.config.filters.readMembersOnly).toBe(true);
    expect(snap.config.obs.url).toBe('ws://192.168.1.50:4455');
    expect(snap.config.obs.playerInputName).toBe('CustomPlayer');
    expect(snap.config.obs.signalInputName).toBe('CustomSignal');
    expect(snap.config.obs.streamAudioEnabled).toBe(false);

    await runtime.stop();
  });

  it('updates recentMessages on clear_queue, resize trim, and watchdog stop_audio, and prevents stale concurrent updateConfig from stopping newer source/OBS', async () => {
    let sourceCb: SourceCallbacks | null = null;
    const sourceLog: string[] = [];
    const fakeSource: ChatSource = {
      name: 'mock',
      async start(target, cb) {
        sourceCb = cb;
        sourceLog.push(`start:${target}`);
      },
      async stop() {
        sourceLog.push('stop');
      },
    };

    const configStore = new ConfigStore({
      dbPath: ':memory:',
      envDefaults: {
        target: 'initial-target',
        sourceMode: 'mock',
        filters: { cooldownMs: 0 },
        obs: { enabled: false },
      },
    });
    const chatSource = new HybridChatSource({ mockFactory: () => fakeSource });
    const ttsManager = new TtsManager({
      edgeProvider: {
        name: 'edge',
        synthesize: async (req) => ({
          buffer: Buffer.from(req.text),
          mimeType: 'audio/mpeg',
          provider: 'edge',
        }),
      },
    });
    const obsBridge = new ObsBridge({ clientFactory: () => new MockObsClient() });

    const runtime = new RuntimeController({
      configStore,
      chatSource,
      ttsManager,
      obsBridge,
      playbackWatchdogMs: 40,
    });
    const wsEvents: WsServerMessage[] = [];
    runtime.subscribe((m) => wsEvents.push(m));
    await runtime.start();

    // 1) Shrinking maxQueueSize trims excess items and updates recentMessages to dropped (queue_overflow)
    await runtime.handleClientMessage({ type: 'pause' });
    sourceCb!.onEvent(makeChatEvent('q1', 'uno', 'A', 'UC_1'));
    sourceCb!.onEvent(makeChatEvent('q2', 'dos', 'B', 'UC_2'));
    sourceCb!.onEvent(makeChatEvent('q3', 'tres', 'C', 'UC_3'));
    await new Promise((r) => setTimeout(r, 15));
    await runtime.updateConfig({ tts: { maxQueueSize: 2 } });
    expect(runtime.getSnapshot().queue.map((x) => x.event.id)).toEqual(['q2', 'q3']);
    expect(runtime.getSnapshot().recentMessages.find((r) => r.event.id === 'q1')).toMatchObject({
      status: 'dropped',
      reason: 'queue_overflow',
    });

    // 2) clear_queue marks cleared queued items as dropped (queue_cleared) instead of stuck queued
    await runtime.handleClientMessage({ type: 'clear_queue' });
    expect(runtime.getSnapshot().queue).toHaveLength(0);
    expect(runtime.getSnapshot().recentMessages.find((r) => r.event.id === 'q2')).toMatchObject({
      status: 'dropped',
      reason: 'queue_cleared',
    });
    expect(runtime.getSnapshot().recentMessages.find((r) => r.event.id === 'q3')).toMatchObject({
      status: 'dropped',
      reason: 'queue_cleared',
    });

    // 3) Watchdog timeout broadcasts stop_audio and marks message status as error
    runtime.setPlayerCount(1);
    await runtime.handleClientMessage({ type: 'resume' });
    sourceCb!.onEvent(makeChatEvent('w1', 'audio colgado', 'D', 'UC_4'));
    await expect
      .poll(() => runtime.getSnapshot().recentMessages.find((r) => r.event.id === 'w1')?.status)
      .toBe('error');
    expect(wsEvents.some((m) => m.type === 'stop_audio')).toBe(true);

    // 4) Concurrent target updates must end with the latest target started and never stopped afterwards
    sourceLog.length = 0;
    await Promise.all([
      runtime.updateConfig({ target: 'target-A' }),
      runtime.updateConfig({ target: 'target-B' }),
    ]);
    expect(sourceLog.at(-1)).toBe('start:target-B');

    await runtime.stop();
  });

  it('purges queued items and stops active/synthesizing playback immediately on moderator delete/ban, and persists authorId on mute_user', async () => {
    let sourceCb: SourceCallbacks | null = null;
    const fakeSource: ChatSource = {
      name: 'mock',
      async start(_t, cb) {
        sourceCb = cb;
      },
      async stop() {},
    };

    const configStore = new ConfigStore({
      dbPath: ':memory:',
      envDefaults: {
        target: 'mock',
        sourceMode: 'mock',
        filters: { cooldownMs: 0 },
        obs: { enabled: false },
      },
    });
    const runtime = new RuntimeController({
      configStore,
      chatSource: new HybridChatSource({ mockFactory: () => fakeSource }),
      ttsManager: new TtsManager({
        edgeProvider: {
          name: 'edge',
          synthesize: async (req) => ({
            buffer: Buffer.from(req.text),
            mimeType: 'audio/mpeg',
            provider: 'edge',
          }),
        },
      }),
      obsBridge: new ObsBridge({ clientFactory: () => new MockObsClient() }),
    });
    const wsEvents: WsServerMessage[] = [];
    runtime.subscribe((m) => wsEvents.push(m));
    await runtime.start();

    // Pause, enqueue 3 messages, then resume so m1 is actively playing while m2 & m3 are queued
    await runtime.handleClientMessage({ type: 'pause' });
    sourceCb!.onEvent(makeChatEvent('m1', 'mensaje uno', '@TrollOne', 'UC_troll_1'));
    sourceCb!.onEvent(makeChatEvent('m2', 'mensaje dos', '@TrollTwo', 'UC_troll_2'));
    sourceCb!.onEvent(makeChatEvent('m3', 'mensaje limpio', '@GoodViewer', 'UC_good'));
    await new Promise((r) => setTimeout(r, 15));

    await runtime.handleClientMessage({ type: 'resume' });
    await expect.poll(() => runtime.getSnapshot().currentSpeech?.item.event.id).toBe('m1');

    // Moderator deletes queued m2 by messageId
    sourceCb!.onModeration?.({ kind: 'delete_message', messageId: 'm2' });
    expect(runtime.getSnapshot().queue.map((q) => q.event.id)).toEqual(['m3']);
    expect(runtime.getSnapshot().recentMessages.find((r) => r.event.id === 'm2')).toMatchObject({
      status: 'filtered',
      reason: 'moderator_deleted',
    });

    // Moderator bans author UC_troll_1 while m1 is actively playing -> stops m1 immediately and advances to m3
    sourceCb!.onModeration?.({ kind: 'delete_author', authorId: 'UC_troll_1' });
    await expect.poll(() => runtime.getSnapshot().currentSpeech?.item.event.id).toBe('m3');
    expect(wsEvents.some((e) => e.type === 'stop_audio')).toBe(true);
    expect(runtime.getSnapshot().recentMessages.find((r) => r.event.id === 'm1')).toMatchObject({
      status: 'filtered',
      reason: 'moderator_deleted',
    });

    // mute_user persists BOTH authorName and authorId so renamed handle stays blocked
    await runtime.handleClientMessage({
      type: 'mute_user',
      authorName: '@HandleUser',
      authorId: 'UC_persist_99',
    });
    const blocked = runtime.getSnapshot().config.filters.blockedUsers;
    expect(blocked).toContain('@HandleUser');
    expect(blocked).toContain('UC_persist_99');

    sourceCb!.onEvent(
      makeChatEvent('m-renamed', 'me cambie el nombre', '@OtroNombre', 'UC_persist_99'),
    );
    await new Promise((r) => setTimeout(r, 15));
    expect(
      runtime.getSnapshot().recentMessages.find((r) => r.event.id === 'm-renamed'),
    ).toMatchObject({
      status: 'filtered',
      reason: 'blocked_user',
    });

    await runtime.stop();
  });

  it('aborts in-flight TTS synthesis immediately on moderator delete_message and advances to next queued message', async () => {
    let sourceCb: SourceCallbacks | null = null;
    const fakeSource: ChatSource = {
      name: 'mock',
      async start(_t, cb) {
        sourceCb = cb;
      },
      async stop() {},
    };

    const signals: AbortSignal[] = [];
    const resolvers: Array<() => void> = [];
    const slowEdge: TtsProvider = {
      name: 'edge',
      synthesize(req, opts) {
        return new Promise((resolve, reject) => {
          if (opts?.signal) {
            signals.push(opts.signal);
            opts.signal.addEventListener('abort', () => {
              const err = new Error('Aborted');
              err.name = 'AbortError';
              reject(err);
            });
          }
          resolvers.push(() =>
            resolve({ buffer: Buffer.from(req.text), mimeType: 'audio/mpeg', provider: 'edge' }),
          );
        });
      },
    };

    const configStore = new ConfigStore({
      dbPath: ':memory:',
      envDefaults: {
        target: 'mock',
        sourceMode: 'mock',
        filters: { cooldownMs: 0 },
        obs: { enabled: false },
      },
    });
    const runtime = new RuntimeController({
      configStore,
      chatSource: new HybridChatSource({ mockFactory: () => fakeSource }),
      ttsManager: new TtsManager({ edgeProvider: slowEdge }),
      obsBridge: new ObsBridge({ clientFactory: () => new MockObsClient() }),
    });
    await runtime.start();

    sourceCb!.onEvent(makeChatEvent('synth-1', 'mensaje en sintesis', '@Troll', 'UC_troll'));
    sourceCb!.onEvent(makeChatEvent('synth-2', 'mensaje siguiente', '@Bueno', 'UC_good'));
    await expect.poll(() => signals.length).toBe(1);

    // Moderator deletes synth-1 while it is still synthesizing -> must abort synthesis and start synth-2
    sourceCb!.onModeration?.({ kind: 'delete_message', messageId: 'synth-1' });
    expect(signals[0]!.aborted).toBe(true);
    expect(
      runtime.getSnapshot().recentMessages.find((r) => r.event.id === 'synth-1'),
    ).toMatchObject({
      status: 'filtered',
      reason: 'moderator_deleted',
    });

    await expect.poll(() => resolvers.length).toBe(2);
    resolvers[1]!();
    await expect.poll(() => runtime.getSnapshot().currentSpeech?.item.event.id).toBe('synth-2');

    await runtime.stop();
  });

  it('suppresses late out-of-order messages from a moderator-banned author during the grace window without permanently persisting blockedUsers', async () => {
    let sourceCb: SourceCallbacks | null = null;
    const fakeSource: ChatSource = {
      name: 'mock',
      async start(_t, cb) {
        sourceCb = cb;
      },
      async stop() {},
    };

    const actionEvents: string[] = [];
    const actionBus = new ActionBus();
    actionBus.register({
      name: 'mod-spy',
      handle(ev) {
        actionEvents.push(ev.id);
      },
    });

    const configStore = new ConfigStore({
      dbPath: ':memory:',
      envDefaults: {
        target: 'mock',
        sourceMode: 'mock',
        filters: { cooldownMs: 0 },
        obs: { enabled: false },
      },
    });
    const runtime = new RuntimeController({
      configStore,
      chatSource: new HybridChatSource({ mockFactory: () => fakeSource }),
      ttsManager: new TtsManager({
        edgeProvider: {
          name: 'edge',
          synthesize: async (req) => ({
            buffer: Buffer.from(req.text),
            mimeType: 'audio/mpeg',
            provider: 'edge',
          }),
        },
      }),
      obsBridge: new ObsBridge({ clientFactory: () => new MockObsClient() }),
      actionBus,
      moderationSuppressMs: 60,
    });
    await runtime.start();

    // Moderator timeout/ban arrives BEFORE an already-buffered message from UC_late_troll
    sourceCb!.onModeration?.({
      kind: 'delete_author',
      authorId: 'UC_late_troll',
      authorName: '@LateTroll',
    });

    sourceCb!.onEvent(
      makeChatEvent('late-1', 'mensaje retrasado toxico', '@LateTroll', 'UC_late_troll'),
    );
    await new Promise((r) => setTimeout(r, 15));

    const snapDuringGrace = runtime.getSnapshot();
    expect(snapDuringGrace.currentSpeech).toBeNull();
    expect(snapDuringGrace.queue).toHaveLength(0);
    expect(actionEvents).toEqual([]);
    expect(snapDuringGrace.recentMessages.find((r) => r.event.id === 'late-1')).toMatchObject({
      status: 'filtered',
      reason: 'moderator_deleted',
    });
    // Temporary YouTube timeout must NOT permanently add the user to persisted blockedUsers
    expect(snapDuringGrace.config.filters.blockedUsers).not.toContain('UC_late_troll');
    expect(snapDuringGrace.config.filters.blockedUsers).not.toContain('@LateTroll');

    // After moderationSuppressMs expires, a fresh message from the unbanned/un-timed-out user is allowed again
    await new Promise((r) => setTimeout(r, 70));
    sourceCb!.onEvent(
      makeChatEvent('after-timeout', 'ya cumpli el timeout', '@LateTroll', 'UC_late_troll'),
    );
    await expect
      .poll(() => runtime.getSnapshot().currentSpeech?.item.event.id)
      .toBe('after-timeout');

    await runtime.stop();
  });

  it('reconnects chat source on reconnect_source even when target is unchanged, reports honest offline OBS toast, and avoids duplicate SetInputAudioMonitorType', async () => {
    const sourceLog: string[] = [];
    const fakeSource: ChatSource = {
      name: 'mock',
      async start(target) {
        sourceLog.push(`start:${target}`);
      },
      async stop() {
        sourceLog.push('stop');
      },
    };

    const configStore = new ConfigStore({
      dbPath: ':memory:',
      envDefaults: {
        target: '@SameChannel',
        sourceMode: 'mock',
        obs: { enabled: false },
      },
    });
    const runtime = new RuntimeController({
      configStore,
      chatSource: new HybridChatSource({ mockFactory: () => fakeSource }),
      ttsManager: new TtsManager({
        edgeProvider: {
          name: 'edge',
          synthesize: async () => ({
            buffer: Buffer.from('x'),
            mimeType: 'audio/mpeg',
            provider: 'edge',
          }),
        },
      }),
      obsBridge: new ObsBridge({ clientFactory: () => new MockObsClient() }),
    });

    const toasts: Array<{ level: string; message: string }> = [];
    runtime.subscribe((msg) => {
      if (msg.type === 'toast') {
        toasts.push(msg.payload);
      }
    });

    await runtime.start();
    expect(sourceLog).toEqual(['start:@SameChannel']);

    // reconnect_source must stop and restart the source even though target/mode did not change
    await runtime.handleClientMessage({ type: 'reconnect_source' });
    expect(sourceLog).toEqual(['start:@SameChannel', 'stop', 'start:@SameChannel']);

    // Offline OBS toggle must report an honest saved-preference toast rather than claiming OBS switched live
    await runtime.handleClientMessage({ type: 'toggle_stream_audio' });
    expect(toasts.at(-1)?.message).toMatch(/se aplicará al conectar OBS/i);
    expect(toasts.at(-1)?.message).not.toMatch(/OBS Monitor & Output/i);

    await runtime.stop();

    // ObsBridge syncMonitorTypeOnConnect must not call SetInputAudioMonitorType twice when Set itself rejects
    const setAttempts: string[] = [];
    const failingSetClient = new MockObsClient();
    failingSetClient.monitorType = OBS_MONITOR_AND_OUTPUT;
    const origCall = failingSetClient.call.bind(failingSetClient);
    failingSetClient.call = async (type: string, data: any) => {
      if (type === 'SetInputAudioMonitorType') {
        setAttempts.push(data.monitorType);
        throw new Error('Input has no audio monitor');
      }
      return origCall(type, data);
    };

    const obsLogs: string[] = [];
    const bridge = new ObsBridge({ clientFactory: () => failingSetClient });
    await bridge.start(
      {
        enabled: true,
        url: 'ws://127.0.0.1:4455',
        password: '',
        playerInputName: 'Player',
        signalInputName: 'Signal',
        streamAudioEnabled: false,
      },
      {
        onConnectionChange: () => {},
        onHotkeyAction: () => {},
        onLog: (_lvl, message) => obsLogs.push(message),
      },
    );
    expect(setAttempts).toEqual([OBS_MONITOR_ONLY]);
    expect(obsLogs.some((m) => m.includes('Input has no audio monitor'))).toBe(true);
    await bridge.stop();
  });

  it('reconciles streamAudio to observed OBS monitorType when SetInputAudioMonitorType rejects and re-warns when OBS password changes', async () => {
    const observedClient = new MockObsClient();
    observedClient.monitorType = OBS_MONITOR_AND_OUTPUT;
    const origCall = observedClient.call.bind(observedClient);
    observedClient.call = async (type: string, data: any) => {
      if (type === 'SetInputAudioMonitorType') {
        throw new Error('Cannot change monitor type');
      }
      return origCall(type, data);
    };

    const statusEvents: Array<{ connected: boolean; streamAudio: boolean }> = [];
    const bridge = new ObsBridge({ clientFactory: () => observedClient });
    await bridge.start(
      {
        enabled: true,
        url: 'ws://127.0.0.1:4455',
        password: '',
        playerInputName: 'Player',
        signalInputName: 'Signal',
        streamAudioEnabled: false,
      },
      {
        onConnectionChange: (connected, streamAudio) => {
          statusEvents.push({ connected, streamAudio });
        },
        onHotkeyAction: () => {},
      },
    );

    // Must report true (OBS's actual Monitor & Output state) instead of lying that audio is Monitor Only
    expect(bridge.isStreamAudioEnabled()).toBe(true);
    expect(statusEvents.at(-1)).toEqual({ connected: true, streamAudio: true });
    await bridge.stop();

    // Changing obs.password on an offline/auth-failing target must reset hasWarnedOffline so auth failure is reported
    const authWarnings: string[] = [];
    const authBridge = new ObsBridge({
      reconnectMs: 60_000,
      clientFactory: () => {
        const client = new MockObsClient();
        client.connect = async () => {
          throw new Error('Authentication failed');
        };
        return client;
      },
    });
    const baseSettings = {
      enabled: true,
      url: 'ws://127.0.0.1:4455',
      password: 'wrong-1',
      playerInputName: 'Player',
      signalInputName: 'Signal',
      streamAudioEnabled: false,
    };
    const callbacks = {
      onConnectionChange: () => {},
      onHotkeyAction: () => {},
      onLog: (level: 'info' | 'warn', message: string) => {
        if (level === 'warn') {
          authWarnings.push(message);
        }
      },
    };
    await authBridge.start(baseSettings, callbacks);
    expect(authWarnings).toHaveLength(1);
    await authBridge.start({ ...baseSettings, password: 'wrong-2' }, callbacks);
    expect(authWarnings).toHaveLength(2);
    await authBridge.stop();
  });

  it('returns fresh redacted config from updateConfig() after slow OBS side effects when concurrent mutations happen mid-save', async () => {
    const fakeSource: ChatSource = {
      name: 'mock',
      async start() {},
      async stop() {},
    };

    let releaseObsConnect: (() => void) | null = null;
    const obsClient = new MockObsClient();
    obsClient.monitorType = OBS_MONITOR_AND_OUTPUT;
    const origCall = obsClient.call.bind(obsClient);
    obsClient.connect = async () => {
      await new Promise<void>((resolve) => {
        releaseObsConnect = resolve;
      });
    };
    obsClient.call = async (type: string, data: any) => {
      if (type === 'SetInputAudioMonitorType') {
        throw new Error('Cannot change monitor type');
      }
      return origCall(type, data);
    };

    const configStore = new ConfigStore({
      dbPath: ':memory:',
      envDefaults: {
        target: 'mock',
        sourceMode: 'mock',
        obs: { enabled: false, streamAudioEnabled: false },
      },
    });
    const runtime = new RuntimeController({
      configStore,
      chatSource: new HybridChatSource({ mockFactory: () => fakeSource }),
      ttsManager: new TtsManager({
        edgeProvider: {
          name: 'edge',
          synthesize: async () => ({
            buffer: Buffer.from('x'),
            mimeType: 'audio/mpeg',
            provider: 'edge',
          }),
        },
      }),
      obsBridge: new ObsBridge({ clientFactory: () => obsClient }),
    });

    await runtime.start();

    // Trigger a slow OBS-enabled updateConfig that waits on obsClient.connect()
    const slowPatchPromise = runtime.updateConfig({
      obs: {
        enabled: true,
        url: 'ws://127.0.0.1:4455',
        password: 'mid-save-secret-password',
      },
    });
    await expect.poll(() => releaseObsConnect !== null).toBe(true);

    // Mutate config while slowPatchPromise is still waiting on OBS side effects
    await runtime.handleClientMessage({
      type: 'mute_user',
      authorName: 'MidSaveTroll',
      authorId: 'UC_mid_save',
    });
    await runtime.updateConfig({ tts: { volume: 0.4 } });

    // Let slow OBS connect finish (which also reconciles streamAudioEnabled to OBS's true Monitor & Output state)
    releaseObsConnect!();
    const returned = await slowPatchPromise;

    expect(returned.filters.blockedUsers).toEqual(
      expect.arrayContaining(['MidSaveTroll', 'UC_mid_save']),
    );
    expect(returned.tts.volume).toBe(0.4);
    expect(returned.obs.streamAudioEnabled).toBe(true);
    expect(returned.hasObsPassword).toBe(true);
    expect('password' in returned.obs).toBe(false);

    await runtime.stop();
  });

  it('catches background promise rejections in RuntimeController callbacks without triggering unhandledRejection', async () => {
    let sourceCb: SourceCallbacks | null = null;
    const fakeSource: ChatSource = {
      name: 'mock',
      async start(_t, cb) {
        sourceCb = cb;
      },
      async stop() {},
    };

    const obsClient = new MockObsClient();
    obsClient.monitorType = OBS_MONITOR_ONLY;

    const configStore = new ConfigStore({
      dbPath: ':memory:',
      envDefaults: {
        target: 'mock',
        sourceMode: 'mock',
        filters: { cooldownMs: 0 },
        obs: { enabled: true, streamAudioEnabled: false },
      },
    });

    const actionBus = new ActionBus(() => {
      throw new Error('ActionBus logger boom');
    });
    actionBus.register({
      name: 'failing-handler',
      handle() {
        throw new Error('Handler boom');
      },
    });

    const runtime = new RuntimeController({
      configStore,
      chatSource: new HybridChatSource({ mockFactory: () => fakeSource }),
      ttsManager: new TtsManager({
        edgeProvider: {
          name: 'edge',
          synthesize: async () => ({
            buffer: Buffer.from('x'),
            mimeType: 'audio/mpeg',
            provider: 'edge',
          }),
        },
      }),
      obsBridge: new ObsBridge({ clientFactory: () => obsClient }),
      actionBus,
    });

    const toasts: Array<{ level: string; message: string }> = [];
    let throwOnceOnChatMessage = false;
    runtime.subscribe((msg) => {
      if (msg.type === 'chat_message' && throwOnceOnChatMessage) {
        throwOnceOnChatMessage = false;
        throw new Error('Listener chat_message boom');
      }
      if (msg.type === 'toast') {
        toasts.push(msg.payload);
      }
    });

    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => {
      unhandled.push(reason);
    };
    process.on('unhandledRejection', onUnhandled);
    const consoleErrorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);

    try {
      await runtime.start();

      // Simulate transient SQLite failure on subsequent configStore writes
      const updateSpy = vi.spyOn(configStore, 'updateConfig').mockImplementation(() => {
        throw new Error('SQLITE_BUSY: database is locked');
      });

      // 1) OBS onConnectionChange background config sync rejects
      obsClient.emit('InputAudioMonitorTypeChanged', {
        inputName: 'YT Chat TTS Player',
        monitorType: OBS_MONITOR_AND_OUTPUT,
      });
      await expect
        .poll(() =>
          toasts.some((t) => t.level === 'error' && t.message.includes('sincronización OBS')),
        )
        .toBe(true);

      // Reset bridge monitorType back to Monitor Only so hotkey toggle transitions false -> true and attempts SQLite write
      obsClient.emit('InputAudioMonitorTypeChanged', {
        inputName: 'YT Chat TTS Player',
        monitorType: OBS_MONITOR_ONLY,
      });

      // 2) OBS hotkey action background setStreamAudio rejects
      obsClient.emit('InputSettingsChanged', {
        inputName: 'YT Chat TTS Signal',
        inputSettings: { epoch: 'e1', seq: 1, yt_tts_action: 'toggle_stream_audio' },
      });
      await expect
        .poll(() =>
          toasts.some(
            (t) =>
              t.level === 'error' &&
              t.message.includes('atajo OBS (toggle_stream_audio)') &&
              t.message.includes('SQLITE_BUSY'),
          ),
        )
        .toBe(true);

      // 3) Chat onEvent -> ActionBus dispatch rejects
      sourceCb!.onEvent(makeChatEvent('err-ev-1', '!boom', 'Viewer', 'UC_err'));
      await expect
        .poll(() =>
          toasts.some((t) => t.level === 'error' && t.message.includes('ActionBus logger boom')),
        )
        .toBe(true);

      // 4) Chat onEvent -> onIncomingEvent itself rejects
      throwOnceOnChatMessage = true;
      sourceCb!.onEvent(makeChatEvent('err-ev-2', 'hola mundo', 'Viewer2', 'UC_err2'));
      await expect
        .poll(() =>
          toasts.some(
            (t) =>
              t.level === 'error' &&
              t.message.includes('evento de chat') &&
              t.message.includes('Listener chat_message boom'),
          ),
        )
        .toBe(true);

      await new Promise((r) => setTimeout(r, 30));

      expect(unhandled).toEqual([]);
      updateSpy.mockRestore();
    } finally {
      consoleErrorSpy.mockRestore();
      process.off('unhandledRejection', onUnhandled);
      await runtime.stop();
    }
  });

  it('avoids unhandledRejection when obsChanged rejects during slow sourceChanged stop, and resets advancing if queue_update broadcast throws', async () => {
    let sourceCb: SourceCallbacks | null = null;
    const stopGate: { release: (() => void) | null } = { release: null };
    const fakeSource: ChatSource = {
      name: 'mock',
      async start(_t, cb) {
        sourceCb = cb;
      },
      async stop() {
        await new Promise<void>((resolve) => {
          stopGate.release = resolve;
          setTimeout(resolve, 40);
        });
      },
    };

    const obsBridge = new ObsBridge({ clientFactory: () => new MockObsClient() });
    const startObsSpy = vi.spyOn(obsBridge, 'start').mockImplementation(async () => {
      throw new Error('Unexpected OBS bridge crash');
    });

    const configStore = new ConfigStore({
      dbPath: ':memory:',
      envDefaults: {
        target: 'mock-a',
        sourceMode: 'mock',
        filters: { cooldownMs: 0 },
        obs: { enabled: false },
      },
    });
    const runtime = new RuntimeController({
      configStore,
      chatSource: new HybridChatSource({ mockFactory: () => fakeSource }),
      ttsManager: new TtsManager({
        edgeProvider: {
          name: 'edge',
          synthesize: async () => ({
            buffer: Buffer.from('ok-audio'),
            mimeType: 'audio/mpeg',
            provider: 'edge',
          }),
        },
      }),
      obsBridge,
    });

    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => {
      unhandled.push(reason);
    };
    process.on('unhandledRejection', onUnhandled);
    const consoleErrorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);

    let throwOnceOnQueueUpdate = false;
    let playCount = 0;
    runtime.subscribe((msg) => {
      if (msg.type === 'queue_update' && throwOnceOnQueueUpdate) {
        throwOnceOnQueueUpdate = false;
        throw new Error('Subscriber queue_update boom');
      }
      if (msg.type === 'play_audio') {
        playCount += 1;
      }
    });

    try {
      await runtime.start();

      // 1) Simultaneous obsChanged + sourceChanged where obsBridge.start rejects while chatSource.stop awaits
      const updatePromise = runtime.updateConfig({
        target: 'mock-b',
        obs: { enabled: true, url: 'ws://127.0.0.1:4456' },
      });
      await new Promise((r) => setTimeout(r, 15));
      stopGate.release?.();
      const updated = await updatePromise;
      expect(updated.target).toBe('mock-b');
      expect(updated.obs.url).toBe('ws://127.0.0.1:4456');

      // 2) Listener throws during queue_update inside advancePlayback -> advancing MUST reset so subsequent messages play
      await runtime.handleClientMessage({ type: 'pause' });
      sourceCb!.onEvent(makeChatEvent('adv-1', 'primer mensaje', 'Ana', 'UC_a'));
      sourceCb!.onEvent(makeChatEvent('adv-2', 'segundo mensaje', 'Luis', 'UC_l'));
      await expect.poll(() => runtime.getSnapshot().queue.length).toBe(2);

      // First queue_update comes from setPaused(false); trigger throw on the advancePlayback queue_update right after
      let seenResumeQueueUpdate = false;
      const unsub = runtime.subscribe((msg) => {
        if (msg.type === 'queue_update' && !msg.payload.isPaused && !seenResumeQueueUpdate) {
          seenResumeQueueUpdate = true;
          throwOnceOnQueueUpdate = true;
        }
      });
      await runtime.handleClientMessage({ type: 'resume' });
      unsub();

      await expect.poll(() => playCount).toBeGreaterThanOrEqual(1);
      expect(runtime.getSnapshot().currentSpeech?.item.event.id).toBe('adv-2');

      await new Promise((r) => setTimeout(r, 30));
      expect(unhandled).toEqual([]);
    } finally {
      startObsSpy.mockRestore();
      consoleErrorSpy.mockRestore();
      process.off('unhandledRejection', onUnhandled);
      await runtime.stop();
    }
  });

  it('unblocks unsettled OBS client.call() on stop(), ConnectionClosed, and requestTimeoutMs without deadlocking RuntimeController or emitting stale connected status', async () => {
    // 1) stop() unblocks permanently unsettled GetInputAudioMonitorType (real obs-websocket-js cleanup() behavior)
    const client1 = new MockObsClient();
    let getEntered = false;
    client1.call = (type: any, data: any) => {
      client1.calls.push({ type, data });
      if (type === 'GetInputAudioMonitorType') {
        getEntered = true;
        return new Promise(() => {});
      }
      return Promise.resolve(undefined);
    };

    const changes1: Array<{ connected: boolean; streamAudio: boolean }> = [];
    const bridge1 = new ObsBridge({
      reconnectMs: 25,
      requestTimeoutMs: 5_000,
      clientFactory: () => client1,
    });

    const start1 = bridge1.start(
      {
        enabled: true,
        url: 'ws://127.0.0.1:4455',
        password: '',
        playerInputName: 'P',
        signalInputName: 'S',
        streamAudioEnabled: false,
      },
      {
        onConnectionChange: (connected, streamAudio) => changes1.push({ connected, streamAudio }),
        onHotkeyAction: () => undefined,
      },
    );

    await expect.poll(() => getEntered).toBe(true);
    await bridge1.stop();
    await start1;
    expect(changes1.some((c) => c.connected)).toBe(false);
    expect(client1.calls.map((c) => c.type)).toEqual(['GetInputAudioMonitorType']);

    // 2) ConnectionClosed mid-sync unblocks unsettled GetInputAudioMonitorType without emitting connected: true
    const client2 = new MockObsClient();
    let get2Entered = false;
    client2.call = (type: any, data: any) => {
      client2.calls.push({ type, data });
      if (type === 'GetInputAudioMonitorType') {
        get2Entered = true;
        return new Promise(() => {});
      }
      return Promise.resolve(undefined);
    };
    const changes2: Array<{ connected: boolean; streamAudio: boolean }> = [];
    const bridge2 = new ObsBridge({
      reconnectMs: 60_000,
      requestTimeoutMs: 5_000,
      clientFactory: () => client2,
    });

    const start2 = bridge2.start(
      {
        enabled: true,
        url: 'ws://127.0.0.1:4455',
        password: '',
        playerInputName: 'P',
        signalInputName: 'S',
        streamAudioEnabled: false,
      },
      {
        onConnectionChange: (connected, streamAudio) => changes2.push({ connected, streamAudio }),
        onHotkeyAction: () => undefined,
      },
    );

    await expect.poll(() => get2Entered).toBe(true);
    client2.emit('ConnectionClosed');
    await start2;
    expect(changes2.some((c) => c.connected)).toBe(false);
    await bridge2.stop();

    // 3) requestTimeoutMs unblocks hanging SetInputAudioMonitorType and reverts streamAudio cleanly
    const client3 = new MockObsClient();
    client3.monitorType = OBS_MONITOR_ONLY;
    client3.call = (type: any, data: any) => {
      client3.calls.push({ type, data });
      if (type === 'GetInputAudioMonitorType') {
        return Promise.resolve({ monitorType: OBS_MONITOR_ONLY });
      }
      return new Promise(() => {});
    };

    const logs3: string[] = [];
    const bridge3 = new ObsBridge({
      reconnectMs: 60_000,
      requestTimeoutMs: 40,
      clientFactory: () => client3,
    });
    await bridge3.start(
      {
        enabled: true,
        url: 'ws://127.0.0.1:4455',
        password: '',
        playerInputName: 'P',
        signalInputName: 'S',
        streamAudioEnabled: false,
      },
      {
        onConnectionChange: () => undefined,
        onHotkeyAction: () => undefined,
        onLog: (_level, msg) => logs3.push(msg),
      },
    );

    const applied = await bridge3.setStreamAudioEnabled(true);
    expect(applied).toBe(false);
    expect(bridge3.isStreamAudioEnabled()).toBe(false);
    expect(logs3.some((m) => m.includes('SetInputAudioMonitorType timeout tras 40ms'))).toBe(true);
    await bridge3.stop();

    // 4) RuntimeController.stop() completes promptly when SetInputAudioMonitorType hangs, and late resolve never emits connected: true
    const client4 = new MockObsClient();
    client4.monitorType = OBS_MONITOR_ONLY;
    let resolveLateSet: (() => void) | null = null;
    client4.call = (type: any, data: any) => {
      client4.calls.push({ type, data });
      if (type === 'GetInputAudioMonitorType') {
        return Promise.resolve({ monitorType: OBS_MONITOR_ONLY });
      }
      return new Promise<void>((resolve) => {
        resolveLateSet = resolve;
      });
    };

    const obsEvents4: Array<{ connected: boolean; streamAudio: boolean }> = [];
    const configStore = new ConfigStore({
      dbPath: ':memory:',
      envDefaults: {
        target: 'mock',
        sourceMode: 'mock',
        obs: {
          enabled: true,
          url: 'ws://127.0.0.1:4455',
          password: '',
          playerInputName: 'P',
          signalInputName: 'S',
          streamAudioEnabled: false,
        },
      },
    });
    const runtime = new RuntimeController({
      configStore,
      chatSource: new HybridChatSource({
        mockFactory: () => ({
          name: 'mock',
          async start() {},
          async stop() {},
        }),
      }),
      ttsManager: new TtsManager({
        edgeProvider: {
          name: 'edge',
          synthesize: async () => ({
            buffer: Buffer.from('x'),
            mimeType: 'audio/mpeg',
            provider: 'edge',
          }),
        },
      }),
      obsBridge: new ObsBridge({
        reconnectMs: 60_000,
        requestTimeoutMs: 5_000,
        clientFactory: () => client4,
      }),
    });

    await runtime.start();
    runtime.subscribe((msg) => {
      if (msg.type === 'obs_status') {
        obsEvents4.push(msg.payload);
      }
    });

    const togglePromise = runtime.handleClientMessage({
      type: 'set_stream_audio',
      enabled: true,
    });
    await expect.poll(() => resolveLateSet !== null).toBe(true);

    const stopPromise = runtime.stop();
    await Promise.all([togglePromise, stopPromise]);

    obsEvents4.length = 0;
    resolveLateSet!();
    await new Promise((r) => setTimeout(r, 20));
    expect(obsEvents4.some((e) => e.connected)).toBe(false);
  });

  it('prevents connectOnce() races across stale disconnectWithTimeout and avoids clobbering streamAudio on RPC failure', async () => {
    // 1) stop() during reconnect stale-client teardown must not spawn or connect a new client
    const clients1: MockObsClient[] = [];
    let releaseStaleDisconnect1: (() => void) | null = null;
    const bridge1 = new ObsBridge({
      reconnectMs: 10,
      connectTimeoutMs: 5_000,
      clientFactory: () => {
        const c = new MockObsClient();
        if (clients1.length === 0) {
          c.disconnect = () =>
            new Promise<void>((resolve) => {
              releaseStaleDisconnect1 = resolve;
            });
        }
        clients1.push(c);
        return c;
      },
    });

    await bridge1.start(
      {
        enabled: true,
        url: 'ws://127.0.0.1:4455',
        password: '',
        playerInputName: 'P',
        signalInputName: 'S',
        streamAudioEnabled: false,
      },
      {
        onConnectionChange: () => undefined,
        onHotkeyAction: () => undefined,
      },
    );
    expect(clients1.length).toBe(1);

    // Trigger reconnect teardown
    clients1[0]!.emit('ConnectionClosed');
    await expect.poll(() => releaseStaleDisconnect1 !== null).toBe(true);

    // Stop while stale disconnect is paused, then let stale disconnect finish
    await bridge1.stop();
    releaseStaleDisconnect1!();
    await new Promise((r) => setTimeout(r, 25));
    expect(clients1.length).toBe(1);
    expect(bridge1.isConnected()).toBe(false);

    // 2) Concurrent start() during reconnect teardown must not be overwritten by stale connectOnce()
    const clients2: MockObsClient[] = [];
    let releaseStaleDisconnect2: (() => void) | null = null;
    let releaseSecondConnect: (() => void) | null = null;
    const bridge2 = new ObsBridge({
      reconnectMs: 10,
      connectTimeoutMs: 5_000,
      clientFactory: () => {
        const c = new MockObsClient();
        if (clients2.length === 0) {
          c.disconnect = () =>
            new Promise<void>((resolve) => {
              releaseStaleDisconnect2 = resolve;
            });
        } else if (clients2.length === 1) {
          c.connect = () =>
            new Promise<void>((resolve) => {
              releaseSecondConnect = resolve;
            });
        }
        clients2.push(c);
        return c;
      },
    });

    await bridge2.start(
      {
        enabled: true,
        url: 'ws://127.0.0.1:4455',
        password: '',
        playerInputName: 'P',
        signalInputName: 'S',
        streamAudioEnabled: false,
      },
      {
        onConnectionChange: () => undefined,
        onHotkeyAction: () => undefined,
      },
    );

    clients2[0]!.emit('ConnectionClosed');
    await expect.poll(() => releaseStaleDisconnect2 !== null).toBe(true);

    const restartPromise = bridge2.start(
      {
        enabled: true,
        url: 'ws://127.0.0.1:4456',
        password: '',
        playerInputName: 'P',
        signalInputName: 'S',
        streamAudioEnabled: false,
      },
      {
        onConnectionChange: () => undefined,
        onHotkeyAction: () => undefined,
      },
    );
    await expect.poll(() => releaseSecondConnect !== null).toBe(true);

    // Stale disconnect finishes while new start() is still connecting -> must NOT create a 3rd client
    releaseStaleDisconnect2!();
    await new Promise((r) => setTimeout(r, 20));
    expect(clients2.length).toBe(2);

    releaseSecondConnect!();
    await restartPromise;
    expect(bridge2.isConnected()).toBe(true);
    await bridge2.stop();

    // 3) setStreamAudioEnabled failure after InputAudioMonitorTypeChanged + ConnectionClosed
    //    must keep fresher streamAudio=true and avoid emitting duplicate connected=false
    const client3 = new MockObsClient();
    client3.monitorType = OBS_MONITOR_ONLY;
    let setStarted = false;
    client3.call = (type: any, data: any) => {
      client3.calls.push({ type, data });
      if (type === 'GetInputAudioMonitorType') {
        return Promise.resolve({ monitorType: OBS_MONITOR_ONLY });
      }
      setStarted = true;
      return new Promise(() => {});
    };

    const changes3: Array<{ connected: boolean; streamAudio: boolean }> = [];
    const bridge3 = new ObsBridge({
      reconnectMs: 60_000,
      requestTimeoutMs: 5_000,
      clientFactory: () => client3,
    });
    await bridge3.start(
      {
        enabled: true,
        url: 'ws://127.0.0.1:4455',
        password: '',
        playerInputName: 'P',
        signalInputName: 'S',
        streamAudioEnabled: false,
      },
      {
        onConnectionChange: (connected, streamAudio) => changes3.push({ connected, streamAudio }),
        onHotkeyAction: () => undefined,
      },
    );
    changes3.length = 0;

    const pendingSet = bridge3.setStreamAudioEnabled(true);
    await expect.poll(() => setStarted).toBe(true);

    // OBS notifies monitor type became MONITOR_AND_OUTPUT, then connection drops before RPC reply
    client3.emit('InputAudioMonitorTypeChanged', {
      inputName: 'P',
      monitorType: OBS_MONITOR_AND_OUTPUT,
    });
    client3.emit('ConnectionClosed');

    const ok = await pendingSet;
    expect(ok).toBe(false);
    expect(bridge3.isStreamAudioEnabled()).toBe(true);
    expect(changes3).toEqual([
      { connected: true, streamAudio: true },
      { connected: false, streamAudio: true },
    ]);
    await bridge3.stop();
  });
});
